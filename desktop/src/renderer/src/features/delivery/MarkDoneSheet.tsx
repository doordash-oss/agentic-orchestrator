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
 * Mark done, with whatever delivery is still outstanding in plain view.
 *
 * Mark done changes the feature's status only. It needs both the server's
 * authority (the verb model from a fresh review) and the current completion
 * gate (`canMarkDone`); when either holds it the first reason is shown and
 * nothing can be confirmed. Repositories that still have publish or merge
 * work are listed with their unfinished step and need an explicit
 * acknowledgment, which a different outstanding set at the final recheck
 * withdraws. Done is shown only after a refreshed read confirms it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ConsequenceGroup, OperationSheet } from '../operations/OperationSheet';
import { runDeliveryAttempt } from './deliveryAttempt';
import { pendingWorkPhrase, type RepoDelivery, type RepoDeliveryState } from './deliveryRepos';
import { recordConfirmedStep, type ConfirmedStep } from './deliverySession';
import type { DeliverySheetProps } from './deliverySheet';
import { Acknowledgment, BranchRoute, RepoSlip, SlipRow } from './MergeSheet';
import { hasMarks, listNames, markRows, readDeliveryState, type MarkedRow } from './mergeModel';
import { useDeliveryReview, type DeliveryReading } from './useDeliveryReview';

export type MarkDoneSheetProps = DeliverySheetProps;

export const OUTSTANDING_ACK_LABEL = 'Mark done with delivery outstanding';

export interface OutstandingRow {
  repo: string;
  /** The unfinished step: Publish, Publish updates, Merge, Merge updates, Failed or Blocked. */
  step: string;
  glyph: string;
  detail?: string;
  delivery: RepoDelivery;
}

const STEP: Partial<Readonly<Record<RepoDeliveryState, { step: string; glyph: string }>>> = {
  failed: { step: 'Failed', glyph: '✕' },
  blocked: { step: 'Blocked', glyph: '⊘' },
  'ready-publish': { step: 'Publish', glyph: '→' },
  unpublished: { step: 'Publish updates', glyph: '→' },
  'ready-merge': { step: 'Merge', glyph: '→' },
  unmerged: { step: 'Merge updates', glyph: '→' },
};

/** Repositories whose delivery is still outstanding, with their unfinished step. */
export function outstandingRows(repos: readonly RepoDelivery[]): OutstandingRow[] {
  return repos
    .filter((repo) => repo.outstanding)
    .map((repo) => {
      const step = STEP[repo.state] ?? { step: 'Outstanding', glyph: '→' };
      const detail =
        repo.state === 'failed'
          ? `${repo.verb === 'publish' ? 'Publish' : 'Delivery'} failed: ${repo.error?.title ?? 'see the repository'}`
          : repo.state === 'blocked'
            ? repo.blocker
            : pendingWorkPhrase(repo) || undefined;
      return {
        repo: repo.repo,
        ...step,
        ...(detail === undefined ? {} : { detail }),
        delivery: repo,
      };
    });
}

function outstandingSignature(row: OutstandingRow): string {
  return JSON.stringify([row.repo, row.delivery.state, row.step, row.detail ?? null]);
}

type Phase =
  | { kind: 'review' }
  | { kind: 'checking' }
  | { kind: 'recheck-failed'; error: CanonicalError }
  | { kind: 'refused'; reason: string }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'sending' }
  | { kind: 'confirming' }
  | { kind: 'stale'; error: CanonicalError }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'uncertain'; error: CanonicalError; message: string }
  | { kind: 'unconfirmed' };

export function MarkDoneSheet({
  serverKey,
  snapshot,
  openedContext,
  openedEffect,
  onDismiss,
  onDelivered,
  onRefresh,
}: MarkDoneSheetProps) {
  const featureId = snapshot.id;
  const run = snapshot.activeRun;
  const review = useDeliveryReview({
    serverKey,
    featureId,
    openedContext,
    verb: 'mark-done',
    openedEffect,
  });
  const { retry, recheck, adopt } = review;
  const [phase, setPhase] = useState<Phase>({ kind: 'review' });
  const [marked, setMarked] = useState<MarkedRow<OutstandingRow>[] | null>(null);
  const [ack, setAck] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const live = useRef(true);
  const stateRef = useRef(review.state);
  stateRef.current = review.state;
  const onDeliveredRef = useRef(onDelivered);
  onDeliveredRef.current = onDelivered;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const focusCancel = useCallback(() => {
    requestAnimationFrame(() => cancelRef.current?.focus());
  }, []);

  const reviewAgain = useCallback(() => {
    setPhase({ kind: 'review' });
    setMarked(null);
    setAck(false);
    void retry();
  }, [retry]);

  /** Done is shown only once a refreshed read reports it. */
  const confirmDone = useCallback(
    async (outstanding: readonly OutstandingRow[]) => {
      if (live.current) setPhase({ kind: 'confirming' });
      await onRefreshRef.current();
      const after = await readDeliveryState(featureId);
      if (after === null || after.snapshot.status !== 'Done') {
        if (live.current) {
          setPhase({ kind: 'unconfirmed' });
          setAnnouncement('Mark done was accepted, but the feature does not show Done yet.');
        }
        return;
      }
      const summary =
        outstanding.length === 0
          ? 'Marked done. Nothing was pushed or merged.'
          : `Marked done with delivery outstanding in ${listNames(
              outstanding.map((row) => `${row.repo} (${row.step})`),
            )}. Nothing was pushed or merged.`;
      const step: ConfirmedStep = {
        verb: 'mark-done',
        label: 'Mark done',
        confirmedAt: new Date().toISOString(),
        accepted: true,
        // The outstanding evidence: this step did not deliver these repositories.
        repos: outstanding.map((row) => ({ repo: row.repo, outcome: 'not-attempted' as const })),
        summary,
      };
      recordConfirmedStep(serverKey, featureId, run, step);
      onDeliveredRef.current({ verb: 'mark-done', message: `${snapshot.name} is Done.`, step });
    },
    [featureId, run, serverKey, snapshot.name],
  );

  const send = useCallback(
    async (reading: DeliveryReading, outstanding: readonly OutstandingRow[]) => {
      const outcome = await runDeliveryAttempt({
        serverKey,
        snapshot: reading.snapshot,
        effect: 'mark-done',
        request: {
          featureId,
          action: 'mark-done',
          body: { source_revision: reading.preflight.sourceRevision },
        },
        onSending: () => {
          if (!live.current) return;
          setPhase({ kind: 'sending' });
          setAnnouncement('Marking done. It will not be sent twice.');
        },
      });
      switch (outcome.kind) {
        case 'refused':
          if (live.current) setPhase({ kind: 'refused', reason: outcome.reason });
          return;
        case 'save-failed':
          if (live.current) setPhase({ kind: 'save-failed', error: outcome.error });
          return;
        case 'stale':
        case 'rejected':
        case 'failed':
          await onRefreshRef.current();
          if (live.current) {
            setPhase({
              kind: outcome.kind === 'stale' ? 'stale' : 'rejected',
              error: outcome.error,
            });
            setAnnouncement(
              outcome.kind === 'stale'
                ? 'The feature changed before Mark done ran. Its status did not change.'
                : `Mark done was not accepted. ${outcome.error.summary}`,
            );
          }
          return;
        case 'uncertain':
          if (outcome.resolved && outcome.verdict.kind === 'applied') {
            await confirmDone(outstanding);
            return;
          }
          await onRefreshRef.current();
          if (live.current) {
            setPhase({ kind: 'uncertain', error: outcome.error, message: outcome.verdict.message });
            setAnnouncement('Whether the feature is Done is unknown. It will not be sent again.');
          }
          return;
        case 'accepted':
          await confirmDone(outstanding);
          return;
      }
    },
    [confirmDone, featureId, serverKey],
  );

  const reading = review.state.kind === 'ready' ? review.state.reading : null;
  const shownReading =
    reading ?? (review.state.kind === 'refused' ? (review.state.reading ?? null) : null);
  const rows = shownReading === null ? [] : outstandingRows(shownReading.repos);
  const decidable = phase.kind === 'review' || phase.kind === 'save-failed';
  const canConfirm = reading !== null && decidable && (rows.length === 0 || ack);

  const confirm = useCallback(async () => {
    if (inFlight.current || !canConfirm) return;
    const state = stateRef.current;
    if (state.kind !== 'ready') return;
    const reviewedReading = state.reading;
    const reviewed = outstandingRows(reviewedReading.repos);
    inFlight.current = true;
    setPhase({ kind: 'checking' });
    try {
      const result = await recheck();
      if (!live.current) return;
      if (!result.ok) {
        setAck(false);
        if (result.kind === 'read-failed') {
          setPhase({ kind: 'recheck-failed', error: result.error });
        } else {
          setPhase({ kind: 'refused', reason: result.reason });
          setAnnouncement(result.reason);
        }
        focusCancel();
        return;
      }
      const fresh = result.reading;
      const freshRows = outstandingRows(fresh.repos);
      const moved = markRows(reviewed, freshRows, outstandingSignature);
      if (
        hasMarks(moved) ||
        fresh.preflight.sourceRevision !== reviewedReading.preflight.sourceRevision
      ) {
        adopt(fresh);
        setMarked(moved);
        setAck(false);
        setPhase({ kind: 'review' });
        setAnnouncement(
          'What is outstanding changed since you reviewed it. Review the marked repositories and confirm again.',
        );
        focusCancel();
        return;
      }
      await send(fresh, freshRows);
    } finally {
      inFlight.current = false;
    }
  }, [adopt, canConfirm, focusCancel, recheck, send]);

  const dispatched = phase.kind === 'sending' || phase.kind === 'confirming';
  const terminal =
    phase.kind === 'rejected' ||
    phase.kind === 'uncertain' ||
    phase.kind === 'unconfirmed' ||
    phase.kind === 'refused' ||
    phase.kind === 'stale';
  useEffect(() => {
    if (terminal) cancelRef.current?.focus();
  }, [terminal]);
  const busy = phase.kind === 'checking' || dispatched;
  const reviewHidden = terminal || phase.kind === 'confirming' || phase.kind === 'recheck-failed';
  const shownRows: MarkedRow<OutstandingRow>[] =
    marked !== null && reading !== null ? marked : rows.map((row) => ({ row }));

  return (
    <OperationSheet
      name="Mark done"
      eyebrow="Mark done"
      title={`Mark ${snapshot.name} done?`}
      target={[
        { label: 'Feature', value: snapshot.name },
        { label: 'Run', value: `Run ${run}` },
        { label: 'Change', value: 'Status to Done' },
      ]}
      busy={busy}
      announcement={announcement}
      onDismiss={onDismiss}
      footer={
        <>
          {dispatched ? (
            <p className="operation-sheet__footer-note">
              Closing only hides this view. Mark done keeps running on the server.
            </p>
          ) : null}
          <button
            ref={cancelRef}
            type="button"
            className="operation-sheet__button"
            onClick={onDismiss}
            data-initial-focus
          >
            {dispatched || terminal ? 'Close' : 'Cancel'}
          </button>
          {phase.kind === 'save-failed' ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
              disabled={!canConfirm}
            >
              Retry saving
            </button>
          ) : phase.kind === 'stale' || phase.kind === 'refused' ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={reviewAgain}
            >
              Review again
            </button>
          ) : terminal || phase.kind === 'recheck-failed' ? null : (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
              disabled={!canConfirm || busy}
              aria-busy={busy}
            >
              Mark done
            </button>
          )}
        </>
      }
    >
      {review.state.kind === 'reading' && !reviewHidden ? (
        <p>Reading what is still outstanding…</p>
      ) : null}
      {review.state.kind === 'read-failed' && !reviewHidden ? (
        <ErrorSurface
          error={review.state.error}
          variant="compact"
          caption="Delivery status could not be read, so Mark done is unavailable"
          localAction={{ label: 'Retry', onAction: reviewAgain }}
        />
      ) : null}
      {review.state.kind === 'refused' && !reviewHidden ? (
        <p className="operation-sheet__notice" role="status">
          {review.state.reason}
        </p>
      ) : null}
      {phase.kind === 'recheck-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The final check could not be read, so the status did not change"
          localAction={{ label: 'Retry', onAction: reviewAgain }}
        />
      ) : null}
      {phase.kind === 'refused' ? (
        <p className="operation-sheet__notice" role="status">
          {`${phase.reason} The status did not change.`}
        </p>
      ) : null}
      {phase.kind === 'save-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The pending check could not be saved, so Mark done was not sent"
        />
      ) : null}
      {phase.kind === 'stale' || phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption={
            phase.kind === 'stale'
              ? 'The feature changed before Mark done ran. The status did not change, and it will not be sent again'
              : 'Mark done was not accepted. The status did not change'
          }
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <section className="delivery-sheet__outcome" aria-label="Mark done outcome">
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Mark done outcome unknown"
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p>
            Whether the feature is Done is unknown. It will not be sent again. The feature keeps
            this with Check again until the outcome is known.
          </p>
        </section>
      ) : null}
      {phase.kind === 'confirming' ? (
        <p>Mark done accepted. Reading the refreshed status…</p>
      ) : null}
      {phase.kind === 'unconfirmed' ? (
        <section className="delivery-sheet__outcome" aria-label="Mark done outcome">
          <p>
            The server accepted Mark done, but the refreshed status does not show Done yet. It will
            not be sent again.
          </p>
          <button
            type="button"
            className="operation-sheet__button"
            onClick={() => void confirmDone(rows)}
          >
            Check again
          </button>
        </section>
      ) : null}
      {shownReading !== null && !reviewHidden ? (
        <>
          <p className="delivery-sheet__lede">
            Mark done changes the feature’s status to Done. It changes status only: it does not
            push, merge or remove anything. Branches, pull requests and working copies stay as they
            are.
          </p>
          {marked !== null && hasMarks(marked) ? (
            <p className="operation-sheet__notice" role="status">
              What is outstanding changed since you reviewed it. Review the marked repositories and
              confirm again.
            </p>
          ) : null}
          {rows.length === 0 && (marked === null || !hasMarks(marked)) ? (
            <p>No repository has delivery outstanding.</p>
          ) : (
            <ConsequenceGroup heading={`Delivery outstanding (${rows.length})`} rail="warning">
              <p>
                These repositories still have unfinished delivery. After the feature is Done,
                Publish and Merge may become unavailable for it.
              </p>
              <RepoSlip label="Delivery outstanding">
                {shownRows.map(({ row, mark }) => (
                  <SlipRow
                    key={row.repo}
                    repo={row.repo}
                    word={row.step}
                    glyph={row.glyph}
                    mark={mark}
                    data={row.delivery.state}
                  >
                    <BranchRoute
                      {...(row.delivery.branch === undefined
                        ? {}
                        : { branch: row.delivery.branch })}
                      {...(row.delivery.baseBranch === undefined
                        ? {}
                        : { base: row.delivery.baseBranch })}
                    />
                    {row.detail !== undefined ? (
                      <span className="delivery-sheet__pending">{row.detail}</span>
                    ) : null}
                  </SlipRow>
                ))}
              </RepoSlip>
            </ConsequenceGroup>
          )}
          {reading !== null && rows.length > 0 ? (
            <Acknowledgment
              label={OUTSTANDING_ACK_LABEL}
              detail="Nothing listed above is pushed or merged by Mark done."
              checked={ack}
              disabled={busy || !decidable}
              onChange={setAck}
            />
          ) : null}
        </>
      ) : null}
    </OperationSheet>
  );
}
