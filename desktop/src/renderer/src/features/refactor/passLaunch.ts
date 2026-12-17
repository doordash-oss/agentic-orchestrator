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
 * The launch safeguards shared by rebase, refactor and review-feedback
 * passes. One attempt:
 *
 * 1. is admitted only when no other operation is in flight or unresolved
 *    for the parent or its current pass;
 * 2. rechecks the originating server, the parent, its run and the launch
 *    action with a fresh read immediately before sending;
 * 3. saves a minimal pending check (server, owner, run, operation, effect —
 *    never content, paths or consent) before the single send;
 * 4. validates the returned parent and child against fresh detail.
 *
 * A lost reply leaves the check uncertain for a read-only Check again; it is
 * never resent and no candidate pass is ever started from here.
 */
import type { CanonicalError, FeatureSnapshot, OperationCheck } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import {
  admitOperationAfterRead,
  CHECKS_UNREAD_REASON,
  classifyOperationError,
  clearOperation,
  markUncertain,
  recordOperation,
} from '../operations/operationLedger';

export type PassLaunchEffect = 'launch-rebase' | 'launch-refactor' | 'launch-feedback';

/** The catalogue action that authorizes each launch on the parent. */
const LAUNCH_ACTION: Readonly<Record<PassLaunchEffect, string>> = {
  'launch-rebase': 'rebase',
  'launch-refactor': 'refactor',
  'launch-feedback': 'review-feedback',
};

export const LAUNCH_REFUSED_REASON =
  'Another change to this feature or its pass is still being sent or checked.';

export interface PassLaunchReply {
  childId: string;
  parentId: string;
  result: string;
}

export type PassLaunchOutcome<R extends PassLaunchReply> =
  | { kind: 'refused'; reason: string }
  /** The fresh recheck found the target changed; nothing was sent. */
  | { kind: 'changed'; reason: string }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'launched'; reply: R; child: FeatureSnapshot | null }
  /** Rebase only: every repository is current, nothing was created. */
  | { kind: 'up-to-date'; error: CanonicalError }
  | { kind: 'rejected'; error: CanonicalError }
  /** The reply named a parent or child the fresh read does not confirm. */
  | { kind: 'mismatch'; reply: R; reason: string }
  | { kind: 'uncertain'; error: CanonicalError; check: OperationCheck };

export interface PassLaunchRequest<R extends PassLaunchReply> {
  serverKey: string;
  /** The parent as the user saw it when they chose to launch. */
  parent: Pick<FeatureSnapshot, 'id' | 'name' | 'activeRun' | 'activeChild'>;
  effect: PassLaunchEffect;
  /** Reads the connection's current server identity at dispatch time. */
  currentServerKey(): string | null;
  send(): Promise<R>;
  /** Called after the check is saved, immediately before the single send. */
  onSending?(): void;
  /**
   * Feedback only: a deliberate recovery of an identical launch (same parent,
   * revision and gate) against the parent's pending or active feedback pass.
   * The server decides whether it is a replay; the reply must name that pass.
   */
  replay?: boolean;
}

/** The first reason the launch's catalogue action is unavailable, if any. */
export function launchUnavailableReason(
  snapshot: Pick<FeatureSnapshot, 'actions' | 'activeChild' | 'name'>,
  effect: PassLaunchEffect,
): string | null {
  if (snapshot.activeChild !== undefined) {
    return `${snapshot.name} already has an active pass, ${snapshot.activeChild.name}.`;
  }
  const action = snapshot.actions.find((candidate) => candidate.id === LAUNCH_ACTION[effect]);
  if (action === undefined) return 'The server does not offer this pass for the feature.';
  if (!action.enabled) {
    return action.disabledReasons[0]?.message ?? 'The server does not allow this pass right now.';
  }
  return null;
}

export async function runPassLaunch<R extends PassLaunchReply>(
  request: PassLaunchRequest<R>,
): Promise<PassLaunchOutcome<R>> {
  const { serverKey, parent, effect } = request;
  const related = parent.activeChild === undefined ? [] : [parent.activeChild.id];
  const decision = await admitOperationAfterRead({ serverKey, featureId: parent.id }, related);
  if (decision.kind === 'unread') return { kind: 'refused', reason: CHECKS_UNREAD_REASON };
  if (decision.kind !== 'admitted') return { kind: 'refused', reason: LAUNCH_REFUSED_REASON };
  const { admission } = decision;
  try {
    if (request.currentServerKey() !== serverKey) {
      return { kind: 'changed', reason: 'The connected server changed. Nothing was sent.' };
    }
    let fresh: FeatureSnapshot;
    try {
      fresh = await window.agentico.getFeature(parent.id);
    } catch (error) {
      return { kind: 'rejected', error: parseIpcError(error) };
    }
    if (request.currentServerKey() !== serverKey) {
      return { kind: 'changed', reason: 'The connected server changed. Nothing was sent.' };
    }
    if (fresh.activeRun !== parent.activeRun) {
      return {
        kind: 'changed',
        reason: `${fresh.name} moved from Run ${parent.activeRun} to Run ${fresh.activeRun}. Review it again.`,
      };
    }
    const replayOf =
      request.replay === true &&
      effect === 'launch-feedback' &&
      fresh.activeChild?.kind === 'review-feedback'
        ? fresh.activeChild
        : undefined;
    const unavailable = replayOf === undefined ? launchUnavailableReason(fresh, effect) : null;
    if (unavailable !== null) return { kind: 'changed', reason: unavailable };

    let check: OperationCheck;
    try {
      check = await recordOperation({
        serverKey,
        featureId: parent.id,
        sourceRun: parent.activeRun,
        effect,
      });
    } catch (error) {
      return { kind: 'save-failed', error: parseIpcError(error) };
    }
    request.onSending?.();
    let reply: R;
    try {
      reply = await request.send();
    } catch (raw) {
      const error = parseIpcError(raw);
      if (classifyOperationError(error) === 'uncertain') {
        await markUncertain(check, error).catch(() => {});
        return { kind: 'uncertain', error, check: { ...check, status: 'uncertain' } };
      }
      await clearOperation(check).catch(() => {});
      if (error.code === 'rebase_already_up_to_date') return { kind: 'up-to-date', error };
      return { kind: 'rejected', error };
    }
    await clearOperation(check).catch(() => {});
    if (reply.parentId !== parent.id) {
      return {
        kind: 'mismatch',
        reply,
        reason: `The server answered for a different feature. ${parent.name} was not confirmed.`,
      };
    }
    if (replayOf !== undefined && reply.childId !== replayOf.id) {
      return {
        kind: 'mismatch',
        reply,
        reason: `The server answered with a pass other than ${replayOf.name}. Nothing is treated as a replay.`,
      };
    }
    let child: FeatureSnapshot | null = null;
    try {
      child = await window.agentico.getFeature(reply.childId);
    } catch {
      // The pass exists per the reply; the parent refresh will show it.
      child = null;
    }
    if (child !== null && child.parentId !== parent.id) {
      return {
        kind: 'mismatch',
        reply,
        reason: `${child.name} is not recorded as a pass of ${parent.name}.`,
      };
    }
    return { kind: 'launched', reply, child };
  } finally {
    admission.release();
  }
}

/** The quiet sentence for a rebase that found nothing to do. */
export function upToDateMessage(error: CanonicalError): string {
  const repos = error.context?.repositories ?? [];
  if (repos.length === 0) return 'Already up to date. Nothing to rebase, so no pass was created.';
  const named = repos
    .map((repo) =>
      repo.rebase_target === undefined ? repo.name : `${repo.name} with ${repo.rebase_target}`,
    )
    .join(', ');
  return `Already up to date: ${named}. Nothing to rebase, so no pass was created.`;
}
