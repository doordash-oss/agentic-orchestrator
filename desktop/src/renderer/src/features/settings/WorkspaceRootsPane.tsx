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
 * Settings › Workspace roots: the connected server's ordered roots, the
 * reviewed add flow on a local server, initialization of an empty saved
 * root, and the clone, create and repository sections that share the
 * server's readiness snapshot.
 *
 * Root mutation follows the target's locality, not the connection's
 * readiness: a remote server's roots stay administrator-managed even while
 * it is disconnected, so local folder controls never appear in its place.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, ReadinessSnapshot } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { FieldError } from '../../components/FieldError';
import { ConsentDialog } from '../../components/wizard/ConsentDialog';
import { retryAction } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { CloneRepositorySection } from '../CloneRepositorySection';
import { CreateRepositorySection } from '../CreateRepositorySection';
import { FolderReview, useReviewedFolderSave } from '../FolderReview';
import {
  initializeLocalFolder,
  recheckTemporaryParent,
  removeTemporaryParent,
  type CleanupStatus,
  type InitializationOutcome,
} from '../folderInitialization';
import {
  classifyFolderDiscovery,
  computerLabel,
  planInitialization,
  readyServerKey,
} from '../folderPreparation';
import { WorkspaceRepositoriesSection } from '../WorkspaceRepositoriesSection';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { useSettingsConnection, useSettingsTarget } from './settingsTarget';

export function WorkspaceRootsPane() {
  const connection = useSettingsConnection();
  const target = useSettingsTarget();
  const [readiness, setReadiness] = useState<ReadinessSnapshot | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const catalogRequest = useRef(0);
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

  // Locality picks the root-entry affordance: the native directory picker on
  // a local server, administrator-managed roots on a remote one. It follows
  // the target, which keeps a lost remote's locality.
  const remoteServer = target.kind === 'remote';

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

  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (
          event.type === 'invalidated' &&
          (event.kind === 'resync' || event.kind.startsWith('config'))
        ) {
          refresh();
        }
      }),
    [refresh],
  );

  const workspaceRoots = readiness?.workspaceRoots ?? [];
  const repos = readiness?.repositories ?? [];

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
    (initTarget: string) => {
      if (initStartedRef.current) return;
      initStartedRef.current = true;
      const startKey = serverKeyRef.current;
      setInitPending(true);
      void initializeLocalFolder(initTarget).then((outcome) => {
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

  return (
    <SettingsPaneFrame
      pane="workspace-roots"
      target={target}
      description="Repositories are discovered from these directories. Adding a root refreshes discovery without affecting existing features."
    >
      {error !== null ? (
        // The pane-level failure is the canonical error; Retry re-runs the
        // readiness/repository load.
        <ErrorSurface error={error} variant="compact" localAction={retryAction(refresh)} />
      ) : null}
      {error !== null && readiness !== null ? (
        <p className="settings-panel__section-desc" role="status">
          Showing the last list Agentico read; it may be out of date until Retry succeeds.
        </p>
      ) : null}
      <div className="settings-panel__section">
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
                  disabled={addingRoot || rootSave.state.phase === 'saving'}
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
                      <code>{emptyRoot}</code> is saved as a workspace root, but discovery found no
                      Git repository at or below it. Initialize the folder as a new repository,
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
      </div>

      {readiness !== null && (
        <CloneRepositorySection
          readiness={readiness}
          connection={connection}
          onReadinessChanged={setReadiness}
        />
      )}
      {readiness !== null && (
        <CreateRepositorySection
          readiness={readiness}
          connection={connection}
          onReadinessChanged={setReadiness}
        />
      )}
      {readiness !== null && (
        <WorkspaceRepositoriesSection
          readiness={readiness}
          connection={connection}
          onReadinessChanged={setReadiness}
        />
      )}
    </SettingsPaneFrame>
  );
}
