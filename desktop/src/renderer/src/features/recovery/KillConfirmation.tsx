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
 * Kill, confirmed for one exact orphan session.
 *
 * The impact is shown before anything is sent: which feature, which
 * repository (or the whole feature), which phase, and — for a live process —
 * the PID that will be terminated. Cancel takes focus first; the shared
 * operation sheet keeps Tab inside, hands Escape to the innermost layer and
 * swallows held keys, and its backdrop confirms nothing.
 *
 * Confirming does not send straight away. The parent rescans first and only
 * sends if the session is still the one shown; otherwise this dialog says
 * what changed and shows the new facts, and the user has to confirm again.
 */
import type { CanonicalError, RecoveryItemView } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ConsequenceGroup, OperationSheet } from '../operations/OperationSheet';
import { featureLabel, phaseLabel, processLabel, scopeLabel } from './recoveryModel';

export type KillStage =
  | { kind: 'review' }
  /** The target changed at confirmation; the facts shown are the new ones. */
  | { kind: 'revised'; reason: string }
  /** The target can no longer be acted on; only Cancel remains. */
  | { kind: 'refused'; reason: string }
  | { kind: 'check-failed'; error: CanonicalError }
  | { kind: 'checking' }
  | { kind: 'sending' };

export function KillConfirmation({
  target,
  stage,
  onCancel,
  onConfirm,
}: {
  target: RecoveryItemView;
  stage: KillStage;
  onCancel(): void;
  onConfirm(): void;
}) {
  const busy = stage.kind === 'checking' || stage.kind === 'sending';
  const live = target.processAlive;
  const phase = phaseLabel(target);
  const facts = [
    { label: 'Feature', value: featureLabel(target) },
    { label: 'Scope', value: scopeLabel(target) },
    ...(phase === null ? [] : [{ label: 'Phase', value: phase }]),
    { label: 'Process', value: processLabel(target) },
  ];
  // Revised and refused reasons are alerts in the body; the live region
  // carries only the transient check.
  const announcement = stage.kind === 'checking' ? 'Checking the session is unchanged…' : undefined;

  return (
    <OperationSheet
      name="Confirm Kill"
      eyebrow="Kill orphan session"
      title={live ? 'Kill this running session?' : 'Kill this stopped session?'}
      target={facts}
      tone="destructive"
      busy={busy}
      {...(announcement === undefined ? {} : { announcement })}
      onDismiss={onCancel}
      footer={
        <>
          <button
            type="button"
            className="operation-sheet__button"
            onClick={onCancel}
            disabled={busy}
            data-initial-focus
          >
            Cancel
          </button>
          {stage.kind !== 'refused' ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--destructive"
              onClick={onConfirm}
              disabled={busy}
              aria-busy={busy}
            >
              {stage.kind === 'checking'
                ? 'Checking…'
                : stage.kind === 'sending'
                  ? 'Killing…'
                  : 'Kill session'}
            </button>
          ) : null}
        </>
      }
    >
      {stage.kind === 'revised' || stage.kind === 'refused' ? (
        <p className="operation-sheet__notice" role="status">
          {stage.reason}
          {stage.kind === 'revised' ? ' Review the updated session before you confirm.' : ''}
        </p>
      ) : null}
      {stage.kind === 'check-failed' ? (
        <ErrorSurface
          error={stage.error}
          variant="compact"
          caption="Couldn't confirm the session is unchanged. Nothing was sent."
        />
      ) : null}
      <ConsequenceGroup heading="What Kill does" rail="removed">
        <ul className="kill-impact__list">
          {live ? (
            <li>
              Terminates process <strong>PID {target.pid ?? 'unknown'}</strong> and everything it
              started, then removes its session record.
            </li>
          ) : (
            <li>No process is running. Kill clears the recorded session state.</li>
          )}
          <li>
            <strong>{featureLabel(target)}</strong> is marked Interrupted.
          </li>
        </ul>
      </ConsequenceGroup>
      <ConsequenceGroup heading="What Kill does not do" rail="kept">
        <p className="kill-impact__note">
          Kill only cleans up — nothing is relaunched. To clean up and restart the{' '}
          {target.phase !== undefined && target.phase !== '' ? target.phase : 'current'} phase in
          one step, cancel and choose Resume instead.
        </p>
      </ConsequenceGroup>
    </OperationSheet>
  );
}
