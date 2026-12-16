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
 * Settings › Advanced: the runtime path this desktop starts its bundled
 * runtime from. A change persists immediately and is applied by a restart,
 * offered once the runtime is idle. The idle check runs only while this pane
 * is shown.
 */
import { useCallback, useEffect, useState } from 'react';
import type { CanonicalError, SessionSummary, Settings } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { DESKTOP_TARGET, useSettingsConnection } from './settingsTarget';

const TERMINAL_SESSION_STATUSES = new Set(['Done', 'Failed']);

function isRuntimeIdle(sessions: SessionSummary[]): boolean {
  return sessions.every((s) => TERMINAL_SESSION_STATUSES.has(s.status));
}

/** Normalizes a path for comparison by stripping trailing slashes. */
function normalizePath(p: string | null | undefined): string | null {
  if (p === null || p === undefined || p === '') return null;
  return p.replace(/\/+$/, '');
}

export function AdvancedPane() {
  const connection = useSettingsConnection();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const [dismissedPath, setDismissedPath] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [pickingPath, setPickingPath] = useState(false);

  const configuredPath = normalizePath(settings?.runtime.selection ?? null);
  const connectedPath = normalizePath(connection.connectedRuntimeDir ?? null);
  const hasPendingRestart =
    configuredPath !== null && connectedPath !== null && configuredPath !== connectedPath;

  useEffect(() => {
    let alive = true;
    void window.agentico
      .getSettings()
      .then((next) => {
        if (alive) setSettings(next);
      })
      .catch((e: unknown) => {
        if (alive) setError(parseIpcError(e));
      });
    return () => {
      alive = false;
    };
  }, []);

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

  return (
    <SettingsPaneFrame
      pane="advanced"
      target={DESKTOP_TARGET}
      description="The runtime path selects where Agentico stores its state and configuration. A change persists immediately but takes effect only after restarting the runtime."
    >
      {error !== null ? <ErrorSurface error={error} variant="compact" /> : null}
      <section className="settings-panel__section" aria-label="Advanced runtime path">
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
    </SettingsPaneFrame>
  );
}
