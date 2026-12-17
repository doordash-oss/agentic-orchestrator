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
 * What a rewind request is, whether a server preview authorizes exactly it,
 * and the consequence ledger both the preview and the confirmation show.
 * Pure: the journey owns reads and timing, this module owns meaning.
 */
import type { RewindPreviewView } from '../../../../shared/ipc';
import { displayPhaseLabel } from '../featureView';
import type { ConsequenceEntry, ConsequenceMark } from './OperationSheet';

/** The reader's choices. `scope` only applies to Implement on a multi-phase roadmap. */
export interface RewindInputs {
  targetPhase: string | null;
  /** 'all' = all of Implement; a number = from that roadmap phase; null = not chosen. */
  scope: 'all' | number | null;
  /** '' keeps the current pipeline. */
  upgrade: string;
}

/** The exact choices sent to the server, as `getRewindPreview` and `executeRewind` take them. */
export interface RewindRequest {
  targetPhase: string;
  roadmapPhase?: number;
  upgradePipeline?: string;
}

export const EMPTY_INPUTS: RewindInputs = { targetPhase: null, scope: null, upgrade: '' };

export function isImplement(phase: string | null | undefined): boolean {
  return phase?.toLowerCase() === 'implement';
}

/** True when Implement needs an explicit scope choice. */
export function needsScope(inputs: RewindInputs, totalRoadmapPhases: number | undefined): boolean {
  return isImplement(inputs.targetPhase) && (totalRoadmapPhases ?? 0) > 1;
}

/** The request the inputs describe, or null while a decision is still missing. */
export function requestOf(
  inputs: RewindInputs,
  totalRoadmapPhases: number | undefined,
): RewindRequest | null {
  if (inputs.targetPhase === null) return null;
  if (needsScope(inputs, totalRoadmapPhases) && inputs.scope === null) return null;
  return {
    targetPhase: inputs.targetPhase,
    ...(typeof inputs.scope === 'number' && isImplement(inputs.targetPhase)
      ? { roadmapPhase: inputs.scope }
      : {}),
    ...(inputs.upgrade === '' ? {} : { upgradePipeline: inputs.upgrade }),
  };
}

/** Identity of a set of inputs: any change makes a different key. */
export function inputsKey(inputs: RewindInputs): string {
  return [inputs.targetPhase ?? '', String(inputs.scope ?? ''), inputs.upgrade].join('\u0000');
}

function samePhase(left: string | undefined, right: string): boolean {
  return left !== undefined && left.toLowerCase() === right.toLowerCase();
}

function positiveOrUndefined(value: number | undefined): number | undefined {
  return value === undefined || value <= 0 ? undefined : value;
}

function nonEmptyOrUndefined(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/**
 * True only for an eligible preview that echoes exactly `request` for the
 * run the reader opened, with a revision the server can hold execution to.
 */
export function previewAuthorizes(
  preview: RewindPreviewView,
  request: RewindRequest,
  sourceRun: number | undefined,
): boolean {
  return (
    preview.eligible &&
    preview.sourceRevision !== '' &&
    (sourceRun === undefined || preview.sourceRunNumber === sourceRun) &&
    samePhase(preview.targetPhase, request.targetPhase) &&
    positiveOrUndefined(preview.roadmapPhase) === request.roadmapPhase &&
    nonEmptyOrUndefined(preview.upgradePipeline) === request.upgradePipeline
  );
}

/** Everything the reader consented to; any difference withdraws consent. */
export function consequenceSignature(preview: RewindPreviewView): string {
  return JSON.stringify([
    preview.eligible,
    preview.sourceRunNumber,
    preview.sourceRevision,
    preview.effectivePhase.toLowerCase(),
    preview.carriedPhases ?? [],
    preview.carriedFromRun ?? null,
    (preview.prConsequences ?? []).map((pr) => [pr.repo, pr.prUrl]),
    (preview.worktreeConsequences ?? []).map((tree) => [tree.repo, tree.resetKind]),
    preview.backupBranchRepos ?? [],
    preview.validationFindings ?? [],
  ]);
}

/** "#42" from a pull or merge request URL; the URL itself otherwise. */
export function pullRequestIdentifier(url: string): string {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)/.exec(url);
  return match === null ? url : `#${match[1]}`;
}

/** Each reset kind in words. */
export function resetWords(
  kind: 'anchor' | 'base' | 'base-local' | 'none',
  roadmapPhase: number | undefined,
): string {
  switch (kind) {
    case 'anchor':
      return roadmapPhase !== undefined && roadmapPhase > 1
        ? `Reset to the saved commit from the end of roadmap phase ${roadmapPhase - 1}`
        : 'Reset to a saved commit';
    case 'base-local':
      return 'Reset to the local base branch';
    case 'base':
      return 'Reset to the remote base branch';
    case 'none':
      return 'Not reset';
  }
}

export interface RewindLedger {
  carried: ConsequenceEntry[];
  pullRequests: ConsequenceEntry[];
  backups: ConsequenceEntry[];
  resets: ConsequenceEntry[];
  /** Marks on the headline facts (source, effective phase, pipeline). */
  facts: {
    sourceRun?: ConsequenceMark;
    effectivePhase?: ConsequenceMark;
    eligible?: ConsequenceMark;
  };
}

function entriesWithMarks(
  now: ConsequenceEntry[],
  before: ConsequenceEntry[] | null,
): ConsequenceEntry[] {
  if (before === null) return now;
  const previous = new Map(before.map((entry) => [entry.key, entry]));
  const current = new Set(now.map((entry) => entry.key));
  const marked = now.map((entry): ConsequenceEntry => {
    const old = previous.get(entry.key);
    if (old === undefined) return { ...entry, mark: 'added' };
    if (old.secondary !== entry.secondary) return { ...entry, mark: 'changed' };
    return entry;
  });
  const removed = before
    .filter((entry) => !current.has(entry.key))
    .map((entry): ConsequenceEntry => ({ ...entry, mark: 'removed' }));
  return [...marked, ...removed];
}

function rawLedger(preview: RewindPreviewView) {
  const from = preview.carriedFromRun ?? preview.sourceRunNumber;
  const roadmapPhase = positiveOrUndefined(preview.roadmapPhase);
  return {
    carried: (preview.carriedPhases ?? []).map((phase) => ({
      key: phase,
      primary: displayPhaseLabel(phase),
      secondary: `From Run ${from}`,
    })),
    pullRequests: (preview.prConsequences ?? []).map((pr) => ({
      key: `${pr.repo}\u0000${pr.prUrl}`,
      primary: `${pr.repo} ${pullRequestIdentifier(pr.prUrl)}`,
      secondary: pr.prUrl,
    })),
    backups: (preview.backupBranchRepos ?? []).map((repo) => ({
      key: repo,
      primary: repo,
      secondary: 'Backup branch of its current commits',
    })),
    resets: (preview.worktreeConsequences ?? []).map((tree) => ({
      key: tree.repo,
      primary: tree.repo,
      secondary: resetWords(tree.resetKind, roadmapPhase),
    })),
  };
}

/**
 * The consequence ledger for `preview`; with `previous`, every entry that
 * moved is marked so a changed answer is visible, not just different.
 */
export function rewindLedger(
  preview: RewindPreviewView,
  previous: RewindPreviewView | null = null,
): RewindLedger {
  const now = rawLedger(preview);
  const before = previous === null ? null : rawLedger(previous);
  return {
    carried: entriesWithMarks(now.carried, before?.carried ?? null),
    pullRequests: entriesWithMarks(now.pullRequests, before?.pullRequests ?? null),
    backups: entriesWithMarks(now.backups, before?.backups ?? null),
    resets: entriesWithMarks(now.resets, before?.resets ?? null),
    facts:
      previous === null
        ? {}
        : {
            ...(previous.sourceRunNumber !== preview.sourceRunNumber
              ? { sourceRun: 'changed' as const }
              : {}),
            ...(previous.effectivePhase.toLowerCase() !== preview.effectivePhase.toLowerCase()
              ? { effectivePhase: 'changed' as const }
              : {}),
            ...(previous.eligible !== preview.eligible ? { eligible: 'changed' as const } : {}),
          },
  };
}

/** "2 phases carried · 1 pull request closed · …": the scope at a glance. */
export function consequenceCounts(preview: RewindPreviewView): string {
  const count = (n: number, one: string, many: string, verb: string) =>
    `${n} ${n === 1 ? one : many} ${verb}`;
  return [
    count(preview.carriedPhases?.length ?? 0, 'phase', 'phases', 'carried forward'),
    count(preview.prConsequences?.length ?? 0, 'pull request', 'pull requests', 'to close'),
    count(
      preview.worktreeConsequences?.filter((tree) => tree.resetKind !== 'none').length ?? 0,
      'working copy',
      'working copies',
      'reset',
    ),
    count(preview.backupBranchRepos?.length ?? 0, 'backup branch', 'backup branches', 'planned'),
  ].join(' · ');
}

/** Findings about the roadmap scope belong next to the scope choice. */
export function isScopeFinding(finding: string): boolean {
  return /roadmap|commit anchor/i.test(finding);
}
