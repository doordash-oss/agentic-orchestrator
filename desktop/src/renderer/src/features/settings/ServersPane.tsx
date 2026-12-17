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
 * Settings › Servers: every server this desktop knows, local and remote, with
 * the add-server form at the top. The list is desktop state, so the pane is
 * scoped to this desktop rather than the connected server.
 *
 * Secret invariants: a pasted connection string lives only in the add or
 * renew field. It crosses to main once per submission and the field is
 * cleared on every outcome, on Cancel and when the pane unmounts. It is never
 * written to settings, drafts, logs, labels or announcements.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  CanonicalError,
  ConnectionState,
  KnownServer,
  ServerListRow,
  ServerListSnapshot,
  ServerTokenStatus,
  Settings,
} from '../../../../shared/ipc';
import { definedNonEmpty } from '../../../../shared/defined';
import { buildCanonicalError } from '../../../../shared/errors';
import { ErrorSurface } from '../../components/ErrorSurface';
import { BUNDLED_RUNTIME_LABEL } from '../../components/ServerSwitcher';
import { serverLabels, serverShortId, UNNAMED_SERVER } from '../../components/serverLabels';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import type { PaneFocusIntent } from '../settingsPanes';
import { FreshnessNote } from './FreshnessNote';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { settingsDrafts } from './settingsDrafts';
import { DESKTOP_TARGET, useSettingsConnection, useSettingsTarget } from './settingsTarget';

export interface ServersPaneProps {
  /** Within-pane focus intent delivered by a settings deep link. */
  focusIntent?: PaneFocusIntent | null;
}

/** The longest connection string main accepts; longer pastes are refused here first. */
export const MAX_CONNECTION_STRING_LENGTH = 2048;

const HEALTH_LABEL: Record<ServerListRow['health'], string> = {
  healthy: 'Available',
  unreachable: 'Unreachable',
  probing: 'Checking…',
};

const TOKEN_STATUS_TEXT: Record<Exclude<ServerTokenStatus, 'local'>, string> = {
  saved: 'Saved in the OS keychain.',
  're-paste-required': 'Saved, but it can’t be read on this machine. Renew it to connect again.',
  'session-only': 'No saved credential. Renew it to connect again.',
};

/** What a row's primary action does right now; a change cancels a pending press. */
type RowAction = 'connected' | 'switch' | 'start' | 'none';

type AddFeedback =
  | { kind: 'error'; error: CanonicalError }
  | { kind: 'added' }
  | { kind: 'duplicate-local'; serverKey: string }
  | null;

type RenewFeedback =
  | { kind: 'error'; serverKey: string; error: CanonicalError }
  | { kind: 'renewed'; serverKey: string }
  | null;

/** The connection as it concerns one row: ready, still coming up, or lost. */
function connectionPhase(connection: ConnectionState): 'ready' | 'connecting' | 'lost' {
  if (connection.status === 'ready') return 'ready';
  if (
    connection.status === 'error' ||
    connection.status === 'crashed' ||
    connection.status === 'launch-failed' ||
    connection.status === 'incompatible' ||
    connection.status === 'resources-missing'
  ) {
    return 'lost';
  }
  return 'connecting';
}

/** Refused before sending: the same catalog error main raises for a long string. */
function tooLongError(): CanonicalError {
  return buildCanonicalError('E_CONNECTION_STRING_TOO_LONG', {
    params: { limit: MAX_CONNECTION_STRING_LENGTH },
  });
}

/**
 * The Servers pane. The permanent "This machine" row offers Connected,
 * Switch or Start; every other row offers Switch when it is reachable,
 * nickname editing, details, credential renewal (remote) and removal.
 */
export function ServersPane({ focusIntent = null }: ServersPaneProps) {
  const connection = useSettingsConnection();
  const serverTarget = useSettingsTarget();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsError, setSettingsError] = useState<CanonicalError | null>(null);
  const [snapshot, setSnapshot] = useState<ServerListSnapshot | null>(null);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [actionError, setActionError] = useState<CanonicalError | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [startingLocal, setStartingLocal] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [savingNickname, setSavingNickname] = useState(false);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [confirmDrafts, setConfirmDrafts] = useState<string[]>([]);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [detailsKey, setDetailsKey] = useState<string | null>(null);
  const [tokenStatusByKey, setTokenStatusByKey] = useState<ReadonlyMap<string, ServerTokenStatus>>(
    () => new Map(),
  );
  const [paste, setPaste] = useState('');
  const [adding, setAdding] = useState(false);
  const [addFeedback, setAddFeedback] = useState<AddFeedback>(null);
  const [renewKey, setRenewKey] = useState<string | null>(null);
  const [renewPaste, setRenewPaste] = useState('');
  const [renewing, setRenewing] = useState(false);
  const [renewFeedback, setRenewFeedback] = useState<RenewFeedback>(null);
  const pasteRef = useRef<HTMLTextAreaElement | null>(null);
  const renewRef = useRef<HTMLTextAreaElement | null>(null);
  const addHelpId = useId();
  const confirmSummaryId = useId();

  // Health probing is bounded by the pane's mounted lifetime, exactly as the
  // footer popover bounds it by its open lifetime; pushes keep both in step.
  const probeAlive = useRef(true);
  const probe = useCallback(() => {
    setSnapshotFailed(false);
    void window.agentico
      .probeServers({ open: true })
      .then((next) => {
        if (probeAlive.current) setSnapshot(next);
      })
      .catch(() => {
        if (probeAlive.current) setSnapshotFailed(true);
      });
  }, []);
  useEffect(() => {
    probeAlive.current = true;
    probe();
    const unsubscribe = window.agentico.onServersChanged((next) => {
      setSnapshot(next);
      setSnapshotFailed(false);
    });
    return () => {
      probeAlive.current = false;
      unsubscribe();
      void window.agentico.probeServers({ open: false }).catch(() => {});
    };
  }, [probe]);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const readSettings = useCallback(async (): Promise<Settings | null> => {
    try {
      const next = await window.agentico.getSettings();
      if (!mounted.current) return null;
      setSettings(next);
      setSettingsError(null);
      return next;
    } catch (e: unknown) {
      if (mounted.current) setSettingsError(parseIpcError(e));
      return null;
    }
  }, []);
  useEffect(() => {
    void readSettings();
  }, [readSettings]);

  // The add-server link intent reveals and focuses the paste field once per
  // request: each request is a new intent object, and the window clears it
  // on any other navigation, so returning to the pane never repeats it.
  useEffect(() => {
    if (focusIntent?.intent !== 'add-server') return;
    const field = pasteRef.current;
    field?.scrollIntoView?.({ block: 'nearest' });
    field?.focus({ preventScroll: true });
  }, [focusIntent]);

  // Leaving the pane drops any pasted secret with the fields; the DOM values
  // are cleared too so nothing lingers in a detached node.
  useEffect(() => {
    const add = pasteRef;
    const renew = renewRef;
    return () => {
      if (add.current !== null) add.current.value = '';
      if (renew.current !== null) renew.current.value = '';
    };
  }, []);

  const rows: readonly ServerListRow[] = useMemo(() => snapshot?.rows ?? [], [snapshot]);
  const rowByKey = useMemo(() => new Map(rows.map((row) => [row.serverKey, row])), [rows]);
  const known = useMemo(() => settings?.servers.known ?? [], [settings]);
  // The bundled runtime is a permanent row. A persisted local entry for the
  // app's own runtime folds into it, listed first.
  const bundled = snapshot?.bundled;
  const bundledEntry =
    bundled === undefined
      ? undefined
      : known.find((entry) => entry.kind === 'local' && entry.serverKey === bundled.serverKey);
  const listed =
    bundledEntry === undefined
      ? known
      : [bundledEntry, ...known.filter((entry) => entry.serverKey !== bundledEntry.serverKey)];
  const labels = useMemo(
    () =>
      serverLabels(
        known.map((entry) => ({
          serverKey: entry.serverKey,
          kind: entry.kind,
          name: entry.name === '' ? null : entry.name,
          ...(entry.nickname === undefined ? {} : { nickname: entry.nickname }),
          ...(entry.runtimeDir === undefined ? {} : { runtimeDir: entry.runtimeDir }),
        })),
      ),
    [known],
  );
  const bundledKey = bundled?.serverKey ?? null;
  const displayOf = useCallback(
    (entry: KnownServer): string =>
      entry.serverKey === bundledKey
        ? BUNDLED_RUNTIME_LABEL
        : (labels.get(entry.serverKey)?.display ?? UNNAMED_SERVER),
    [bundledKey, labels],
  );

  const phase = connectionPhase(connection);
  const activeKey = serverTarget.serverKey;
  /**
   * A row's connection words. The list's `current` flag comes from main; the
   * live connection overrides it while the same server is reconnecting or
   * lost, so a stale "Connected" never outlives the connection.
   */
  const connectionText = (serverKey: string, row: ServerListRow | undefined): string | null => {
    if (activeKey === serverKey && phase !== 'ready') {
      return phase === 'connecting' ? 'Reconnecting…' : 'Connection lost';
    }
    if (row?.current === true) return 'Connected';
    return activeKey === serverKey && row === undefined ? 'Connected' : null;
  };

  const actionFor = (entry: KnownServer | null, serverKey: string): RowAction => {
    const row = rowByKey.get(serverKey);
    if (connectionText(serverKey, row) === 'Connected') return 'connected';
    if (bundled !== undefined && serverKey === bundled.serverKey) {
      return bundled.running ? 'switch' : 'start';
    }
    if (entry === null || row === undefined) return 'none';
    return row.health === 'healthy' ? 'switch' : 'none';
  };

  // A press arms the action it began on; activation refuses a changed action
  // (the Phase 18 switcher rule), so a row that turned from Switch into
  // Start under the pointer never starts anything.
  const armed = useRef<{ key: string; action: RowAction } | null>(null);
  const actionsRef = useRef(new Map<string, RowAction>());
  const arm = (key: string): void => {
    const action = actionsRef.current.get(key);
    armed.current = action === undefined ? null : { key, action };
  };
  const activate = useCallback((key: string, name: string) => {
    const began = armed.current;
    armed.current = null;
    const action = actionsRef.current.get(key) ?? 'none';
    if (began !== null && began.key === key && began.action !== action) {
      setAnnouncement(`${name} changed before your choice took effect. Choose again.`);
      return;
    }
    setActionError(null);
    if (action === 'start') {
      setStartingLocal(true);
      void window.agentico
        .startLocalRuntime()
        .catch(() => {
          // The connection view owns the failure surface and its recovery.
        })
        .finally(() => {
          if (mounted.current) setStartingLocal(false);
        });
      return;
    }
    if (action === 'switch') {
      void window.agentico.switchConnectionServer({ serverKey: key }).catch(() => {
        // The connection view owns a failed switch's Retry and Back.
      });
    }
  }, []);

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
        setSettings(await window.agentico.updateSettings({ servers: { upsertKnown: next } }));
        setEditingKey(null);
        setActionError(null);
      } catch (e: unknown) {
        setActionError(parseIpcError(e));
      } finally {
        setSavingNickname(false);
      }
    },
    [nicknameDraft],
  );

  const loadTokenStatus = useCallback(async (serverKey: string) => {
    try {
      const result = await window.agentico.getServerTokenStatus({ serverKey });
      if (mounted.current) {
        setTokenStatusByKey((current) => new Map(current).set(serverKey, result.status));
      }
    } catch {
      // The details list keeps "Checking…" beside the renew action.
    }
  }, []);

  const toggleDetails = (entry: KnownServer): void => {
    const opening = detailsKey !== entry.serverKey;
    setDetailsKey(opening ? entry.serverKey : null);
    if (opening && entry.kind === 'remote' && !tokenStatusByKey.has(entry.serverKey)) {
      void loadTokenStatus(entry.serverKey);
    }
  };

  // --- Add ------------------------------------------------------------------

  const submitAdd = useCallback(async () => {
    const connectionString = paste;
    if (connectionString.trim() === '') return;
    // Cleared before anything else: no outcome leaves the secret in the field.
    setPaste('');
    setAddFeedback(null);
    if (connectionString.length > MAX_CONNECTION_STRING_LENGTH) {
      setAddFeedback({ kind: 'error', error: tooLongError() });
      return;
    }
    setAdding(true);
    try {
      const result = await window.agentico.addRemoteServer({ connectionString });
      if (result.status === 'added') {
        // Added and verified: switch exactly as the footer switcher does.
        void window.agentico.switchConnectionServer({ serverKey: result.serverKey }).catch(() => {
          // The connection view owns the switch's failure surface.
        });
        if (mounted.current) setAddFeedback({ kind: 'added' });
      } else if (mounted.current) {
        setAddFeedback({ kind: 'duplicate-local', serverKey: result.serverKey });
      }
      await readSettings();
    } catch (e: unknown) {
      if (mounted.current) setAddFeedback({ kind: 'error', error: parseIpcError(e) });
    } finally {
      if (mounted.current) setAdding(false);
    }
  }, [paste, readSettings]);

  // --- Renew ----------------------------------------------------------------

  const openRenew = (entry: KnownServer): void => {
    setRenewPaste('');
    setRenewFeedback(null);
    setRenewKey(entry.serverKey);
  };
  const closeRenew = (): void => {
    setRenewPaste('');
    setRenewKey(null);
  };
  useEffect(() => {
    if (renewKey !== null) renewRef.current?.focus();
  }, [renewKey]);

  const submitRenew = useCallback(
    async (entry: KnownServer) => {
      const connectionString = renewPaste;
      if (connectionString.trim() === '') return;
      setRenewPaste('');
      setRenewFeedback(null);
      if (connectionString.length > MAX_CONNECTION_STRING_LENGTH) {
        setRenewFeedback({ kind: 'error', serverKey: entry.serverKey, error: tooLongError() });
        return;
      }
      setRenewing(true);
      try {
        await window.agentico.renewRemoteServer({ serverKey: entry.serverKey, connectionString });
        if (!mounted.current) return;
        setRenewKey(null);
        setRenewFeedback({ kind: 'renewed', serverKey: entry.serverKey });
        setTokenStatusByKey((current) => {
          const next = new Map(current);
          next.delete(entry.serverKey);
          return next;
        });
        await Promise.all([readSettings(), loadTokenStatus(entry.serverKey)]);
      } catch (e: unknown) {
        if (mounted.current) {
          setRenewFeedback({ kind: 'error', serverKey: entry.serverKey, error: parseIpcError(e) });
        }
      } finally {
        if (mounted.current) setRenewing(false);
      }
    },
    [loadTokenStatus, readSettings, renewPaste],
  );

  // --- Remove ---------------------------------------------------------------

  const draftLabels = (serverKey: string): string[] =>
    settingsDrafts.list(serverKey).map((entry) => entry.label ?? 'Workspace defaults');
  const openRemove = (entry: KnownServer): void => {
    setConfirmDrafts(draftLabels(entry.serverKey));
    setConfirmingKey(entry.serverKey);
  };

  const confirmRemove = useCallback(
    async (entry: KnownServer, acknowledged: readonly string[]) => {
      const drafts = settingsDrafts.list(entry.serverKey);
      if (drafts.length > acknowledged.length) {
        // Unsaved edits appeared under the open confirmation: ask again.
        setConfirmDrafts(drafts.map((draft) => draft.label ?? 'Workspace defaults'));
        return;
      }
      setConfirmingKey(null);
      setRemovingKey(entry.serverKey);
      try {
        // Main deletes the credential (remote), drops the entry and, when it
        // was the active server, reconnects through startup selection. It
        // never stops a server process.
        await window.agentico.removeServer({ serverKey: entry.serverKey });
        const next = await readSettings();
        const gone =
          next !== null && !next.servers.known.some((item) => item.serverKey === entry.serverKey);
        if (gone) {
          // Unsaved edits for the server are retired only once removal is verified.
          for (const draft of settingsDrafts.list(entry.serverKey)) {
            settingsDrafts.discard(draft.key);
          }
          if (mounted.current) setAnnouncement(`Removed ${displayOf(entry)}.`);
        } else if (mounted.current) {
          setAnnouncement(
            `${displayOf(entry)} is still listed and its unsaved edits were kept. Check the list and try again.`,
          );
        }
      } catch (e: unknown) {
        if (mounted.current) setActionError(parseIpcError(e));
      } finally {
        if (mounted.current) setRemovingKey(null);
      }
    },
    [displayOf, readSettings],
  );

  // --- Row parts --------------------------------------------------------------

  const nextActions = new Map<string, RowAction>();

  const primaryAction = (serverKey: string, entry: KnownServer | null, name: string) => {
    const action = actionFor(entry, serverKey);
    nextActions.set(serverKey, action);
    if (action === 'connected' || action === 'none') return null;
    const label = action === 'start' ? (startingLocal ? 'Starting…' : 'Start') : 'Switch';
    return (
      <button
        type="button"
        className="settings-panel__root-btn"
        data-action={action}
        aria-label={`${action === 'start' ? 'Start' : 'Switch to'} ${name}`}
        disabled={action === 'start' && startingLocal}
        onPointerDown={() => arm(serverKey)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') arm(serverKey);
        }}
        onClick={() => activate(serverKey, name)}
      >
        {label}
      </button>
    );
  };

  const statusText = (serverKey: string, row: ServerListRow | undefined): string => {
    const words = connectionText(serverKey, row);
    if (words !== null) return words;
    if (bundled !== undefined && serverKey === bundled.serverKey) {
      return bundled.running ? 'Running' : 'Not running';
    }
    return HEALTH_LABEL[row?.health ?? 'probing'];
  };

  const updateMarker = (row: ServerListRow | undefined) =>
    row?.serverUpdate?.available === true ? (
      <span
        className="settings-panel__server-update"
        title={`Version ${row.serverUpdate.latest} is available for this server.`}
      >
        Update available
      </span>
    ) : null;

  const renewForm = (entry: KnownServer, display: string) => {
    const fieldId = `servers-renew-${entry.serverKey}`;
    return (
      <div
        className="settings-panel__server-renew"
        role="group"
        aria-label={`Renew credential for ${display}`}
      >
        <label className="form-field__label" htmlFor={fieldId}>
          Connection string for {display}
        </label>
        <textarea
          id={fieldId}
          ref={renewRef}
          className="form-field__input form-field__input--multiline"
          placeholder="agentico://<token>@<host>:<port>"
          rows={2}
          spellCheck={false}
          autoComplete="off"
          value={renewPaste}
          disabled={renewing}
          onChange={(event) => setRenewPaste(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeRenew();
            }
          }}
        />
        <p className="settings-panel__section-desc">
          Paste a fresh connection string printed by {display} at {entry.baseUrl}. A string for
          another address is refused and the saved credential stays as it is. Renewing keeps the
          nickname and does not change which server you are connected to.
        </p>
        <div className="settings-panel__button-row">
          <button
            type="button"
            className="setup-wizard__action setup-wizard__action--primary"
            onClick={() => void submitRenew(entry)}
            disabled={renewing || renewPaste.trim() === ''}
          >
            {renewing ? 'Checking…' : 'Renew credential'}
          </button>
          <button
            type="button"
            className="setup-wizard__action"
            onClick={closeRenew}
            disabled={renewing}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  };

  const renewOutcome = (entry: KnownServer, display: string, current: boolean) => {
    if (renewFeedback === null || renewFeedback.serverKey !== entry.serverKey) return null;
    if (renewFeedback.kind === 'error') {
      return <ErrorSurface error={renewFeedback.error} variant="compact" />;
    }
    return (
      <p className="settings-panel__copy-notice" role="status">
        Renewed the saved credential for {display}.{' '}
        {current ? (
          'The current connection keeps running; Agentico uses the new credential the next time it connects.'
        ) : (
          <>
            You are still on {serverTarget.displayName}.{' '}
            <button
              type="button"
              className="settings-panel__root-btn"
              onClick={() =>
                void window.agentico
                  .switchConnectionServer({ serverKey: entry.serverKey })
                  .catch(() => {
                    // The connection view owns a failed switch's recovery.
                  })
              }
            >
              Switch to {display}
            </button>
          </>
        )}
      </p>
    );
  };

  const details = (entry: KnownServer, display: string, row: ServerListRow | undefined) => {
    const token = tokenStatusByKey.get(entry.serverKey);
    const active = connectionText(entry.serverKey, row);
    const ownership =
      activeKey === entry.serverKey && phase === 'ready' ? connection.ownership : null;
    return (
      <dl className="settings-panel__server-details">
        <dt>Kind</dt>
        <dd>{entry.kind === 'remote' ? 'Remote' : 'Local'}</dd>
        <dt>Address</dt>
        <dd>{entry.baseUrl}</dd>
        {entry.runtimeDir !== undefined && (
          <>
            <dt>Runtime folder</dt>
            <dd>{entry.runtimeDir}</dd>
          </>
        )}
        <dt>Server name</dt>
        <dd>{entry.name === '' ? UNNAMED_SERVER : entry.name}</dd>
        {entry.kind === 'remote' && (
          <>
            <dt>Short ID</dt>
            <dd>{serverShortId(entry.serverKey)}</dd>
          </>
        )}
        <dt>Last seen</dt>
        <dd>{entry.lastSeenAt}</dd>
        <dt>Active connection</dt>
        <dd>
          {active ?? 'Not connected'}
          {ownership === 'external'
            ? ' · Started outside Agentico; removing or switching never stops it.'
            : ownership === 'app-owned'
              ? ' · Started by Agentico.'
              : ''}
        </dd>
        {entry.kind === 'remote' && (
          <>
            <dt>Saved credential</dt>
            <dd>
              {token === undefined || token === 'local' ? 'Checking…' : TOKEN_STATUS_TEXT[token]}
            </dd>
          </>
        )}
      </dl>
    );
  };

  const serverRow = (entry: KnownServer) => {
    const row = rowByKey.get(entry.serverKey);
    const isBundled = entry.serverKey === bundledKey;
    const display = displayOf(entry);
    const current = connectionText(entry.serverKey, row) === 'Connected';
    if (editingKey === entry.serverKey) {
      return (
        <li
          key={entry.serverKey}
          className="settings-panel__server"
          data-kind={entry.kind}
          data-bundled={isBundled}
          data-current={current}
        >
          <div className="settings-panel__server-header">
            <div className="settings-panel__server-inline-edit">
              <input
                className="form-field__input settings-panel__server-nickname-input"
                aria-label={`Nickname for ${display}`}
                placeholder={entry.name === '' ? UNNAMED_SERVER : entry.name}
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
          </div>
          <code className="settings-panel__server-endpoint">{entry.baseUrl}</code>
        </li>
      );
    }
    return (
      <li
        key={entry.serverKey}
        className="settings-panel__server"
        data-kind={entry.kind}
        data-bundled={isBundled}
        data-current={current}
      >
        <div className="settings-panel__server-header">
          <span className="settings-panel__server-name">{display}</span>
          <span className="settings-panel__server-kind" data-kind={entry.kind}>
            {entry.kind === 'remote' ? 'Remote' : 'Local'}
          </span>
          {updateMarker(row)}
          <span className="settings-panel__server-status" role="status">
            {statusText(entry.serverKey, row)}
          </span>
          <div className="settings-panel__root-actions">
            {primaryAction(entry.serverKey, entry, display)}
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
              aria-expanded={detailsKey === entry.serverKey}
              onClick={() => toggleDetails(entry)}
            >
              Details
            </button>
            {entry.kind === 'remote' ? (
              <button
                type="button"
                className="settings-panel__root-btn"
                aria-label={`Renew credential for ${display}`}
                aria-expanded={renewKey === entry.serverKey}
                onClick={() => (renewKey === entry.serverKey ? closeRenew() : openRenew(entry))}
              >
                Renew credential…
              </button>
            ) : null}
            <button
              type="button"
              className="settings-panel__root-btn settings-panel__root-btn--danger"
              onClick={() => openRemove(entry)}
              disabled={removingKey === entry.serverKey}
              aria-label={`Remove ${display}`}
            >
              {removingKey === entry.serverKey ? '…' : 'Remove'}
            </button>
          </div>
        </div>
        <code className="settings-panel__server-endpoint">{entry.baseUrl}</code>
        <span className="settings-panel__server-last-seen">
          Last seen {entry.lastSeenAt.slice(0, 10)}
        </span>
        {renewKey === entry.serverKey ? renewForm(entry, display) : null}
        {renewOutcome(entry, display, current)}
        {detailsKey === entry.serverKey ? details(entry, display, row) : null}
      </li>
    );
  };

  let list: ReactNode;
  if (settings === null) {
    list =
      settingsError === null ? (
        <p className="settings-panel__server-empty" role="status">
          Loading servers…
        </p>
      ) : null;
  } else if (known.length === 0 && bundled === undefined && snapshot !== null) {
    list = <p className="settings-panel__server-empty">No servers known yet.</p>;
  } else {
    list = (
      <ul className="settings-panel__servers" aria-label="Known servers">
        {bundled !== undefined && bundledEntry === undefined ? (
          // The bundled runtime with no persisted entry yet: identity comes
          // from the app's own runtime selection, not from settings.
          <li
            className="settings-panel__server"
            data-kind="local"
            data-bundled="true"
            data-current={actionFor(null, bundled.serverKey) === 'connected'}
          >
            <div className="settings-panel__server-header">
              <span className="settings-panel__server-name">{BUNDLED_RUNTIME_LABEL}</span>
              <span className="settings-panel__server-kind" data-kind="local">
                Local
              </span>
              {updateMarker(rowByKey.get(bundled.serverKey))}
              <span className="settings-panel__server-status" role="status">
                {statusText(bundled.serverKey, rowByKey.get(bundled.serverKey))}
              </span>
              <div className="settings-panel__root-actions">
                {primaryAction(bundled.serverKey, null, BUNDLED_RUNTIME_LABEL)}
              </div>
            </div>
            <code className="settings-panel__server-endpoint">{bundled.runtimeDir}</code>
          </li>
        ) : null}
        {listed.map(serverRow)}
      </ul>
    );
  }
  // What each row's action is as rendered: the reference a pending press is
  // compared against at activation.
  actionsRef.current = nextActions;

  const confirmingEntry =
    confirmingKey === null ? undefined : known.find((entry) => entry.serverKey === confirmingKey);
  const confirmingDisplay = confirmingEntry === undefined ? '' : displayOf(confirmingEntry);
  const confirmingActive =
    confirmingEntry !== undefined &&
    connectionText(confirmingEntry.serverKey, rowByKey.get(confirmingEntry.serverKey)) !== null;
  const listFreshness = snapshot !== null ? 'ready' : snapshotFailed ? 'failed' : 'loading';

  return (
    <SettingsPaneFrame
      pane="servers"
      target={DESKTOP_TARGET}
      description="The servers Agentico knows — the one it runs on this machine and the remote ones you add. A nickname is shown everywhere the server appears."
    >
      {settingsError !== null ? (
        <div className="settings-panel__server-error">
          <ErrorSurface error={settingsError} variant="compact" />
          <button
            type="button"
            className="settings-panel__root-btn"
            onClick={() => void readSettings()}
          >
            Retry
          </button>
        </div>
      ) : null}
      {actionError !== null ? <ErrorSurface error={actionError} variant="compact" /> : null}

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
          aria-describedby={addHelpId}
          value={paste}
          disabled={adding}
          onChange={(event) => setPaste(event.currentTarget.value)}
        />
        <p id={addHelpId} className="settings-panel__section-desc">
          Paste the connection string a remote server printed. Agentico checks that the server is
          compatible and accepts the token, saves the token in the OS keychain — never in settings —
          and then switches to it. If a check fails or the keychain is unavailable, nothing is saved
          and you stay where you are. To replace the credential of a server already listed, use
          Renew credential on its row.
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
          {paste !== '' && !adding ? (
            <button
              type="button"
              className="setup-wizard__action"
              onClick={() => {
                setPaste('');
                setAddFeedback(null);
              }}
            >
              Cancel
            </button>
          ) : null}
        </div>
        {addFeedback?.kind === 'error' ? (
          // The canonical rejection; the pasted string was already cleared.
          <ErrorSurface error={addFeedback.error} variant="compact" />
        ) : null}
        {addFeedback?.kind === 'added' && (
          <p className="settings-panel__copy-notice" role="status">
            Server added; switching to it now.
          </p>
        )}
        {addFeedback?.kind === 'duplicate-local' && (
          <p className="settings-panel__copy-notice" role="status">
            That address is one of your local servers, already in the list below. Nothing was saved.{' '}
            <button
              type="button"
              className="settings-panel__root-btn"
              onClick={() =>
                void window.agentico
                  .switchConnectionServer({ serverKey: addFeedback.serverKey })
                  .catch(() => {
                    // The connection view owns a failed switch's recovery.
                  })
              }
            >
              Switch to it
            </button>
          </p>
        )}
      </div>

      {listFreshness !== 'ready' && settings !== null ? (
        <FreshnessNote
          freshness={listFreshness}
          owner="this desktop"
          subject="server status"
          onRecover={probe}
        />
      ) : null}
      {list}
      <p className="settings-panel__server-announcement sr-only" role="status">
        {announcement}
      </p>

      {confirmingEntry !== undefined && (
        <SettingsConfirmationDialog
          ariaLabel="Remove server confirmation"
          ariaDescribedBy={confirmSummaryId}
          onCancel={() => setConfirmingKey(null)}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Remove {confirmingDisplay}?</h2>
            <div id={confirmSummaryId} className="restart-prompt__summary">
              <p className="settings-panel__remove-target">
                {confirmingEntry.kind === 'remote' ? 'Remote' : 'Local'} ·{' '}
                <code>{confirmingEntry.runtimeDir ?? confirmingEntry.baseUrl}</code>
                {confirmingEntry.kind === 'remote'
                  ? ` · ${serverShortId(confirmingEntry.serverKey)}`
                  : ''}
              </p>
              <ul className="settings-panel__remove-effects">
                {confirmingEntry.kind === 'remote' ? (
                  <li>
                    Deletes the stored credential from the OS keychain. To use this server again you
                    need a new connection string.
                  </li>
                ) : (
                  <li>Forgets this entry. Its runtime folder and data stay on disk.</li>
                )}
                {confirmingActive ? (
                  <li>
                    You are connected to this server; removing it disconnects and Agentico chooses a
                    server again, as it does at startup.
                  </li>
                ) : null}
                <li>The server itself is not stopped or touched.</li>
                {confirmDrafts.length > 0 ? (
                  <li>
                    Unsaved edits for this server will be discarded: {confirmDrafts.join(', ')}.
                  </li>
                ) : null}
              </ul>
            </div>
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                data-autofocus
                onClick={() => setConfirmingKey(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void confirmRemove(confirmingEntry, confirmDrafts)}
              >
                {confirmDrafts.length > 0 ? 'Remove and discard' : 'Remove'}
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      )}
    </SettingsPaneFrame>
  );
}
