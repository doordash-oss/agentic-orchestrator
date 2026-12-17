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
 * What discarding one pass would do, built from fresh reads of the parent,
 * the pass, its sessions and its repositories. The API accepts only the
 * child id, so this is a last-moment desktop check: any missing, malformed,
 * wrong-kind, stale or mismatched read becomes a blocker, never a guess.
 */
import type {
  CompletionPreflightResult,
  FeatureSnapshot,
  SessionSummary,
} from '../../../../shared/ipc';
import { isTerminalSessionStatus } from '../liveCohort';
import {
  itemEntries,
  repositoryList,
  type DeleteImpact,
  type DeleteImpactGroup,
} from '../operations/deleteImpact';
import { relationshipMismatch } from './refactorPassModel';

/** Category keys the server always ships for a child discard preview. */
export const DISCARD_CATEGORY_KEYS = ['sessions', 'worktrees', 'branches'] as const;

export interface DiscardReads {
  parent: FeatureSnapshot;
  child: FeatureSnapshot;
  sessions: readonly SessionSummary[];
  /** Null when the pass's repositories could not be inspected. */
  repositories: CompletionPreflightResult | null;
}

export interface DiscardImpact extends DeleteImpact {
  parentName: string;
  /** Live sessions the server would stop. */
  liveSessions: number;
  /** Applied or in-flight integration that a discard may roll back. */
  integrationApplied: boolean;
}

const APPLIED_PHASES = new Set(['prepared', 'applying', 'applied']);

export function buildDiscardImpact(
  parentId: string,
  childId: string,
  reads: DiscardReads,
): DiscardImpact {
  const { parent, child } = reads;
  const blockers: string[] = [];
  let projectionProblem = false;
  if (parent.id !== parentId || child.id !== childId) {
    blockers.push('The server answered for a different feature or pass. Refresh to read again.');
  }
  const mismatch = relationshipMismatch(parent, child);
  if (mismatch !== null) blockers.push(mismatch);
  const action = child.actions.find((candidate) => candidate.id === 'discard');
  if (action === undefined) {
    blockers.push('The server does not offer Discard pass right now.');
  } else if (!action.enabled) {
    blockers.push(action.disabledReasons[0]?.message ?? 'Discard pass is not available right now.');
  }
  const preview = action?.impactPreview;
  const groups: DeleteImpactGroup[] = [];
  if (preview === undefined) {
    projectionProblem = true;
    blockers.push('The server did not send what discarding this pass removes.');
  } else {
    if (preview.kind !== 'child_discard') {
      projectionProblem = true;
      blockers.push('The server sent a deletion preview, not a pass discard preview.');
    }
    if (preview.subject.id !== childId) {
      projectionProblem = true;
      blockers.push(
        `The preview describes “${preview.subject.name}”, not this pass, so it cannot authorize this discard.`,
      );
    }
    const keys = new Set(preview.categories.map((category) => category.key));
    const missing = DISCARD_CATEGORY_KEYS.filter((key) => !keys.has(key));
    if (missing.length > 0) {
      projectionProblem = true;
      blockers.push(`The preview is incomplete: it does not account for ${missing.join(', ')}.`);
    }
    for (const category of preview.categories) {
      groups.push({
        key: `discard:${category.key}`,
        heading: category.label,
        rail: 'removed',
        entries: itemEntries(category.key, category.items),
        empty: 'None',
      });
    }
    groups.push({
      key: 'retained',
      heading: 'Kept',
      rail: 'kept',
      entries: itemEntries('retained', preview.retained),
      empty: 'Nothing is kept.',
    });
  }
  const liveSessions = reads.sessions.filter(
    (session) => session.featureId === childId && !isTerminalSessionStatus(session.status),
  ).length;
  const phase = child.transaction?.phase;
  return {
    featureId: childId,
    featureName: child.name,
    parentName: parent.name,
    mode: 'single',
    passCount: 0,
    passIds: [childId],
    groups,
    repositories: repositoryList(child, reads.repositories),
    blockers,
    projectionProblem,
    liveSessions,
    integrationApplied: phase !== undefined && APPLIED_PHASES.has(phase),
  };
}
