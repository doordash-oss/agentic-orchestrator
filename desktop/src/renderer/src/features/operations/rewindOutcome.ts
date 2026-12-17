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
 * Determines whether a submitted rewind took effect, from durable run
 * history rather than the run number alone.
 *
 * A match needs all of: the source run sealed for a rewind with the
 * requested target and roadmap scope, its direct successor carried from it
 * and finished creating, that successor (or a later one) active, and — when
 * an upgrade was requested — the feature on that pipeline. Anything short of
 * that stays uncertain; a different seal is reported as a different rewind.
 */
import type { FeatureSnapshot, OperationCheck, RunDetailView } from '../../../../shared/ipc';

export type RewindDetermination =
  | {
      kind: 'applied';
      message: string;
      sourceRunNumber: number;
      newRunNumber: number;
      /** A newer run replaced the successor since. */
      laterRun?: number;
      successor: RunDetailView;
    }
  | { kind: 'superseded'; message: string }
  | { kind: 'inconclusive'; message: string };

export interface RewindRequestFacts {
  featureId: string;
  sourceRun: number;
  targetPhase: string;
  roadmapPhase?: number;
  upgradePipeline?: string;
}

const UNCERTAIN_SUFFIX =
  ' Sessions, the pipeline, pull requests, backups or working copies may already have changed.';

function samePhase(left: string | undefined, right: string): boolean {
  return left !== undefined && left.toLowerCase() === right.toLowerCase();
}

/** A whole-Implement (or non-Implement) rewind has no roadmap scope; 0 means the same. */
function roadmapScope(value: number | undefined): number | undefined {
  return value === undefined || value <= 0 ? undefined : value;
}

/** Pure decision from already-read evidence; exported for tests. */
export function determineRewind(
  request: RewindRequestFacts,
  evidence: {
    feature: Pick<FeatureSnapshot, 'activeRun' | 'pipeline'>;
    source: RunDetailView;
    successor: RunDetailView | null;
  },
): RewindDetermination {
  const { feature, source, successor } = evidence;
  if (source.sealedAt === undefined) {
    return {
      kind: 'inconclusive',
      message: `Run ${request.sourceRun} is not sealed yet, so the rewind has not been confirmed.${UNCERTAIN_SUFFIX}`,
    };
  }
  const sameScope =
    source.sealReason === 'rewind' &&
    samePhase(source.rewindTarget, request.targetPhase) &&
    roadmapScope(source.rewindRoadmapPhase) === roadmapScope(request.roadmapPhase);
  if (!sameScope) {
    return {
      kind: 'superseded',
      message: `Run ${request.sourceRun} was sealed by a different rewind than the one you submitted.`,
    };
  }
  if (successor === null || successor.carriedFromRun !== request.sourceRun) {
    return {
      kind: 'inconclusive',
      message: `Run ${request.sourceRun} is sealed but its new run could not be found.${UNCERTAIN_SUFFIX}`,
    };
  }
  if (successor.committing === true) {
    return {
      kind: 'inconclusive',
      message: `Run ${successor.runNumber} is still being created.${UNCERTAIN_SUFFIX}`,
    };
  }
  if (feature.activeRun < successor.runNumber) {
    return {
      kind: 'inconclusive',
      message: `Run ${successor.runNumber} exists but is not active yet.${UNCERTAIN_SUFFIX}`,
    };
  }
  if (request.upgradePipeline !== undefined && feature.pipeline !== request.upgradePipeline) {
    return {
      kind: 'inconclusive',
      message: `Run ${successor.runNumber} is active but the ${request.upgradePipeline} pipeline is not confirmed.${UNCERTAIN_SUFFIX}`,
    };
  }
  return {
    kind: 'applied',
    message:
      feature.activeRun === successor.runNumber
        ? `Run ${request.sourceRun} is sealed and Run ${successor.runNumber} is current.`
        : `Run ${request.sourceRun} is sealed and Run ${successor.runNumber} was created; Run ${feature.activeRun} has replaced it since.`,
    sourceRunNumber: request.sourceRun,
    newRunNumber: successor.runNumber,
    ...(feature.activeRun === successor.runNumber ? {} : { laterRun: feature.activeRun }),
    successor,
  };
}

/** Reads the evidence for one submitted rewind. A failed read throws. */
export async function determineRewindOutcome(
  request: RewindRequestFacts,
): Promise<RewindDetermination> {
  const feature = await window.agentico.getFeature(request.featureId);
  const source =
    request.sourceRun > 0
      ? await window.agentico.getRun({ featureId: request.featureId, runNumber: request.sourceRun })
      : null;
  if (source === null) {
    return {
      kind: 'inconclusive',
      message: `The source run could not be identified.${UNCERTAIN_SUFFIX}`,
    };
  }
  let successor: RunDetailView | null = null;
  if (feature.activeRun > request.sourceRun) {
    successor = await window.agentico.getRun({
      featureId: request.featureId,
      runNumber: request.sourceRun + 1,
    });
  }
  return determineRewind(request, { feature, source, successor });
}

export async function verifyRewind(
  check: OperationCheck,
): Promise<{ kind: 'applied' | 'superseded' | 'inconclusive'; message: string }> {
  if (check.rewind === undefined) {
    return {
      kind: 'inconclusive',
      message: `The rewind's choices were not recorded.${UNCERTAIN_SUFFIX}`,
    };
  }
  const outcome = await determineRewindOutcome({
    featureId: check.featureId,
    sourceRun: check.sourceRun,
    targetPhase: check.rewind.targetPhase,
    ...(check.rewind.roadmapPhase === undefined ? {} : { roadmapPhase: check.rewind.roadmapPhase }),
    ...(check.rewind.upgradePipeline === undefined
      ? {}
      : { upgradePipeline: check.rewind.upgradePipeline }),
  });
  return { kind: outcome.kind, message: outcome.message };
}
