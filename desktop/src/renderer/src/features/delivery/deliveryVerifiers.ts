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
 * Read-only checks for delivery commands whose reply was lost.
 *
 * Only a change the command itself would cause counts as evidence: a new
 * pull request where there was none, no remaining unpublished or unmerged
 * commits where there were some, a Done status where there was none. An
 * unchanged state, elapsed time, an existing (older) pull request or a
 * missing working copy proves nothing, and a failed read is inconclusive.
 * Nothing here ever sends a command.
 */
import type { OperationCheck } from '../../../../shared/ipc';
import type { VerifyOutcome } from '../operations/operationVerifiers';
import { classifyRepo, type RepoDelivery } from './deliveryRepos';

async function freshState(check: OperationCheck) {
  const [snapshot, preflight] = await Promise.all([
    window.agentico.getFeature(check.featureId),
    window.agentico.preflightCompletion({ featureId: check.featureId }),
  ]);
  if (preflight.featureId !== check.featureId) throw new Error('preflight for another feature');
  return { snapshot, repos: preflight.repos.map(classifyRepo) };
}

function superseded(check: OperationCheck, activeRun: number): VerifyOutcome | null {
  return activeRun === check.sourceRun
    ? null
    : {
        kind: 'superseded',
        message: `Run ${check.sourceRun} is no longer current; Run ${activeRun} is.`,
      };
}

function noUndelivered(repo: RepoDelivery): boolean {
  return (repo.commits ?? 0) === 0 && repo.dirty !== true;
}

/**
 * New pull requests: the repository now has one and no failure record.
 * Updates: the repository still has its pull request and the server reports
 * no remaining unpublished commits.
 */
function publishLanded(target: { kind: string }, repo: RepoDelivery | undefined): boolean {
  if (repo === undefined || repo.error !== undefined) return false;
  if (target.kind === 'publish-new') return repo.prUrl !== undefined;
  return repo.state === 'published' && repo.commits !== undefined && noUndelivered(repo);
}

async function verifyPublish(check: OperationCheck): Promise<VerifyOutcome> {
  const { snapshot, repos } = await freshState(check);
  const moved = superseded(check, snapshot.activeRun);
  if (moved !== null) return moved;
  const targets = check.targets ?? [];
  if (targets.length === 0) {
    return { kind: 'inconclusive', message: 'The repositories this Publish named are unknown.' };
  }
  const landed = targets.filter((target) =>
    publishLanded(
      target,
      repos.find((repo) => repo.repo === target.repo),
    ),
  );
  if (landed.length === targets.length) {
    return {
      kind: 'applied',
      message: `Published: ${landed.map((target) => target.repo).join(', ')}.`,
    };
  }
  const pending = targets.filter((target) => !landed.includes(target)).map((t) => t.repo);
  return {
    kind: 'inconclusive',
    message:
      landed.length === 0
        ? `No new publication is visible yet for ${pending.join(', ')}.`
        : `${landed.map((t) => t.repo).join(', ')} published; ${pending.join(', ')} still unknown.`,
  };
}

async function verifyMerge(check: OperationCheck): Promise<VerifyOutcome> {
  const { snapshot, repos } = await freshState(check);
  const moved = superseded(check, snapshot.activeRun);
  if (moved !== null) return moved;
  const targets = check.targets ?? [];
  const merged = targets.filter((target) => {
    const repo = repos.find((candidate) => candidate.repo === target.repo);
    return repo?.state === 'merged' && noUndelivered(repo);
  });
  if (targets.length > 0 && merged.length === targets.length && snapshot.status === 'Done') {
    return {
      kind: 'applied',
      message:
        'Merged: every repository with merge work is in its base branch and the feature is Done.',
    };
  }
  return {
    kind: 'inconclusive',
    message:
      merged.length === 0
        ? 'No completed merge is visible yet.'
        : `${merged.map((t) => t.repo).join(', ')} merged; the rest is still unknown.`,
  };
}

async function verifyMarkDone(check: OperationCheck): Promise<VerifyOutcome> {
  const snapshot = await window.agentico.getFeature(check.featureId);
  const moved = superseded(check, snapshot.activeRun);
  if (moved !== null) return moved;
  // Mark done is offered only before Done, so Done now is the change it makes.
  return snapshot.status === 'Done'
    ? { kind: 'applied', message: `${snapshot.name} is Done.` }
    : { kind: 'inconclusive', message: `${snapshot.name} is not Done yet.` };
}

async function verifyCleanup(check: OperationCheck): Promise<VerifyOutcome> {
  const snapshot = await window.agentico.getFeature(check.featureId);
  const moved = superseded(check, snapshot.activeRun);
  if (moved !== null) return moved;
  // The server keeps no record of a cleanup, and a missing working copy alone
  // does not prove one happened: only the reader can confirm this outcome.
  return {
    kind: 'inconclusive',
    message:
      'The server keeps no record of worktree removal, so this cannot be confirmed automatically. Check the working copies, then confirm.',
  };
}

export const DELIVERY_VERIFIERS = {
  publish: verifyPublish,
  merge: verifyMerge,
  'mark-done': verifyMarkDone,
  cleanup: verifyCleanup,
} as const;
