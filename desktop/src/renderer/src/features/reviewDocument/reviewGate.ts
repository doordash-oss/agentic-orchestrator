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
 * What the decision strip may offer, and why not. One pure reading of the
 * document's state, so Save draft, its keyboard shortcut, Iterate and
 * Approve can never disagree about whether they are allowed.
 *
 * Neither decision saves: both need the verified, saved, conflict-free
 * review with nothing in flight. Approve additionally waits for a
 * successful check of exactly the saved text (and, where the check applies,
 * a passing result for the saved revision). Iterate follows the server's
 * iteration permission alone, whatever the findings say.
 */
import type { CanonicalError, ReviewValidation } from '../../../../shared/ipc';

/** The latest validation for the text on screen; older answers never reach here. */
export type ValidationState =
  | { kind: 'pending' }
  | { kind: 'failed'; error: CanonicalError }
  | { kind: 'done'; result: ReviewValidation };

export interface ReviewGateInput {
  /** The text on screen differs from the confirmed server draft. */
  dirty: boolean;
  /** A save, decision, refresh or confirmation write is in flight. */
  mutating: boolean;
  /** A newer server draft has not been resolved yet (Compare is open or pending). */
  conflict: boolean;
  /** The comparison is showing. */
  comparing: boolean;
  /** The review could not be confirmed as still open (a lost reply or failed refresh). */
  unverified: boolean;
  /** The server accepts iterate feedback for this review. */
  canIterate: boolean;
  /** The saved revision the decision would be for. */
  savedRevision: string;
  validation: ValidationState;
}

export interface GateAction {
  enabled: boolean;
  /** A concise sentence naming the first blocker and how to clear it. */
  reason: string | null;
}

export interface ReviewGate {
  save: GateAction;
  iterate: GateAction;
  approve: GateAction;
  /** How many validation findings apply to the text on screen. */
  issueCount: number;
}

const ok: GateAction = { enabled: true, reason: null };
const blocked = (reason: string): GateAction => ({ enabled: false, reason });

/** The shared blockers, in the order a reviewer clears them. */
function commonBlocker(input: ReviewGateInput, verb: string): string | null {
  if (input.comparing) return `Choose a version in the comparison before you ${verb}.`;
  if (input.conflict) return `Compare with the newer server draft before you ${verb}.`;
  if (input.unverified) return `Check the review’s status before you ${verb}.`;
  if (input.mutating) return null;
  if (input.dirty) return `Save the draft before you ${verb}.`;
  return null;
}

export function reviewGate(input: ReviewGateInput): ReviewGate {
  const issueCount =
    input.validation.kind === 'done' && input.validation.result.applicable
      ? input.validation.result.findings.length
      : 0;

  let save: GateAction;
  if (input.comparing) save = blocked('Choose a version in the comparison first.');
  else if (input.conflict) save = blocked('Compare with the newer server draft before saving.');
  else if (input.unverified) save = blocked('Check the review’s status before saving.');
  else if (input.mutating) save = blocked('Wait for the current request to finish.');
  else if (!input.dirty) save = blocked('No unsaved changes.');
  else save = ok;

  const iterateCommon = commonBlocker(input, 'iterate');
  let iterate: GateAction;
  if (!input.canIterate) iterate = blocked('This review does not accept feedback for iteration.');
  else if (iterateCommon !== null) iterate = blocked(iterateCommon);
  else if (input.mutating) iterate = blocked('Wait for the current request to finish.');
  else iterate = ok;

  const approveCommon = commonBlocker(input, 'approve');
  let approve: GateAction;
  if (approveCommon !== null) approve = blocked(approveCommon);
  else if (input.mutating) approve = blocked('Wait for the current request to finish.');
  else approve = approveFromValidation(input);

  return { save, iterate, approve, issueCount };
}

function approveFromValidation(input: ReviewGateInput): GateAction {
  const validation = input.validation;
  if (validation.kind === 'pending') return blocked('Checking the saved draft…');
  if (validation.kind === 'failed') return blocked('The check failed. Retry validation.');
  const result = validation.result;
  if (!result.applicable) return ok;
  if (!result.valid) {
    const count = result.findings.length;
    return blocked(
      count === 1 ? 'Fix 1 issue before approving.' : `Fix ${count} issues before approving.`,
    );
  }
  if (result.revision !== input.savedRevision) return blocked('Checking the saved draft…');
  return ok;
}

/** The first reason any action is unavailable: what the strip shows at its smallest. */
export function firstBlocker(gate: ReviewGate): string | null {
  return gate.approve.reason ?? gate.iterate.reason ?? null;
}
