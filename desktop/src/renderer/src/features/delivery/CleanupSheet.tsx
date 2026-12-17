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
 * Clean up: force-remove this feature's working copies, and nothing else.
 *
 * The sheet names the feature, run and every affected repository, separates
 * what is removed (this feature's worktrees) from what is kept (branches,
 * feature and run history, artifacts, pull request metadata), and shows the
 * uncommitted changes each working copy reports — or that they were not
 * reported. Possible loss needs an explicit acknowledgment. Cancel is
 * focused first; Cancel or Escape before sending removes nothing. The server
 * keeps no record of removal, so a stop partway can name only the failing
 * repository; the rest stay unknown and any later attempt starts from a
 * fresh review. There is no per-repository retry.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ConsequenceGroup, OperationSheet } from '../operations/OperationSheet';
import { runDeliveryAttempt } from './deliveryAttempt';
import { recordConfirmedStep, type ConfirmedStep } from './deliverySession';
import type { DeliverySheetProps } from './deliverySheet';
import { Acknowledgment, RepoChanges, RepoSlip, SlipRow } from './MergeSheet';
import {
  changesConsentRequired,
  failingRepoOf,
  hasMarks,
  listNames,
  markRows,
  scopeRows,
  type MarkedRow,
  type ScopeRow,
} from './mergeModel';
import { useDeliveryReview, type DeliveryReading } from './useDeliveryReview';

export type CleanupSheetProps = DeliverySheetProps;

export const LOSS_ACK_LABEL = 'I understand uncommitted work may be lost';
export const KEPT_ITEMS = [
  'Branches',
  'Feature and run history',
  'Artifacts',
  'Pull request metadata',
] as const;

function cleanupSignature(row: ScopeRow): string {
  const d = row.delivery;
  return JSON.stringify([
    row.repo,
    d.branch ?? null,
    d.dirty ?? null,
    d.dirtyFiles,
    d.dirtyFileTotal ?? null,
  ]);
}

interface StopReport {
  failing?: string;
  repos: { repo: string; outcome: 'failed' | 'unknown'; note: string }[];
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
  | { kind: 'failed'; error: CanonicalError; report: StopReport }
  | { kind: 'uncertain'; error: CanonicalError; message: string };

export function CleanupSheet({
  serverKey,
  snapshot,
  openedContext,
  openedEffect,
  onDismiss,
  onDelivered,
  onRefresh,
}: CleanupSheetProps) {
  const featureId = snapshot.id;
  const run = snapshot.activeRun;
  const review = useDeliveryReview({
    serverKey,
    featureId,
    openedContext,
    verb: 'cleanup',
    openedEffect,
  });
  const { retry, recheck, adopt } = review;
  const [phase, setPhase] = useState<Phase>({ kind: 'review' });
  const [marked, setMarked] = useState<MarkedRow<ScopeRow>[] | null>(null);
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

  /** A fresh impact review: re-read, marks cleared, consent reset. */
  const reviewAgain = useCallback(() => {
    setPhase({ kind: 'review' });
    setMarked(null);
    setAck(false);
    void retry();
  }, [retry]);

  const send = useCallback(
    async (reading: DeliveryReading, reviewed: readonly ScopeRow[]) => {
      const outcome = await runDeliveryAttempt({
        serverKey,
        snapshot: reading.snapshot,
        effect: 'cleanup',
        request: {
          featureId,
          action: 'cleanup',
          body: { source_revision: reading.preflight.sourceRevision, target: 'worktrees' },
        },
        onSending: () => {
          if (!live.current) return;
          setPhase({ kind: 'sending' });
          setAnnouncement('Removing worktrees. It will not be sent twice.');
        },
      });
      const names = reviewed.map((row) => row.repo);
      switch (outcome.kind) {
        case 'refused':
          if (live.current) setPhase({ kind: 'refused', reason: outcome.reason });
          return;
        case 'save-failed':
          if (live.current) setPhase({ kind: 'save-failed', error: outcome.error });
          return;
        case 'stale':
        case 'rejected':
          await onRefreshRef.current();
          if (live.current) {
            setPhase({ kind: outcome.kind, error: outcome.error });
            setAnnouncement(
              outcome.kind === 'stale'
                ? 'The feature changed before Clean up ran. Nothing was removed.'
                : `Clean up was not accepted. ${outcome.error.summary}`,
            );
          }
          return;
        case 'failed': {
          await onRefreshRef.current();
          const failing = failingRepoOf(outcome.error, names);
          const report: StopReport = {
            ...(failing === undefined ? {} : { failing }),
            repos: names.map((repo) =>
              repo === failing
                ? { repo, outcome: 'failed', note: 'Removal stopped here.' }
                : {
                    repo,
                    outcome: 'unknown',
                    note: 'Unknown — its working copy may or may not have been removed.',
                  },
            ),
          };
          recordConfirmedStep(serverKey, featureId, run, {
            verb: 'cleanup',
            label: 'Clean up',
            confirmedAt: new Date().toISOString(),
            accepted: false,
            repos: report.repos.map((repo) =>
              repo.outcome === 'failed'
                ? {
                    repo: repo.repo,
                    outcome: 'failed' as const,
                    code: outcome.error.code,
                    title: outcome.error.title,
                  }
                : { repo: repo.repo, outcome: 'unknown' as const },
            ),
            summary:
              failing === undefined
                ? 'Clean up stopped partway. Which working copies were removed is unknown.'
                : `Clean up stopped at ${failing}. Which other working copies were removed is unknown.`,
          });
          if (live.current) {
            setPhase({ kind: 'failed', error: outcome.error, report });
            setAck(false);
            setMarked(null);
            setAnnouncement(
              failing === undefined
                ? 'Clean up stopped partway.'
                : `Clean up stopped at ${failing}.`,
            );
          }
          return;
        }
        case 'uncertain':
          await onRefreshRef.current();
          if (live.current) {
            setPhase({ kind: 'uncertain', error: outcome.error, message: outcome.verdict.message });
            setAnnouncement('The Clean up outcome is unknown. It will not be sent again.');
          }
          return;
        case 'accepted': {
          if (live.current) setPhase({ kind: 'confirming' });
          await onRefreshRef.current();
          const step: ConfirmedStep = {
            verb: 'cleanup',
            label: 'Clean up',
            confirmedAt: new Date().toISOString(),
            accepted: true,
            repos: [],
            summary: `Removed this feature’s worktrees${
              names.length === 0 ? '' : ` (${listNames(names)})`
            }. Branches, feature and run history, artifacts and pull request metadata are kept.`,
          };
          recordConfirmedStep(serverKey, featureId, run, step);
          onDeliveredRef.current({
            verb: 'cleanup',
            message: 'Removed this feature’s worktrees.',
            step,
          });
          return;
        }
      }
    },
    [featureId, run, serverKey],
  );

  const reading = review.state.kind === 'ready' ? review.state.reading : null;
  const shownReading =
    reading ?? (review.state.kind === 'refused' ? (review.state.reading ?? null) : null);
  const rows =
    shownReading === null ? [] : scopeRows(shownReading.snapshot, shownReading.preflight);
  const lossPossible = changesConsentRequired(rows);
  const decidable = phase.kind === 'review' || phase.kind === 'save-failed';
  const canConfirm = reading !== null && decidable && (!lossPossible || ack);

  const confirm = useCallback(async () => {
    if (inFlight.current || !canConfirm) return;
    const state = stateRef.current;
    if (state.kind !== 'ready') return;
    const reviewedReading = state.reading;
    const reviewed = scopeRows(reviewedReading.snapshot, reviewedReading.preflight);
    inFlight.current = true;
    setPhase({ kind: 'checking' });
    try {
      const result = await recheck();
      // Closed before sending: every working copy stays.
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
      const freshRows = scopeRows(fresh.snapshot, fresh.preflight);
      const moved = markRows(reviewed, freshRows, cleanupSignature);
      if (
        hasMarks(moved) ||
        fresh.preflight.sourceRevision !== reviewedReading.preflight.sourceRevision
      ) {
        adopt(fresh);
        setMarked(moved);
        setAck(false);
        setPhase({ kind: 'review' });
        setAnnouncement(
          'What Clean up would remove changed since you reviewed it. Review the marked repositories and confirm again.',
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
    phase.kind === 'refused' ||
    phase.kind === 'stale' ||
    phase.kind === 'failed';
  useEffect(() => {
    if (terminal) cancelRef.current?.focus();
  }, [terminal]);
  const busy = phase.kind === 'checking' || dispatched;
  const reviewHidden = terminal || phase.kind === 'confirming' || phase.kind === 'recheck-failed';
  const shownRows: MarkedRow<ScopeRow>[] =
    marked !== null && reading !== null ? marked : rows.map((row) => ({ row }));

  return (
    <OperationSheet
      name="Clean up worktrees"
      eyebrow={`Clean up · Run #${run}`}
      title="Remove this feature’s worktrees?"
      tone="destructive"
      target={[
        { label: 'Server', value: 'This server' },
        { label: 'Feature', value: snapshot.name },
        {
          label: 'Repositories',
          value: String(rows.length > 0 ? rows.length : snapshot.repos.length),
        },
      ]}
      busy={busy}
      announcement={announcement}
      onDismiss={onDismiss}
      footer={
        <>
          {dispatched ? (
            <p className="operation-sheet__footer-note">
              Closing only hides this view. Clean up keeps running on the server.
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
              className="operation-sheet__button operation-sheet__button--destructive"
              onClick={() => void confirm()}
              disabled={!canConfirm}
            >
              Retry saving
            </button>
          ) : phase.kind === 'stale' || phase.kind === 'refused' || phase.kind === 'failed' ? (
            <button type="button" className="operation-sheet__button" onClick={reviewAgain}>
              Review again
            </button>
          ) : terminal || phase.kind === 'recheck-failed' ? null : (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--destructive"
              onClick={() => void confirm()}
              disabled={!canConfirm || busy}
              aria-busy={busy}
            >
              Remove worktrees
            </button>
          )}
        </>
      }
    >
      {review.state.kind === 'reading' && !reviewHidden ? (
        <p>Reading this feature’s working copies…</p>
      ) : null}
      {review.state.kind === 'read-failed' && !reviewHidden ? (
        <ErrorSurface
          error={review.state.error}
          variant="compact"
          caption="What Clean up would remove could not be read, so Clean up is unavailable"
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
          caption="The final check could not be read, so nothing was removed"
          localAction={{ label: 'Retry', onAction: reviewAgain }}
        />
      ) : null}
      {phase.kind === 'refused' ? (
        <p className="operation-sheet__notice" role="status">
          {`${phase.reason} Nothing was removed.`}
        </p>
      ) : null}
      {phase.kind === 'save-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The pending check could not be saved, so nothing was removed"
        />
      ) : null}
      {phase.kind === 'stale' || phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption={
            phase.kind === 'stale'
              ? 'The feature changed before Clean up ran. Nothing was removed, and it will not be sent again'
              : 'Clean up was not accepted. Nothing was removed'
          }
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <section className="delivery-sheet__outcome" aria-label="Clean up outcome">
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Clean up outcome unknown"
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p>
            Which working copies were removed is unknown. It will not be sent again. The feature
            keeps this with Check again until the outcome is known.
          </p>
        </section>
      ) : null}
      {phase.kind === 'confirming' ? <p>Clean up accepted. Refreshing the feature…</p> : null}
      {phase.kind === 'failed' ? (
        <section className="delivery-sheet__outcome" aria-label="Clean up outcome">
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption={
              phase.report.failing === undefined
                ? 'Clean up stopped partway'
                : `Clean up stopped at ${phase.report.failing}`
            }
            explain={{ featureName: snapshot.name }}
          />
          <p>
            Confirmed: none. The server keeps no record of worktree removal, so no repository’s
            removal can be confirmed.
          </p>
          <RepoSlip label="What Clean up did">
            {phase.report.repos.map((repo) => (
              <SlipRow
                key={repo.repo}
                repo={repo.repo}
                word={repo.outcome === 'failed' ? 'Failed' : 'Unknown'}
                glyph={repo.outcome === 'failed' ? '✕' : '?'}
                data={repo.outcome}
              >
                <span className="delivery-sheet__pending">{repo.note}</span>
              </SlipRow>
            ))}
          </RepoSlip>
          <p>
            Check the working copies on disk before doing anything else; uncommitted work in a
            removed working copy cannot be restored from here. Branches, feature and run history,
            artifacts and pull request metadata were not removed. Clean up acts on the whole feature
            — there is no retry for a single repository. A later attempt starts with a fresh review:
            choose Review again.
          </p>
        </section>
      ) : null}
      {shownReading !== null && !reviewHidden ? (
        <>
          <p className="delivery-sheet__lede">
            Only this feature’s worktrees are removed.{' '}
            <strong>Forced removal can discard uncommitted changes.</strong> Other features keep
            their working copies.
          </p>
          {marked !== null && hasMarks(marked) ? (
            <p className="operation-sheet__notice" role="status">
              What Clean up would remove changed since you reviewed it. Review the marked
              repositories and confirm again.
            </p>
          ) : null}
          <div className="delivery-cleanup">
            <ConsequenceGroup heading={`Worktrees to remove (${rows.length})`} rail="removed">
              <RepoSlip label="Working copies removed">
                {shownRows.map(({ row, mark }) => (
                  <SlipRow
                    key={row.repo}
                    repo={row.repo}
                    word={
                      row.changes === 'reported'
                        ? 'Has changes'
                        : row.changes === 'unverified'
                          ? 'Not reported'
                          : 'Clean'
                    }
                    glyph={
                      row.changes === 'reported' ? '!' : row.changes === 'unverified' ? '?' : '·'
                    }
                    mark={mark}
                    data={row.changes}
                  >
                    <span className="delivery-sheet__pending">
                      Working copy
                      {row.delivery.branch === undefined ? '' : ` on ${row.delivery.branch}`} · path
                      not reported by the server
                    </span>
                    <RepoChanges
                      repo={row.repo}
                      changes={row.changes}
                      files={row.delivery.dirtyFiles}
                      total={row.delivery.dirtyFileTotal}
                      showClean
                    />
                  </SlipRow>
                ))}
              </RepoSlip>
            </ConsequenceGroup>
            <ConsequenceGroup
              heading="Kept"
              rail="kept"
              entries={KEPT_ITEMS.map((item) => ({ key: item, primary: item }))}
            />
          </div>
          {reading !== null && lossPossible ? (
            <Acknowledgment
              label={LOSS_ACK_LABEL}
              detail="At least one working copy reports uncommitted changes, or did not report whether it has any."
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
