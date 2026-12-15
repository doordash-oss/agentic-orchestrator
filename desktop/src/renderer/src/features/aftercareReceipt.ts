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
 * Aftercare facts derived only from data the read model actually carries:
 * a datum the snapshot or run detail does not carry becomes an omitted
 * clause, never a placeholder.
 */
import type { FeatureSnapshot, RunDetailView } from '../../../shared/ipc';
import { spineStages } from './featureView';

interface PhasesFact {
  /** Pipeline stage count, for the fully completed pip row. */
  stages: number;
  /** Plain-language summary, or null when the run detail carries no per-phase record. */
  summary: string | null;
}

/**
 * The phases-run fact: the pipeline's stage count (which drives the pip row)
 * plus a summary counted from the run detail's per-phase timing record. No
 * rewind or answered-checkpoint claim appears — the read model does not carry
 * either for a sealed run.
 */
export function phasesFact(snapshot: FeatureSnapshot, run: RunDetailView | null): PhasesFact {
  const stages = spineStages(snapshot.pipeline);
  const recorded = run?.timing?.byPhase ?? run?.cost?.byPhase;
  if (recorded === undefined) return { stages: stages.length, summary: null };
  const recordedLabels = new Set(
    Object.keys(recorded).map((key) => key.trim().toLocaleLowerCase()),
  );
  const ran = stages.filter((stage) =>
    recordedLabels.has(stage.label.trim().toLocaleLowerCase()),
  ).length;
  return {
    stages: stages.length,
    summary:
      ran === 0
        ? null
        : ran >= stages.length
          ? `All ${stages.length} phases recorded`
          : `${ran} of ${stages.length} phases recorded`,
  };
}

export function sentenceCase(value: string): string {
  const normalized = value.replace(/[_-]+/g, ' ').trim();
  return normalized === '' ? value : normalized.charAt(0).toUpperCase() + normalized.slice(1);
}
