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

/** Absence is distinct from a recorded zero. Timing and cost may cover different phases. */
export function phasesFact(snapshot: FeatureSnapshot, run: RunDetailView | null) {
  function byName(record: Record<string, number> | undefined) {
    return new Map(
      Object.entries(record ?? {}).map(([key, value]) => [key.trim().toLowerCase(), value]),
    );
  }
  const time = byName(run?.timing?.byPhase);
  const cost = byName(run?.cost?.byPhase);
  const entries = spineStages(snapshot.pipeline).map(({ label }) => {
    const key = label.toLowerCase();
    const seconds = time.get(key);
    const usd = cost.get(key);
    return { label, seconds, usd, recorded: seconds !== undefined || usd !== undefined };
  });
  const stages = entries.length;
  const ran = entries.filter((entry) => entry.recorded).length;
  return {
    entries,
    stages,
    summary:
      ran === 0
        ? null
        : ran === stages
          ? `All ${stages} phases recorded`
          : `${ran} of ${stages} phases recorded`,
  };
}

export function sentenceCase(value: string): string {
  const normalized = value.replace(/[_-]+/g, ' ').trim();
  return normalized === '' ? value : normalized.charAt(0).toUpperCase() + normalized.slice(1);
}
