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
 * Sends one delivery command — Publish, Merge, Mark done or Clean up — at
 * most once, and says honestly what is known afterwards.
 *
 * The order is fixed: admit (one mutation per feature, its pass or parent,
 * across every entry point and while any earlier outcome is unresolved),
 * durably record a minimal pending check, send exactly once, then classify
 * the reply:
 *
 * - `accepted` — the server confirmed it; refreshed evidence follows.
 * - `stale` / `rejected` — a definitive answer before any effect.
 * - `failed` — a definitive failure that may have left partial effects
 *   (a branch pushed before pull-request creation failed, an earlier
 *   repository merged before a later one stopped, some working copies
 *   removed). The caller reconciles against fresh evidence.
 * - `uncertain` — the reply was lost. One read-only check runs; unless it
 *   proves the outcome the check stays on the feature with Check again.
 *   A lost reply never becomes another send.
 *
 * A Publish whose reply was lost also locks publishing for this feature until
 * the app fully quits (see `publishLocks`).
 */
import type {
  CanonicalError,
  FeatureActionRequest,
  FeatureActionResult,
  FeatureSnapshot,
  OperationCheck,
  OperationCheckDeliveryTarget,
} from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import {
  admitOperationAfterRead,
  CHECKS_UNREAD_REASON,
  classifyOperationError,
  clearOperation,
  markUncertain,
  recordOperation,
} from '../operations/operationLedger';
import { verifyOperation, type VerifyOutcome } from '../operations/operationVerifiers';
import { lockPublish } from './publishLocks';
import type { DeliveryVerb } from './deliveryRepos';

export const ADMISSION_REFUSED_REASON =
  'Another change to this feature is still being sent or checked.';

export type DeliveryAttemptOutcome =
  | { kind: 'refused'; reason: string }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'accepted'; result: FeatureActionResult }
  | { kind: 'stale'; error: CanonicalError }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'failed'; error: CanonicalError }
  | {
      kind: 'uncertain';
      error: CanonicalError;
      verdict: VerifyOutcome;
      /** True when the read-only check proved the outcome and cleared the check. */
      resolved: boolean;
    };

export interface DeliveryAttemptRequest {
  serverKey: string;
  /** The feature as reviewed: its id, run, parent and pass identify the work. */
  snapshot: Pick<FeatureSnapshot, 'id' | 'activeRun' | 'parentId' | 'activeChild'>;
  effect: DeliveryVerb;
  /** Publish and Merge: the repositories the command names. */
  targets?: readonly OperationCheckDeliveryTarget[];
  request: FeatureActionRequest;
  /** Called once the check is saved, immediately before the single send. */
  onSending?(): void;
}

/** Codes that answer before any repository or status changed. */
const BEFORE_EFFECT_CODES: ReadonlySet<string> = new Set([
  'invalid_transition',
  'phase_finalizing',
  'not_found',
  'forbidden',
  'unauthorized',
  'relationship_closed',
  'parent_mutation_locked',
  'child_mutation_restricted',
  'pipeline_mismatch',
  'E_UNSAFE_PAYLOAD',
  'E_VALIDATION',
]);

/** The server's stale-revision answer: the reviewed state changed before any effect. */
export function isStaleRejection(error: CanonicalError): boolean {
  if (error.code !== 'conflict') return false;
  const text = `${error.summary} ${error.diagnostics ?? ''}`.toLowerCase();
  return text.includes('stale') || text.includes('source revision');
}

/** Separates a definitive answer that changed nothing from one that may have. */
export function classifyDeliveryError(
  effect: DeliveryVerb,
  error: CanonicalError,
): 'stale' | 'rejected' | 'failed' | 'uncertain' {
  if (classifyOperationError(error) === 'uncertain') return 'uncertain';
  if (isStaleRejection(error)) return 'stale';
  if (error.code === 'conflict' || BEFORE_EFFECT_CODES.has(error.code)) return 'rejected';
  // Mark done changes one status: any definitive answer is all-or-nothing.
  if (effect === 'mark-done') return 'rejected';
  return 'failed';
}

export async function runDeliveryAttempt(
  attempt: DeliveryAttemptRequest,
): Promise<DeliveryAttemptOutcome> {
  const { serverKey, snapshot, effect } = attempt;
  const related = [snapshot.parentId, snapshot.activeChild?.id].filter(
    (id): id is string => id !== undefined,
  );
  const decision = await admitOperationAfterRead({ serverKey, featureId: snapshot.id }, related);
  if (decision.kind === 'unread') return { kind: 'refused', reason: CHECKS_UNREAD_REASON };
  if (decision.kind !== 'admitted') return { kind: 'refused', reason: ADMISSION_REFUSED_REASON };
  const { admission } = decision;
  try {
    let check: OperationCheck;
    try {
      check = await recordOperation({
        serverKey,
        featureId: snapshot.id,
        sourceRun: snapshot.activeRun,
        effect,
        ...(attempt.targets === undefined || attempt.targets.length === 0
          ? {}
          : { targets: [...attempt.targets] }),
      });
    } catch (error) {
      return { kind: 'save-failed', error: parseIpcError(error) };
    }
    attempt.onSending?.();
    let result: FeatureActionResult;
    try {
      result = await window.agentico.dispatchFeatureAction(attempt.request);
    } catch (raw) {
      const error = parseIpcError(raw);
      const kind = classifyDeliveryError(effect, error);
      if (kind !== 'uncertain') {
        // The server answered: the outcome is known from its answer and the
        // refreshed evidence, so nothing is left to check.
        await clearOperation(check).catch(() => {});
        return { kind, error };
      }
      if (effect === 'publish') await lockPublish(serverKey, snapshot.id).catch(() => {});
      await markUncertain(check, error).catch(() => {});
      const verdict = await verifyOperation({ ...check, status: 'uncertain' });
      if (verdict.kind !== 'inconclusive') {
        await clearOperation(check).catch(() => {});
        return { kind: 'uncertain', error, verdict, resolved: true };
      }
      return { kind: 'uncertain', error, verdict, resolved: false };
    }
    await clearOperation(check).catch(() => {});
    return { kind: 'accepted', result };
  } finally {
    admission.release();
  }
}
