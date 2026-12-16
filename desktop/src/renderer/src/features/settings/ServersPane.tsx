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
 * the inline add-server form at the top. The list is desktop state, so the
 * pane is scoped to this desktop rather than the connected server.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanonicalError,
  KnownServer,
  ServerListRow,
  ServerListSnapshot,
  ServerTokenStatus,
  Settings,
} from '../../../../shared/ipc';
import { definedNonEmpty } from '../../../../shared/defined';
import { ErrorSurface } from '../../components/ErrorSurface';
import { BUNDLED_RUNTIME_LABEL } from '../../components/ServerSwitcher';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import type { PaneFocusIntent } from '../settingsPanes';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { DESKTOP_TARGET } from './settingsTarget';

export interface ServersPaneProps {
  /** Within-pane focus intent delivered by a settings deep link. */
  focusIntent?: PaneFocusIntent | null;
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
export function ServersPane({ focusIntent = null }: ServersPaneProps) {
  // The known-servers list lives in desktop settings; the pane reads it on
  // mount and keeps the copy every write returns.
  const [settings, onSettingsChange] = useState<Settings | null>(null);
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

  useEffect(() => {
    let alive = true;
    void window.agentico
      .getSettings()
      .then((next) => {
        if (alive) onSettingsChange(next);
      })
      .catch((e: unknown) => {
        if (alive) setError(parseIpcError(e));
      });
    return () => {
      alive = false;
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
    <SettingsPaneFrame
      pane="servers"
      target={DESKTOP_TARGET}
      description="The servers Agentico knows — the ones it runs on this machine and the remote ones you add. A nickname is shown everywhere the server appears."
    >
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
    </SettingsPaneFrame>
  );
}
