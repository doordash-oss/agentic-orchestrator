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

/** Settings › Diagnostics: this desktop's bounded, redacted local records. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, DiagnosticsSnapshot } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { DESKTOP_TARGET } from './settingsTarget';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function DiagnosticsPane() {
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSnapshot | null>(null);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [clearing, setClearing] = useState(false);
  const [showClearPrompt, setShowClearPrompt] = useState(false);
  const clearTriggerRef = useRef<HTMLButtonElement | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(() => {
    void window.agentico
      .getDiagnostics()
      .then((next) => {
        if (alive.current) setDiagnostics(next);
      })
      .catch((e: unknown) => {
        if (alive.current) setError(parseIpcError(e));
      });
  }, []);

  useEffect(() => {
    alive.current = true;
    refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  const handleReveal = useCallback(async () => {
    try {
      await window.agentico.revealDiagnostics();
      refresh();
    } catch (e: unknown) {
      setError(parseIpcError(e));
    }
  }, [refresh]);

  const closeClearPrompt = useCallback(() => {
    setShowClearPrompt(false);
    requestAnimationFrame(() => clearTriggerRef.current?.focus());
  }, []);

  const handleClear = useCallback(async () => {
    try {
      setClearing(true);
      setShowClearPrompt(false);
      const next = await window.agentico.clearDiagnostics();
      if (alive.current) setDiagnostics(next);
    } catch (e: unknown) {
      if (alive.current) setError(parseIpcError(e));
    } finally {
      if (alive.current) setClearing(false);
    }
  }, []);

  const entries = diagnostics?.entries ?? [];

  return (
    <SettingsPaneFrame
      pane="diagnostics"
      target={DESKTOP_TARGET}
      description="Local redacted records are retained for seven days with fixed size and crash-count limits."
      accessory={
        <span className="settings-panel__status-pill" data-tone="neutral">
          {diagnostics?.retention.entryCount ?? 0} entries
        </span>
      }
    >
      {error !== null ? <ErrorSurface error={error} variant="compact" /> : null}
      <div className="settings-panel__section settings-panel__section--diagnostics">
        <div className="settings-panel__diagnostic-summary">
          <span>{diagnostics?.retention.maxAgeDays ?? 7} days</span>
          <span>{formatBytes(diagnostics?.retention.currentBytes ?? 0)} used</span>
          <span>{diagnostics?.retention.crashCount ?? 0} crashes</span>
        </div>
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
            ref={clearTriggerRef}
            onClick={() => setShowClearPrompt(true)}
            disabled={clearing}
          >
            {clearing ? 'Clearing…' : 'Clear Diagnostics'}
          </button>
        </div>
        <ul className="settings-panel__diagnostics">
          {entries.slice(0, 6).map((entry) => (
            <li key={entry.id} className="settings-panel__diagnostic" data-level={entry.level}>
              <span>{entry.source}</span>
              <strong>{entry.message}</strong>
              {entry.detail && <p>{entry.detail}</p>}
            </li>
          ))}
          {entries.length === 0 && (
            <li className="settings-panel__provider-empty">No diagnostics recorded.</li>
          )}
        </ul>
      </div>

      {showClearPrompt && (
        <SettingsConfirmationDialog
          ariaLabel="Clear diagnostics confirmation"
          onCancel={closeClearPrompt}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Clear Diagnostics?</h2>
            <p className="restart-prompt__summary">
              This removes only Agentico&apos;s local diagnostics records. Runtime workflow state is
              not touched.
            </p>
            <div className="restart-prompt__actions">
              <button type="button" className="setup-wizard__action" onClick={closeClearPrompt}>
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
