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
 * Settings › Updates, second target: the connected server's own update state,
 * read from its update endpoints and rendered from its policy and the verbs
 * the reading permits. Every choice repeats the reading it was made from —
 * server, connection and version — so main can refuse a stale one; anything
 * that could interrupt work or lose a schedule is confirmed first, with
 * Cancel focused. An accepted operation belongs to the server and carries on
 * whether this pane stays open or not.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  CanonicalError,
  ServerUpdateExpectation,
  ServerUpdateState,
} from '../../../shared/ipc';
import {
  formatLocalTime,
  serverUpdatePolicyLabel,
  serverUpdateStatusLabel,
  serverUpdateSummary,
  serverUpdateTone,
  serverUpdateVerbs,
} from '../../../shared/serverUpdateState';
import { ErrorSurface } from '../components/ErrorSurface';
import { parseIpcError } from '../wizard/ipcError';
import { SettingsConfirmationDialog } from './SettingsConfirmationDialog';
import { SupervisorUpdateCopy } from './supervisor/SupervisorUpdateCopy';
import { UpdateFacts, UpdateTarget, VersionLedger, formatCheckTime } from './settings/UpdateTarget';

const MANAGED_EFFECT =
  'This server ships with the desktop app and is replaced when the app updates. It has no update actions of its own.';
const EXTERNAL_EFFECT =
  'Updating restarts this server for everyone using it. An accepted update continues even if this app closes, restarts or switches servers.';
const WAITING_INTERRUPT =
  'The supervisor is waiting for an answer. Installing ends it and interrupts that open request; the conversation is kept, sub-agents and background shells are lost.';

type Busy = 'check' | 'idle' | 'now' | 'cancel' | 'move';
type Confirmation = 'stop-now' | 'idle-waiting' | 'move-now' | 'cancel-skip';

export function ServerUpdateCard({
  serverLabel,
  managed = false,
  revision,
  onOpenExternal,
}: {
  serverLabel: string;
  /** App-owned child runtime: versions are shown, update verbs are not. */
  managed?: boolean;
  revision?: string | undefined;
  onOpenExternal(url: string): void;
}) {
  const [state, setState] = useState<ServerUpdateState | null>(null);
  const [loadError, setLoadError] = useState<CanonicalError | null>(null);
  const [actionError, setActionError] = useState<CanonicalError | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [confirming, setConfirming] = useState<Confirmation | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const confirmId = useId();

  const refresh = useCallback(() => {
    void window.agentico.getServerUpdate().then(
      (next) => {
        setState(next);
        setLoadError(null);
      },
      (e: unknown) => setLoadError(parseIpcError(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
    return window.agentico.onAppEvent((event) => {
      if (
        event.type === 'invalidated' &&
        (event.kind === 'update.updated' || event.kind === 'resync')
      ) {
        refresh();
      }
    });
  }, [refresh]);

  /** Runs one mutation, then re-reads: no result is claimed without a fresh snapshot. */
  const run = useCallback(
    async (kind: Busy, action: () => Promise<ServerUpdateState>) => {
      try {
        setBusy(kind);
        setActionError(null);
        setState(await action());
        setLoadError(null);
      } catch (e: unknown) {
        setActionError(parseIpcError(e));
        refresh();
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const stale = loadError !== null && state !== null;
  const verbs = managed || stale ? null : serverUpdateVerbs(state);
  const activity = state?.activity;
  const binding = state?.binding;
  const expect = (version: string | undefined): ServerUpdateExpectation | null =>
    binding === undefined || version === undefined ? null : { ...binding, version };
  const installExpectation = expect(state?.latestVersion);
  const operationExpectation = expect(state?.targetVersion ?? state?.latestVersion);
  const versionLabel = state?.currentVersion === undefined ? '' : ` (v${state.currentVersion})`;
  const waiting = activity?.supervisorWaiting === true;
  const anyInstall = verbs?.installWhenIdle === true || verbs?.installNow === true;

  const closeConfirm = useCallback(() => setConfirming(null), []);

  const installIdle = () => {
    if (installExpectation === null) return;
    void run('idle', () =>
      window.agentico.installServerUpdate({ when: 'idle', expected: installExpectation }),
    );
  };
  const installNow = (stopActiveWork: boolean) => {
    if (installExpectation === null) return;
    void run('now', () =>
      window.agentico.installServerUpdate({
        when: 'now',
        ...(stopActiveWork ? { stopActiveWork: true } : {}),
        expected: installExpectation,
      }),
    );
  };
  const moveToNow = () => {
    if (operationExpectation === null) return;
    void run('move', () =>
      window.agentico.installServerUpdate({
        when: 'now',
        ...(verbs?.installNowStopsWork === true ? { stopActiveWork: true } : {}),
        expected: operationExpectation,
      }),
    );
  };
  const cancel = () => {
    if (operationExpectation === null) return;
    void run('cancel', () =>
      window.agentico.cancelServerUpdate({ expected: operationExpectation }),
    );
  };

  const facts: Array<readonly [string, string]> = managed
    ? [
        ['Installation', state?.installation ?? 'unknown'],
        ['Build', revision === undefined ? 'Unknown' : revision.slice(0, 8)],
      ]
    : [
        ['Policy', serverUpdatePolicyLabel(state)],
        ['Installation', state?.installation ?? 'unknown'],
        [
          'Signature',
          state?.signature === 'verified' ? 'Signature verified' : 'Verified at install',
        ],
        ['Last check', formatCheckTime(state?.lastCheckAt)],
        ['Next check', formatCheckTime(state?.nextCheckAt)],
        ...(state?.scheduledFor !== undefined
          ? [['Window opens', formatLocalTime(state.scheduledFor)] as const]
          : []),
        ...(state?.retryNotBefore !== undefined
          ? [['Checks resume', formatLocalTime(state.retryNotBefore)] as const]
          : []),
        ...(state?.receipt !== undefined
          ? [
              [
                'Last install',
                `${state.receipt.fromVersion} → ${state.receipt.toVersion} · ${receiptLabel(state.receipt.outcome)}`,
              ] as const,
            ]
          : []),
        ...(revision !== undefined ? [['Build', revision.slice(0, 8)] as const] : []),
      ];

  return (
    <UpdateTarget
      label="Server updates"
      name={`Server: ${serverLabel}${versionLabel}`}
      kind={managed ? 'Managed by the app' : `${serverUpdatePolicyLabel(state)} · own updates`}
      status={
        managed
          ? 'Bundled'
          : state === null
            ? loadError === null
              ? 'Loading…'
              : 'Unknown'
            : serverUpdateStatusLabel(state)
      }
      tone={managed ? 'neutral' : serverUpdateTone(state)}
      stale={stale}
      effect={managed ? MANAGED_EFFECT : EXTERNAL_EFFECT}
    >
      <VersionLedger
        installed={state?.currentVersion ?? 'Unknown'}
        target={
          managed
            ? 'Tracks the app'
            : state?.rolledBack === true
              ? null
              : (state?.targetVersion ?? state?.latestVersion ?? null)
        }
        targetLabel={state?.targetVersion !== undefined ? 'Installing' : 'Latest'}
      />
      <UpdateFacts facts={facts} />
      {loadError !== null ? (
        <ErrorSurface
          error={loadError}
          variant="compact"
          localAction={{ label: 'Retry', onAction: refresh }}
        />
      ) : null}
      {actionError !== null ? <ErrorSurface error={actionError} variant="compact" /> : null}
      {managed ? null : state?.status === 'failed' && state.error !== undefined ? (
        <ErrorSurface
          error={state.error}
          variant="compact"
          {...(verbs?.check === true
            ? {
                localAction:
                  busy === 'check'
                    ? { label: 'Check now', disabledReason: 'Checking…' }
                    : {
                        label: 'Check now',
                        onAction: () =>
                          void run('check', () => window.agentico.checkServerUpdate()),
                      },
              }
            : {})}
        />
      ) : (
        <p className="update-target__message">{serverUpdateSummary(state)}</p>
      )}
      {!managed && state?.status === 'failed' ? (
        <p className="update-target__message">{serverUpdateSummary(state)}</p>
      ) : null}
      {state?.activeWorkSummary !== undefined ? (
        <p className="settings-panel__update-work">{state.activeWorkSummary}</p>
      ) : null}
      {anyInstall || verbs?.moveToNow === true ? (
        <SupervisorUpdateCopy className="settings-panel__section-desc" />
      ) : null}
      {verbs?.installWhenIdle === true ? (
        <p className="update-target__note">
          Install when idle waits for features and a starting or running supervisor.{' '}
          {waiting
            ? WAITING_INTERRUPT
            : 'If the supervisor is waiting for an answer when the install starts, that request is interrupted.'}
        </p>
      ) : null}
      {state?.policy === 'auto' && anyInstall ? (
        <p className="update-target__note">
          Automatic policy installs once the server is idle and never stops work. Install now is the
          only manual choice.
        </p>
      ) : null}
      {verbs?.checkBlockedReason !== undefined ? (
        <p className="update-target__note">{verbs.checkBlockedReason}</p>
      ) : null}
      {verbs?.installNowBlockedReason !== undefined ? (
        <p className="update-target__note">{verbs.installNowBlockedReason}</p>
      ) : null}
      <div className="settings-panel__button-row update-target__actions">
        {managed ? (
          <button
            type="button"
            className="setup-wizard__action"
            disabled
            title="Bundled servers update with the app"
          >
            Check now
          </button>
        ) : null}
        {verbs?.check === true ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => void run('check', () => window.agentico.checkServerUpdate())}
            disabled={busy !== null}
          >
            {busy === 'check' ? 'Checking…' : 'Check now'}
          </button>
        ) : null}
        {stale ? (
          <button type="button" className="setup-wizard__action" onClick={refresh}>
            Retry reading
          </button>
        ) : null}
        {state?.releaseUrl !== undefined ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => onOpenExternal(state.releaseUrl ?? '')}
          >
            Release notes
          </button>
        ) : null}
        {verbs?.installWhenIdle === true ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={(event) => {
              trigger.current = event.currentTarget;
              if (waiting) setConfirming('idle-waiting');
              else installIdle();
            }}
            disabled={busy !== null || installExpectation === null}
          >
            {busy === 'idle' ? 'Scheduling…' : 'Install when idle'}
          </button>
        ) : null}
        {verbs?.installNow === true ? (
          <button
            type="button"
            className={
              verbs.installNowStopsWork
                ? 'settings-panel__root-btn settings-panel__root-btn--danger'
                : 'setup-wizard__action setup-wizard__action--primary'
            }
            onClick={(event) => {
              trigger.current = event.currentTarget;
              if (verbs.installNowStopsWork) setConfirming('stop-now');
              else installNow(false);
            }}
            disabled={busy !== null || installExpectation === null}
          >
            {busy === 'now'
              ? 'Installing…'
              : verbs.installNowStopsWork
                ? 'Stop work and install now'
                : 'Install now'}
          </button>
        ) : null}
        {verbs?.moveToNow === true ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={(event) => {
              trigger.current = event.currentTarget;
              setConfirming('move-now');
            }}
            disabled={busy !== null || operationExpectation === null}
          >
            {busy === 'move' ? 'Installing…' : 'Install now instead'}
          </button>
        ) : null}
        {verbs?.cancel === true ? (
          <button
            type="button"
            className="setup-wizard__action"
            onClick={(event) => {
              trigger.current = event.currentTarget;
              if (verbs.cancelMaySkip) setConfirming('cancel-skip');
              else cancel();
            }}
            disabled={busy !== null || operationExpectation === null}
          >
            {busy === 'cancel' ? 'Cancelling…' : 'Cancel install'}
          </button>
        ) : null}
      </div>

      {confirming !== null && state !== null && !managed ? (
        <SettingsConfirmationDialog
          ariaLabel={CONFIRM_LABELS[confirming]}
          ariaDescribedBy={confirmId}
          onCancel={closeConfirm}
          returnFocus={() => trigger.current}
        >
          <div className="restart-prompt">
            <h2 className="restart-prompt__title">{CONFIRM_TITLES[confirming]}</h2>
            <div id={confirmId}>
              {confirmBody(confirming, serverLabel, state, verbs?.installNowStopsWork === true)}
            </div>
            <div className="restart-prompt__actions">
              <button
                type="button"
                className="setup-wizard__action"
                data-autofocus
                onClick={closeConfirm}
              >
                Cancel
              </button>
              <button
                type="button"
                className="setup-wizard__action setup-wizard__action--primary"
                onClick={() => {
                  const choice = confirming;
                  setConfirming(null);
                  if (choice === 'stop-now') installNow(true);
                  else if (choice === 'idle-waiting') installIdle();
                  else if (choice === 'move-now') moveToNow();
                  else cancel();
                }}
              >
                {CONFIRM_ACTIONS[confirming]}
              </button>
            </div>
          </div>
        </SettingsConfirmationDialog>
      ) : null}
    </UpdateTarget>
  );
}

const CONFIRM_LABELS: Record<Confirmation, string> = {
  'stop-now': 'Install server update confirmation',
  'idle-waiting': 'Schedule server update confirmation',
  'move-now': 'Install scheduled server update now confirmation',
  'cancel-skip': 'Cancel server update confirmation',
};

const CONFIRM_TITLES: Record<Confirmation, string> = {
  'stop-now': 'Stop work and install now?',
  'idle-waiting': 'Install when idle and end the waiting request?',
  'move-now': 'Install the scheduled update now?',
  'cancel-skip': 'Cancel this server update?',
};

const CONFIRM_ACTIONS: Record<Confirmation, string> = {
  'stop-now': 'Stop work and install now',
  'idle-waiting': 'Install when idle',
  'move-now': 'Install now instead',
  'cancel-skip': 'Cancel install',
};

function confirmBody(
  kind: Confirmation,
  server: string,
  state: ServerUpdateState,
  stopsWork: boolean,
) {
  const from = state.currentVersion;
  const to = state.targetVersion ?? state.latestVersion ?? 'the latest release';
  switch (kind) {
    case 'stop-now':
      return (
        <>
          <p className="restart-prompt__summary">
            {server} sends stop requests, then restarts from <code>{from}</code> into{' '}
            <code>{to}</code>. Workflows may be interrupted if they do not stop cleanly; repository
            work blocks the install.
          </p>
          <SupervisorUpdateCopy className="restart-prompt__summary" />
          <p className="restart-prompt__summary">
            {state.activeWorkSummary ?? 'Live work is rechecked before anything is stopped.'}
          </p>
        </>
      );
    case 'idle-waiting':
      return (
        <>
          <p className="restart-prompt__summary">
            {server} installs <code>{to}</code> over <code>{from}</code> once features and a running
            supervisor finish.
          </p>
          <p className="restart-prompt__summary">{WAITING_INTERRUPT}</p>
        </>
      );
    case 'move-now':
      return (
        <>
          <p className="restart-prompt__summary">
            The current {state.scheduledFor === undefined ? 'idle wait' : 'maintenance window'} for{' '}
            <code>{to}</code> on {server} is cancelled first, then <code>{to}</code> is requested to
            install now over <code>{from}</code>.
            {state.policy === 'auto'
              ? ' While automatic policy is on, the server may skip this release until a newer one arrives.'
              : ''}
          </p>
          <p className="restart-prompt__summary">
            {stopsWork
              ? 'Live work will be asked to stop. If the server refuses or the cancellation is not confirmed, nothing more is requested and the update may end up with no schedule.'
              : 'If the server refuses or the cancellation is not confirmed, nothing more is requested and the update may end up with no schedule.'}
          </p>
          {stopsWork ? <SupervisorUpdateCopy className="restart-prompt__summary" /> : null}
        </>
      );
    case 'cancel-skip':
      return (
        <p className="restart-prompt__summary">
          {server} stops preparing <code>{to}</code>. While automatic policy stays on, the running
          server may skip <code>{to}</code> until a newer release arrives.
        </p>
      );
  }
}

function receiptLabel(outcome: 'pending' | 'confirmed' | 'rolled_back'): string {
  switch (outcome) {
    case 'pending':
      return 'awaiting health check';
    case 'confirmed':
      return 'confirmed healthy';
    case 'rolled_back':
      return 'rolled back';
  }
}
