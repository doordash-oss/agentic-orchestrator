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
 * Read-only checks that decide whether an uncertain operation took effect.
 *
 * Each verifier reads fresh server state and returns one of three answers.
 * Only positive evidence resolves a check: an unchanged snapshot, elapsed
 * time or a failed read is always inconclusive. Verifiers never dispatch,
 * and they report what is now true ("The run is stopped") without claiming
 * which client caused it.
 */
import type { FeatureSnapshot, OperationCheck, SessionSummary } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import { isTerminalSessionStatus } from '../liveCohort';
import { verifyRewind } from './rewindOutcome';
import { DELIVERY_VERIFIERS } from '../delivery/deliveryVerifiers';
import { PASS_VERIFIERS } from '../refactor/passVerifiers';

export type VerifyOutcome =
  /** The requested effect is verified; the check can be cleared. */
  | { kind: 'applied'; message: string }
  /** A different, later state supersedes the request; the check can be cleared. */
  | { kind: 'superseded'; message: string }
  /**
   * Nothing proves either way; the check stays. A lost pass launch may name
   * a candidate the reader can inspect and explicitly confirm.
   */
  | { kind: 'inconclusive'; message: string; candidate?: PassCandidate };

/** A pass that appeared after a lost launch reply: never proof by itself. */
export interface PassCandidate {
  id: string;
  name: string;
  /** False when the candidate is already closed. */
  active: boolean;
}

export const READ_FAILED_MESSAGE =
  'The server could not be read, so the outcome is still unknown. Nothing was sent again.';

/** Live sessions for one feature's run: the work a Stop interrupts. */
export function liveSessionsFor(
  sessions: readonly SessionSummary[],
  featureId: string,
  runNumber: number,
): SessionSummary[] {
  return sessions.filter(
    (session) =>
      session.featureId === featureId &&
      session.runNumber === runNumber &&
      !isTerminalSessionStatus(session.status),
  );
}

function actionEnabled(snapshot: FeatureSnapshot, id: string): boolean {
  return snapshot.actions.find((action) => action.id === id)?.enabled === true;
}

async function verifyStop(check: OperationCheck): Promise<VerifyOutcome> {
  const [snapshot, sessions] = await Promise.all([
    window.agentico.getFeature(check.featureId),
    window.agentico.listSessions(),
  ]);
  if (snapshot.activeRun !== check.sourceRun) {
    return {
      kind: 'superseded',
      message: `Run ${check.sourceRun} is no longer current; Run ${snapshot.activeRun} is.`,
    };
  }
  const live = liveSessionsFor(sessions, check.featureId, check.sourceRun);
  if (!actionEnabled(snapshot, 'pause-stop') && live.length === 0) {
    return {
      kind: 'applied',
      message: `Run ${check.sourceRun} is stopped. No sessions are running.`,
    };
  }
  return {
    kind: 'inconclusive',
    message:
      live.length === 0
        ? 'The server still offers Stop for this run, so it may not have stopped.'
        : `${live.length} ${live.length === 1 ? 'session is' : 'sessions are'} still running.`,
  };
}

/** Clock disagreement tolerated between this machine and the server. */
const CLOCK_SKEW_MS = 60_000;

async function verifyRestart(check: OperationCheck): Promise<VerifyOutcome> {
  const [snapshot, sessions] = await Promise.all([
    window.agentico.getFeature(check.featureId),
    window.agentico.listSessions(),
  ]);
  if (snapshot.activeRun !== check.sourceRun) {
    return {
      kind: 'superseded',
      message: `Run ${check.sourceRun} is no longer current; Run ${snapshot.activeRun} is.`,
    };
  }
  // Only newly observed work proves a rerun: a live session in the same run
  // that started after the request was recorded. An unchanged failure or a
  // quiet snapshot proves nothing either way.
  const since = Date.parse(check.recordedAt) - CLOCK_SKEW_MS;
  const fresh = liveSessionsFor(sessions, check.featureId, check.sourceRun).filter(
    (session) => Date.parse(session.startedAt) >= since,
  );
  if (fresh.length > 0) {
    return {
      kind: 'applied',
      message: `${snapshot.currentPhase} is running again in Run ${check.sourceRun}.`,
    };
  }
  return {
    kind: 'inconclusive',
    message: 'No new work has started in this run yet, so the restart is not confirmed.',
  };
}

async function verifyDelete(check: OperationCheck): Promise<VerifyOutcome> {
  try {
    await window.agentico.getFeature(check.featureId);
  } catch (error) {
    // Only the server's own not_found is authoritative absence.
    if (parseIpcError(error).code === 'not_found') {
      return { kind: 'applied', message: 'The feature is deleted.' };
    }
    throw error;
  }
  return {
    kind: 'inconclusive',
    message:
      check.status === 'incomplete'
        ? 'The feature is still present while its deletion finishes.'
        : 'The feature is still present, so the deletion may not have started.',
  };
}

const VERIFIERS: Readonly<
  Record<OperationCheck['effect'], (check: OperationCheck) => Promise<VerifyOutcome>>
> = {
  stop: verifyStop,
  restart: verifyRestart,
  'restart-extend': verifyRestart,
  delete: verifyDelete,
  rewind: verifyRewind,
  ...DELIVERY_VERIFIERS,
  ...PASS_VERIFIERS,
};

/** Runs the read-only check for `check`; a failed read is inconclusive, never a retry. */
export async function verifyOperation(check: OperationCheck): Promise<VerifyOutcome> {
  try {
    return await VERIFIERS[check.effect](check);
  } catch {
    return { kind: 'inconclusive', message: READ_FAILED_MESSAGE };
  }
}
