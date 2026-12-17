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

import { describe, expect, it } from 'vitest';
import { canonicalWarning, featureSnapshot } from '../test/agenticoMock';
import type { CanonicalError } from '../../../shared/api/parse';
import type { FeatureSnapshot, OwnedError, RelationshipChildView } from '../../../shared/ipc';
import { classifyLane, type Lane } from './laneClassification';
import { buildSidebarModel } from './sidebar/sidebarGroups';

function snapshot(status: string, overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    id: `feature-${status}`,
    status,
    setup: { status: 'done', attempt: 1, tasks: [] },
    actions: [],
    ...overrides,
  });
}

/** Canonical integration-attention error as the renderer receives it. */
function parkedAttention(): RelationshipChildView['attention'] {
  return {
    code: 'integration_parent_dirty',
    class: 'needs_action',
    title: 'Parent worktree is dirty',
    summary: 'The parent worktree for repository "repo-a" has 1 uncommitted change.',
    remediation: {
      hint: 'Commit or stash the parent worktree changes and retry.',
      actions: ['retry'],
    },
    context: { repositories: [{ name: 'repo-a', dirty_files: ['stray.txt'] }] },
  };
}

function child(overrides: Partial<RelationshipChildView> = {}): RelationshipChildView {
  return {
    id: 'child1234ef567890',
    name: 'Refactor pass',
    kind: 'refactor',
    displayToken: 'refactor:child1234ef567890',
    displayState: 'Active — Implementing',
    pipeline: 'large',
    status: 'Implementing',
    startedAt: '2026-07-30T10:00:00Z',
    cost: { totalUsd: 0, byPhase: {} },
    integrationState: 'pending',
    warnings: [],
    ...overrides,
  };
}

/** A blocking run-failure entry as the summary projection carries it. */
function blockingRunError(featureId: string): OwnedError {
  return {
    ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId },
    error: {
      code: 'iteration_budget_exhausted',
      class: 'blocking',
      title: 'Iteration budget exhausted',
      summary: 'The Implement phase exhausted its iteration budget.',
    },
  };
}

/** A blocking setup-failure entry naming the owning task. */
function blockingSetupError(featureId: string): OwnedError {
  return {
    ref: {
      scope: 'setup',
      code: 'worktree_setup_failed',
      featureId,
      taskKey: 'worktree:repo-a',
    },
    error: {
      code: 'worktree_setup_failed',
      class: 'blocking',
      title: 'Worktree setup failed',
      summary: 'The worktree for repository "repo-a" could not be created.',
    },
  };
}

/** A needs_action transaction entry keyed by the active child. */
function needsActionTransactionError(childId: string): OwnedError {
  return {
    ref: { scope: 'transaction', code: 'integration_parent_dirty', featureId: childId },
    error: {
      code: 'integration_parent_dirty',
      class: 'needs_action',
      title: 'Parent worktree is dirty',
      summary: 'The parent worktree for repository "repo-a" has 1 uncommitted change.',
    },
  };
}

/** A needs_action repository publish-failure entry. */
function needsActionRepositoryError(featureId: string): OwnedError {
  return {
    ref: {
      scope: 'repository',
      code: 'publish_rebase_conflict',
      featureId,
      repository: 'repo-a',
    },
    error: {
      code: 'publish_rebase_conflict',
      class: 'needs_action',
      title: 'Pull-rebase conflict',
      summary: 'The pull rebase for repository "repo-a" conflicted with its target branch.',
    },
  };
}

// Every status the server defines (internal/feature/feature.go Status enum),
// mapped to the lane it should classify into with no active child, no owned
// errors, and durable setup already done. A bare Failed status carries no
// projected error, so it never classifies the Failed lane.
const STATUS_LANE_MATRIX: Array<[string, Lane]> = [
  ['Created', 'at-rest'],
  ['Researching', 'running'],
  ['PlanReady', 'at-rest'],
  ['Planning', 'running'],
  ['ImplementReady', 'at-rest'],
  ['Implementing', 'running'],
  ['ReviewPassed', 'at-rest'],
  ['CodeReady', 'at-rest'],
  ['Published', 'published'],
  ['Failed', 'at-rest'],
  ['Interrupted', 'waiting'],
  ['Done', 'done'],
  ['PlanNeedsReview', 'waiting'],
  ['Inquiring', 'running'],
  ['InquireReady', 'at-rest'],
  ['DesignReady', 'at-rest'],
  ['Designing', 'running'],
  ['PromptNeedsReview', 'waiting'],
  ['InquiryNeedsReview', 'waiting'],
  ['ResearchNeedsReview', 'waiting'],
  ['DesignNeedsReview', 'waiting'],
  ['Reviewing', 'running'],
  ['FinalReviewing', 'running'],
  ['SettingUpWorktrees', 'running'],
];

describe('classifyLane — full status matrix', () => {
  it.each(STATUS_LANE_MATRIX)('maps status %s to lane %s', (status, expectedLane) => {
    expect(classifyLane(snapshot(status))).toBe(expectedLane);
  });
});

describe('classifyLane — setup running', () => {
  it('classifies a startable-looking status as running while durable setup is still running', () => {
    const feature = snapshot('CodeReady', { setup: { status: 'running', attempt: 1, tasks: [] } });
    expect(classifyLane(feature)).toBe('running');
  });
});

describe('classifyLane — owned errors drive presence', () => {
  it('classifies a blocking run entry as failed regardless of the status string', () => {
    for (const [status] of STATUS_LANE_MATRIX) {
      const feature = snapshot(status, {
        id: `blocked-${status}`,
        errors: [blockingRunError(`blocked-${status}`)],
      });
      expect(classifyLane(feature)).toBe('failed');
    }
  });

  it('classifies a blocking setup entry as failed', () => {
    const feature = snapshot('Failed', { errors: [blockingSetupError('feature-Failed')] });
    expect(classifyLane(feature)).toBe('failed');
  });

  it('classifies a needs_action transaction entry (a parked child) as waiting', () => {
    const feature = snapshot('Published', {
      activeChild: child({ status: 'Implementing', attention: parkedAttention() }),
      errors: [needsActionTransactionError('child1234ef567890')],
    });
    expect(classifyLane(feature)).toBe('waiting');
  });

  it('classifies a needs_action repository entry as waiting', () => {
    const feature = snapshot('CodeReady', {
      errors: [needsActionRepositoryError('feature-CodeReady')],
    });
    expect(classifyLane(feature)).toBe('waiting');
  });
});

describe('classifyLane — active child pass', () => {
  it('classifies a Published parent with a running child pass as running, not published', () => {
    const feature = snapshot('Published', { activeChild: child({ status: 'Implementing' }) });
    expect(classifyLane(feature)).toBe('running');
  });

  it('classifies a Published parent with a not-yet-started child pass as published', () => {
    const feature = snapshot('Published', { activeChild: child({ status: 'Created' }) });
    expect(classifyLane(feature)).toBe('published');
  });

  it('classifies a parent whose child run failed as failed, through the child-keyed blocking entry', () => {
    const feature = snapshot('Published', {
      activeChild: child({ status: 'Failed' }),
      errors: [blockingRunError('child1234ef567890')],
    });
    expect(classifyLane(feature)).toBe('failed');
  });

  // Most adversarial representable combination: the schema allows `status`
  // and `activeChild` to vary independently, so a parent already marked Done
  // can still carry an unresolved child pass. The owned error wins.
  it('classifies a Done parent with a parked child as waiting, through the transaction entry', () => {
    const feature = snapshot('Done', {
      activeChild: child({
        status: 'Implementing',
        attention: parkedAttention(),
        integrationState: 'attention',
      }),
      errors: [needsActionTransactionError('child1234ef567890')],
    });
    expect(classifyLane(feature)).toBe('waiting');
  });
});

describe('classifyLane — warnings never change the lane', () => {
  const snapshotWarning = canonicalWarning();
  const childWarning: CanonicalError = canonicalWarning({
    code: 'child_cleanup_incomplete',
    title: 'Cleanup incomplete',
    summary: 'The worktree for repository "repo-a" could not be removed.',
    context: { repositories: [{ name: 'repo-a', branch: 'agentico/pass-3' }] },
  });

  it('classifies a snapshot carrying feature warnings to exactly the lane the same snapshot takes without them, across every status', () => {
    for (const [status] of STATUS_LANE_MATRIX) {
      const bare = snapshot(status);
      const laden = snapshot(status, { warnings: [snapshotWarning] });
      expect(classifyLane(laden)).toBe(classifyLane(bare));
    }
  });

  it('classifies an active child carrying relationship warnings to exactly the lane the same child takes without them', () => {
    for (const [status] of STATUS_LANE_MATRIX) {
      const bare = snapshot(status, {
        activeChild: child({ status: 'Implementing', warnings: [] }),
      });
      const laden = snapshot(status, {
        activeChild: child({ status: 'Implementing', warnings: [childWarning] }),
      });
      expect(classifyLane(laden)).toBe(classifyLane(bare));
    }
  });

  it('keeps warnings from moving an error-carrying feature out of its lane', () => {
    const bare = snapshot('Implementing', {
      errors: [blockingRunError('feature-Implementing')],
    });
    const laden = snapshot('Implementing', {
      errors: [blockingRunError('feature-Implementing')],
      warnings: [snapshotWarning],
      activeChild: child({ status: 'Implementing', warnings: [childWarning] }),
    });
    expect(classifyLane(laden)).toBe(classifyLane(bare));
  });
});

describe('purity', () => {
  it('returns the same result for the same input and never mutates the snapshot', () => {
    const feature = snapshot('Published', {
      activeChild: child({ status: 'Implementing' }),
      errors: [needsActionTransactionError('child1234ef567890')],
    });
    const before = JSON.parse(JSON.stringify(feature));

    const first = classifyLane(feature);
    const second = classifyLane(feature);

    expect(first).toBe(second);
    expect(feature).toStrictEqual(before);
  });

  it('does not mutate inputs when grouping a batch', () => {
    const features = [
      snapshot('Done'),
      snapshot('Failed', { errors: [blockingRunError('feature-Failed')] }),
      snapshot('Implementing'),
    ];
    const before = JSON.parse(JSON.stringify(features));

    buildSidebarModel(features, []);

    expect(features).toStrictEqual(before);
  });
});
