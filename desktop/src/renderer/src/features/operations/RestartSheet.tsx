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
 * Restart, explained beside its alternatives: it reruns the current phase in
 * the same run. Only Rewind seals a run and creates another; Resume continues
 * interrupted work; Retry repeats a failed step. An exhausted budget is
 * extended by exactly the stated amount; if that changes before sending, the
 * summary is replaced and consent is asked again. Unsent review edits are
 * named and flushed to their local recovery copy first.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  iterationBudgetExtensionCopy,
  ITERATION_BUDGET_EXTENSION,
} from '../../../../shared/commands';
import {
  isPendingReviewStatus,
  LOOK_NEEDS_REVIEW_STATUS,
  type CanonicalError,
  type FeatureActionRequest,
  type FeatureSnapshot,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { displayPhaseLabel } from '../featureView';
import { OperationChecksUnread } from './OperationChecksUnread';
import { ConsequenceGroup, OperationSheet } from './OperationSheet';
import {
  admitOperationAfterRead,
  classifyOperationError,
  clearOperation,
  markUncertain,
  recordOperation,
} from './operationLedger';
import { verifyOperation } from './operationVerifiers';
import { commandFor, recheckOwner } from './stopModel';
import { UnsentReviewEditsGroup, useUnsentReviewEdits } from './UnsentReviewEdits';

type Phase =
  | { kind: 'ready' }
  | { kind: 'checking' }
  | { kind: 'refused'; reason: string }
  | { kind: 'checks-unread'; error?: CanonicalError }
  | { kind: 'read-failed'; error: CanonicalError }
  | { kind: 'edits-unsaved' }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'sending' }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'uncertain'; error: CanonicalError; message: string };

export interface RestartOutcome {
  message: string;
  settled: boolean;
}

/** What closes when the phase reruns, from server-reported state only. */
function supersededWork(snapshot: FeatureSnapshot): string[] {
  const closing: string[] = [];
  if (snapshot.autoResume !== undefined) {
    closing.push('The scheduled automatic resume is cancelled; the restart replaces it.');
  }
  if (isPendingReviewStatus(snapshot.status) && snapshot.status !== LOOK_NEEDS_REVIEW_STATUS) {
    closing.push('The open review checkpoint closes; the phase produces a new document to review.');
  }
  return closing;
}

export function RestartSheet({
  serverKey,
  snapshot: offered,
  openedContext,
  onDismiss,
  onSettled,
  onRefresh,
}: {
  serverKey: string;
  snapshot: FeatureSnapshot;
  openedContext: string;
  onDismiss(): void;
  onSettled(outcome: RestartOutcome): void;
  /** The server answered without settling (a rejection or an unknown outcome): refresh the page behind. */
  onRefresh?(): void;
}) {
  // The target is fixed when the sheet opens; a refresh behind it never retargets it.
  const [snapshot] = useState(offered);
  const featureId = snapshot.id;
  const [shown, setShown] = useState(offered);
  const [effect, setEffect] = useState(() => commandFor(offered, 'feature.restart')?.effect ?? '');
  const [effectChanged, setEffectChanged] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'ready' });
  const [announcement, setAnnouncement] = useState('');
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const edits = useUnsentReviewEdits(serverKey, [featureId]);

  const extends_ = effect === 'restart:extend-budget';
  const planPhase = shown.currentPhase === 'Plan';

  const send = useCallback(
    async (fresh: FeatureSnapshot) => {
      const decision = await admitOperationAfterRead({ serverKey, featureId });
      if (decision.kind === 'unread') {
        if (live.current) {
          setPhase({
            kind: 'checks-unread',
            ...(decision.error === undefined ? {} : { error: decision.error }),
          });
        }
        return;
      }
      if (decision.kind !== 'admitted') {
        setPhase({
          kind: 'refused',
          reason: 'Another change to this feature is still being sent or checked.',
        });
        return;
      }
      const { admission } = decision;
      try {
        if (!(await edits.secure())) {
          if (live.current) setPhase({ kind: 'edits-unsaved' });
          return;
        }
        let check;
        try {
          check = await recordOperation({
            serverKey,
            featureId,
            ...(fresh.parentId === undefined ? {} : { passId: featureId }),
            sourceRun: fresh.activeRun,
            effect: extends_ ? 'restart-extend' : 'restart',
          });
        } catch (error) {
          if (live.current) setPhase({ kind: 'save-failed', error: parseIpcError(error) });
          return;
        }
        const request: FeatureActionRequest = extends_
          ? {
              featureId,
              action: 'restart',
              body: {
                max_iterations_delta: ITERATION_BUDGET_EXTENSION.iterations,
                // The server grows planning iterations only during Plan.
                max_plan_iterations_delta: ITERATION_BUDGET_EXTENSION.planIterations,
              },
            }
          : { featureId, action: 'restart' };
        setPhase({ kind: 'sending' });
        setAnnouncement('Sending Restart…');
        try {
          await window.agentico.dispatchFeatureAction(request);
        } catch (raw) {
          const error = parseIpcError(raw);
          if (classifyOperationError(error) === 'rejected') {
            await clearOperation(check).catch(() => {});
            if (live.current) setPhase({ kind: 'rejected', error });
            onRefresh?.();
            setAnnouncement(`Restart was not accepted. ${error.summary}`);
            return;
          }
          await markUncertain(check, error).catch(() => {});
          const verdict = await verifyOperation(check);
          if (verdict.kind !== 'inconclusive') {
            await clearOperation(check).catch(() => {});
            onSettled({ message: verdict.message, settled: true });
            return;
          }
          if (live.current) setPhase({ kind: 'uncertain', error, message: verdict.message });
          onRefresh?.();
          setAnnouncement('The Restart outcome is unknown. It will not be sent again.');
          return;
        }
        await clearOperation(check).catch(() => {});
        // Acceptance only: new activity is reported by the refreshed page.
        onSettled({
          message: `Restart accepted for ${displayPhaseLabel(fresh.currentPhase)} in Run ${fresh.activeRun}. Waiting for the phase to start.`,
          settled: true,
        });
      } finally {
        admission.release();
      }
    },
    [edits, extends_, featureId, onRefresh, onSettled, serverKey],
  );

  const confirm = useCallback(async () => {
    if (inFlight.current) return;
    if (!['ready', 'save-failed', 'edits-unsaved'].includes(phase.kind)) return;
    inFlight.current = true;
    setPhase({ kind: 'checking' });
    try {
      let fresh: FeatureSnapshot;
      try {
        fresh = await window.agentico.getFeature(featureId);
      } catch (error) {
        if (live.current) setPhase({ kind: 'read-failed', error: parseIpcError(error) });
        return;
      }
      if (!live.current) return;
      const freshEffect = commandFor(fresh, 'feature.restart')?.effect ?? '';
      if (freshEffect !== effect && freshEffect.startsWith('restart:')) {
        // The budget effect changed: replace the summary, ask again.
        setShown(fresh);
        setEffect(freshEffect);
        setEffectChanged(true);
        setPhase({ kind: 'ready' });
        setAnnouncement('What Restart does changed. Review it and confirm again.');
        requestAnimationFrame(() => cancelRef.current?.focus());
        return;
      }
      const check = recheckOwner(serverKey, openedContext, fresh, 'feature.restart', effect);
      if (!check.ok) {
        setPhase({ kind: 'refused', reason: check.reason });
        setAnnouncement(check.reason);
        return;
      }
      await send(fresh);
    } finally {
      inFlight.current = false;
    }
  }, [effect, featureId, openedContext, phase.kind, send, serverKey]);

  const busy = phase.kind === 'checking' || phase.kind === 'sending';
  const closing = supersededWork(shown);
  const finished =
    phase.kind === 'rejected' || phase.kind === 'uncertain' || phase.kind === 'refused';
  const phaseLabel = displayPhaseLabel(shown.currentPhase);

  return (
    <OperationSheet
      name={`Restart ${shown.name}?`}
      eyebrow="Restart"
      title={`Restart ${shown.name}?`}
      target={[
        { label: shown.parentId === undefined ? 'Feature' : 'Pass', value: shown.name },
        { label: 'Run', value: `Run ${shown.activeRun}` },
        { label: 'Phase', value: phaseLabel },
        ...(shown.repos.length > 0
          ? [{ label: 'Repositories', value: shown.repos.join(', ') }]
          : []),
      ]}
      busy={busy}
      announcement={announcement}
      onDismiss={onDismiss}
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            className="operation-sheet__button"
            onClick={onDismiss}
            disabled={busy}
            data-initial-focus
          >
            {finished ? 'Close' : 'Cancel'}
          </button>
          {phase.kind === 'save-failed' ? (
            <button
              type="button"
              className="operation-sheet__button"
              onClick={() => void confirm()}
            >
              Retry saving
            </button>
          ) : !finished && phase.kind !== 'read-failed' && phase.kind !== 'checks-unread' ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
              disabled={busy}
              aria-busy={busy}
            >
              {extends_ ? 'Restart with more iterations' : 'Restart phase'}
            </button>
          ) : null}
        </>
      }
    >
      {phase.kind === 'refused' ? (
        <p className="operation-sheet__notice" role="status">
          {phase.reason}
        </p>
      ) : null}
      {phase.kind === 'checks-unread' ? (
        <OperationChecksUnread
          serverKey={serverKey}
          {...(phase.error === undefined ? {} : { error: phase.error })}
          onReady={() => setPhase({ kind: 'ready' })}
        />
      ) : null}
      <p>
        Restart reruns <strong>{phaseLabel}</strong> in Run {shown.activeRun}. The run stays the
        same and its history is kept.
      </p>
      <ConsequenceGroup heading="Not what you need?">
        <ul className="operation-ledger__list">
          <li className="operation-ledger__entry">
            <span className="operation-ledger__gutter" aria-hidden="true" />
            <span className="operation-ledger__primary">
              Resume continues interrupted work where it stopped.
            </span>
          </li>
          <li className="operation-ledger__entry">
            <span className="operation-ledger__gutter" aria-hidden="true" />
            <span className="operation-ledger__primary">
              Retry repeats only the step that failed.
            </span>
          </li>
          <li className="operation-ledger__entry">
            <span className="operation-ledger__gutter" aria-hidden="true" />
            <span className="operation-ledger__primary">
              Rewind seals this run and starts a new one from an earlier phase.
            </span>
          </li>
        </ul>
      </ConsequenceGroup>
      <ConsequenceGroup
        heading="Iteration budget"
        rail={extends_ ? 'warning' : 'neutral'}
        entries={[
          {
            key: 'budget',
            primary: extends_
              ? `The budget is used up. ${iterationBudgetExtensionCopy(planPhase)}`
              : 'No budget change. The phase keeps its current limit.',
            ...(effectChanged ? { mark: 'changed' as const } : {}),
          },
        ]}
      />
      {closing.length > 0 ? (
        <ConsequenceGroup
          heading="Closes"
          rail="warning"
          entries={closing.map((line) => ({ key: line, primary: line }))}
        />
      ) : null}
      {shown.status === LOOK_NEEDS_REVIEW_STATUS ? (
        <ConsequenceGroup
          heading="Mockups"
          entries={[
            {
              key: 'mockups',
              primary:
                'The same mockups open again. To get new ones, use Make another round instead.',
            },
          ]}
        />
      ) : null}
      <UnsentReviewEditsGroup
        state={edits}
        operation="restart"
        onRetry={() => void edits.secure()}
      />
      {phase.kind === 'edits-unsaved' ? (
        <p className="operation-sheet__notice" role="status">
          Restart was not sent because an unsent review edit could not be saved locally.
        </p>
      ) : null}
      {phase.kind === 'read-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The feature could not be rechecked, so Restart was not sent"
          localAction={{ label: 'Retry', onAction: () => setPhase({ kind: 'ready' }) }}
        />
      ) : null}
      {phase.kind === 'save-failed' ? <ErrorSurface error={phase.error} variant="compact" /> : null}
      {phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="Restart was not accepted"
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <>
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Restart outcome unknown"
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p>
            Restart will not be sent again, and no budget extension will be applied again. The
            feature keeps this status with Check again until the outcome is known.
          </p>
        </>
      ) : null}
    </OperationSheet>
  );
}
