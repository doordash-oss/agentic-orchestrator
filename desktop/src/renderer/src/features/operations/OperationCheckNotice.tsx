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
 * The unresolved status an uncertain operation leaves on its feature. It
 * offers only read-only **Check again** and, once a fresh check is still
 * inconclusive, a deliberate acknowledgment that the outcome was verified
 * independently. Neither ever sends the operation again; an incomplete
 * deletion may add its own continuation through `extraAction`.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { OperationCheck } from '../../../../shared/ipc';
import { clearOperation } from './operationLedger';
import { verifyOperation, type VerifyOutcome } from './operationVerifiers';

const EFFECT_TITLE: Readonly<Record<OperationCheck['effect'], string>> = {
  stop: 'Stop outcome unknown',
  restart: 'Restart outcome unknown',
  'restart-extend': 'Restart outcome unknown',
  delete: 'Deletion outcome unknown',
  rewind: 'Rewind outcome unknown',
  publish: 'Publish outcome unknown',
  merge: 'Merge outcome unknown',
  'mark-done': 'Mark done outcome unknown',
  cleanup: 'Clean up outcome unknown',
  'launch-rebase': 'Rebase launch outcome unknown',
  'launch-refactor': 'Refactor launch outcome unknown',
  'launch-feedback': 'Review feedback launch outcome unknown',
  'discard-pass': 'Discard outcome unknown',
};

const INCOMPLETE_TITLE: Readonly<Record<'cleanup_pending' | 'attention_required', string>> = {
  cleanup_pending: 'Deletion is still cleaning up',
  attention_required: 'Deletion needs attention',
};

export function OperationCheckNotice({
  check,
  checkOnMount = true,
  onResolved,
  extraAction,
  guidance,
  onOpenCandidate,
}: {
  /**
   * Opens a pass that appeared after a lost launch reply so the reader can
   * inspect it before confirming. Never starts or resends anything.
   */
  onOpenCandidate?(candidateId: string): void;
  check: OperationCheck;
  /** Standing guidance that holds whatever the check finds (the Publish restart rule). */
  guidance?: string;
  /** Recheck on arrival before conflicting commands are offered again. */
  checkOnMount?: boolean;
  /** A verified outcome or supersession cleared the check; refresh the owner. */
  onResolved(outcome: VerifyOutcome): void;
  extraAction?: ReactNode;
}) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<VerifyOutcome | null>(null);
  const checkId = check.id;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const runCheck = useCallback(async () => {
    setChecking(true);
    const outcome = await verifyOperation(check);
    if (!live.current) return;
    setChecking(false);
    setResult(outcome);
    if (outcome.kind !== 'inconclusive') {
      await clearOperation(check).catch(() => {});
      onResolved(outcome);
    }
  }, [check, onResolved]);

  // One automatic read-only check per arrival; never a resend.
  const checkedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!checkOnMount || checkedFor.current === checkId) return;
    checkedFor.current = checkId;
    void runCheck();
  }, [checkId, checkOnMount, runCheck]);

  const title =
    check.status === 'incomplete' && check.deletionStatus !== undefined
      ? INCOMPLETE_TITLE[check.deletionStatus]
      : EFFECT_TITLE[check.effect];

  return (
    <section className="operation-check" aria-label={title} data-status={check.status}>
      <h3>{title}</h3>
      {check.error !== undefined ? (
        <p>
          <strong>{check.error.title}.</strong> {check.error.summary}
        </p>
      ) : null}
      {guidance === undefined ? null : <p className="operation-check__guidance">{guidance}</p>}
      <p role="status" aria-live="polite">
        {checking
          ? 'Checking the server…'
          : (result?.message ??
            'Run ' +
              String(check.sourceRun) +
              ' may already have changed. Check again reads the server without sending anything.')}
      </p>
      <div className="operation-check__actions">
        <button
          type="button"
          className="operation-sheet__button"
          onClick={() => void runCheck()}
          aria-busy={checking}
          disabled={checking}
        >
          Check again
        </button>
        {extraAction}
        {result?.kind === 'inconclusive' && result.candidate !== undefined && !checking ? (
          <>
            {onOpenCandidate !== undefined && result.candidate.active ? (
              <button
                type="button"
                className="operation-sheet__button"
                onClick={() => onOpenCandidate(result.candidate!.id)}
              >
                Inspect {result.candidate.name}
              </button>
            ) : null}
            <button
              type="button"
              className="operation-sheet__button"
              onClick={() => {
                const confirmed = result.candidate!;
                void clearOperation(check).then(() =>
                  onResolved({
                    kind: 'applied',
                    message: `You confirmed ${confirmed.name} as the pass you launched. Nothing was sent.`,
                  }),
                );
              }}
            >
              This is the pass I launched
            </button>
          </>
        ) : null}
        {result?.kind === 'inconclusive' && !checking ? (
          <button
            type="button"
            className="operation-sheet__button"
            onClick={() =>
              void clearOperation(check).then(() =>
                onResolved({ kind: 'inconclusive', message: 'Marked as verified by you.' }),
              )
            }
          >
            I verified the outcome
          </button>
        ) : null}
      </div>
    </section>
  );
}
