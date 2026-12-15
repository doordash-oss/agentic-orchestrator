/*
Copyright 2026 DoorDash, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * Global settings/readiness surface: workspace-root management, provider
 * remediation, appearance, advanced runtime-path selection with restart-
 * pending flow, and the resource workspace for editing runtime
 * configuration, skills, and guidelines.  When a provider or root is
 * degraded, inspection and editing remain reachable while affected actions
 * show server-supplied disabled reasons.
 *
 * The Settings window renders exactly one pane at a time, so this component
 * takes the selected pane and shows only that section. Every section's own
 * markup, controls, and behaviour are unchanged; the data fetching and
 * app-event subscriptions stay at the top so switching panes never re-runs
 * them.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { retryAction, useConnectionState, useTheme } from '../hooks';
import { parseIpcError } from '../wizard/ipcError';
import { WorkspaceDefaultsPanel } from './ConfigEditor';
import { CloneRepositorySection } from './CloneRepositorySection';
import { WorkspaceRepositoriesSection } from './WorkspaceRepositoriesSection';
import { CreateRepositorySection } from './CreateRepositorySection';
import { ErrorSurface } from '../components/ErrorSurface';
import { BUNDLED_RUNTIME_LABEL } from '../components/ServerSwitcher';
import { FieldError } from '../components/FieldError';
import { SettingsConfirmationDialog } from './SettingsConfirmationDialog';
import { ConsentDialog } from '../components/wizard/ConsentDialog';
import { FolderReview, useReviewedFolderSave } from './FolderReview';
import {
  classifyFolderDiscovery,
  computerLabel,
  planInitialization,
  readyServerKey,
} from './folderPreparation';
import {
  initializeLocalFolder,
  recheckTemporaryParent,
  removeTemporaryParent,
  type CleanupStatus,
  type InitializationOutcome,
} from './folderInitialization';
import { ServerUpdateCard } from './ServerUpdateCard';
import { SupervisorUpdateCopy } from './supervisor/SupervisorUpdateCopy';
import type { PaneFocusIntent } from './settingsPanes';
import type {
  CanonicalError,
  KnownServer,
  ReadinessSnapshot,
  ServerListRow,
  ServerListSnapshot,
  ServerTokenStatus,
  SessionSummary,
  Settings,
  SettingsPaneId,
  ModelCatalogue,
  DiagnosticsSnapshot,
  UpdateState,
} from '../../../shared/ipc';
import { canInstallInApp, hasActiveWork, installWhenIdleLabel } from '../../../shared/updateState';
import { definedNonEmpty } from '../../../shared/defined';

const TERMINAL_SESSION_STATUSES = new Set(['Done', 'Failed']);

function isRuntimeIdle(sessions: SessionSummary[]): boolean {
  return sessions.every((s) => TERMINAL_SESSION_STATUSES.has(s.status));
}

/** Normalizes a path for comparison by stripping trailing slashes. */
function normalizePath(p: string | null | undefined): string | null {
  if (p === null || p === undefined || p === '') return null;
  return p.replace(/\/+$/, '');
}

export function SettingsPanel({
  pane = 'workspace-roots',
  focusIntent = null,
}: {
  pane?: SettingsPaneId;
  /** Within-pane focus intent delivered by a settings deep link. */
  focusIntent?: PaneFocusIntent | null;
}) {
  const connection = useConnectionState();
  const [readiness, setReadiness] = useState<ReadinessSnapshot | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const catalogRequest = useRef(0);
  const { preference: themePref, setPreference: setThemePref } = useTheme();
  const [error, setError] = useState<CanonicalError | null>(null);
  const [addingRoot, setAddingRoot] = useState(false);
  // Adding a root: pick → review → explicit save. Bound to the server the
  // chooser opened on; a switch discards both.
  const [rootReview, setRootReview] = useState<{ path: string; serverKey: string | null } | null>(
    null,
  );
  // A saved root whose fresh discovery shows nothing at or below it.
  const [emptyRoot, setEmptyRoot] = useState<string | null>(null);
  const [initConsentOpen, setInitConsentOpen] = useState(false);
  const [initPending, setInitPending] = useState(false);
  const initStartedRef = useRef(false);
  const [initOutcome, setInitOutcome] = useState<InitializationOutcome | null>(null);
  const [cleanupWarning, setCleanupWarning] = useState<Extract<
    CleanupStatus,
    { kind: 'unverified' }
  > | null>(null);
  const [cleanupPending, setCleanupPending] = useState(false);
  const [rootAnnouncement, setRootAnnouncement] = useState<string | null>(null);
  const addRootRef = useRef<HTMLButtonElement | null>(null);
  const [removingRoot, setRemovingRoot] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);
  const [refreshingProviders, setRefreshingProviders] = useState<Set<string>>(() => new Set());
  const [modelCatalogue, setModelCatalogue] = useState<ModelCatalogue | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const [showInstallNowPrompt, setShowInstallNowPrompt] = useState(false);
  const [showClearDiagnosticsPrompt, setShowClearDiagnosticsPrompt] = useState(false);
  const [dismissedPath, setDismissedPath] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [pickingPath, setPickingPath] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [schedulingUpdate, setSchedulingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateCopyNotice, setUpdateCopyNotice] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSnapshot | null>(null);
  const [clearingDiagnostics, setClearingDiagnostics] = useState(false);
  const installNowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const clearDiagnosticsTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Locality picks the root-entry affordance: the native directory picker
  // on a local server, typed paths validated by the server on a remote one.
  const remoteServer = connection.status === 'ready' && connection.kind === 'remote';

  const configuredPath = normalizePath(settings?.runtime.selection ?? null);
  const connectedPath = normalizePath(connection.connectedRuntimeDir ?? null);
  const hasPendingRestart =
    configuredPath !== null && connectedPath !== null && configuredPath !== connectedPath;

  const refresh = useCallback(() => {
    const request = ++catalogRequest.current;
    setCatalogLoading(true);
    void window.agentico
      .getReadiness()
      .then((snap) => {
        if (request !== catalogRequest.current) return;
        setReadiness(snap);
        setError(null);
      })
      .catch((e: unknown) => {
        if (request === catalogRequest.current) setError(parseIpcError(e));
      })
      .finally(() => {
        if (request === catalogRequest.current) setCatalogLoading(false);
      });
  }, []);

  const runtimeReady = connection.status === 'ready';
  useEffect(() => {
    setReadiness(null);
    setError(null);
    setRootReview(null);
    setEmptyRoot(null);
    setInitConsentOpen(false);
    setInitOutcome(null);
    setRootAnnouncement(null);
    if (runtimeReady) refresh();
    else setCatalogLoading(false);
    return () => {
      catalogRequest.current += 1;
    };
  }, [runtimeReady, connection.serverKey, refresh]);

  const refreshUpdates = useCallback(() => {
    void window.agentico
      .getUpdates()
      .then(setUpdateState)
      .catch((e: unknown) => {
        setError(parseIpcError(e));
      });
  }, []);

  const refreshDiagnostics = useCallback(() => {
    void window.agentico
      .getDiagnostics()
      .then(setDiagnostics)
      .catch((e: unknown) => {
        setError(parseIpcError(e));
      });
  }, []);

  useEffect(() => {
    refreshUpdates();
    refreshDiagnostics();
    void window.agentico
      .getSettings()
      .then(setSettings)
      .catch((e: unknown) => {
        setError(parseIpcError(e));
      });
    const unsub = window.agentico.onAppEvent((event) => {
      if (event.type === 'invalidated') {
        if (event.kind === 'updates.changed') {
          refreshUpdates();
        }
        if (event.kind === 'resync' || event.kind.startsWith('config')) {
          refresh();
        }
      }
    });
    return unsub;
  }, [refresh, refreshDiagnostics, refreshUpdates]);

  // Idle-poll: when a restart is pending and the runtime becomes idle,
  // present the Restart Now / Later prompt once per pending path.
  useEffect(() => {
    if (!hasPendingRestart || restarting) return;
    if (dismissedPath !== null && dismissedPath === configuredPath) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      try {
        const sessions = await window.agentico.listSessions();
        if (cancelled) return;
        if (isRuntimeIdle(sessions)) {
          setShowPrompt(true);
        }
      } catch {
        // ignore — will retry on next poll
      }
    };
    void poll();
    const interval = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [hasPendingRestart, configuredPath, dismissedPath, restarting]);

  const providers = readiness?.providers ?? [];
  const workspaceRoots = readiness?.workspaceRoots ?? [];
  const repos = readiness?.repositories ?? [];
  const updateHasActiveWork = hasActiveWork(updateState);
  const updateCanInstallInApp = canInstallInApp(updateState);
  const updateIsScheduled = updateState?.status === 'scheduled';

  const serverKey = readyServerKey(connection);
  const serverKeyRef = useRef(serverKey);
  serverKeyRef.current = serverKey;
  const pickAttemptRef = useRef(0);

  const rootSave = useReviewedFolderSave({
    connection,
    onSaved: (snapshot, savedPath) => {
      setReadiness(snapshot);
      setError(null);
      setRootReview(null);
      const discovery = classifyFolderDiscovery(snapshot.repositories, savedPath);
      if (discovery.kind === 'none') {
        setEmptyRoot(savedPath);
        setRootAnnouncement(`Added ${savedPath}. It holds no Git repository yet.`);
        return;
      }
      setEmptyRoot(null);
      const count = discovery.kind === 'several' ? discovery.repositories.length : 1;
      setRootAnnouncement(
        `Added ${savedPath}. Discovery found ${count} ${count === 1 ? 'repository' : 'repositories'} in it.`,
      );
      addRootRef.current?.focus();
    },
  });
  const resetRootSave = rootSave.reset;
  useEffect(() => {
    pickAttemptRef.current += 1;
    resetRootSave();
  }, [serverKey, resetRootSave]);

  /** Opens the chooser; nothing is saved until the review's explicit Add. */
  const handleAddRoot = useCallback(async () => {
    const attempt = ++pickAttemptRef.current;
    const startKey = serverKeyRef.current;
    try {
      setAddingRoot(true);
      const picked = await window.agentico.pickWorkspaceDirectory();
      if (attempt !== pickAttemptRef.current || serverKeyRef.current !== startKey) return;
      // Cancelling the chooser keeps every root and the previous review.
      if (picked.path === null) return;
      resetRootSave();
      setEmptyRoot(null);
      setInitOutcome(null);
      setRootAnnouncement(null);
      setRootReview({ path: picked.path, serverKey: startKey });
    } catch (e: unknown) {
      if (attempt !== pickAttemptRef.current) return;
      const parsed = parseIpcError(e);
      if (parsed.code !== 'E_SERVER_SWITCHED') setError(parsed);
    } finally {
      if (attempt === pickAttemptRef.current) setAddingRoot(false);
    }
  }, [resetRootSave]);

  const cancelRootReview = useCallback(() => {
    resetRootSave();
    setRootReview(null);
    addRootRef.current?.focus();
  }, [resetRootSave]);

  /** One confirmed initialization; repeats while it runs are inert. */
  const handleInitializeRoot = useCallback(
    (target: string) => {
      if (initStartedRef.current) return;
      initStartedRef.current = true;
      const startKey = serverKeyRef.current;
      setInitPending(true);
      void initializeLocalFolder(target).then((outcome) => {
        initStartedRef.current = false;
        setInitPending(false);
        setInitConsentOpen(false);
        if (serverKeyRef.current !== startKey) return;
        if (outcome.snapshot !== null) setReadiness(outcome.snapshot);
        else refresh();
        setInitOutcome(outcome);
        if (outcome.cleanup.kind === 'unverified') setCleanupWarning(outcome.cleanup);
        if (outcome.result === 'initialized') {
          setEmptyRoot(null);
          setRootAnnouncement(
            `Initialized ${outcome.target} on ${computerLabel(connection)}. It has one empty Agentico commit on Git’s initial branch; nothing was pushed.`,
          );
        }
      });
    },
    [connection, refresh],
  );

  const handleCleanup = useCallback(
    (action: 'recheck' | 'remove') => {
      if (cleanupWarning === null || cleanupPending) return;
      const parent = cleanupWarning.parent;
      setCleanupPending(true);
      void (
        action === 'recheck' ? recheckTemporaryParent(parent) : removeTemporaryParent(parent)
      ).then((status) => {
        setCleanupPending(false);
        if (status.kind === 'unverified') {
          setCleanupWarning(status);
          return;
        }
        setCleanupWarning(null);
        setRootAnnouncement(`Removed the temporary workspace root ${parent}.`);
        refresh();
      });
    },
    [cleanupWarning, cleanupPending, refresh],
  );

  const handleRemoveRoot = useCallback(
    async (rootPath: string) => {
      try {
        setRemovingRoot(rootPath);
        await window.agentico.removeWorkspaceRoot(rootPath);
        refresh();
      } catch (e: unknown) {
        setError(parseIpcError(e));
      } finally {
        setRemovingRoot(null);
      }
    },
    [refresh],
  );

  const handleMoveRoot = useCallback(
    async (rootPath: string, direction: 'up' | 'down') => {
      const currentRoots = workspaceRoots.map((r) => r.path);
      const index = currentRoots.indexOf(rootPath);
      if (index === -1) return;
      const swapIndex = direction === 'up' ? index - 1 : index + 1;
      if (swapIndex < 0 || swapIndex >= currentRoots.length) return;
      const reordered = [...currentRoots];
      const a = reordered[index];
      const b = reordered[swapIndex];
      if (a === undefined || b === undefined) return;
      reordered[index] = b;
      reordered[swapIndex] = a;
      try {
        setReordering(true);
        await window.agentico.reorderWorkspaceRoots(reordered);
        refresh();
      } catch (e: unknown) {
        setError(parseIpcError(e));
      } finally {
        setReordering(false);
      }
    },
    [workspaceRoots, refresh],
  );

  const handleThemeChange = useCallback(
    (pref: 'system' | 'light' | 'dark') => {
      setThemePref(pref);
    },
    [setThemePref],
  );

  const handleNotificationPreviewChange = useCallback(async (previewEnabled: boolean) => {
    try {
      const updated = await window.agentico.updateSettings({
        notifications: { previewEnabled },
      });
      setSettings(updated);
    } catch (e: unknown) {
      setError(parseIpcError(e));
    }
  }, []);

  const handleRecheckProvider = useCallback(async (provider: string) => {
    try {
      setRefreshingProviders((current) => new Set(current).add(provider));
      const result = await window.agentico.refreshProviderModels(provider);
      setReadiness(result.readiness);
      setModelCatalogue(result.catalogue);
      setError(null);
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setRefreshingProviders((current) => {
        const next = new Set(current);
        next.delete(provider);
        return next;
      });
    }
  }, []);

  const handlePickRuntimePath = useCallback(async () => {
    try {
      const picked = await window.agentico.pickWorkspaceDirectory();
      if (picked.path === null) return;
      setPickingPath(true);
      const updated = await window.agentico.updateSettings({
        runtime: { selection: picked.path },
      });
      setSettings(updated);
      setDismissedPath(null);
      setShowPrompt(false);
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setPickingPath(false);
    }
  }, []);

  const handleRestartNow = useCallback(async () => {
    try {
      setRestarting(true);
      setShowPrompt(false);
      await window.agentico.restartConnection();
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setRestarting(false);
    }
  }, []);

  const handleLater = useCallback(() => {
    setShowPrompt(false);
    setDismissedPath(configuredPath);
  }, [configuredPath]);

  const closeInstallNowPrompt = useCallback(() => {
    setShowInstallNowPrompt(false);
    requestAnimationFrame(() => installNowTriggerRef.current?.focus());
  }, []);

  const closeClearDiagnosticsPrompt = useCallback(() => {
    setShowClearDiagnosticsPrompt(false);
    requestAnimationFrame(() => clearDiagnosticsTriggerRef.current?.focus());
  }, []);

  const handleCheckUpdates = useCallback(async () => {
    try {
      setCheckingUpdates(true);
      setUpdateState(await window.agentico.checkForUpdates());
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setCheckingUpdates(false);
    }
  }, []);

  const handleInstallWhenIdle = useCallback(async () => {
    try {
      setSchedulingUpdate(true);
      setUpdateState(await window.agentico.installUpdateWhenIdle());
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setSchedulingUpdate(false);
    }
  }, []);

  const handleRestartToUpdate = useCallback(async () => {
    try {
      setInstallingUpdate(true);
      setUpdateState(await window.agentico.restartToUpdate());
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setInstallingUpdate(false);
    }
  }, []);

  const handleInstallNow = useCallback(async () => {
    try {
      setInstallingUpdate(true);
      setShowInstallNowPrompt(false);
      setUpdateState(
        await window.agentico.installUpdateNow({ consent: true, stopActiveWork: true }),
      );
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setInstallingUpdate(false);
    }
  }, []);

  const handleOpenExternal = useCallback(async (url: string) => {
    try {
      await window.agentico.openExternal({ url });
    } catch (e: unknown) {
      setError(parseIpcError(e));
    }
  }, []);

  const handleOpenReleaseNotes = useCallback(async () => {
    const url = updateState?.releaseNotesUrl;
    if (url === undefined) return;
    await handleOpenExternal(url);
  }, [handleOpenExternal, updateState?.releaseNotesUrl]);

  const handleCopyUpdateCommand = useCallback((command: string) => {
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (clipboard === undefined) {
      setUpdateCopyNotice('Copy is unavailable; select the command text manually.');
      return;
    }
    clipboard.writeText(command).then(
      () => setUpdateCopyNotice('Copied the package-manager command.'),
      () => setUpdateCopyNotice('Copy failed; select the command text manually.'),
    );
  }, []);

  const handleRevealDiagnostics = useCallback(async () => {
    try {
      await window.agentico.revealDiagnostics();
      refreshDiagnostics();
    } catch (e: unknown) {
      setError(parseIpcError(e));
    }
  }, [refreshDiagnostics]);

  const handleClearDiagnostics = useCallback(async () => {
    try {
      setClearingDiagnostics(true);
      setShowClearDiagnosticsPrompt(false);
      setDiagnostics(await window.agentico.clearDiagnostics());
    } catch (e: unknown) {
      setError(parseIpcError(e));
    } finally {
      setClearingDiagnostics(false);
    }
  }, []);

  return (
    <section className="settings-panel" aria-label="Settings and readiness">
      {error !== null ? (
        // The panel-level failure is the canonical error; Retry re-runs the
        // readiness/repository load exactly as the legacy button did.
        <ErrorSurface error={error} variant="compact" localAction={retryAction(refresh)} />
      ) : null}
      {error !== null && readiness !== null && pane === 'workspace-roots' ? (
        <p className="settings-panel__section-desc" role="status">
          Showing the last list Agentico read; it may be out of date until Retry succeeds.
        </p>
      ) : null}

      {pane === 'workspace-roots' && (
        <section className="settings-panel__section" aria-label="Workspace roots">
          <h2 className="settings-panel__section-title">Workspace roots</h2>
          <p className="settings-panel__section-desc">
            Repositories are discovered from these directories. Adding a root refreshes discovery
            without affecting existing features.
          </p>
          {readiness === null ? (
            catalogLoading ? (
              <p role="status">Loading repositories…</p>
            ) : null
          ) : (
            <>
              <ul className="settings-panel__roots">
                {workspaceRoots.length === 0 ? (
                  <li className="settings-panel__root-empty">No workspace roots configured.</li>
                ) : (
                  workspaceRoots.map((root, index) => {
                    const count = repos.filter(
                      (r) => r.path === root.path || r.path.startsWith(root.path + '/'),
                    ).length;
                    return (
                      <li
                        key={root.path}
                        className={`settings-panel__root ${root.valid ? '' : 'is-invalid'}`}
                      >
                        <code>{root.path}</code>
                        {!root.valid && root.issue && (
                          <FieldError
                            id={`settings-root-issue-${index}`}
                            message={root.issue.summary}
                          />
                        )}
                        <span className="settings-panel__root-count">
                          {count} {count === 1 ? 'repo' : 'repos'}
                        </span>
                        {remoteServer ? null : (
                          <div className="settings-panel__root-actions">
                            <button
                              type="button"
                              className="settings-panel__root-btn"
                              onClick={() => void handleMoveRoot(root.path, 'up')}
                              disabled={reordering || index === 0}
                              aria-label={`Move ${root.path} up`}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="settings-panel__root-btn"
                              onClick={() => void handleMoveRoot(root.path, 'down')}
                              disabled={reordering || index === workspaceRoots.length - 1}
                              aria-label={`Move ${root.path} down`}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="settings-panel__root-btn settings-panel__root-btn--danger"
                              onClick={() => void handleRemoveRoot(root.path)}
                              disabled={removingRoot === root.path || reordering}
                              aria-label={`Remove ${root.path}`}
                            >
                              {removingRoot === root.path ? '…' : 'Remove'}
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })
                )}
              </ul>
              {remoteServer ? (
                <p className="settings-panel__root-readonly-notice">
                  Workspace roots are managed by the server administrator. Adding, removing and
                  reordering roots stay with them; ask them to configure a writable, non-repository
                  folder as a workspace root.
                </p>
              ) : (
                <>
                  <button
                    ref={addRootRef}
                    type="button"
                    className="setup-wizard__action"
                    onClick={() => void handleAddRoot()}
                    disabled={
                      addingRoot ||
                      rootSave.state.phase === 'saving' ||
                      refreshingProviders.size > 0
                    }
                  >
                    {addingRoot ? 'Choosing…' : 'Add workspace root'}
                  </button>
                  {rootReview !== null && rootReview.serverKey === serverKey ? (
                    <FolderReview
                      idPrefix="settings-roots"
                      path={rootReview.path}
                      serverLabel={computerLabel(connection)}
                      confirmLabel="Add this folder"
                      state={rootSave.state}
                      onConfirm={() => rootSave.save(rootReview.path)}
                      onRecheck={() => rootSave.recheck(rootReview.path)}
                      onChooseAnother={() => void handleAddRoot()}
                      onCancel={cancelRootReview}
                    />
                  ) : null}
                  {emptyRoot !== null ? (
                    <section className="folder-next" aria-labelledby="settings-empty-root-title">
                      <h3 id="settings-empty-root-title" className="folder-next__title">
                        No repository in this folder
                      </h3>
                      <p className="folder-next__body">
                        <code>{emptyRoot}</code> is saved as a workspace root, but discovery found
                        no Git repository at or below it. Initialize the folder as a new repository,
                        choose another folder, or create or clone a repository into a root below.
                      </p>
                      {initOutcome !== null && initOutcome.result !== 'initialized' ? (
                        initOutcome.result === 'unclear' ? (
                          <p className="folder-next__body" role="status">
                            Agentico couldn’t confirm whether {initOutcome.target} was initialized.
                            The list was refreshed; check it before trying again.
                          </p>
                        ) : initOutcome.error !== null ? (
                          <ErrorSurface
                            error={initOutcome.error}
                            variant="compact"
                            caption="The folder was not initialized"
                          />
                        ) : null
                      ) : null}
                      <div className="folder-next__actions">
                        <button
                          type="button"
                          className="creation-sheet__button"
                          disabled={initPending}
                          onClick={() => setInitConsentOpen(true)}
                        >
                          Initialize it as a repository…
                        </button>
                        <button
                          type="button"
                          className="creation-sheet__button"
                          disabled={initPending}
                          onClick={() => void handleAddRoot()}
                        >
                          Choose another folder…
                        </button>
                      </div>
                    </section>
                  ) : null}
                </>
              )}
              {cleanupWarning !== null ? (
                <section className="preparation-warning" aria-labelledby="settings-cleanup-title">
                  <h3 id="settings-cleanup-title" className="preparation-warning__title">
                    Temporary workspace root may still be configured
                  </h3>
                  <p className="preparation-warning__body">
                    Agentico added <code>{cleanupWarning.parent}</code> only to initialize a folder
                    inside it and couldn’t confirm that it was removed. Other repositories in it may
                    appear in discovery until it is.
                  </p>
                  <div className="preparation-warning__actions">
                    <button
                      type="button"
                      className="creation-sheet__button"
                      disabled={cleanupPending}
                      onClick={() => handleCleanup('recheck')}
                    >
                      Check again
                    </button>
                    <button
                      type="button"
                      className="creation-sheet__button"
                      disabled={cleanupPending}
                      onClick={() => handleCleanup('remove')}
                    >
                      Remove {cleanupWarning.parent}
                    </button>
                  </div>
                </section>
              ) : null}
              <p className="settings-panel__clone-announcement" role="status" aria-live="polite">
                {rootAnnouncement ?? ''}
              </p>
            </>
          )}
          {initConsentOpen && emptyRoot !== null ? (
            <ConsentDialog
              path={emptyRoot}
              computer={computerLabel(connection)}
              temporaryParent={(() => {
                const plan = planInitialization(
                  emptyRoot,
                  workspaceRoots.map((root) => root.path),
                );
                return plan.kind === 'temporary-parent' ? plan.parent : null;
              })()}
              busy={initPending}
              onConfirm={() => handleInitializeRoot(emptyRoot)}
              onCancel={() => setInitConsentOpen(false)}
            />
          ) : null}
        </section>
      )}

      {pane === 'workspace-roots' && readiness !== null && (
        <CloneRepositorySection
          readiness={readiness}
          connection={connection}
          onReadinessChanged={setReadiness}
        />
      )}

      {pane === 'workspace-roots' && readiness !== null && (
        <CreateRepositorySection
          readiness={readiness}
          connection={connection}
          onReadinessChanged={setReadiness}
        />
      )}

      {pane === 'workspace-roots' && readiness !== null && (
        <WorkspaceRepositoriesSection
          readiness={readiness}
          connection={connection}
          onReadinessChanged={setReadiness}
        />
      )}

      {pane === 'servers' && (
        <ServersPane settings={settings} onSettingsChange={setSettings} focusIntent={focusIntent} />
      )}

      {pane === 'providers' && (
        <section className="settings-panel__section" aria-label="Provider readiness">
          <h2 className="settings-panel__section-title">Providers</h2>
          <p className="settings-panel__section-desc">
            Provider readiness determines which workflow actions are available. Recheck a provider
            to refresh its readiness and available models.
          </p>
          {providers.length === 0 ? (
            <p className="settings-panel__provider-empty">No providers registered.</p>
          ) : (
            <ul className="settings-panel__providers">
              {providers.map((p) => (
                <li
                  key={p.name}
                  className={`settings-panel__provider ${p.ready ? '' : 'is-degraded'}`}
                  data-ready={p.ready}
                >
                  <div className="settings-panel__provider-header">
                    <span className="settings-panel__provider-name">{p.name}</span>
                    <span
                      className={`settings-panel__provider-status ${p.ready ? 'is-ready' : 'is-degraded'}`}
                    >
                      {p.ready ? 'Ready' : 'Not ready'}
                    </span>
                  </div>
                  {!p.ready && p.issue && (
                    // The degraded provider's issue renders through the same
                    // compact surface as the wizard's provider rows, with
                    // Recheck as the surface's local action. Ready rows (no
                    // surface) keep the standalone row button.
                    <ErrorSurface
                      error={p.issue}
                      variant="compact"
                      localAction={
                        refreshingProviders.has(p.name)
                          ? {
                              label: 'Recheck',
                              disabledReason: 'Rechecking…',
                            }
                          : { label: 'Recheck', onAction: () => void handleRecheckProvider(p.name) }
                      }
                    />
                  )}
                  {p.warning && (
                    // Advisory endpoint warning (e.g. VPN down): the provider
                    // stays ready, but its sessions will fail to connect.
                    <ErrorSurface error={p.warning} variant="compact" />
                  )}
                  {p.installed && p.version && (
                    <p className="settings-panel__provider-version">v{p.version}</p>
                  )}
                  {(p.ready || !p.issue) && (
                    <button
                      type="button"
                      className="setup-wizard__action"
                      onClick={() => void handleRecheckProvider(p.name)}
                      disabled={refreshingProviders.has(p.name)}
                    >
                      {refreshingProviders.has(p.name) ? 'Rechecking…' : 'Recheck'}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {pane === 'appearance' && (
        <section className="settings-panel__section" aria-label="Appearance">
          <h2 className="settings-panel__section-title">Appearance</h2>
          <p className="settings-panel__section-desc">
            Theme applies immediately and persists across restarts. System follows your OS
            appearance.
          </p>
          <div className="settings-panel__theme" role="radiogroup" aria-label="Appearance theme">
            {(['system', 'light', 'dark'] as const).map((pref) => (
              <label key={pref} className="settings-panel__theme-option">
                <input
                  type="radio"
                  name="settings-theme"
                  value={pref}
                  checked={themePref === pref}
                  onChange={() => void handleThemeChange(pref)}
                />
                <span>{pref.charAt(0).toUpperCase() + pref.slice(1)}</span>
              </label>
            ))}
          </div>
        </section>
      )}

      {pane === 'updates' && (
        <section
          className="settings-panel__section settings-panel__section--updates"
          aria-label="Updates"
        >
          <div className="settings-panel__section-head">
            <div>
              <h2 className="settings-panel__section-title">Updates</h2>
              <p className="settings-panel__section-desc">
                Stable releases are checked from GitHub Releases. Installing requires an explicit
                action.
              </p>
            </div>
            <span className="settings-panel__status-pill" data-tone={updateTone(updateState)}>
              {updateState === null ? 'Unknown' : updateStatusLabel(updateState)}
            </span>
          </div>
          <div className="settings-panel__update-grid">
            <span>Current</span>
            <strong>{updateState?.currentVersion ?? 'Unknown'}</strong>
            <span>Target</span>
            <strong>{updateState?.targetVersion ?? 'None'}</strong>
            <span>Package</span>
            <strong>{updateState?.packageFormat ?? 'unknown'}</strong>
            <span>Signature</span>
            <strong>{updateState?.signatureStatus ?? 'unknown'}</strong>
          </div>
          {updateState?.status === 'failed' && updateState.error !== undefined ? (
            // The failed status renders through the canonical error surface —
            // authored title and summary, guidance folded into the remediation
            // hint — with the check as its direct action; the message and
            // guidance markup below serve every non-failed status only.
            <ErrorSurface
              error={updateState.error}
              variant="compact"
              localAction={
                checkingUpdates
                  ? {
                      label: 'Check for updates',
                      disabledReason: 'Checking…',
                    }
                  : {
                      label: 'Check for updates',
                      onAction: () => void handleCheckUpdates(),
                    }
              }
            />
          ) : (
            <>
              <p className="settings-panel__section-desc">
                {updateState?.message ?? 'Update state has not loaded yet.'}
              </p>
              {updateState?.activeWorkSummary && (
                <p className="settings-panel__update-work">{updateState.activeWorkSummary}</p>
              )}
              {updateState?.guidance && (
                <ul className="settings-panel__guidance">
                  {updateState.guidance.map((line) => {
                    const command = packageManagerCommandFromGuidance(line);
                    return (
                      <li key={line}>
                        {command === null ? (
                          line
                        ) : (
                          <span className="settings-panel__copyable-command">
                            <span>{command.label}</span>
                            <code>{command.value}</code>
                            <button
                              type="button"
                              className="settings-panel__copy-command"
                              aria-label="Copy the package-manager command"
                              onClick={() => handleCopyUpdateCommand(command.value)}
                            >
                              Copy
                            </button>
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
          {updateCanInstallInApp && (
            <SupervisorUpdateCopy className="settings-panel__section-desc" />
          )}
          {updateCopyNotice && (
            <p className="settings-panel__copy-notice" role="status">
              {updateCopyNotice}
            </p>
          )}
          <div className="settings-panel__button-row">
            <button
              type="button"
              className="setup-wizard__action"
              onClick={() => void handleCheckUpdates()}
              disabled={checkingUpdates}
            >
              {checkingUpdates ? 'Checking…' : 'Check for updates'}
            </button>
            {updateState?.releaseNotesUrl && (
              <button
                type="button"
                className="setup-wizard__action"
                onClick={() => void handleOpenReleaseNotes()}
              >
                Release notes
              </button>
            )}
            {updateCanInstallInApp && updateHasActiveWork && (
              <>
                <button
                  type="button"
                  className="setup-wizard__action"
                  onClick={() => void handleInstallWhenIdle()}
                  disabled={schedulingUpdate || installingUpdate || updateIsScheduled}
                >
                  {installWhenIdleLabel({
                    scheduling: schedulingUpdate,
                    scheduled: updateIsScheduled,
                  })}
                </button>
                <button
                  type="button"
                  className="settings-panel__root-btn settings-panel__root-btn--danger"
                  ref={installNowTriggerRef}
                  onClick={() => setShowInstallNowPrompt(true)}
                  disabled={installingUpdate}
                >
                  Stop Work and Install Now
                </button>
              </>
            )}
            {updateCanInstallInApp && !updateHasActiveWork && (
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void handleRestartToUpdate()}
                disabled={installingUpdate}
              >
                {installingUpdate ? 'Installing…' : 'Restart to Update'}
              </button>
            )}
          </div>
        </section>
      )}

      {pane === 'updates' && connection.status === 'ready' && (
        <ServerUpdateCard
          serverLabel={
            connection.serverName ??
            (connection.ownership === 'app-owned' ? 'Local runtime' : 'Connected server')
          }
          managed={connection.ownership === 'app-owned'}
          revision={connection.serverBuild?.revision}
          onOpenExternal={(url) => void handleOpenExternal(url)}
        />
      )}

      {pane === 'notifications' && (
        <section className="settings-panel__section" aria-label="Notifications">
          <h2 className="settings-panel__section-title">Notifications</h2>
          <label className="settings-panel__toggle">
            <input
              type="checkbox"
              checked={settings?.notifications.previewEnabled ?? false}
              onChange={(event) =>
                void handleNotificationPreviewChange(event.currentTarget.checked)
              }
            />
            <span>
              <strong>Show attention previews</strong>
              <span>
                Off keeps native notifications generic. On includes feature name, attention type,
                and a bounded summary.
              </span>
            </span>
          </label>
        </section>
      )}

      {pane === 'diagnostics' && (
        <section
          className="settings-panel__section settings-panel__section--diagnostics"
          aria-label="Diagnostics"
        >
          <div className="settings-panel__section-head">
            <div>
              <h2 className="settings-panel__section-title">Diagnostics</h2>
              <p className="settings-panel__section-desc">
                Local redacted records are retained for seven days with fixed size and crash-count
                limits.
              </p>
            </div>
            <span className="settings-panel__status-pill" data-tone="neutral">
              {diagnostics?.retention.entryCount ?? 0} entries
            </span>
          </div>
          <div className="settings-panel__diagnostic-summary">
            <span>{diagnostics?.retention.maxAgeDays ?? 7} days</span>
            <span>{formatBytes(diagnostics?.retention.currentBytes ?? 0)} used</span>
            <span>{diagnostics?.retention.crashCount ?? 0} crashes</span>
          </div>
          <div className="settings-panel__button-row">
            <button
              type="button"
              className="setup-wizard__action"
              onClick={() => void handleRevealDiagnostics()}
            >
              Reveal Folder
            </button>
            <button
              type="button"
              className="settings-panel__root-btn settings-panel__root-btn--danger"
              ref={clearDiagnosticsTriggerRef}
              onClick={() => setShowClearDiagnosticsPrompt(true)}
              disabled={clearingDiagnostics}
            >
              {clearingDiagnostics ? 'Clearing…' : 'Clear Diagnostics'}
            </button>
          </div>
          <ul className="settings-panel__diagnostics">
            {(diagnostics?.entries ?? []).slice(0, 6).map((entry) => (
              <li key={entry.id} className="settings-panel__diagnostic" data-level={entry.level}>
                <span>{entry.source}</span>
                <strong>{entry.message}</strong>
                {entry.detail && <p>{entry.detail}</p>}
              </li>
            ))}
            {(diagnostics?.entries ?? []).length === 0 && (
              <li className="settings-panel__provider-empty">No diagnostics recorded.</li>
            )}
          </ul>
        </section>
      )}

      {pane === 'advanced' && (
        <section className="settings-panel__section" aria-label="Advanced runtime path">
          <h2 className="settings-panel__section-title">Advanced</h2>
          <p className="settings-panel__section-desc">
            The runtime path selects where Agentico stores its state and configuration. A change
            persists immediately but takes effect only after restarting the runtime.
          </p>
          <div className="settings-panel__runtime-path">
            <span className="settings-panel__runtime-path-label">Connected runtime:</span>
            <code>{connectedPath ?? 'Default (auto-detected)'}</code>
          </div>
          {configuredPath !== null && configuredPath !== connectedPath && (
            <div className="settings-panel__runtime-path">
              <span className="settings-panel__runtime-path-label">Pending change to:</span>
              <code>{configuredPath}</code>
            </div>
          )}
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => void handlePickRuntimePath()}
            disabled={pickingPath || restarting}
          >
            {pickingPath ? 'Choosing…' : 'Change runtime path'}
          </button>
          {hasPendingRestart && (
            <div className="restart-pending__banner" role="status">
              <span>
                A runtime path change is pending. It will take effect after the next restart.
              </span>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void handleRestartNow()}
                disabled={restarting}
              >
                {restarting ? 'Restarting…' : 'Restart Now'}
              </button>
            </div>
          )}
        </section>
      )}

      {pane === 'workspace-defaults' && (
        <section className="settings-panel__section" aria-label="Workspace defaults">
          <h2 className="settings-panel__section-title">Workspace defaults</h2>
          <p className="settings-panel__section-desc">
            Default models per phase, inquireness, and gates for new work. Features can override
            each setting in their own configuration.
          </p>
          <WorkspaceDefaultsPanel catalogue={modelCatalogue} />
        </section>
      )}

      {showPrompt && hasPendingRestart && !restarting && (
        <SettingsConfirmationDialog ariaLabel="Restart prompt" onCancel={handleLater}>
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Runtime path change pending</h2>
            <p className="restart-prompt__summary">
              The runtime path was changed to <code title={configuredPath}>{configuredPath}</code>.
              The runtime is now idle. Restart now to apply the change, or choose Later to keep
              working and restart when ready.
            </p>
            <div className="restart-prompt__actions">
              <button type="button" className="setup-wizard__action" onClick={() => handleLater()}>
                Later
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void handleRestartNow()}
              >
                Restart Now
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      )}

      {showInstallNowPrompt && updateState && (
        <SettingsConfirmationDialog
          ariaLabel="Install update confirmation"
          onCancel={closeInstallNowPrompt}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Stop Work and Install Now?</h2>
            <p className="restart-prompt__summary">
              Agentico will send stop requests before restarting to update to{' '}
              <code>{updateState.targetVersion}</code>. Workflows may be interrupted if they do not
              stop cleanly.
            </p>
            <SupervisorUpdateCopy className="restart-prompt__summary" />
            <p className="restart-prompt__summary">
              {updateState.activeWorkSummary ??
                'Fresh workflow and supervisor state will be checked before stopping anything.'}
            </p>
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                onClick={closeInstallNowPrompt}
              >
                Cancel
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void handleInstallNow()}
              >
                Stop Work and Install Now
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      )}

      {showClearDiagnosticsPrompt && (
        <SettingsConfirmationDialog
          ariaLabel="Clear diagnostics confirmation"
          onCancel={closeClearDiagnosticsPrompt}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Clear Diagnostics?</h2>
            <p className="restart-prompt__summary">
              This removes only Agentico's local diagnostics records. Runtime workflow state is not
              touched.
            </p>
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                onClick={closeClearDiagnosticsPrompt}
              >
                Cancel
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void handleClearDiagnostics()}
              >
                Clear Diagnostics
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      )}
    </section>
  );
}

const SERVERS_PANE_HEALTH_LABEL: Record<ServerListRow['health'], string> = {
  healthy: 'Available',
  unreachable: 'Unreachable',
  probing: 'Checking…',
};

function serverDisplayName(entry: KnownServer): string {
  return entry.nickname ?? (entry.name === '' ? 'Unnamed server' : entry.name);
}

/**
 * The Servers pane: one list of every known server, local and remote, with
 * the inline add-server form at the top. Each row carries its kind badge,
 * endpoint, probe status and last-seen, and offers nickname editing
 * (settings patch upsert), removal (dedicated channel; main deletes the
 * stored credential and tears down the connection when the removed server
 * was active), and an expandable details panel.
 *
 * Token invariants: the paste field's content crosses to main exactly once
 * via addRemoteServer, is cleared on every outcome, and is never written to
 * settings, component state stores, or logs. Re-paste deliberately reuses
 * the full add flow — remoteServerAdd re-probes and overwrites both the
 * credential blob and the settings entry.
 */
function ServersPane({
  settings,
  onSettingsChange,
  focusIntent = null,
}: {
  settings: Settings | null;
  onSettingsChange: (next: Settings) => void;
  focusIntent?: PaneFocusIntent | null;
}) {
  const [snapshot, setSnapshot] = useState<ServerListSnapshot | null>(null);
  const rows: readonly ServerListRow[] | null = snapshot?.rows ?? null;
  const [startingLocal, setStartingLocal] = useState(false);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [savingNickname, setSavingNickname] = useState(false);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [detailsKey, setDetailsKey] = useState<string | null>(null);
  const [tokenStatusByKey, setTokenStatusByKey] = useState<ReadonlyMap<string, ServerTokenStatus>>(
    () => new Map(),
  );
  const [paste, setPaste] = useState('');
  const [adding, setAdding] = useState(false);
  const [addFeedback, setAddFeedback] = useState<
    | { kind: 'error'; error: CanonicalError }
    | { kind: 'added' }
    | { kind: 'session-only' }
    | { kind: 'duplicate-local'; serverKey: string }
    | null
  >(null);
  const pasteRef = useRef<HTMLTextAreaElement | null>(null);

  // Health probing is bounded by the pane's mounted lifetime, exactly as
  // the footer popover bounds it by its open lifetime.
  useEffect(() => {
    let alive = true;
    void window.agentico
      .probeServers({ open: true })
      .then((next) => {
        if (alive) setSnapshot(next);
      })
      .catch(() => {});
    const unsubscribe = window.agentico.onServersChanged((next) => {
      setSnapshot(next);
    });
    return () => {
      alive = false;
      unsubscribe();
      void window.agentico.probeServers({ open: false }).catch(() => {});
    };
  }, []);

  // The add-server deep-link intent focuses the paste field.
  useEffect(() => {
    if (focusIntent?.intent === 'add-server') {
      pasteRef.current?.focus();
    }
  }, [focusIntent]);

  const reloadSettings = useCallback(async () => {
    try {
      onSettingsChange(await window.agentico.getSettings());
    } catch (e: unknown) {
      setError(parseIpcError(e));
    }
  }, [onSettingsChange]);

  const known = settings?.servers.known ?? [];
  const rowByKey = new Map((rows ?? []).map((row) => [row.serverKey, row]));
  // The bundled runtime is a permanent row. A persisted local entry for the
  // app's own runtime dir folds into it (one row, never a second "Unreachable"
  // one), and the folded entry is listed first.
  const bundled = snapshot?.bundled;
  const bundledEntry =
    bundled === undefined
      ? undefined
      : known.find((entry) => entry.kind === 'local' && entry.serverKey === bundled.serverKey);
  const listed =
    bundledEntry === undefined
      ? known
      : [bundledEntry, ...known.filter((entry) => entry.serverKey !== bundledEntry.serverKey)];
  const bundledCurrent = bundled !== undefined && rowByKey.get(bundled.serverKey)?.current === true;

  // Start (spawn or attach) the bundled runtime, or switch to it when it is
  // already running. The connection shell owns the failure surface.
  const startLocal = useCallback(async () => {
    setStartingLocal(true);
    try {
      await window.agentico.startLocalRuntime();
    } catch {
      // Surfaced by the connection shell.
    } finally {
      setStartingLocal(false);
    }
  }, []);
  const switchToBundled = useCallback(() => {
    if (bundled === undefined) return;
    void window.agentico.switchConnectionServer({ serverKey: bundled.serverKey }).catch(() => {
      // Surfaced by the connection shell.
    });
  }, [bundled]);
  const bundledAction =
    bundled === undefined || bundledCurrent ? null : bundled.running ? (
      <button
        type="button"
        className="settings-panel__root-btn"
        aria-label={`Switch to ${BUNDLED_RUNTIME_LABEL}`}
        onClick={switchToBundled}
      >
        Switch
      </button>
    ) : (
      <button
        type="button"
        className="settings-panel__root-btn"
        aria-label={`Start ${BUNDLED_RUNTIME_LABEL}`}
        onClick={() => void startLocal()}
        disabled={startingLocal}
      >
        {startingLocal ? 'Starting…' : 'Start'}
      </button>
    );
  const bundledStatus =
    bundled === undefined
      ? ''
      : bundledCurrent
        ? 'Connected'
        : bundled.running
          ? 'Running'
          : 'Not running';
  const confirmingEntry =
    confirmingKey === null ? undefined : known.find((entry) => entry.serverKey === confirmingKey);

  const saveNickname = useCallback(
    async (entry: KnownServer) => {
      const trimmed = nicknameDraft.trim();
      if (trimmed === (entry.nickname ?? '')) {
        setEditingKey(null);
        return;
      }
      setSavingNickname(true);
      try {
        // An empty draft clears the nickname: the field is dropped entirely
        // rather than persisted as an empty string.
        const { nickname: _dropped, ...base } = entry;
        const next: KnownServer = { ...base, ...definedNonEmpty('nickname', trimmed) };
        const updated = await window.agentico.updateSettings({ servers: { upsertKnown: next } });
        onSettingsChange(updated);
        setEditingKey(null);
        setError(null);
      } catch (e: unknown) {
        setError(parseIpcError(e));
      } finally {
        setSavingNickname(false);
      }
    },
    [nicknameDraft, onSettingsChange],
  );

  const confirmRemove = useCallback(
    async (entry: KnownServer) => {
      setConfirmingKey(null);
      setRemovingKey(entry.serverKey);
      try {
        // Main-side removes the credential blob (remote), drops the settings
        // entry, and — when this was the active server — tears the
        // connection down into the standard startup selection flow.
        await window.agentico.removeServer({ serverKey: entry.serverKey });
        await reloadSettings();
        setError(null);
      } catch (e: unknown) {
        setError(parseIpcError(e));
      } finally {
        setRemovingKey(null);
      }
    },
    [reloadSettings],
  );

  const toggleDetails = useCallback(
    async (entry: KnownServer) => {
      const opening = detailsKey !== entry.serverKey;
      setDetailsKey(opening ? entry.serverKey : null);
      if (opening && entry.kind === 'remote' && !tokenStatusByKey.has(entry.serverKey)) {
        try {
          const result = await window.agentico.getServerTokenStatus({
            serverKey: entry.serverKey,
          });
          setTokenStatusByKey((current) => new Map(current).set(entry.serverKey, result.status));
        } catch {
          // The details panel surfaces the absence generically below.
        }
      }
    },
    [detailsKey, tokenStatusByKey],
  );

  const submitAdd = useCallback(async () => {
    const connectionString = paste;
    if (connectionString.trim() === '') return;
    setAdding(true);
    setAddFeedback(null);
    setError(null);
    try {
      const result = await window.agentico.addRemoteServer({ connectionString });
      // The pasted string is cleared on every outcome: no token remains in
      // the DOM or in component state once the call has resolved.
      setPaste('');
      if (result.status === 'added') {
        // The same explicit switch the footer popover performs, so the app
        // attaches to the new server immediately.
        void window.agentico.switchConnectionServer({ serverKey: result.serverKey }).catch(() => {
          // The connection shell owns the switch's failure surface.
        });
        setAddFeedback({ kind: 'added' });
      } else if (result.status === 'session-only') {
        setAddFeedback({ kind: 'session-only' });
      } else {
        setAddFeedback({ kind: 'duplicate-local', serverKey: result.serverKey });
      }
      await reloadSettings();
    } catch (e: unknown) {
      setPaste('');
      setAddFeedback({ kind: 'error', error: parseIpcError(e) });
    } finally {
      setAdding(false);
    }
  }, [paste, reloadSettings]);

  return (
    <section className="settings-panel__section" aria-label="Servers">
      <h2 className="settings-panel__section-title">Servers</h2>
      <p className="settings-panel__section-desc">
        The servers Agentico knows — the ones it runs on this machine and the remote ones you add. A
        nickname is shown everywhere the server appears.
      </p>
      {error !== null ? (
        // The pane-level failure is the parsed canonical error; its title
        // and summary come from the desktop catalog payload.
        <ErrorSurface error={error} variant="compact" />
      ) : null}

      <div className="settings-panel__server-add">
        <label className="form-field__label" htmlFor="servers-add-string">
          Add a remote server
        </label>
        <textarea
          id="servers-add-string"
          ref={pasteRef}
          className="form-field__input form-field__input--multiline"
          placeholder="agentico://<token>@<host>:<port>?name=…"
          rows={2}
          spellCheck={false}
          autoComplete="off"
          maxLength={2048}
          value={paste}
          disabled={adding}
          onChange={(event) => setPaste(event.currentTarget.value)}
        />
        <p className="settings-panel__section-desc">
          Paste the connection string the remote server printed. It is verified once and its token
          is stored in the OS keychain — never in settings.
        </p>
        <div className="settings-panel__button-row">
          <button
            type="button"
            className="setup-wizard__action setup-wizard__action--primary"
            onClick={() => void submitAdd()}
            disabled={adding || paste.trim() === ''}
          >
            {adding ? 'Probing…' : 'Probe and connect'}
          </button>
        </div>
        {addFeedback?.kind === 'error' ? (
          // The add failure renders the canonical rejection; the pasted
          // string was already cleared and never rides along.
          <ErrorSurface error={addFeedback.error} variant="compact" />
        ) : null}
        {addFeedback?.kind === 'added' && (
          <p className="settings-panel__copy-notice" role="status">
            Server added; switching to it now.
          </p>
        )}
        {addFeedback?.kind === 'session-only' && (
          <p className="settings-panel__copy-notice" role="status">
            The server answered, but the OS keychain on this machine is unavailable, so nothing was
            saved. It will not appear in the list; add it again when the keychain is available.
          </p>
        )}
        {addFeedback?.kind === 'duplicate-local' && (
          <p className="settings-panel__copy-notice" role="status">
            That address is one of your local servers, already in the list below.{' '}
            <button
              type="button"
              className="settings-panel__root-btn"
              onClick={() =>
                void window.agentico
                  .switchConnectionServer({ serverKey: addFeedback.serverKey })
                  .catch(() => {})
              }
            >
              Switch to it
            </button>
          </p>
        )}
      </div>

      {settings === null ? (
        <p className="settings-panel__server-empty" role="status">
          Loading servers…
        </p>
      ) : known.length === 0 && bundled === undefined ? (
        <p className="settings-panel__server-empty">No servers known yet.</p>
      ) : (
        <ul className="settings-panel__servers">
          {bundled !== undefined && bundledEntry === undefined ? (
            // The bundled runtime with no persisted entry yet: identity comes
            // from the app's own runtime selection, not from settings.
            <li
              className="settings-panel__server"
              data-kind="local"
              data-bundled="true"
              data-current={bundledCurrent}
            >
              <div className="settings-panel__server-header">
                <span className="settings-panel__server-name">{BUNDLED_RUNTIME_LABEL}</span>
                <span className="settings-panel__server-kind" data-kind="local">
                  Local
                </span>
                <span className="settings-panel__server-status" role="status">
                  {bundledStatus}
                </span>
                <div className="settings-panel__root-actions">{bundledAction}</div>
              </div>
              <code className="settings-panel__server-endpoint">{bundled.runtimeDir}</code>
            </li>
          ) : null}
          {listed.map((entry) => {
            const joined = rowByKey.get(entry.serverKey);
            const current = joined?.current === true;
            const isBundled = bundled !== undefined && entry.serverKey === bundled.serverKey;
            const display = isBundled ? BUNDLED_RUNTIME_LABEL : serverDisplayName(entry);
            const statusText = isBundled
              ? bundledStatus
              : current
                ? 'Connected'
                : (SERVERS_PANE_HEALTH_LABEL[joined?.health ?? 'probing'] ?? 'Checking…');
            const editing = editingKey === entry.serverKey;
            return (
              <li
                key={entry.serverKey}
                className="settings-panel__server"
                data-kind={entry.kind}
                data-bundled={isBundled}
                data-current={current}
              >
                <div className="settings-panel__server-header">
                  {editing ? (
                    <div className="settings-panel__server-inline-edit">
                      <input
                        className="form-field__input settings-panel__server-nickname-input"
                        aria-label={`Nickname for ${display}`}
                        placeholder={entry.name === '' ? 'Unnamed server' : entry.name}
                        maxLength={64}
                        value={nicknameDraft}
                        autoFocus
                        onChange={(event) => setNicknameDraft(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void saveNickname(entry);
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            setEditingKey(null);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="settings-panel__root-btn"
                        onClick={() => void saveNickname(entry)}
                        disabled={savingNickname}
                      >
                        {savingNickname ? '…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        className="settings-panel__root-btn"
                        onClick={() => setEditingKey(null)}
                        disabled={savingNickname}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="settings-panel__server-name">{display}</span>
                      <span className="settings-panel__server-kind" data-kind={entry.kind}>
                        {entry.kind === 'remote' ? 'Remote' : 'Local'}
                      </span>
                      <span className="settings-panel__server-status" role="status">
                        {statusText}
                      </span>
                      <div className="settings-panel__root-actions">
                        {isBundled ? bundledAction : null}
                        <button
                          type="button"
                          className="settings-panel__root-btn"
                          aria-label={`Rename ${display}`}
                          onClick={() => {
                            setEditingKey(entry.serverKey);
                            setNicknameDraft(entry.nickname ?? '');
                          }}
                        >
                          Rename
                        </button>
                        <button
                          type="button"
                          className="settings-panel__root-btn"
                          onClick={() => void toggleDetails(entry)}
                        >
                          Details
                        </button>
                        <button
                          type="button"
                          className="settings-panel__root-btn settings-panel__root-btn--danger"
                          onClick={() => setConfirmingKey(entry.serverKey)}
                          disabled={removingKey === entry.serverKey}
                          aria-label={`Remove ${display}`}
                        >
                          {removingKey === entry.serverKey ? '…' : 'Remove'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
                <code className="settings-panel__server-endpoint">{entry.baseUrl}</code>
                <span className="settings-panel__server-last-seen">
                  Last seen {entry.lastSeenAt.slice(0, 10)}
                </span>
                {detailsKey === entry.serverKey && (
                  <dl className="settings-panel__server-details">
                    <dt>Kind</dt>
                    <dd>{entry.kind === 'remote' ? 'Remote' : 'Local'}</dd>
                    <dt>Base URL</dt>
                    <dd>{entry.baseUrl}</dd>
                    {entry.runtimeDir !== undefined && (
                      <>
                        <dt>Runtime dir</dt>
                        <dd>{entry.runtimeDir}</dd>
                      </>
                    )}
                    <dt>Server name</dt>
                    <dd>{entry.name === '' ? 'Unnamed server' : entry.name}</dd>
                    <dt>Last seen</dt>
                    <dd>{entry.lastSeenAt}</dd>
                    {entry.kind === 'remote' && (
                      <>
                        <dt>Token</dt>
                        <dd>
                          {tokenStatusByKey.get(entry.serverKey) === 'saved'
                            ? 'Saved in the OS keychain.'
                            : tokenStatusByKey.get(entry.serverKey) === 're-paste-required'
                              ? 'Re-paste required — the stored credential cannot be read on this machine.'
                              : tokenStatusByKey.get(entry.serverKey) === 'session-only'
                                ? 'Not saved (session-only).'
                                : 'Checking…'}{' '}
                          {tokenStatusByKey.get(entry.serverKey) !== 'saved' &&
                            tokenStatusByKey.get(entry.serverKey) !== undefined && (
                              <button
                                type="button"
                                className="settings-panel__root-btn"
                                aria-label={`Re-paste the connection string for ${display}`}
                                onClick={() => pasteRef.current?.focus()}
                              >
                                Re-paste the connection string
                              </button>
                            )}
                        </dd>
                      </>
                    )}
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {confirmingEntry !== undefined && (
        <SettingsConfirmationDialog
          ariaLabel="Remove server confirmation"
          onCancel={() => setConfirmingKey(null)}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Remove {serverDisplayName(confirmingEntry)}?</h2>
            <p className="restart-prompt__summary">
              This deletes the saved entry
              {confirmingEntry.kind === 'remote'
                ? ' and the stored credential from the OS keychain'
                : ''}
              . The server itself is not stopped or touched.
              {rowByKey.get(confirmingEntry.serverKey)?.current === true
                ? ' You are connected to this server; removing it disconnects and selects another one.'
                : ''}
            </p>
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                onClick={() => setConfirmingKey(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void confirmRemove(confirmingEntry)}
              >
                Remove
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      )}
    </section>
  );
}

function updateStatusLabel(update: UpdateState): string {
  return update.status.charAt(0).toUpperCase() + update.status.slice(1);
}

function updateTone(update: UpdateState | null): string {
  if (update === null) return 'neutral';
  if (update.status === 'failed') return 'error';
  if (update.status === 'ready' || update.status === 'scheduled') return 'ready';
  if (update.status === 'checking' || update.status === 'downloading') return 'progress';
  return 'neutral';
}

function packageManagerCommandFromGuidance(line: string): { label: string; value: string } | null {
  const match = /^(Install with):\s*(.+)$/.exec(line);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  return { label: `${match[1]}:`, value: match[2] };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
