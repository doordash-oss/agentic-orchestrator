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
 * Stop, confirmed against what it actually interrupts.
 *
 * The sheet reads the owner and its live sessions fresh on open and again
 * immediately before sending. A changed owner, effect or eligibility refuses
 * in place; a changed session list — even at the same count — shows arrivals
 * and departures, returns focus to **Keep running** and asks again. A durable
 * pending check is written before the request goes out; a lost reply is
 * checked once, read-only, and otherwise left as an unresolved status on the
 * feature. Nothing here ever sends Stop twice.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, FeatureSnapshot, SessionSummary } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { displayPhaseLabel } from '../featureView';
import { ConsequenceGroup, OperationSheet, type OperationTargetFact } from './OperationSheet';
import { OperationChecksUnread } from './OperationChecksUnread';
import {
  admitOperationAfterRead,
  classifyOperationError,
  clearOperation,
  markUncertain,
  recordOperation,
} from './operationLedger';
import { liveSessionsFor, verifyOperation } from './operationVerifiers';
import { membershipChanged, recheckOwner, stopSessionEntries } from './stopModel';

const STOP_EFFECT = 'pause-stop:stop';

type Phase =
  | { kind: 'reading' }
  | { kind: 'read-failed'; error: CanonicalError }
  | { kind: 'refused'; reason: string }
  | { kind: 'checks-unread'; error?: CanonicalError }
  | { kind: 'ready' }
  | { kind: 'checking' }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'sending' }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'uncertain'; error: CanonicalError; message: string };

export interface StopOutcome {
  /** What is now verified, phrased without claiming who caused it. */
  message: string;
  /** False when the outcome is unknown and a check stays on the feature. */
  settled: boolean;
}

export function StopSheet({
  serverKey,
  snapshot: offered,
  openedContext,
  onDismiss,
  onSettled,
  onRefresh,
}: {
  serverKey: string;
  /** The owner as shown when Stop was chosen; names the target. */
  snapshot: FeatureSnapshot;
  /** `featureCommandContextOf` at the moment Stop was chosen. */
  openedContext: string;
  onDismiss(): void;
  /** The request was answered (or checked); the owner refreshes. */
  onSettled(outcome: StopOutcome): void;
  /** The server answered without settling (a rejection or an unknown outcome): refresh the page behind. */
  onRefresh?(): void;
}) {
  // The target is fixed when the sheet opens; a refresh behind it never retargets it.
  const [snapshot] = useState(offered);
  const featureId = snapshot.id;
  const [phase, setPhase] = useState<Phase>({ kind: 'reading' });
  const [shown, setShown] = useState<SessionSummary[]>([]);
  const [previous, setPrevious] = useState<SessionSummary[] | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const keepRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const live = useRef(true);
  const readGeneration = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  /** Fresh owner + sessions; a stale read for an older request is ignored. */
  const readTarget = useCallback(async () => {
    const generation = ++readGeneration.current;
    const [fresh, sessions] = await Promise.all([
      window.agentico.getFeature(featureId),
      window.agentico.listSessions(),
    ]);
    if (!live.current || generation !== readGeneration.current) return null;
    return { fresh, sessions: liveSessionsFor(sessions, featureId, fresh.activeRun) };
  }, [featureId]);

  const load = useCallback(async () => {
    setPhase({ kind: 'reading' });
    try {
      const read = await readTarget();
      if (read === null) return;
      const check = recheckOwner(
        serverKey,
        openedContext,
        read.fresh,
        'feature.pause-stop',
        STOP_EFFECT,
      );
      if (!check.ok) {
        setPhase({ kind: 'refused', reason: check.reason });
        setAnnouncement(check.reason);
        return;
      }
      setShown(read.sessions);
      setPrevious(null);
      setPhase({ kind: 'ready' });
    } catch (error) {
      if (!live.current) return;
      setPhase({ kind: 'read-failed', error: parseIpcError(error) });
    }
  }, [openedContext, readTarget, serverKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const send = useCallback(
    async (options: { withoutCheck: boolean }) => {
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
        let check = null;
        if (!options.withoutCheck) {
          try {
            check = await recordOperation({
              serverKey,
              featureId,
              ...(snapshot.parentId === undefined ? {} : { passId: featureId }),
              sourceRun: snapshot.activeRun,
              effect: 'stop',
            });
          } catch (error) {
            if (live.current) setPhase({ kind: 'save-failed', error: parseIpcError(error) });
            return;
          }
        }
        setPhase({ kind: 'sending' });
        setAnnouncement('Sending Stop…');
        try {
          await window.agentico.dispatchFeatureAction({ featureId, action: 'pause-stop' });
        } catch (raw) {
          const error = parseIpcError(raw);
          if (classifyOperationError(error) === 'rejected') {
            if (check !== null) await clearOperation(check).catch(() => {});
            if (live.current) setPhase({ kind: 'rejected', error });
            onRefresh?.();
            setAnnouncement(`Stop was not accepted. ${error.summary}`);
            return;
          }
          if (check !== null) await markUncertain(check, error).catch(() => {});
          const verdict =
            check === null
              ? { kind: 'inconclusive' as const, message: 'The outcome could not be checked.' }
              : await verifyOperation(check);
          if (verdict.kind !== 'inconclusive' && check !== null) {
            await clearOperation(check).catch(() => {});
            onSettled({ message: verdict.message, settled: true });
            return;
          }
          if (live.current) setPhase({ kind: 'uncertain', error, message: verdict.message });
          onRefresh?.();
          setAnnouncement('The Stop outcome is unknown. It will not be sent again.');
          return;
        }
        if (check !== null) await clearOperation(check).catch(() => {});
        // The request was accepted; report what is actually true now.
        const after = await window.agentico.getFeature(featureId).catch(() => null);
        onSettled({
          message:
            after === null
              ? 'Stop accepted. The feature could not be refreshed yet.'
              : `Stop accepted. ${after.name} is ${after.status.toLowerCase()}.`,
          settled: true,
        });
      } finally {
        admission.release();
      }
    },
    [featureId, onRefresh, onSettled, serverKey, snapshot.activeRun, snapshot.parentId],
  );

  const confirm = useCallback(
    async (options: { withoutCheck: boolean } = { withoutCheck: false }) => {
      if (inFlight.current || (phase.kind !== 'ready' && phase.kind !== 'save-failed')) return;
      inFlight.current = true;
      setPhase({ kind: 'checking' });
      try {
        let read;
        try {
          read = await readTarget();
        } catch (error) {
          if (live.current) setPhase({ kind: 'read-failed', error: parseIpcError(error) });
          return;
        }
        if (read === null) return;
        const check = recheckOwner(
          serverKey,
          openedContext,
          read.fresh,
          'feature.pause-stop',
          STOP_EFFECT,
        );
        if (!check.ok) {
          setPhase({ kind: 'refused', reason: check.reason });
          setAnnouncement(check.reason);
          return;
        }
        if (membershipChanged(shown, read.sessions)) {
          setPrevious(shown);
          setShown(read.sessions);
          setPhase({ kind: 'ready' });
          setAnnouncement('The running sessions changed. Review the list and confirm again.');
          requestAnimationFrame(() => keepRef.current?.focus());
          return;
        }
        await send(options);
      } finally {
        inFlight.current = false;
      }
    },
    [openedContext, phase.kind, readTarget, send, serverKey, shown],
  );

  const busy = phase.kind === 'checking' || phase.kind === 'sending';
  const noun = snapshot.parentId === undefined ? 'feature' : 'pass';
  const target: OperationTargetFact[] = [
    { label: snapshot.parentId === undefined ? 'Feature' : 'Pass', value: snapshot.name },
    { label: 'Run', value: `Run ${snapshot.activeRun}` },
    { label: 'Phase', value: displayPhaseLabel(snapshot.currentPhase) },
  ];
  const count = shown.length;

  return (
    <OperationSheet
      name={`Stop ${snapshot.name}?`}
      eyebrow="Stop"
      title={`Stop ${snapshot.name}?`}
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
            {phase.kind === 'rejected' || phase.kind === 'uncertain' || phase.kind === 'refused'
              ? 'Close'
              : 'Keep running'}
          </button>
          {phase.kind === 'save-failed' ? (
            <>
              <button
                type="button"
                className="operation-sheet__button"
                onClick={() => void confirm()}
              >
                Retry saving
              </button>
              <button
                type="button"
                className="operation-sheet__button operation-sheet__button--destructive"
                onClick={() => void confirm({ withoutCheck: true })}
              >
                Stop without saving the check
              </button>
            </>
          ) : phase.kind === 'ready' || busy ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--destructive"
              onClick={() => void confirm()}
              disabled={busy}
              aria-busy={busy}
            >
              {`Stop ${noun}`}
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
        Stop interrupts the work running now and ends further phase work in Run {snapshot.activeRun}{' '}
        until you resume it. Pending help and permission requests from these sessions are cleared.
        Their transcripts stay available to read.
      </p>
      {phase.kind === 'reading' ? (
        <p aria-live="polite">Reading the sessions this Stop would interrupt…</p>
      ) : phase.kind === 'read-failed' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="The running sessions could not be read, so Stop is unavailable"
          localAction={{ label: 'Retry', onAction: () => void load() }}
        />
      ) : phase.kind !== 'refused' ? (
        <ConsequenceGroup
          heading={`Interrupts ${count} live ${count === 1 ? 'session' : 'sessions'}`}
          rail="removed"
          entries={stopSessionEntries(shown, previous)}
          empty={`No sessions are running right now. Stop still prevents further phase work in Run ${snapshot.activeRun}.`}
        />
      ) : null}
      {phase.kind === 'save-failed' ? (
        <>
          <ErrorSurface error={phase.error} variant="compact" />
          <p className="operation-sheet__notice">
            Without the saved check, protection against sending Stop twice lasts only while the app
            stays open. If the app quits before the server answers, the outcome will not be checked
            automatically.
          </p>
        </>
      ) : null}
      {phase.kind === 'rejected' ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="Stop was not accepted"
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <>
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Stop outcome unknown"
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p>
            Stop will not be sent again. The feature keeps this status with Check again until the
            outcome is known.
          </p>
        </>
      ) : null}
    </OperationSheet>
  );
}
