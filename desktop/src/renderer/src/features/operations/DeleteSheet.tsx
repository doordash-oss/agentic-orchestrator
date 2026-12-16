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
 * Delete, confirmed against the feature and passes just reviewed.
 *
 * The sheet reads the feature, its sessions and its repositories fresh on
 * open, again whenever the server invalidates them and once more immediately
 * before sending. A blocker refuses in place with Refresh; a changed
 * consequence is marked, focus returns to **Keep feature** and consent is
 * asked again. A durable pending check is written before the request goes
 * out and deletion never proceeds without it. Only confirmed completion or
 * the server's own `not_found` removes the feature; a lost reply is checked
 * once, read-only, and a known unfinished deletion stays on the feature
 * until **Continue deletion** resumes the same server operation.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanonicalError,
  DeleteFeatureCascadeResult,
  FeatureSnapshot,
  OperationCheck,
} from '../../../../shared/ipc';
import { buildCanonicalError } from '../../../../shared/errors';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { useReviewEdits } from '../reviewDraft/reviewEditSession';
import {
  buildDeleteImpact,
  deleteButtonLabel,
  deleteEligible,
  impactHeadline,
  impactSignature,
  markImpactChanges,
  repositoryWarning,
  VISIBLE_DIRTY_FILES,
  type DeleteImpact,
} from './deleteImpact';
import { ConsequenceGroup, OperationSheet, type OperationTargetFact } from './OperationSheet';
import { OperationChecksUnread } from './OperationChecksUnread';
import {
  admitOperationAfterRead,
  classifyOperationError,
  clearOperation,
  markIncompleteDeletion,
  markUncertain,
  recordOperation,
} from './operationLedger';
import { verifyOperation } from './operationVerifiers';
import { UnsentReviewEditsGroup, useUnsentReviewEdits } from './UnsentReviewEdits';

type Diagnostics = DeleteFeatureCascadeResult['diagnostics'];

type Phase =
  | { kind: 'reading' }
  | { kind: 'read-failed'; error: CanonicalError }
  | { kind: 'ready' }
  | { kind: 'checking' }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'sending' }
  | { kind: 'refused'; reason: string }
  | { kind: 'checks-unread'; error?: CanonicalError }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'uncertain'; error: CanonicalError; message: string }
  | {
      kind: 'incomplete';
      status: 'cleanup_pending' | 'attention_required';
      operationId: string;
      diagnostics: Diagnostics;
    };

/**
 * Redacted server diagnostics of known unfinished deletions, by check id.
 * Memory only: diagnostics never enter the durable check.
 */
const incompleteDiagnostics = new Map<string, Diagnostics>();

const INVALIDATION_DEBOUNCE_MS = 250;

const INCOMPLETE_STATE: Readonly<Record<'cleanup_pending' | 'attention_required', string>> = {
  cleanup_pending: 'Deletion started, but cleanup is still pending.',
  attention_required: 'Deletion stopped and needs attention before it can finish.',
};

function DiagnosticsList({ diagnostics }: { diagnostics: Diagnostics }) {
  if (diagnostics.length === 0) return <p>The server sent no further details.</p>;
  return (
    <ul className="delete-sheet__diagnostics">
      {diagnostics.map((diagnostic, index) => (
        <li key={`${diagnostic.code ?? ''}:${index}`}>
          {diagnostic.code !== undefined ? <code>{diagnostic.code}</code> : null}
          {diagnostic.code !== undefined && diagnostic.message !== undefined ? ' ' : null}
          {diagnostic.message ?? null}
        </li>
      ))}
    </ul>
  );
}

function RepositoryFiles({
  name,
  files,
  total,
}: {
  name: string;
  files: readonly string[];
  total: number | undefined;
}) {
  if (files.length === 0) return null;
  const visible = files.slice(0, VISIBLE_DIRTY_FILES);
  const rest = files.slice(VISIBLE_DIRTY_FILES);
  const unlisted = Math.max(0, (total ?? files.length) - files.length);
  return (
    <div className="delete-sheet__files">
      <ul aria-label={`Uncommitted files in ${name}`}>
        {visible.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
      {rest.length > 0 ? (
        <details className="operation-ledger__more">
          <summary>{`Show ${rest.length} more in ${name}`}</summary>
          <ul>
            {rest.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {unlisted > 0 ? <p>{`${unlisted} more not listed by the server.`}</p> : null}
    </div>
  );
}

export function DeleteSheet({
  serverKey,
  snapshot,
  continuing,
  onDismiss,
  onDeleted,
  onSettled,
}: {
  serverKey: string;
  /** The feature as shown when Delete was chosen; names the target. */
  snapshot: FeatureSnapshot;
  /** The known unfinished deletion this sheet resumes, if any. */
  continuing?: OperationCheck | undefined;
  onDismiss(): void;
  /**
   * Confirmed completion or authoritative absence. Called even when the
   * cockpit has since unmounted; the shell repairs history and moves the
   * selection only when the deleted feature is still selected.
   */
  onDeleted(featureId: string): void;
  /** The request was answered without deleting; refresh the owner. */
  onSettled(): void;
}) {
  const featureId = snapshot.id;
  const [phase, setPhase] = useState<Phase>({ kind: 'reading' });
  /** The summary the reader consents to (unmarked). */
  const [consented, setConsented] = useState<DeleteImpact | null>(null);
  /** What is on screen: the consented summary with change marks. */
  const [shown, setShown] = useState<DeleteImpact | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const keepRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const live = useRef(true);
  const readGeneration = useRef(0);
  const consentedRef = useRef<DeleteImpact | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const reviewEdits = useReviewEdits();
  const edits = useUnsentReviewEdits(serverKey, [featureId, ...(consented?.passIds ?? [])]);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const focusKeep = useCallback(() => {
    requestAnimationFrame(() => keepRef.current?.focus());
  }, []);

  /** Fresh feature, sessions and repositories; a superseded read resolves null. */
  const readImpact = useCallback(async (): Promise<DeleteImpact | null> => {
    const generation = ++readGeneration.current;
    const [fresh, sessions, repositories] = await Promise.all([
      window.agentico.getFeature(featureId),
      window.agentico.listSessions(),
      // Repository inspection is supplementary: when it cannot be read each
      // repository says so and no worktree revision is sent.
      window.agentico.preflightCompletion({ featureId }).catch(() => null),
    ]);
    if (!live.current || generation !== readGeneration.current) return null;
    return buildDeleteImpact(featureId, { snapshot: fresh, sessions, repositories });
  }, [featureId]);

  /**
   * Adopts a fresh summary. Returns true when its consequences differ from
   * what the reader saw: the differences are marked, focus returns to Keep
   * feature and consent must be given again.
   */
  const adopt = useCallback(
    (fresh: DeleteImpact): boolean => {
      const previous = consentedRef.current;
      consentedRef.current = fresh;
      setConsented(fresh);
      if (previous === null) {
        setShown(fresh);
        return false;
      }
      if (impactSignature(previous) === impactSignature(fresh)) {
        setShown((current) =>
          current === null ? fresh : { ...current, blockers: fresh.blockers },
        );
        return false;
      }
      setShown(markImpactChanges(previous, fresh));
      setAnnouncement('What this deletes changed. Review the marked items and confirm again.');
      focusKeep();
      return true;
    },
    [focusKeep],
  );

  const load = useCallback(async () => {
    if (consentedRef.current === null) setPhase({ kind: 'reading' });
    try {
      const fresh = await readImpact();
      if (fresh === null) return;
      const changed = adopt(fresh);
      setPhase({ kind: 'ready' });
      if (!changed && fresh.blockers.length > 0) setAnnouncement(fresh.blockers[0]!);
    } catch (error) {
      if (!live.current) return;
      setPhase({ kind: 'read-failed', error: parseIpcError(error) });
    }
  }, [adopt, readImpact]);

  useEffect(() => {
    void load();
  }, [load]);

  // Re-read on invalidation of this feature or its passes while the reader
  // is still deciding; never while a request is in flight.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      const passes = consentedRef.current?.passIds ?? [];
      const relevant =
        event.kind === 'resync' ||
        event.featureId === featureId ||
        event.parentId === featureId ||
        (event.featureId !== undefined && passes.includes(event.featureId)) ||
        (event.childId !== undefined && passes.includes(event.childId));
      if (!relevant) return;
      const kind = phaseRef.current.kind;
      if (kind !== 'ready' && kind !== 'read-failed') return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const current = phaseRef.current.kind;
        if (current === 'ready' || current === 'read-failed') void load();
      }, INVALIDATION_DEBOUNCE_MS);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [featureId, load]);

  const finishDeleted = useCallback(
    (deleted: (id: string) => void) => {
      // Unsent review text stays readable from Supervisor on this server.
      reviewEdits.markFeatureDeleted(serverKey, featureId);
      if (live.current) setAnnouncement(`${snapshot.name} was deleted.`);
      deleted(featureId);
    },
    [featureId, reviewEdits, serverKey, snapshot.name],
  );

  const send = useCallback(
    async (impact: DeleteImpact) => {
      const decision = await admitOperationAfterRead(
        { serverKey, featureId },
        impact.passIds,
        continuing === undefined ? {} : { continuing: continuing.id },
      );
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
          reason:
            'Another change to this feature or one of its passes is still being sent or checked.',
        });
        return;
      }
      const { admission } = decision;
      try {
        if (!(await edits.secure())) {
          if (!live.current) return;
          setPhase({ kind: 'ready' });
          setAnnouncement('Unsent review edits could not be saved. Nothing was deleted.');
          return;
        }
        let check: OperationCheck;
        if (continuing !== undefined) {
          check = continuing;
        } else {
          try {
            check = await recordOperation({
              serverKey,
              featureId,
              sourceRun: snapshot.activeRun,
              effect: 'delete',
            });
          } catch (error) {
            if (live.current) setPhase({ kind: 'save-failed', error: parseIpcError(error) });
            return;
          }
        }
        // Captured now: a late answer still reaches the shell that owns
        // history, even after this cockpit unmounted.
        const deleted = onDeletedRef.current;
        const settled = onSettledRef.current;
        setPhase({ kind: 'sending' });
        setAnnouncement(
          continuing === undefined
            ? 'Sending the deletion. It will not be sent twice.'
            : 'Continuing the deletion. It will not be sent twice.',
        );
        let result: DeleteFeatureCascadeResult;
        try {
          result = await window.agentico.deleteFeatureCascade({
            featureId,
            ...(impact.sourceRevision === undefined
              ? {}
              : { sourceRevision: impact.sourceRevision }),
          });
        } catch (raw) {
          const error = parseIpcError(raw);
          if (error.code === 'not_found') {
            // The server's own absence is authoritative.
            await clearOperation(check).catch(() => {});
            finishDeleted(deleted);
            return;
          }
          if (classifyOperationError(error) === 'rejected') {
            // A refused continuation leaves the known unfinished deletion as it was.
            if (continuing === undefined) await clearOperation(check).catch(() => {});
            if (live.current) {
              setPhase({ kind: 'rejected', error });
              setAnnouncement(`The deletion was not accepted. ${error.summary}`);
            }
            settled();
            return;
          }
          let pending = check;
          if (continuing === undefined) {
            await markUncertain(check, error).catch(() => {});
            pending = {
              ...check,
              status: 'uncertain',
              error: { code: error.code, title: error.title, summary: error.summary },
            };
          }
          // One read-only check; never a resend.
          const verdict = await verifyOperation(pending);
          if (verdict.kind === 'applied') {
            await clearOperation(check).catch(() => {});
            finishDeleted(deleted);
            return;
          }
          if (live.current) {
            setPhase({ kind: 'uncertain', error, message: verdict.message });
            setAnnouncement('The deletion outcome is unknown. It will not be sent again.');
          }
          settled();
          return;
        }
        if (result.status === 'completed') {
          await clearOperation(check).catch(() => {});
          finishDeleted(deleted);
          return;
        }
        incompleteDiagnostics.set(check.id, result.diagnostics);
        await markIncompleteDeletion(check, result.operationId, result.status).catch(() => {});
        if (live.current) {
          setPhase({
            kind: 'incomplete',
            status: result.status,
            operationId: result.operationId,
            diagnostics: result.diagnostics,
          });
          setAnnouncement(`${INCOMPLETE_STATE[result.status]} ${snapshot.name} stays visible.`);
        }
        settled();
      } finally {
        admission.release();
      }
    },
    [continuing, edits, featureId, finishDeleted, serverKey, snapshot.activeRun, snapshot.name],
  );

  const confirm = useCallback(async () => {
    const kind = phaseRef.current.kind;
    if (inFlight.current || (kind !== 'ready' && kind !== 'save-failed')) return;
    const reviewed = consentedRef.current;
    if (reviewed === null || reviewed.blockers.length > 0) return;
    inFlight.current = true;
    setPhase({ kind: 'checking' });
    try {
      let fresh: DeleteImpact | null;
      try {
        fresh = await readImpact();
      } catch (error) {
        if (live.current) setPhase({ kind: 'read-failed', error: parseIpcError(error) });
        return;
      }
      if (fresh === null) return;
      const changed = adopt(fresh);
      if (changed || fresh.blockers.length > 0) {
        setPhase({ kind: 'ready' });
        if (!changed) {
          setAnnouncement(fresh.blockers[0]!);
          focusKeep();
        }
        return;
      }
      await send(fresh);
    } finally {
      inFlight.current = false;
    }
  }, [adopt, focusKeep, readImpact, send]);

  // A finished attempt hands focus to Close, never to a vanished control.
  const terminal =
    phase.kind === 'refused' ||
    phase.kind === 'rejected' ||
    phase.kind === 'uncertain' ||
    phase.kind === 'incomplete';
  useEffect(() => {
    if (terminal) keepRef.current?.focus();
  }, [terminal]);

  const busy = phase.kind === 'checking' || phase.kind === 'sending';
  const impact = shown;
  const blocked = impact === null || impact.blockers.length > 0;
  const passes = consented?.passCount ?? 0;
  const title =
    continuing === undefined ? `Delete ${snapshot.name}?` : `Continue deleting ${snapshot.name}?`;
  const target: OperationTargetFact[] = [
    { label: 'Feature', value: snapshot.name },
    { label: 'ID', value: featureId },
    {
      label: 'Scope',
      value:
        passes === 0 ? 'Feature only' : `Feature and ${passes} ${passes === 1 ? 'pass' : 'passes'}`,
    },
    ...(continuing?.serverOperationId === undefined
      ? []
      : [{ label: 'Operation', value: continuing.serverOperationId }]),
  ];

  return (
    <OperationSheet
      name={title}
      eyebrow={continuing === undefined ? 'Delete' : 'Continue deletion'}
      title={title}
      target={target}
      tone="destructive"
      busy={busy}
      announcement={announcement}
      onDismiss={onDismiss}
      footer={
        <>
          <button
            ref={keepRef}
            type="button"
            className="operation-sheet__button"
            onClick={onDismiss}
            disabled={busy}
            data-initial-focus
          >
            {terminal ? 'Close' : 'Keep feature'}
          </button>
          {terminal ? null : phase.kind === 'save-failed' ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
            >
              Retry saving
            </button>
          ) : (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--destructive"
              onClick={() => void confirm()}
              disabled={busy || phase.kind !== 'ready' || blocked}
              aria-busy={busy}
            >
              {deleteButtonLabel(consented, continuing !== undefined)}
            </button>
          )}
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
      {phase.kind === 'incomplete' ? (
        <section className="delete-sheet__outcome" aria-label="Deletion state">
          <p>
            <strong>{INCOMPLETE_STATE[phase.status]}</strong> {snapshot.name} stays visible until
            the server confirms it is gone.
          </p>
          <DiagnosticsList diagnostics={phase.diagnostics} />
          <p>
            Close this to return to the feature. Its status shows this deletion with Check again,
            which only reads the server. When the blockers clear, Continue deletion resumes this
            same operation ({phase.operationId}); nothing is sent until you confirm it.
          </p>
        </section>
      ) : null}
      {phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The deletion was not accepted"
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <>
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Deletion outcome unknown"
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p>
            The deletion will not be sent again. The feature keeps this status with Check again
            until the outcome is known.
          </p>
        </>
      ) : null}
      {phase.kind === 'save-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The pending check could not be saved, so nothing was deleted"
        />
      ) : null}
      {phase.kind === 'reading' ? <p>Reading what this deletion would remove…</p> : null}
      {phase.kind === 'read-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="What this deletion removes could not be read, so Delete is unavailable"
          localAction={{ label: 'Refresh', onAction: () => void load() }}
        />
      ) : null}
      {impact !== null && phase.kind !== 'incomplete' && phase.kind !== 'read-failed' ? (
        <>
          <p className="delete-sheet__headline">{impactHeadline(impact)}</p>
          {impact.projectionProblem ? (
            // The catalog's fail-closed warning; the specific reasons follow.
            <ErrorSurface
              error={buildCanonicalError('E_IMPACT_PROJECTION_STALE')}
              variant="compact"
            />
          ) : null}
          {impact.blockers.length > 0 ? (
            <div className="operation-sheet__notice delete-sheet__blockers" role="status">
              <p>Delete is unavailable:</p>
              <ul>
                {impact.blockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
              <button
                type="button"
                className="operation-sheet__button"
                onClick={() => void load()}
                disabled={busy}
              >
                Refresh
              </button>
            </div>
          ) : null}
          {continuing !== undefined ? (
            <p>
              This resumes the unfinished deletion the server already knows about. What remains is
              listed below.
            </p>
          ) : null}
          {impact.mode === 'cascade' ? (
            <p>Passes are deleted with the feature, not discarded: no pass history is kept.</p>
          ) : null}
          {impact.groups.map((group) => (
            <ConsequenceGroup
              key={group.key}
              heading={`${group.heading} (${group.entries.filter((entry) => entry.mark !== 'removed').length})`}
              rail={group.rail}
              entries={group.entries}
              empty={group.empty}
            />
          ))}
          <ConsequenceGroup
            heading={`Repositories (${impact.repositories.filter((repository) => repository.mark !== 'removed').length})`}
            rail="warning"
            entries={impact.repositories.map((repository) => ({
              key: `repository:${repository.name}`,
              primary:
                repository.branch === undefined
                  ? repository.name
                  : `${repository.name} · ${repository.branch}`,
              secondary: repositoryWarning(repository),
              ...(repository.mark === undefined ? {} : { mark: repository.mark }),
            }))}
            empty="No repositories are attached."
          >
            {impact.repositories.map((repository) =>
              repository.inspection.kind === 'dirty' ? (
                <RepositoryFiles
                  key={repository.name}
                  name={repository.name}
                  files={repository.inspection.files}
                  total={repository.inspection.total}
                />
              ) : null,
            )}
          </ConsequenceGroup>
          <UnsentReviewEditsGroup
            state={edits}
            operation="delete"
            onRetry={() => void edits.secure()}
          />
        </>
      ) : null}
    </OperationSheet>
  );
}

/**
 * The owner-side continuation of a known unfinished deletion, for the
 * unresolved-check notice's `extraAction`. It offers **Continue deletion**
 * only for the same server operation on an eligible parent; otherwise it
 * names the next step. It never sends anything itself.
 */
export function ContinueDeletionAction({
  check,
  snapshot,
  onOpen,
}: {
  check: OperationCheck;
  snapshot: FeatureSnapshot;
  onOpen(check: OperationCheck): void;
}) {
  if (
    check.effect !== 'delete' ||
    check.status !== 'incomplete' ||
    check.serverOperationId === undefined ||
    check.featureId !== snapshot.id
  ) {
    return null;
  }
  const diagnostics = incompleteDiagnostics.get(check.id) ?? [];
  const eligible = snapshot.parentId === undefined && deleteEligible(snapshot);
  const reason = snapshot.actions.find((action) => action.id === 'delete')?.disabledReasons[0]
    ?.message;
  return (
    <>
      {eligible ? (
        <button
          type="button"
          className="operation-sheet__button operation-sheet__button--destructive"
          onClick={() => onOpen(check)}
        >
          Continue deletion
        </button>
      ) : (
        <p className="operation-check__next-step">
          {reason === undefined
            ? 'Continue deletion becomes available once the server allows Delete again.'
            : `Continue deletion becomes available once the server allows Delete again: ${reason}`}
        </p>
      )}
      {diagnostics.length > 0 ? (
        <details className="operation-ledger__more operation-check__diagnostics">
          <summary>{`Server details (${diagnostics.length})`}</summary>
          <DiagnosticsList diagnostics={diagnostics} />
        </details>
      ) : null}
    </>
  );
}

/** Test seam: forgets remembered diagnostics. */
export function resetDeleteSheetForTests(): void {
  incompleteDiagnostics.clear();
}
