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
 * Discard pass: removes one pass and nothing else. It is separate from
 * stopping a run (which keeps the work) and from deleting the parent (which
 * removes everything).
 *
 * The review is read fresh on opening and again immediately before the
 * single send. A changed impact clears the acknowledgment and asks for
 * another look; a replacement pass can never inherit consent because the
 * subject is part of what was reviewed. Keep the pass is focused first, and
 * Escape or Keep before dispatch sends nothing.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, DiscardRefactorChildResult } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { buildCanonicalError } from '../../../../shared/errors';
import { parseIpcError } from '../../wizard/ipcError';
import { impactSignature, markImpactChanges, repositoryWarning } from '../operations/deleteImpact';
import { OperationChecksUnread } from '../operations/OperationChecksUnread';
import {
  admitOperationAfterRead,
  classifyOperationError,
  clearOperation,
  markUncertain,
  recordOperation,
} from '../operations/operationLedger';
import { ConsequenceGroup, OperationSheet } from '../operations/OperationSheet';
import { holdAutoStart } from './passAutoStart';
import { buildDiscardImpact, type DiscardImpact } from './discardImpact';

type Phase =
  | { kind: 'reading' }
  | { kind: 'read-failed'; error: CanonicalError }
  | { kind: 'ready' }
  | { kind: 'checking' }
  | { kind: 'sending' }
  | { kind: 'refused'; reason: string }
  | { kind: 'checks-unread'; error?: CanonicalError }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'result'; result: DiscardRefactorChildResult }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'uncertain'; error: CanonicalError };

export interface DiscardPassOutcome {
  childId: string;
  childName: string;
  status: DiscardRefactorChildResult['status'];
  message: string;
}

const RESULT_HEADLINE: Readonly<Record<DiscardRefactorChildResult['status'], string>> = {
  completed: 'The pass is discarded.',
  draining: 'Discarding: the pass’s sessions are stopping.',
  attention: 'The discard needs attention before it can finish.',
  retry: 'The discard did not finish. Review it again to continue.',
};

export function DiscardPassSheet({
  serverKey,
  parentId,
  childId,
  childName,
  parentName,
  pendingRequests,
  onClose,
  onSettled,
}: {
  serverKey: string;
  parentId: string;
  childId: string;
  childName: string;
  parentName: string;
  /** Actionable requests this pass owns; they close unanswered. */
  pendingRequests: number;
  onClose(): void;
  /** The server answered; the owner refreshes both records. */
  onSettled(outcome: DiscardPassOutcome): void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'reading' });
  const [impact, setImpact] = useState<DiscardImpact | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const reviewed = useRef<DiscardImpact | null>(null);
  const readGeneration = useRef(0);
  const live = useRef(true);
  const opener = useRef<Element | null>(
    typeof document === 'undefined' ? null : document.activeElement,
  );

  // An unsent automatic start waits while the discard is under review.
  useEffect(() => {
    live.current = true;
    holdAutoStart(serverKey, childId, true);
    return () => {
      live.current = false;
      holdAutoStart(serverKey, childId, false);
    };
  }, [childId, serverKey]);

  const read = useCallback(async (): Promise<DiscardImpact | null> => {
    const generation = ++readGeneration.current;
    try {
      const [parent, child, sessions, repositories] = await Promise.all([
        window.agentico.getFeature(parentId),
        window.agentico.getFeature(childId),
        window.agentico.listSessions(),
        window.agentico.preflightCompletion({ featureId: childId }).catch(() => null),
      ]);
      if (!live.current || generation !== readGeneration.current) return null;
      return buildDiscardImpact(parentId, childId, { parent, child, sessions, repositories });
    } catch (error) {
      if (!live.current || generation !== readGeneration.current) return null;
      setPhase({ kind: 'read-failed', error: parseIpcError(error) });
      return null;
    }
  }, [childId, parentId]);

  /** Reads fresh; a changed impact is marked and withdraws the acknowledgment. */
  const load = useCallback(async (): Promise<DiscardImpact | null> => {
    const next = await read();
    if (next === null) return null;
    const previous = reviewed.current;
    if (previous !== null && impactSignature(previous) !== impactSignature(next)) {
      setImpact({ ...next, ...markImpactChanges(previous, next) } as DiscardImpact);
      setAcknowledged(false);
      setAnnouncement('What the discard removes changed. Review it again.');
    } else {
      setImpact(next);
    }
    reviewed.current = next;
    setPhase({ kind: 'ready' });
    return next;
  }, [read]);

  useEffect(() => {
    void load();
  }, [load]);

  const close = () => {
    onClose();
    if (opener.current instanceof HTMLElement && opener.current.isConnected) {
      opener.current.focus();
    }
  };

  const confirm = async () => {
    if (!acknowledged || impact === null || impact.blockers.length > 0) return;
    const seen = reviewed.current;
    setPhase({ kind: 'checking' });
    const fresh = await load();
    if (fresh === null || seen === null) return;
    if (impactSignature(seen) !== impactSignature(fresh) || fresh.blockers.length > 0) return;
    const decision = await admitOperationAfterRead({ serverKey, featureId: childId }, [parentId]);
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
        reason: 'Another change to this pass or its parent is still being sent or checked.',
      });
      return;
    }
    const { admission } = decision;
    try {
      let check;
      try {
        const parentRun = (await window.agentico.getFeature(parentId)).activeRun;
        check = await recordOperation({
          serverKey,
          featureId: parentId,
          passId: childId,
          sourceRun: parentRun,
          effect: 'discard-pass',
        });
      } catch (error) {
        setPhase({ kind: 'save-failed', error: parseIpcError(error) });
        return;
      }
      setPhase({ kind: 'sending' });
      try {
        const result = await window.agentico.discardRefactorChild({ childId });
        await clearOperation(check).catch(() => {});
        if (!live.current) return;
        setPhase({ kind: 'result', result });
        setAnnouncement(RESULT_HEADLINE[result.status]);
        onSettled({ childId, childName, status: result.status, message: result.result });
      } catch (raw) {
        const error = parseIpcError(raw);
        if (classifyOperationError(error) === 'uncertain') {
          await markUncertain(check, error).catch(() => {});
          if (live.current) setPhase({ kind: 'uncertain', error });
        } else {
          await clearOperation(check).catch(() => {});
          if (live.current) setPhase({ kind: 'rejected', error });
        }
      }
    } finally {
      admission.release();
    }
  };

  const busy = phase.kind === 'sending' || phase.kind === 'checking';
  const settled = phase.kind === 'result' || phase.kind === 'uncertain';
  const blocked = impact === null || impact.blockers.length > 0;
  const title = `Discard ${childName}?`;

  return (
    <OperationSheet
      name="Discard pass"
      eyebrow="Discard pass"
      title={title}
      target={[
        { label: 'Pass', value: childName },
        { label: 'Parent', value: `${parentName} · kept` },
      ]}
      tone="destructive"
      busy={busy}
      announcement={announcement}
      onDismiss={close}
      footer={
        <>
          <button
            type="button"
            className="operation-sheet__button"
            onClick={close}
            disabled={busy}
            data-initial-focus
          >
            {settled ? 'Close' : 'Keep the pass'}
          </button>
          {settled ? null : phase.kind === 'save-failed' ? (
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
              disabled={busy || blocked || !acknowledged || phase.kind === 'reading'}
              aria-busy={busy}
            >
              {phase.kind === 'sending' ? 'Discarding…' : 'Discard pass'}
            </button>
          )}
        </>
      }
    >
      <p className="discard-pass__lead">
        <strong>This permanently removes the pass’s work and cannot be undone.</strong> {parentName}{' '}
        keeps its delivered work, its records and its pass history. Stopping a run keeps work;
        deleting {parentName} would remove everything — this does neither.
      </p>
      {phase.kind === 'reading' ? <p role="status">Reading what the discard removes…</p> : null}
      {phase.kind === 'read-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="What the discard removes could not be read, so Discard pass is unavailable"
          localAction={{ label: 'Refresh', onAction: () => void load() }}
        />
      ) : null}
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
      {phase.kind === 'save-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The pending check could not be saved, so nothing was discarded"
        />
      ) : null}
      {phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The discard was not accepted"
          explain={{ featureName: childName }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <section className="discard-pass__outcome" aria-label="Discard state">
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Discard outcome unknown"
            explain={{ featureName: childName }}
          />
          <p>
            The discard will not be sent again. The pass keeps a status with Check again, which only
            reads the server, until the outcome is known. Closing this does not cancel anything.
          </p>
        </section>
      ) : null}
      {phase.kind === 'result' ? (
        <section className="discard-pass__outcome" aria-label="Discard state">
          <p>
            <strong>{RESULT_HEADLINE[phase.result.status]}</strong> {phase.result.result}
          </p>
          {phase.result.status === 'retry' || phase.result.status === 'attention' ? (
            <p>
              {childName} stays listed under {parentName} until the server finishes. Continuing
              needs a fresh review and confirmation; nothing repeats on its own.
            </p>
          ) : null}
          {phase.result.status === 'retry' ? (
            <button
              type="button"
              className="operation-sheet__button"
              onClick={() => {
                reviewed.current = null;
                setAcknowledged(false);
                setPhase({ kind: 'reading' });
                void load();
              }}
            >
              Review again
            </button>
          ) : null}
        </section>
      ) : null}
      {impact !== null && !settled && phase.kind !== 'read-failed' ? (
        <>
          {impact.projectionProblem ? (
            <ErrorSurface
              error={buildCanonicalError('E_IMPACT_PROJECTION_STALE')}
              variant="compact"
            />
          ) : null}
          {impact.blockers.length > 0 ? (
            <div className="operation-sheet__notice" role="status">
              <p>Discard pass is unavailable:</p>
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
          <ul className="discard-pass__effects">
            <li>
              {impact.liveSessions === 0
                ? 'No sessions are running for this pass.'
                : `${impact.liveSessions} running ${impact.liveSessions === 1 ? 'session stops' : 'sessions stop'}.`}
            </li>
            <li>
              {pendingRequests === 0
                ? 'No requests from this pass are waiting.'
                : `${pendingRequests} waiting ${pendingRequests === 1 ? 'request closes' : 'requests close'} unanswered.`}
            </li>
            {impact.integrationApplied ? (
              <li>
                Integration already applied to {parentName} is rolled back where it is safe to do
                so; anything that cannot be rolled back is reported.
              </li>
            ) : null}
            <li>Unsaved review edits for this pass are lost with it.</li>
            <li>A preserved diff of the pass is kept only on a best-effort basis.</li>
          </ul>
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
            heading={`Local changes by repository (${impact.repositories.length})`}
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
          />
          <div className="delivery-sheet__ack">
            <label>
              <input
                type="checkbox"
                checked={acknowledged}
                disabled={busy || blocked}
                onChange={(event) => setAcknowledged(event.target.checked)}
              />
              <span>I understand the pass’s work may be lost.</span>
            </label>
          </div>
        </>
      ) : null}
    </OperationSheet>
  );
}
