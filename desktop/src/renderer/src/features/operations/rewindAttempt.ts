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
 * One submitted rewind per feature, held outside the dialog so a cockpit
 * surface change or remount neither loses nor repeats it.
 *
 * A submission exists only after its pending check was recorded; it is sent
 * exactly once. A definitive answer settles it; a lost or ambiguous answer
 * marks the check uncertain and determines the outcome from run history
 * (`determineRewindOutcome`) — never from the run number alone, and never by
 * sending Rewind again. An applied outcome waits here until the dialog or
 * the cockpit claims it for the landing.
 */
import { useEffect, useState } from 'react';
import type {
  CanonicalError,
  FeatureActionResult,
  OperationCheck,
  RunDetailView,
} from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import {
  classifyOperationError,
  clearOperation,
  markUncertain,
  type OperationAdmission,
} from './operationLedger';
import { READ_FAILED_MESSAGE } from './operationVerifiers';
import type { RewindRequest } from './rewindModel';
import { determineRewindOutcome, type RewindDetermination } from './rewindOutcome';

/** What the new run is, as far as the server has shown it. */
export interface RewindOutcome {
  featureId: string;
  sourceRunNumber: number;
  newRunNumber: number;
  /** Canonical warnings from the response; null when the response was lost. */
  warnings: CanonicalError[] | null;
  /** The new run's recorded detail (carried work, backups); null when unread. */
  detail: RunDetailView | null;
}

export type RewindAttemptState =
  | { kind: 'sending' }
  | { kind: 'determining'; error: CanonicalError | null }
  | { kind: 'applied'; outcome: RewindOutcome }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'superseded'; error: CanonicalError | null; message: string }
  | { kind: 'uncertain'; error: CanonicalError | null; message: string };

export interface RewindAttempt {
  serverKey: string;
  featureId: string;
  sourceRun: number;
  request: RewindRequest;
  check: OperationCheck;
  state: RewindAttemptState;
}

const attempts = new Map<string, RewindAttempt>();
const listeners = new Set<() => void>();
/** Owners between recording a check and sending: their check is not orphaned. */
const submitting = new Set<string>();

function keyOf(serverKey: string, featureId: string): string {
  return `${serverKey}\u0000${featureId}`;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function setState(attempt: RewindAttempt, state: RewindAttemptState): void {
  const key = keyOf(attempt.serverKey, attempt.featureId);
  // A dismissed attempt is gone; its late answer has no owner to update.
  if (attempts.get(key) !== attempt) return;
  attempt.state = state;
  notify();
}

export function rewindAttemptFor(serverKey: string, featureId: string): RewindAttempt | undefined {
  return attempts.get(keyOf(serverKey, featureId));
}

/** Re-renders whenever this owner's attempt changes. */
export function useRewindAttempt(serverKey: string, featureId: string): RewindAttempt | undefined {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((tick) => tick + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  const attempt = rewindAttemptFor(serverKey, featureId);
  // Copy so React sees a new value when the state object changes.
  return attempt === undefined ? undefined : { ...attempt };
}

/** Takes the applied outcome exactly once, for whichever surface lands it. */
export function claimRewindOutcome(serverKey: string, featureId: string): RewindOutcome | null {
  const key = keyOf(serverKey, featureId);
  const attempt = attempts.get(key);
  if (attempt?.state.kind !== 'applied') return null;
  attempts.delete(key);
  notify();
  return attempt.state.outcome;
}

/** Forgets a settled attempt the reader dismissed. An in-flight one stays. */
export function dismissRewindAttempt(serverKey: string, featureId: string): void {
  const key = keyOf(serverKey, featureId);
  const attempt = attempts.get(key);
  if (attempt === undefined) return;
  if (attempt.state.kind === 'sending' || attempt.state.kind === 'determining') return;
  attempts.delete(key);
  notify();
}

async function settleFromHistory(
  attempt: RewindAttempt,
  error: CanonicalError | null,
): Promise<void> {
  setState(attempt, { kind: 'determining', error });
  let determination: RewindDetermination;
  try {
    determination = await determineRewindOutcome({
      featureId: attempt.featureId,
      sourceRun: attempt.sourceRun,
      ...attempt.request,
    });
  } catch {
    determination = { kind: 'inconclusive', message: READ_FAILED_MESSAGE };
  }
  if (determination.kind === 'applied') {
    await clearOperation(attempt.check).catch(() => {});
    setState(attempt, {
      kind: 'applied',
      outcome: {
        featureId: attempt.featureId,
        sourceRunNumber: determination.sourceRunNumber,
        newRunNumber: determination.newRunNumber,
        warnings: null,
        detail: determination.successor,
      },
    });
    return;
  }
  if (determination.kind === 'superseded') {
    await clearOperation(attempt.check).catch(() => {});
    setState(attempt, { kind: 'superseded', error, message: determination.message });
    return;
  }
  setState(attempt, { kind: 'uncertain', error, message: determination.message });
}

export interface RewindDispatch {
  serverKey: string;
  featureId: string;
  sourceRun: number;
  sourceRevision: string;
  request: RewindRequest;
  /** The pending check recorded before sending. */
  check: OperationCheck;
  /** Held until the outcome is known and read back; released here. */
  admission: OperationAdmission;
}

/**
 * Sends the rewind once and settles the attempt. Callers must have recorded
 * `check` first; there is no path here that sends again.
 */
export function dispatchRewind(dispatch: RewindDispatch): RewindAttempt {
  const attempt: RewindAttempt = {
    serverKey: dispatch.serverKey,
    featureId: dispatch.featureId,
    sourceRun: dispatch.sourceRun,
    request: dispatch.request,
    check: dispatch.check,
    state: { kind: 'sending' },
  };
  attempts.set(keyOf(dispatch.serverKey, dispatch.featureId), attempt);
  notify();
  void (async () => {
    try {
      let result: FeatureActionResult;
      try {
        result = await window.agentico.executeRewind({
          featureId: dispatch.featureId,
          ...dispatch.request,
          sourceRunNumber: dispatch.sourceRun,
          sourceRevision: dispatch.sourceRevision,
        });
      } catch (raw) {
        const error = parseIpcError(raw);
        if (classifyOperationError(error) === 'rejected') {
          await clearOperation(dispatch.check).catch(() => {});
          setState(attempt, { kind: 'rejected', error });
          return;
        }
        await markUncertain(dispatch.check, error).catch(() => {});
        await settleFromHistory(attempt, error);
        return;
      }
      const newRun = result.newRunNumber;
      if (newRun === undefined || newRun <= dispatch.sourceRun) {
        // Accepted, but without naming the new run: only history can say.
        await settleFromHistory(attempt, null);
        return;
      }
      await clearOperation(dispatch.check).catch(() => {});
      const detail = await window.agentico
        .getRun({ featureId: dispatch.featureId, runNumber: newRun })
        .catch(() => null);
      setState(attempt, {
        kind: 'applied',
        outcome: {
          featureId: dispatch.featureId,
          sourceRunNumber: result.sourceRunNumber ?? dispatch.sourceRun,
          newRunNumber: newRun,
          warnings: result.warnings ?? [],
          detail,
        },
      });
    } finally {
      dispatch.admission.release();
    }
  })();
  return attempt;
}

/**
 * Determines a submission this window did not see answered — a remounted
 * dialog or a relaunch — from its durable check. Read-only.
 */
export function determineRecordedRewind(serverKey: string, check: OperationCheck): void {
  const key = keyOf(serverKey, check.featureId);
  if (submitting.has(key) || attempts.has(key)) return;
  if (check.effect !== 'rewind' || check.rewind === undefined) return;
  const attempt: RewindAttempt = {
    serverKey,
    featureId: check.featureId,
    sourceRun: check.sourceRun,
    request: {
      targetPhase: check.rewind.targetPhase,
      ...(check.rewind.roadmapPhase === undefined
        ? {}
        : { roadmapPhase: check.rewind.roadmapPhase }),
      ...(check.rewind.upgradePipeline === undefined
        ? {}
        : { upgradePipeline: check.rewind.upgradePipeline }),
    },
    check,
    state: { kind: 'determining', error: null },
  };
  attempts.set(key, attempt);
  notify();
  const error: CanonicalError | null =
    check.error === undefined ? null : { ...check.error, class: 'blocking' };
  void settleFromHistory(attempt, error);
}

/** Read-only **Check again** for an uncertain attempt. */
export function recheckRewind(serverKey: string, featureId: string): void {
  const attempt = attempts.get(keyOf(serverKey, featureId));
  if (attempt?.state.kind !== 'uncertain') return;
  void settleFromHistory(attempt, attempt.state.error);
}

/** Re-reads the new run's detail for the landing; never repeats the rewind. */
export async function readRewindDetail(outcome: RewindOutcome): Promise<RewindOutcome> {
  const detail = await window.agentico.getRun({
    featureId: outcome.featureId,
    runNumber: outcome.newRunNumber,
  });
  return { ...outcome, detail };
}

/**
 * Marks a submission in progress (checking, recording, handing off) so its
 * freshly recorded check is not mistaken for one left by a lost reply.
 * Returns the release.
 */
export function holdRewindSubmission(serverKey: string, featureId: string): () => void {
  const key = keyOf(serverKey, featureId);
  submitting.add(key);
  return () => {
    submitting.delete(key);
  };
}

/** Test seam. */
export function resetRewindAttemptsForTests(): void {
  attempts.clear();
  submitting.clear();
  notify();
}
