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
 * Settings › Diagnostics: the bounded, redacted records this desktop keeps,
 * told apart from the entries read live from the running server's output.
 *
 * Main redacts every record before it leaves the process; this pane adds no
 * text of its own from errors, so neither a failed reveal nor a failed clear
 * can echo a path or a secret.
 */
import { useCallback, useId, useRef, useState } from 'react';
import type { DiagnosticEntry, DiagnosticsSnapshot } from '../../../../shared/ipc';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import { FreshnessNote } from './FreshnessNote';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { useSettingsRead } from './settingsFreshness';
import { DESKTOP_TARGET } from './settingsTarget';

const RECENT_LIMIT = 8;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Older snapshots carry no origin: live entries are the `server-` ids. */
function isLive(entry: DiagnosticEntry): boolean {
  return entry.origin === undefined ? entry.id.startsWith('server-') : entry.origin === 'live';
}

interface Totals {
  local: number;
  live: number;
  crashes: number;
  bytes: number;
}

function totalsOf(snapshot: DiagnosticsSnapshot): Totals {
  const { retention, entries } = snapshot;
  return {
    local: retention.localEntryCount ?? entries.filter((entry) => !isLive(entry)).length,
    live: retention.liveEntryCount ?? entries.filter(isLive).length,
    crashes: retention.crashCount,
    bytes: retention.currentBytes,
  };
}

type Outcome =
  | { kind: 'revealed' }
  | { kind: 'reveal-failed'; reason: 'open-failed' | 'unavailable' }
  | { kind: 'cleared'; local: number; crashes: number; live: number }
  | { kind: 'clear-failed' };

function outcomeText(outcome: Outcome): string {
  switch (outcome.kind) {
    case 'revealed':
      return 'Opened the diagnostics folder.';
    case 'reveal-failed':
      return outcome.reason === 'unavailable'
        ? 'Couldn’t open the diagnostics folder. It could not be prepared in Agentico’s data folder — check free space and permissions, then try again.'
        : 'Couldn’t open the diagnostics folder. Check that a file manager is available to open folders, then try again.';
    case 'cleared': {
      const removed = `Cleared ${count(outcome.local, 'local record', 'local records')} and ${count(outcome.crashes, 'crash report', 'crash reports')}.`;
      return outcome.live === 0
        ? removed
        : `${removed} ${count(outcome.live, 'live server entry remains', 'live server entries remain')} — they come from the running server’s current output and are not stored here.`;
    }
    case 'clear-failed':
      return 'Couldn’t clear diagnostics. Some local records may remain; the totals show what is still kept. Try again in a moment.';
  }
}

export function DiagnosticsPane() {
  const read = useSettingsRead<DiagnosticsSnapshot>(
    'diagnostics',
    () => window.agentico.getDiagnostics(),
    {
      target: DESKTOP_TARGET,
      isEmpty: (value) => value.entries.length === 0 && value.crashes.length === 0,
    },
  );
  const { refresh, replace } = read;
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [clearing, setClearing] = useState(false);
  const [showClearPrompt, setShowClearPrompt] = useState(false);
  // Guards the dispatch itself, not just the button: a double click lands two
  // events before React re-renders the disabled state.
  const clearInFlight = useRef(false);
  const revealInFlight = useRef(false);
  const localHeadingId = useId();
  const liveHeadingId = useId();
  const clearSummaryId = useId();

  const snapshot = read.lastRead?.value ?? null;
  const totals = snapshot === null ? null : totalsOf(snapshot);

  const handleReveal = useCallback(async () => {
    if (revealInFlight.current) return;
    revealInFlight.current = true;
    try {
      const result = await window.agentico.revealDiagnostics();
      setOutcome(
        result.ok
          ? { kind: 'revealed' }
          : { kind: 'reveal-failed', reason: result.failure ?? 'open-failed' },
      );
    } catch {
      setOutcome({ kind: 'reveal-failed', reason: 'open-failed' });
    } finally {
      revealInFlight.current = false;
    }
  }, []);

  const openClearPrompt = useCallback(() => {
    if (clearInFlight.current) return;
    setShowClearPrompt(true);
  }, []);

  const handleClear = useCallback(async () => {
    if (clearInFlight.current) return;
    clearInFlight.current = true;
    const before = totals;
    setShowClearPrompt(false);
    setClearing(true);
    setOutcome(null);
    try {
      const next = await window.agentico.clearDiagnostics();
      replace(next);
      const after = totalsOf(next);
      setOutcome({
        kind: 'cleared',
        local: Math.max((before?.local ?? 0) - after.local, 0),
        crashes: Math.max((before?.crashes ?? 0) - after.crashes, 0),
        live: after.live,
      });
    } catch {
      setOutcome({ kind: 'clear-failed' });
      // Show what actually survived rather than what was there before.
      refresh();
    } finally {
      clearInFlight.current = false;
      setClearing(false);
    }
  }, [refresh, replace, totals]);

  const entries = snapshot?.entries ?? [];
  const showNote =
    read.freshness === 'loading' || read.freshness === 'failed' || read.freshness === 'stale';

  return (
    <SettingsPaneFrame
      pane="diagnostics"
      target={DESKTOP_TARGET}
      state={read.freshness}
      description="Redacted records this desktop keeps for troubleshooting, shown apart from what the running server reports live. Nothing here leaves this machine."
    >
      {showNote ? (
        <FreshnessNote
          freshness={read.freshness}
          staleReason={read.staleReason}
          owner={DESKTOP_TARGET.displayName}
          readAt={read.lastRead?.readAt ?? null}
          subject="diagnostics"
          onRecover={refresh}
        />
      ) : null}
      <div className="settings-panel__section settings-panel__section--diagnostics">
        {totals !== null && snapshot !== null ? (
          <div className="settings-diagnostics__sources">
            <div
              className="settings-diagnostics__source"
              role="group"
              aria-labelledby={localHeadingId}
              data-origin="local"
            >
              <h2 id={localHeadingId} className="settings-diagnostics__source-title">
                Kept on this desktop
              </h2>
              <div className="settings-panel__diagnostic-summary">
                <span>{count(totals.local, 'local record', 'local records')}</span>
                <span>{count(totals.crashes, 'crash report', 'crash reports')}</span>
                <span>
                  {formatBytes(totals.bytes)} of {formatBytes(snapshot.retention.maxBytes)}
                </span>
                <span>Kept {snapshot.retention.maxAgeDays} days</span>
              </div>
            </div>
            <div
              className="settings-diagnostics__source"
              role="group"
              aria-labelledby={liveHeadingId}
              data-origin="live"
            >
              <h2 id={liveHeadingId} className="settings-diagnostics__source-title">
                Live from the running server
              </h2>
              <div className="settings-panel__diagnostic-summary">
                <span>{count(totals.live, 'live entry', 'live entries')}</span>
              </div>
              <p className="settings-diagnostics__source-note">
                Read from the server’s current output. Not stored on this desktop, so Clear leaves
                them.
              </p>
            </div>
          </div>
        ) : null}
        <div className="settings-panel__button-row">
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => void handleReveal()}
          >
            Reveal Folder
          </button>
          <button
            type="button"
            className="settings-panel__root-btn settings-panel__root-btn--danger"
            // aria-disabled keeps the trigger focusable, so focus can return
            // to it from the confirmation while the clear runs.
            aria-disabled={clearing || totals === null ? true : undefined}
            onClick={() => {
              if (!clearing && totals !== null) openClearPrompt();
            }}
          >
            {clearing ? 'Clearing…' : 'Clear Diagnostics'}
          </button>
        </div>
        {/* Outcomes only: progress stays on the button, not in the live region. */}
        <p className="settings-diagnostics__outcome" role="status" aria-live="polite">
          {outcome === null ? null : outcomeText(outcome)}
        </p>
        {snapshot !== null ? (
          <ul className="settings-panel__diagnostics" aria-label="Recent records">
            {entries.slice(0, RECENT_LIMIT).map((entry) => (
              <li
                key={entry.id}
                className="settings-panel__diagnostic"
                data-level={entry.level}
                data-origin={isLive(entry) ? 'live' : 'local'}
              >
                <span>{isLive(entry) ? 'Live server' : 'This desktop'}</span>
                <strong>{entry.message}</strong>
                {entry.detail && <p>{entry.detail}</p>}
              </li>
            ))}
            {entries.length === 0 && (
              <li className="settings-panel__provider-empty">No records yet.</li>
            )}
          </ul>
        ) : null}
      </div>

      {showClearPrompt && totals !== null && (
        <SettingsConfirmationDialog
          ariaLabel="Clear diagnostics confirmation"
          ariaDescribedBy={clearSummaryId}
          onCancel={() => setShowClearPrompt(false)}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Clear Diagnostics?</h2>
            <div id={clearSummaryId}>
              <p className="restart-prompt__summary">
                This deletes {count(totals.local, 'local record', 'local records')} and{' '}
                {count(totals.crashes, 'crash report', 'crash reports')} (
                {formatBytes(totals.bytes)}) kept on this desktop.
              </p>
              <p className="restart-prompt__summary">
                {totals.live === 0
                  ? 'Live server entries are not stored here and are not affected.'
                  : `${count(totals.live, 'live server entry', 'live server entries')} from the running server’s output stay.`}{' '}
                Server state, credentials, work and preferences are not touched.
              </p>
            </div>
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                data-autofocus
                onClick={() => setShowClearPrompt(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => void handleClear()}
              >
                Clear Diagnostics
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      )}
    </SettingsPaneFrame>
  );
}
