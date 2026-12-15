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
 * Read-only checks for pass launches and pass discards whose reply was lost.
 *
 * A launch check never resolves itself from a lookalike: a pass with the
 * expected name or kind that appeared after the request is only a candidate
 * the reader may inspect and explicitly confirm. Nothing here starts,
 * resends or discards anything.
 */
import type { OperationCheck, RelationshipChildView } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import type { VerifyOutcome } from '../operations/operationVerifiers';

const CLOCK_SKEW_MS = 60_000;

const LAUNCH_KIND: Readonly<Record<string, string>> = {
  'launch-rebase': 'rebase',
  'launch-refactor': 'refactor',
  'launch-feedback': 'review-feedback',
};

function startedSince(view: RelationshipChildView, check: OperationCheck): boolean {
  const started = Date.parse(view.startedAt);
  const recorded = Date.parse(check.recordedAt);
  return Number.isFinite(started) && Number.isFinite(recorded)
    ? started >= recorded - CLOCK_SKEW_MS
    : false;
}

async function verifyLaunch(check: OperationCheck): Promise<VerifyOutcome> {
  const parent = await window.agentico.getFeature(check.featureId);
  const kind = LAUNCH_KIND[check.effect];
  const candidates = [
    ...(parent.activeChild === undefined ? [] : [parent.activeChild]),
    ...(parent.childHistory ?? []),
  ].filter((view) => view.kind === kind && startedSince(view, check));
  const candidate = candidates[0];
  if (candidate === undefined) {
    return {
      kind: 'inconclusive',
      message:
        parent.activeChild === undefined
          ? `No new pass is listed on ${parent.name}. The launch may not have reached the server.`
          : `${parent.name} lists ${parent.activeChild.name}, which started before this launch.`,
    };
  }
  return {
    kind: 'inconclusive',
    message: `${candidate.name} appeared on ${parent.name} after the launch. A matching name or kind alone doesn’t prove it is yours: open it, then confirm.`,
    candidate: { id: candidate.id, name: candidate.name, active: candidate.closedAt === undefined },
  };
}

async function verifyDiscard(check: OperationCheck): Promise<VerifyOutcome> {
  const childId = check.passId;
  if (childId === undefined) {
    return { kind: 'inconclusive', message: 'The check does not name the pass.' };
  }
  try {
    const child = await window.agentico.getFeature(childId);
    if (child.closeOutcome === 'discarded') {
      return { kind: 'applied', message: `${child.name} is discarded.` };
    }
    if (child.closeOutcome !== undefined && child.closeOutcome !== '') {
      return { kind: 'superseded', message: `${child.name} closed as ${child.closeOutcome}.` };
    }
    return {
      kind: 'inconclusive',
      message: `${child.name} is still active. Its discard may still be draining sessions.`,
    };
  } catch (error) {
    if (parseIpcError(error).code === 'not_found') {
      return { kind: 'applied', message: 'The pass is gone from the server.' };
    }
    throw error;
  }
}

export const PASS_VERIFIERS = {
  'launch-rebase': verifyLaunch,
  'launch-refactor': verifyLaunch,
  'launch-feedback': verifyLaunch,
  'discard-pass': verifyDiscard,
} as const;
