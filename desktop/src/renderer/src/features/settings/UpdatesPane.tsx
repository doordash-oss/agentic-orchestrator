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
 * Settings › Updates: two independent targets in one scrolling pane. The
 * desktop app comes first, then the connected server. Each loads, fails and
 * acts on its own; a failed refresh keeps the last reading, labels it and
 * withholds the actions that needed current evidence. Main owns every
 * decision: this pane asks, and renders what main reports back.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { CanonicalError, UpdateImpact, UpdateState } from '../../../../shared/ipc';
import {
  canInstallInApp,
  desktopImpactLines,
  desktopRestartEffect,
  desktopRestartEndsSupervisor,
  desktopStatusLabel,
  desktopStatusTone,
  downloadPercent,
  formatBytes,
  hasActiveWork,
  holdKindLabel,
  installWhenIdleLabel,
} from '../../../../shared/updateState';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { ServerUpdateCard } from '../ServerUpdateCard';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import { SupervisorUpdateCopy } from '../supervisor/SupervisorUpdateCopy';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import {
  UpdateFacts,
  UpdateProgress,
  UpdateTarget,
  VersionLedger,
  formatCheckTime,
} from './UpdateTarget';
import { DESKTOP_TARGET, useSettingsConnection } from './settingsTarget';

export function UpdatesPane() {
  const connection = useSettingsConnection();
  const handleOpenExternal = useCallback(async (url: string): Promise<CanonicalError | null> => {
    try {
      await window.agentico.openExternal({ url });
      return null;
    } catch (e: unknown) {
      return parseIpcError(e);
    }
  }, []);

  return (
    <SettingsPaneFrame
      pane="updates"
      target={DESKTOP_TARGET}
      description="This app and the connected server update separately. Releases come from GitHub, and nothing installs without your choice."
    >
      <div className="update-targets">
        <DesktopUpdateTarget onOpenExternal={handleOpenExternal} />
        {connection.status === 'ready' ? (
          <ServerUpdateCard
            // A switch remounts the card: no old-server action, badge or
            // confirmation survives into the new server's reading.
            key={connection.serverKey ?? 'default-runtime'}
            serverLabel={
              connection.serverName ??
              (connection.ownership === 'app-owned' ? 'Local runtime' : 'Connected server')
            }
            managed={connection.ownership === 'app-owned'}
            revision={connection.serverBuild?.revision}
            onOpenExternal={(url) => void handleOpenExternal(url)}
          />
        ) : (
          <section
            className="update-target"
            aria-label="Server updates (not connected)"
            data-tone="neutral"
          >
            <header className="update-target__head">
              <div className="update-target__identity">
                <h2 className="update-target__name settings-panel__section-title">Server</h2>
                <p className="update-target__kind">Not connected</p>
              </div>
            </header>
            <p className="update-target__effect">
              Server updates appear here once a server is connected. Any update a server already
              accepted continues there on its own.
            </p>
          </section>
        )}
      </div>
    </SettingsPaneFrame>
  );
}

type DesktopBusy = 'check' | 'schedule' | 'cancel' | 'restart' | 'now';

function DesktopUpdateTarget({
  onOpenExternal,
}: {
  onOpenExternal(url: string): Promise<CanonicalError | null>;
}) {
  const [update, setUpdate] = useState<UpdateState | null>(null);
  const [loadError, setLoadError] = useState<CanonicalError | null>(null);
  const [actionError, setActionError] = useState<CanonicalError | null>(null);
  const [busy, setBusy] = useState<DesktopBusy | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<UpdateImpact | undefined | null>(null);
  const installNowTrigger = useRef<HTMLButtonElement | null>(null);
  const reviewId = useId();

  const refresh = useCallback(() => {
    void window.agentico.getUpdates().then(
      (next) => {
        setUpdate(next);
        setLoadError(null);
      },
      (e: unknown) => setLoadError(parseIpcError(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
    return window.agentico.onAppEvent((event) => {
      if (event.type === 'invalidated' && event.kind === 'updates.changed') refresh();
    });
  }, [refresh]);

  const run = useCallback(async (kind: DesktopBusy, action: () => Promise<UpdateState>) => {
    try {
      setBusy(kind);
      setActionError(null);
      setUpdate(await action());
      setLoadError(null);
    } catch (e: unknown) {
      setActionError(parseIpcError(e));
    } finally {
      setBusy(null);
    }
  }, []);

  const stale = loadError !== null && update !== null;
  const status = update?.status;
  const inApp = canInstallInApp(update) && !stale;
  const scheduled = status === 'scheduled';
  const impact = update?.impact;
  const runtimeBlocks = impact?.runtime === 'background-bundled' || impact?.runtime === 'unknown';
  const activeWork = hasActiveWork(update);
  const protectedWork = (impact?.protectedOperations ?? 0) > 0;
  const percent = downloadPercent(update);
  const impactLines = desktopImpactLines(impact);
  const endsSupervisor = desktopRestartEndsSupervisor(update);

  const closeReview = useCallback(() => setReviewing(null), []);
  const impactChanged =
    reviewing !== null && JSON.stringify(reviewing) !== JSON.stringify(update?.impact);

  const copyCommand = useCallback((command: string) => {
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (clipboard === undefined) {
      setCopyNotice('Copy is unavailable; select the command text manually.');
      return;
    }
    clipboard.writeText(command).then(
      () => setCopyNotice('Copied the package-manager command.'),
      () => setCopyNotice('Copy failed; select the command text manually.'),
    );
  }, []);

  return (
    <UpdateTarget
      name="Desktop app"
      kind="This app on this computer"
      status={
        update === null ? (loadError === null ? 'Loading…' : 'Unknown') : desktopStatusLabel(update)
      }
      tone={desktopStatusTone(update)}
      stale={stale}
      effect={desktopRestartEffect(impact)}
    >
      <VersionLedger
        installed={update?.currentVersion ?? 'Unknown'}
        target={update?.targetVersion ?? null}
        targetLabel={status === 'current' ? 'Latest' : 'Available'}
      />
      {status === 'downloading' && update?.progress !== undefined ? (
        <UpdateProgress
          label="Desktop update download"
          percent={percent}
          detail={
            update.progress.totalBytes === undefined
              ? `${formatBytes(update.progress.downloadedBytes)} downloaded`
              : `${percent ?? 0}% · ${formatBytes(update.progress.downloadedBytes)} of ${formatBytes(update.progress.totalBytes)}`
          }
        />
      ) : null}
      <UpdateFacts
        facts={[
          ['Package', packageLabel(update)],
          ['Verification', signatureLabel(update)],
          ['Last check', formatCheckTime(update?.checkedAt)],
          ['Next check', formatCheckTime(update?.nextCheckAt)],
        ]}
      />
      {loadError !== null ? (
        <ErrorSurface
          error={loadError}
          variant="compact"
          localAction={{ label: 'Retry', onAction: refresh }}
        />
      ) : null}
      {actionError !== null ? <ErrorSurface error={actionError} variant="compact" /> : null}
      {update?.status === 'failed' && update.error !== undefined ? (
        // The failed status renders through the canonical error surface,
        // with the check as its direct recovery.
        <ErrorSurface
          error={update.error}
          variant="compact"
          localAction={
            busy === 'check'
              ? { label: 'Check for updates', disabledReason: 'Checking…' }
              : {
                  label: 'Check for updates',
                  onAction: () => void run('check', () => window.agentico.checkForUpdates()),
                }
          }
        />
      ) : (
        <>
          <p className="update-target__message">
            {update?.message ?? 'Update state has not loaded yet.'}
          </p>
          {update?.withdrawn !== undefined ? (
            <p className="update-target__notice" data-tone="attention">
              {update.withdrawn}
            </p>
          ) : null}
          {update?.activeWorkSummary !== undefined && update.activeWorkSummary.trim() !== '' ? (
            <p className="settings-panel__update-work">{update.activeWorkSummary}</p>
          ) : null}
          {update?.guidance !== undefined ? (
            <ul className="settings-panel__guidance">
              {update.guidance.map((line) => {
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
                          onClick={() => copyCommand(command.value)}
                        >
                          Copy
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </>
      )}
      {update?.holds !== undefined && update.holds.length > 0 ? (
        <div className="update-holds">
          <p className="update-holds__title">Unsent work holds the restart</p>
          <ul className="update-holds__list">
            {update.holds.map((hold) => (
              <li key={hold.id} className="update-holds__item">
                <span>{holdKindLabel(hold.kind)}</span>
                <span className="update-holds__where">
                  {hold.workspace} ·{' '}
                  {hold.window === 'settings' ? 'this Settings window' : 'the main window'}
                </span>
              </li>
            ))}
          </ul>
          <p className="update-holds__hint">
            Send, save or discard each item where it lives, then choose an install again. Nothing is
            sent or discarded for you.
          </p>
        </div>
      ) : null}
      {inApp && endsSupervisor ? (
        <SupervisorUpdateCopy className="settings-panel__section-desc" />
      ) : null}
      {inApp && impact?.supervisor !== undefined && (activeWork || scheduled) ? (
        <p className="update-target__note">
          Install when idle waits for workflows and a starting or running supervisor. A supervisor
          waiting for your answer is ended when the install starts; its open request is interrupted.
        </p>
      ) : null}
      {copyNotice !== null ? (
        <p className="settings-panel__copy-notice" role="status">
          {copyNotice}
        </p>
      ) : null}
      <div className="settings-panel__button-row update-target__actions">
        <button
          type="button"
          className="setup-wizard__action"
          onClick={() => void run('check', () => window.agentico.checkForUpdates())}
          disabled={busy !== null || status === 'checking' || status === 'installing'}
        >
          {busy === 'check' || status === 'checking' ? 'Checking…' : 'Check for updates'}
        </button>
        {update?.releaseNotesUrl !== undefined ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => {
              const url = update.releaseNotesUrl;
              if (url === undefined) return;
              void onOpenExternal(url).then((error) => {
                if (error !== null) setActionError(error);
              });
            }}
          >
            Release notes
          </button>
        ) : null}
        {inApp && !runtimeBlocks && activeWork ? (
          <>
            <button
              type="button"
              className="setup-wizard__action"
              onClick={() => void run('schedule', () => window.agentico.installUpdateWhenIdle())}
              disabled={busy !== null || scheduled}
            >
              {installWhenIdleLabel({ scheduling: busy === 'schedule', scheduled })}
            </button>
            {protectedWork ? null : (
              <button
                type="button"
                className="settings-panel__root-btn settings-panel__root-btn--danger"
                ref={installNowTrigger}
                onClick={() => setReviewing(update?.impact)}
                disabled={busy !== null}
              >
                Stop Work and Install Now
              </button>
            )}
          </>
        ) : null}
        {inApp && !runtimeBlocks && !activeWork ? (
          <button
            type="button"
            className="setup-wizard__action setup-wizard__action--primary"
            onClick={() => void run('restart', () => window.agentico.restartToUpdate())}
            disabled={busy !== null}
          >
            {busy === 'restart' ? 'Installing…' : 'Restart to Update'}
          </button>
        ) : null}
        {scheduled && !stale ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => void run('cancel', () => window.agentico.cancelScheduledUpdate())}
            disabled={busy !== null}
          >
            {busy === 'cancel' ? 'Cancelling…' : 'Cancel Scheduled Install'}
          </button>
        ) : null}
      </div>

      {reviewing !== null && update !== null ? (
        <SettingsConfirmationDialog
          ariaLabel="Install update confirmation"
          ariaDescribedBy={reviewId}
          onCancel={closeReview}
          returnFocus={() => installNowTrigger.current}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">Stop Work and Install Now?</h2>
            <p id={reviewId} className="restart-prompt__summary">
              Agentico will send stop requests to the bundled runtime, then restart this app from{' '}
              <code>{update.currentVersion}</code> to <code>{update.targetVersion}</code>. Workflows
              may be interrupted if they do not stop cleanly. Repository operations always finish
              first.
            </p>
            {endsSupervisor ? <SupervisorUpdateCopy className="restart-prompt__summary" /> : null}
            <p className="restart-prompt__summary">
              {update.activeWorkSummary ??
                'Fresh workflow and supervisor state will be checked before stopping anything.'}
            </p>
            {impactLines.length > 0 ? (
              <ul className="restart-prompt__impact">
                {impactLines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
            {impactChanged ? (
              <p className="restart-prompt__changed" role="status">
                What would be interrupted changed while this was open. Review it, then confirm
                again.
              </p>
            ) : null}
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                data-autofocus
                onClick={closeReview}
              >
                Cancel
              </button>
              {impactChanged ? (
                <button
                  type="button"
                  className="setup-wizard__action"
                  onClick={() => setReviewing(update.impact)}
                >
                  I reviewed the change
                </button>
              ) : (
                <button
                  type="button"
                  className="setup-wizard__action setup-wizard__action--primary"
                  onClick={() => {
                    setReviewing(null);
                    void run('now', () =>
                      window.agentico.installUpdateNow({ consent: true, stopActiveWork: true }),
                    );
                  }}
                >
                  Stop Work and Install Now
                </button>
              )}
            </div>
          </div>
        </SettingsConfirmationDialog>
      ) : null}
    </UpdateTarget>
  );
}

function packageLabel(update: UpdateState | null): string {
  switch (update?.packageFormat) {
    case 'macos':
      return 'macOS app';
    case 'appimage':
      return 'AppImage';
    case 'deb':
      return 'DEB package';
    default:
      return 'Development build or unknown';
  }
}

function signatureLabel(update: UpdateState | null): string {
  switch (update?.signatureStatus) {
    case 'verified':
      return 'Signature verified';
    case 'failed':
      return 'Verification failed';
    default:
      return 'Not verified yet';
  }
}

function packageManagerCommandFromGuidance(line: string): { label: string; value: string } | null {
  const match = /^(Install with):\s*(.+)$/.exec(line);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  return { label: `${match[1]}:`, value: match[2] };
}
