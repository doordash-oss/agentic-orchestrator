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
 * Pure rules behind the Recovery sheet: how an orphan session is described,
 * whether a chosen session is still the same one when the user acts on it,
 * and how a bulk preview combines the server's action catalogue with an
 * orphan scan. No React and no IPC, so every race is testable in isolation.
 */
import type {
  BulkPreview,
  BulkPreviewRow,
  RecoveryItemView,
  RecoverySnapshot,
} from '../../../../shared/ipc';

export const FEATURE_WIDE = 'Feature-wide';

export function featureLabel(item: Pick<RecoveryItemView, 'featureId' | 'featureName'>): string {
  return item.featureName !== undefined && item.featureName !== ''
    ? item.featureName
    : item.featureId;
}

/** Repository scope, or the whole feature when the session is not repository-scoped. */
export function scopeLabel(item: Pick<RecoveryItemView, 'repoName'>): string {
  return item.repoName !== undefined && item.repoName !== '' ? item.repoName : FEATURE_WIDE;
}

export function phaseLabel(item: Pick<RecoveryItemView, 'phase' | 'iteration'>): string | null {
  if (item.phase === undefined || item.phase === '') return null;
  return item.iteration === undefined ? item.phase : `${item.phase} · iteration ${item.iteration}`;
}

/** The process fact, as words: never colour alone. */
export function processLabel(item: Pick<RecoveryItemView, 'processAlive' | 'pid'>): string {
  if (!item.processAlive) return 'Not running';
  return item.pid === undefined ? 'Running' : `Running · PID ${item.pid}`;
}

export function countLiveness(items: readonly RecoveryItemView[]): { live: number; dead: number } {
  const live = items.filter((item) => item.processAlive).length;
  return { live, dead: items.length - live };
}

function itemsWithKey(snapshot: RecoverySnapshot, key: string): RecoveryItemView[] {
  return snapshot.items.filter((item) => item.key === key);
}

export type TargetCheck =
  | { kind: 'same'; item: RecoveryItemView }
  | { kind: 'changed'; item: RecoveryItemView; changes: string[] }
  | { kind: 'missing' }
  | { kind: 'ambiguous' }
  | { kind: 'not-allowed'; item: RecoveryItemView };

/**
 * Compares the session the user chose with what a scan now reports under the
 * same key: identity, liveness, PID, scope and phase must all still match,
 * and the action must still be offered.
 */
export function checkTarget(
  chosen: RecoveryItemView,
  snapshot: RecoverySnapshot,
  action: string,
): TargetCheck {
  const matches = itemsWithKey(snapshot, chosen.key);
  if (matches.length === 0) return { kind: 'missing' };
  if (matches.length > 1) return { kind: 'ambiguous' };
  const item = matches[0]!;
  const changes: string[] = [];
  if (item.featureId !== chosen.featureId) changes.push('It now belongs to a different feature.');
  if (scopeLabel(item) !== scopeLabel(chosen)) {
    changes.push(`Scope changed from ${scopeLabel(chosen)} to ${scopeLabel(item)}.`);
  }
  if (item.processAlive !== chosen.processAlive) {
    changes.push(
      item.processAlive ? 'The process is running again.' : 'The process is no longer running.',
    );
  } else if (item.processAlive && item.pid !== chosen.pid) {
    changes.push(`The PID changed from ${chosen.pid ?? 'unknown'} to ${item.pid ?? 'unknown'}.`);
  }
  if (phaseLabel(item) !== phaseLabel(chosen)) {
    changes.push(
      `Phase changed from ${phaseLabel(chosen) ?? 'unknown'} to ${phaseLabel(item) ?? 'unknown'}.`,
    );
  }
  if (changes.length > 0) return { kind: 'changed', item, changes };
  if (!item.allowedActions.includes(action)) return { kind: 'not-allowed', item };
  return { kind: 'same', item };
}

/** Why a target check refuses, in the interface's voice. */
export function targetRefusal(check: Exclude<TargetCheck, { kind: 'same' }>, verb: string): string {
  switch (check.kind) {
    case 'missing':
      return `This session is no longer in the scan — it may have exited or been cleaned up. Run Fresh scan and choose again.`;
    case 'ambiguous':
      return `More than one session now matches this row, so ${verb} cannot tell which one you meant. Run Fresh scan and choose again.`;
    case 'not-allowed':
      return `${verb} is no longer offered for this session.`;
    case 'changed':
      return `This session changed since you chose it. ${check.changes.join(' ')}`;
  }
}

// --- Bulk preview --------------------------------------------------------------

export interface BulkCandidate {
  featureId: string;
  featureName?: string;
  action: 'resume' | 'retry';
  repos: readonly string[];
  /** The run the preview saw; a later run means the work moved on. */
  run?: number;
}

export interface BulkExclusion {
  featureId: string;
  featureName?: string;
  repos: readonly string[];
  reason: string;
  /** Set when a live orphan session excludes the feature. */
  orphan?: { key: string; pid?: number; scope: string };
}

export interface MergedBulkPreview {
  eligible: BulkCandidate[];
  excluded: BulkExclusion[];
}

export function bulkName(row: { featureId: string; featureName?: string }): string {
  return row.featureName !== undefined && row.featureName !== '' ? row.featureName : row.featureId;
}

function liveOrphanFor(
  featureId: string,
  scan: RecoverySnapshot | null,
): RecoveryItemView | undefined {
  return scan?.items.find((item) => item.featureId === featureId && item.processAlive);
}

export function liveOrphanReason(item: RecoveryItemView): string {
  const pid = item.pid === undefined ? '' : ` (PID ${item.pid})`;
  return `A live session is still running${pid} on ${scopeLabel(item)}. Resolve it in Orphan sessions first.`;
}

function candidateOf(row: BulkPreviewRow): BulkCandidate {
  return {
    featureId: row.featureId,
    ...(row.featureName === undefined ? {} : { featureName: row.featureName }),
    action: row.action,
    repos: row.repos ?? [],
    ...(row.run === undefined ? {} : { run: row.run }),
  };
}

/**
 * The server's eligible features minus any with a live orphan, which join the
 * exclusions with the process named. Preview order is kept throughout.
 */
export function mergeBulkPreview(
  preview: BulkPreview,
  scan: RecoverySnapshot | null,
): MergedBulkPreview {
  const eligible: BulkCandidate[] = [];
  const excluded: BulkExclusion[] = [];
  for (const row of preview.eligible) {
    const orphan = liveOrphanFor(row.featureId, scan);
    if (orphan === undefined) {
      eligible.push(candidateOf(row));
      continue;
    }
    excluded.push({
      featureId: row.featureId,
      ...(row.featureName === undefined ? {} : { featureName: row.featureName }),
      repos: row.repos ?? [],
      reason: liveOrphanReason(orphan),
      orphan: {
        key: orphan.key,
        ...(orphan.pid === undefined ? {} : { pid: orphan.pid }),
        scope: scopeLabel(orphan),
      },
    });
  }
  for (const row of preview.excluded) {
    excluded.push({
      featureId: row.featureId,
      ...(row.featureName === undefined ? {} : { featureName: row.featureName }),
      repos: row.repos ?? [],
      reason: row.disabledReason ?? 'Resume and Retry are not available for this feature.',
    });
  }
  return { eligible, excluded };
}

/** Feature ids with a live orphan in a scan; used to notice a preview going stale. */
export function liveFeatureSignature(scan: RecoverySnapshot | null): string {
  if (scan === null) return '';
  return [...new Set(scan.items.filter((i) => i.processAlive).map((i) => i.featureId))]
    .sort()
    .join(',');
}

export function humanAction(action: string): string {
  return action.length === 0 ? action : action.charAt(0).toUpperCase() + action.slice(1);
}
