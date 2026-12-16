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
 * Settings › Updates: this desktop app's update state and actions, followed by
 * the connected server's own update card. Update delivery is unchanged here;
 * the pane only hosts it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, UpdateState } from '../../../../shared/ipc';
import {
  canInstallInApp,
  hasActiveWork,
  installWhenIdleLabel,
} from '../../../../shared/updateState';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { ServerUpdateCard } from '../ServerUpdateCard';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import { SupervisorUpdateCopy } from '../supervisor/SupervisorUpdateCopy';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { DESKTOP_TARGET, useSettingsConnection } from './settingsTarget';

export function UpdatesPane() {
  const connection = useSettingsConnection();
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [schedulingUpdate, setSchedulingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateCopyNotice, setUpdateCopyNotice] = useState<string | null>(null);
  const [showInstallNowPrompt, setShowInstallNowPrompt] = useState(false);
  const installNowTriggerRef = useRef<HTMLButtonElement | null>(null);

  const refreshUpdates = useCallback(() => {
    void window.agentico
      .getUpdates()
      .then(setUpdateState)
      .catch((e: unknown) => {
        setError(parseIpcError(e));
      });
  }, []);

  useEffect(() => {
    refreshUpdates();
    return window.agentico.onAppEvent((event) => {
      if (event.type === 'invalidated' && event.kind === 'updates.changed') refreshUpdates();
    });
  }, [refreshUpdates]);

  const updateHasActiveWork = hasActiveWork(updateState);
  const updateCanInstallInApp = canInstallInApp(updateState);
  const updateIsScheduled = updateState?.status === 'scheduled';

  const closeInstallNowPrompt = useCallback(() => {
    setShowInstallNowPrompt(false);
    requestAnimationFrame(() => installNowTriggerRef.current?.focus());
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

  return (
    <SettingsPaneFrame
      pane="updates"
      target={DESKTOP_TARGET}
      description="Stable releases are checked from GitHub Releases. Installing requires an explicit action."
      accessory={
        <span className="settings-panel__status-pill" data-tone={updateTone(updateState)}>
          {updateState === null ? 'Unknown' : updateStatusLabel(updateState)}
        </span>
      }
    >
      {error !== null ? <ErrorSurface error={error} variant="compact" /> : null}
      <div className="settings-panel__section settings-panel__section--updates">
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
        {updateCanInstallInApp && <SupervisorUpdateCopy className="settings-panel__section-desc" />}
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
      </div>

      {connection.status === 'ready' && (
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
    </SettingsPaneFrame>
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
