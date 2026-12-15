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
 * Local Merge, reviewed against every repository the server will visit.
 *
 * The server walks each repository of the feature in order — untouched and
 * publishable members included — commits uncommitted changes, merges the
 * feature branch into its base and stops at the first error; full success
 * makes the feature Done. The sheet shows that whole scope from a fresh
 * read, blocks confirmation while any repository is blocked or mid-rebase,
 * asks consent for committing reported or unverified changes, rechecks
 * immediately before sending and sends exactly once with the reviewed
 * revision. A stop shows what is confirmed, what failed, what was never
 * attempted and what stays unknown; a later attempt reviews the whole scope
 * again and acknowledges that Merge revisits every repository.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import {
  ConsequenceGroup,
  OperationSheet,
  type ConsequenceMark,
} from '../operations/OperationSheet';
import { runDeliveryAttempt } from './deliveryAttempt';
import { mergeTargets } from './deliveryRepos';
import { confirmedSteps, recordConfirmedStep, type ConfirmedStep } from './deliverySession';
import type { DeliverySheetProps } from './deliverySheet';
import {
  blockingRows,
  changesConsentRequired,
  hasMarks,
  markRows,
  mergeFailureReport,
  readDeliveryState,
  rowSignature,
  scopeRows,
  VISIBLE_FILES,
  type ChangesKnowledge,
  type MarkedRow,
  type MergeFailureReport,
  type ScopeRow,
  type StoppedOutcome,
} from './mergeModel';
import { useDeliveryReview, type DeliveryReading } from './useDeliveryReview';

export interface MergeSheetProps extends DeliverySheetProps {
  /** Whether the existing "Start rebase pass" action can run now. */
  rebaseAvailable: boolean;
  /** Opens the rebase pass flow; called only when the reader presses the button. */
  onStartRebase(): void;
}

export const REVISIT_ACK_LABEL =
  'Merge visits every repository again, including ones that may already be merged';
export const COMMIT_CONSENT_LABEL = 'Commit uncommitted changes before merging';
export const MERGE_SUCCESS_MESSAGE = 'Merged. The feature is Done.';

// --- Shared presentation (also used by Mark done and Clean up) --------------

const MARK_GLYPH: Readonly<Record<ConsequenceMark, string>> = {
  added: '+',
  removed: '−',
  changed: '~',
};

const MARK_TEXT: Readonly<Record<ConsequenceMark, string>> = {
  added: 'New since you reviewed this',
  removed: 'No longer included',
  changed: 'Changed since you reviewed this',
};

/** The change mark in the gutter; its meaning follows as text (`MarkText`). */
export function MarkGutter({ mark }: { mark: ConsequenceMark | undefined }) {
  return (
    <span className="operation-ledger__gutter" aria-hidden="true">
      {mark === undefined ? '' : MARK_GLYPH[mark]}
    </span>
  );
}

export function MarkText({ mark }: { mark: ConsequenceMark | undefined }) {
  return mark === undefined ? null : (
    <span className="operation-ledger__mark-text">{MARK_TEXT[mark]}</span>
  );
}

/**
 * A repository's uncommitted changes as reported: a sample of paths, the true
 * total, the rest behind a disclosure, and what the server did not report.
 */
export function RepoChanges({
  repo,
  changes,
  files,
  total,
  showClean = false,
}: {
  repo: string;
  changes: ChangesKnowledge;
  files: readonly string[];
  total: number | undefined;
  showClean?: boolean;
}) {
  if (changes === 'clean') {
    return showClean ? (
      <p className="delivery-sheet__changes">No uncommitted changes reported.</p>
    ) : null;
  }
  if (changes === 'unverified') {
    return (
      <p className="delivery-sheet__changes" data-changes="unverified">
        Uncommitted changes: not reported by the server, so they cannot be ruled out.
      </p>
    );
  }
  const count = Math.max(total ?? files.length, files.length);
  if (files.length === 0) {
    return (
      <p className="delivery-sheet__changes" data-changes="reported">
        {count > 0
          ? `${count} uncommitted file${count === 1 ? '' : 's'}; the server did not list them.`
          : 'Uncommitted changes reported; the server did not list the files.'}
      </p>
    );
  }
  const visible = files.slice(0, VISIBLE_FILES);
  const rest = files.slice(VISIBLE_FILES);
  const unlisted = count - files.length;
  return (
    <div className="delivery-sheet__changes" data-changes="reported">
      <p>{`${count} uncommitted file${count === 1 ? '' : 's'}`}</p>
      <ul className="delivery-sheet__files" aria-label={`Uncommitted files in ${repo}`}>
        {visible.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
      {rest.length > 0 ? (
        <details className="operation-ledger__more">
          <summary>{`+${rest.length} more in ${repo}`}</summary>
          <ul className="delivery-sheet__files">
            {rest.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {unlisted > 0 ? <p>{`+${unlisted} more not listed by the server.`}</p> : null}
    </div>
  );
}

/** An explicit, initially unchecked acknowledgment. */
export function Acknowledgment({
  label,
  detail,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  detail?: ReactNode;
  checked: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <div className="delivery-sheet__ack">
      <label>
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>{label}</span>
      </label>
      {detail === undefined ? null : <p className="delivery-sheet__ack-detail">{detail}</p>}
    </div>
  );
}

/** A scrollable, keyboard-reachable list of repository rows. */
export function RepoSlip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="delivery-sheet__scroll" role="region" aria-label={label} tabIndex={0}>
      <ul className="delivery-sheet__slip">{children}</ul>
    </div>
  );
}

/** One routing-slip row: a state word and glyph in the margin, then the repository. */
export function SlipRow({
  repo,
  word,
  glyph,
  mark,
  data,
  children,
}: {
  repo: string;
  word: string;
  glyph: string;
  mark?: ConsequenceMark | undefined;
  data?: string;
  children?: ReactNode;
}) {
  return (
    <li className="delivery-sheet__row" data-state={data} data-mark={mark} aria-label={repo}>
      <MarkGutter mark={mark} />
      <span className="delivery-sheet__state">
        <span aria-hidden="true">{glyph}</span> {word}
      </span>
      <div className="delivery-sheet__route">
        <code className="delivery-sheet__repo">{repo}</code>
        {children}
        <MarkText mark={mark} />
      </div>
    </li>
  );
}

/** `feature-branch → base-branch`, naming what the server did not report. */
export function BranchRoute({ branch, base }: { branch?: string; base?: string }) {
  return (
    <span className="delivery-sheet__branches">
      <code>{branch ?? 'feature branch not reported'}</code>
      {' → '}
      <code>{base ?? 'base branch not reported'}</code>
    </span>
  );
}

const FRESHNESS_TEXT: Readonly<Record<string, string>> = {
  behind: 'Behind its base branch',
  up_to_date: 'Up to date with its base branch',
  unknown: 'Freshness unknown',
};

function MergeRow({ row, mark }: { row: ScopeRow; mark: ConsequenceMark | undefined }) {
  const d = row.delivery;
  return (
    <SlipRow repo={row.repo} word={row.word} glyph={row.glyph} mark={mark} data={row.position}>
      <BranchRoute
        {...(d.branch === undefined ? {} : { branch: d.branch })}
        {...(d.baseBranch === undefined ? {} : { base: d.baseBranch })}
      />
      <span className="delivery-sheet__pending">{`${row.pending} · ${row.membership}`}</span>
      {d.freshness !== undefined ? (
        <span className="delivery-sheet__fact">
          {FRESHNESS_TEXT[d.freshness] ?? `Freshness: ${d.freshness}`}
        </span>
      ) : null}
      {row.blocker !== undefined ? <p className="delivery-sheet__blocker">{row.blocker}</p> : null}
      <RepoChanges
        repo={row.repo}
        changes={row.changes}
        files={d.dirtyFiles}
        total={d.dirtyFileTotal}
      />
    </SlipRow>
  );
}

const STOPPED_TEXT: Readonly<Record<StoppedOutcome, { word: string; glyph: string }>> = {
  merged: { word: 'Merged', glyph: '✓' },
  failed: { word: 'Failed', glyph: '✕' },
  'not-attempted': { word: 'Not attempted', glyph: '–' },
  unknown: { word: 'Unknown', glyph: '?' },
};

function RebaseGuidance({
  rebaseAvailable,
  onStartRebase,
}: {
  rebaseAvailable: boolean;
  onStartRebase(): void;
}) {
  return (
    <div className="delivery-sheet__guidance">
      <p>
        A conflict or a branch behind its base is resolved with a rebase pass; then review Merge
        again.
      </p>
      {rebaseAvailable ? (
        <button type="button" className="operation-sheet__button" onClick={onStartRebase}>
          Start rebase pass
        </button>
      ) : (
        <p>Start rebase pass is not available for this feature right now.</p>
      )}
    </div>
  );
}

// --- The sheet ----------------------------------------------------------------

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
  | { kind: 'failed'; error: CanonicalError; report: MergeFailureReport }
  | { kind: 'uncertain'; error: CanonicalError; message: string }
  | { kind: 'unconfirmed' };

/** Whether this run's last recorded Merge stopped, so the next one is a re-attempt. */
function lastMergeFailed(serverKey: string, featureId: string, run: number): boolean {
  const merges = confirmedSteps(serverKey, featureId, run).filter((step) => step.verb === 'merge');
  const last = merges[merges.length - 1];
  return last !== undefined && !last.accepted;
}

export function MergeSheet({
  serverKey,
  snapshot,
  openedContext,
  openedEffect,
  onDismiss,
  onDelivered,
  onRefresh,
  rebaseAvailable,
  onStartRebase,
}: MergeSheetProps) {
  const featureId = snapshot.id;
  const run = snapshot.activeRun;
  const review = useDeliveryReview({
    serverKey,
    featureId,
    openedContext,
    verb: 'merge',
    openedEffect,
  });
  const [phase, setPhase] = useState<Phase>({ kind: 'review' });
  const [marked, setMarked] = useState<MarkedRow<ScopeRow>[] | null>(null);
  const [commitConsent, setCommitConsent] = useState(false);
  const [revisitAck, setRevisitAck] = useState(false);
  const [reattempt, setReattempt] = useState(() => lastMergeFailed(serverKey, featureId, run));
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

  const resetConsent = useCallback(() => {
    setCommitConsent(false);
    setRevisitAck(false);
  }, []);

  const { retry, recheck, adopt } = review;
  const reviewAgain = useCallback(() => {
    setPhase({ kind: 'review' });
    setMarked(null);
    resetConsent();
    void retry();
  }, [resetConsent, retry]);

  /** Reads the outcome of an accepted Merge; only a refreshed Done completes it. */
  const confirmDone = useCallback(
    async (reviewed: readonly ScopeRow[], label: string) => {
      if (live.current) setPhase({ kind: 'confirming' });
      await onRefreshRef.current();
      const after = await readDeliveryState(featureId);
      if (after === null || after.snapshot.status !== 'Done') {
        if (live.current) {
          setPhase({ kind: 'unconfirmed' });
          setAnnouncement('Merge was accepted, but the feature does not show Done yet.');
        }
        return;
      }
      const step: ConfirmedStep = {
        verb: 'merge',
        label,
        confirmedAt: new Date().toISOString(),
        accepted: true,
        repos: reviewed.map((row) => ({ repo: row.repo, outcome: 'merged' as const })),
        summary: 'Merged every repository into its base branch. The feature is Done.',
      };
      recordConfirmedStep(serverKey, featureId, run, step);
      onDeliveredRef.current({ verb: 'merge', message: MERGE_SUCCESS_MESSAGE, step });
    },
    [featureId, run, serverKey],
  );

  const settleFailure = useCallback(
    async (error: CanonicalError, reviewed: readonly ScopeRow[], label: string) => {
      await onRefreshRef.current();
      const after = await readDeliveryState(featureId);
      const report = mergeFailureReport(reviewed, after?.repos ?? null, error);
      recordConfirmedStep(serverKey, featureId, run, {
        verb: 'merge',
        label,
        confirmedAt: new Date().toISOString(),
        accepted: false,
        repos: report.repos.map((repo) =>
          repo.outcome === 'failed'
            ? { repo: repo.repo, outcome: 'failed' as const, code: error.code, title: error.title }
            : { repo: repo.repo, outcome: repo.outcome },
        ),
        summary:
          report.failing === undefined
            ? 'Merge stopped before finishing. The feature is not Done.'
            : `Merge stopped at ${report.failing}. The feature is not Done.`,
      });
      if (!live.current) return;
      setPhase({ kind: 'failed', error, report });
      setReattempt(true);
      setMarked(null);
      resetConsent();
      setAnnouncement(
        report.failing === undefined
          ? 'Merge stopped before finishing.'
          : `Merge stopped at ${report.failing}.`,
      );
      // Any later attempt stands on a fresh review of the whole scope.
      void retry();
    },
    [featureId, resetConsent, retry, run, serverKey],
  );

  const send = useCallback(
    async (reading: DeliveryReading, reviewed: readonly ScopeRow[], label: string) => {
      const outcome = await runDeliveryAttempt({
        serverKey,
        snapshot: reading.snapshot,
        effect: 'merge',
        targets: mergeTargets(reading.repos).map((repo) => ({
          repo: repo.repo,
          kind: 'merge' as const,
        })),
        request: {
          featureId,
          action: 'merge',
          body: { source_revision: reading.preflight.sourceRevision },
        },
        onSending: () => {
          if (!live.current) return;
          setPhase({ kind: 'sending' });
          setAnnouncement('Merging. It will not be sent twice.');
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
          await onRefreshRef.current();
          if (live.current) {
            setPhase({ kind: outcome.kind, error: outcome.error });
            setAnnouncement(
              outcome.kind === 'stale'
                ? 'The feature changed before Merge ran. Nothing was merged.'
                : `Merge was not accepted. ${outcome.error.summary}`,
            );
          }
          return;
        case 'failed':
          await settleFailure(outcome.error, reviewed, label);
          return;
        case 'uncertain':
          if (outcome.resolved && outcome.verdict.kind === 'applied') {
            await confirmDone(reviewed, label);
            return;
          }
          await onRefreshRef.current();
          if (live.current) {
            setPhase({ kind: 'uncertain', error: outcome.error, message: outcome.verdict.message });
            setAnnouncement('The Merge outcome is unknown. It will not be sent again.');
          }
          return;
        case 'accepted':
          await confirmDone(reviewed, label);
          return;
      }
    },
    [confirmDone, featureId, serverKey, settleFailure],
  );

  const reading = review.state.kind === 'ready' ? review.state.reading : null;
  const shownReading =
    reading ?? (review.state.kind === 'refused' ? (review.state.reading ?? null) : null);
  const rows =
    shownReading === null ? [] : scopeRows(shownReading.snapshot, shownReading.preflight);
  const blockers = blockingRows(rows);
  const consentRequired = changesConsentRequired(rows);
  const label = reattempt ? 'Merge again' : (shownReading?.model.label ?? 'Merge');
  const consentsGiven = (!consentRequired || commitConsent) && (!reattempt || revisitAck);
  const decidable =
    phase.kind === 'review' || phase.kind === 'failed' || phase.kind === 'save-failed';
  const canConfirm =
    reading !== null && decidable && blockers.length === 0 && rows.length > 0 && consentsGiven;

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
      // Closed before sending: nothing is sent.
      if (!live.current) return;
      if (!result.ok) {
        if (result.kind === 'read-failed') {
          setPhase({ kind: 'recheck-failed', error: result.error });
        } else {
          setPhase({ kind: 'refused', reason: result.reason });
          setAnnouncement(result.reason);
        }
        resetConsent();
        focusCancel();
        return;
      }
      const fresh = result.reading;
      const freshRows = scopeRows(fresh.snapshot, fresh.preflight);
      const moved = markRows(reviewed, freshRows, rowSignature);
      if (
        hasMarks(moved) ||
        fresh.preflight.sourceRevision !== reviewedReading.preflight.sourceRevision ||
        fresh.model.effect !== reviewedReading.model.effect
      ) {
        adopt(fresh);
        setMarked(moved);
        resetConsent();
        setPhase({ kind: 'review' });
        setAnnouncement(
          'What Merge would do changed since you reviewed it. Review the marked repositories and confirm again.',
        );
        focusCancel();
        return;
      }
      await send(fresh, freshRows, label);
    } finally {
      inFlight.current = false;
    }
  }, [adopt, canConfirm, focusCancel, label, recheck, resetConsent, send]);

  const dispatched = phase.kind === 'sending' || phase.kind === 'confirming';
  const terminal =
    phase.kind === 'rejected' ||
    phase.kind === 'uncertain' ||
    phase.kind === 'unconfirmed' ||
    phase.kind === 'refused' ||
    phase.kind === 'stale' ||
    phase.kind === 'failed';
  useEffect(() => {
    if (terminal) cancelRef.current?.focus();
  }, [terminal]);

  const busy = phase.kind === 'checking' || dispatched;
  const shownRows: MarkedRow<ScopeRow>[] =
    marked !== null && reading !== null ? marked : rows.map((row) => ({ row }));
  const revision = shownReading?.preflight.sourceRevision;
  const anyBehind = rows.some((row) => row.position === 'behind');
  const reviewHidden =
    phase.kind === 'uncertain' ||
    phase.kind === 'unconfirmed' ||
    phase.kind === 'rejected' ||
    phase.kind === 'stale' ||
    phase.kind === 'confirming';

  return (
    <OperationSheet
      name="Merge locally"
      eyebrow="Merge"
      title={`Merge ${snapshot.name} locally?`}
      target={[
        { label: 'Feature', value: snapshot.name },
        { label: 'Run', value: `Run ${run}` },
        {
          label: 'Repositories',
          value: String(rows.length > 0 ? rows.length : snapshot.repos.length),
        },
        ...(revision === undefined || revision === ''
          ? []
          : [{ label: 'Revision', value: revision.slice(0, 12) }]),
      ]}
      busy={busy}
      announcement={announcement}
      onDismiss={onDismiss}
      footer={
        <>
          {dispatched ? (
            <p className="operation-sheet__footer-note">
              Closing only hides this view. Merge keeps running on the server.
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
          ) : phase.kind === 'rejected' ||
            phase.kind === 'uncertain' ||
            phase.kind === 'unconfirmed' ||
            phase.kind === 'recheck-failed' ? null : (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
              disabled={!canConfirm || busy}
              aria-busy={busy}
            >
              {label}
            </button>
          )}
        </>
      }
    >
      {review.state.kind === 'reading' && !reviewHidden ? (
        <p>Reading every repository Merge would visit…</p>
      ) : null}
      {review.state.kind === 'read-failed' && !reviewHidden ? (
        <ErrorSurface
          error={review.state.error}
          variant="compact"
          caption="What Merge would do could not be read, so Merge is unavailable"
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
          caption="The final check could not be read, so nothing was merged"
          localAction={{ label: 'Retry', onAction: reviewAgain }}
        />
      ) : null}
      {phase.kind === 'refused' ? (
        <p className="operation-sheet__notice" role="status">
          {`${phase.reason} Nothing was merged.`}
        </p>
      ) : null}
      {phase.kind === 'save-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The pending check could not be saved, so Merge was not sent"
        />
      ) : null}
      {phase.kind === 'stale' || phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption={
            phase.kind === 'stale'
              ? 'The feature changed before Merge ran. Nothing was merged, and it will not be sent again'
              : 'Merge was not accepted. Nothing was merged'
          }
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <section className="delivery-sheet__outcome" aria-label="Merge outcome">
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Merge outcome unknown"
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p>
            Which repositories were committed or merged, and whether the feature became Done, is
            unknown. It will not be sent again. The feature keeps this with Check again until the
            outcome is known.
          </p>
        </section>
      ) : null}
      {phase.kind === 'confirming' ? <p>Merge accepted. Reading the refreshed status…</p> : null}
      {phase.kind === 'unconfirmed' ? (
        <section className="delivery-sheet__outcome" aria-label="Merge outcome">
          <p>
            The server accepted Merge, but the refreshed status does not show the feature as Done
            yet, so completion is not confirmed. Merge will not be sent again.
          </p>
          <button
            type="button"
            className="operation-sheet__button"
            onClick={() => void confirmDone(rows, label)}
          >
            Check again
          </button>
        </section>
      ) : null}
      {phase.kind === 'failed' ? (
        <section className="delivery-sheet__outcome" aria-label="Merge outcome">
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption={
              phase.report.failing === undefined
                ? 'Merge stopped before finishing'
                : `Merge stopped at ${phase.report.failing}`
            }
            explain={{ featureName: snapshot.name }}
          />
          {phase.report.refreshed ? null : (
            <p>The refreshed status could not be read, so no merge is confirmed.</p>
          )}
          <RepoSlip label="What Merge did">
            {phase.report.repos.map((repo) => (
              <SlipRow
                key={repo.repo}
                repo={repo.repo}
                word={STOPPED_TEXT[repo.outcome].word}
                glyph={STOPPED_TEXT[repo.outcome].glyph}
                data={repo.outcome}
              >
                <span className="delivery-sheet__pending">{repo.note}</span>
              </SlipRow>
            ))}
          </RepoSlip>
          <p>
            The server stops at the first error and offers no partial merge, so there is nothing to
            select. The feature is not Done. Resolve the problem, then review again: Merge again
            visits every repository.
          </p>
          <RebaseGuidance rebaseAvailable={rebaseAvailable} onStartRebase={onStartRebase} />
        </section>
      ) : null}
      {shownReading !== null && !reviewHidden ? (
        <>
          <p className="delivery-sheet__lede">
            Merge visits every repository below, in this order. In each it commits uncommitted
            changes (“Final changes before merge”), then merges the feature branch into the base
            branch. It stops at the first error. When every repository merges, the feature becomes
            Done.
          </p>
          {marked !== null && hasMarks(marked) ? (
            <p className="operation-sheet__notice" role="status">
              What Merge would do changed since you reviewed it. Review the marked repositories and
              confirm again.
            </p>
          ) : null}
          {blockers.length > 0 ? (
            <div className="operation-sheet__notice" role="status">
              <p>Merge is unavailable until these are resolved:</p>
              <ul>
                {blockers.map((row) => (
                  <li key={row.repo}>{`${row.repo}: ${row.blocker ?? row.word}`}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <ConsequenceGroup
            heading={`Repositories Merge visits (${rows.length})`}
            rail={blockers.length > 0 ? 'warning' : 'neutral'}
          >
            <RepoSlip label="Repositories Merge visits">
              {shownRows.map(({ row, mark }) => (
                <MergeRow key={row.repo} row={row} mark={mark} />
              ))}
            </RepoSlip>
          </ConsequenceGroup>
          {anyBehind && phase.kind !== 'failed' ? (
            <RebaseGuidance rebaseAvailable={rebaseAvailable} onStartRebase={onStartRebase} />
          ) : null}
          {reading !== null && consentRequired ? (
            <Acknowledgment
              label={COMMIT_CONSENT_LABEL}
              detail="Merge commits them as “Final changes before merge” in every repository that has them, including repositories whose changes were not reported."
              checked={commitConsent}
              disabled={busy || !decidable}
              onChange={setCommitConsent}
            />
          ) : null}
          {reading !== null && reattempt ? (
            <Acknowledgment
              label={REVISIT_ACK_LABEL}
              detail="An earlier Merge stopped. There is no partial merge: this attempt starts again from the first repository."
              checked={revisitAck}
              disabled={busy || !decidable}
              onChange={setRevisitAck}
            />
          ) : null}
        </>
      ) : null}
    </OperationSheet>
  );
}
