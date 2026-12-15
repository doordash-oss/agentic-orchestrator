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
import type {
  CompletionPreflightResult,
  FeatureSnapshot,
  RelationshipChildView,
  SessionSummary,
} from '../../../../shared/ipc';
import { featureSnapshot } from '../../test/agenticoMock';
import {
  buildDeleteImpact,
  deleteButtonLabel,
  deleteEligible,
  impactHeadline,
  impactSignature,
  markImpactChanges,
  repositoryWarning,
  type DeleteImpact,
} from './deleteImpact';

const ID = 'abcd1234ef567890';
const deletable = [{ id: 'delete', enabled: true, disabledReasons: [] }];

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-aaaa1111',
    featureId: ID,
    runNumber: 1,
    phase: 'implement',
    kind: 'implementer',
    status: 'running',
    startedAt: '2026-12-15T10:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
    ...overrides,
  } as SessionSummary;
}

function child(id: string, name: string): RelationshipChildView {
  return {
    id,
    name,
    kind: 'refactor',
    displayToken: 'R1',
    displayState: 'closed',
    pipeline: 'refactor',
    status: 'Done',
    startedAt: '2026-12-14T10:00:00Z',
    cost: { totalUsd: 0, byPhase: {} },
    integrationState: 'integrated',
    warnings: [],
  };
}

function preflight(overrides: Partial<CompletionPreflightResult> = {}): CompletionPreflightResult {
  return {
    featureId: ID,
    sourceRevision: 'rev-1',
    canMarkDone: false,
    repos: [
      {
        repo: 'repo-a',
        publishable: true,
        touched: true,
        status: 'eligible',
        branch: 'feature/search-revamp',
        pendingDirty: true,
        pendingDirtyFiles: ['src/a.ts', 'src/b.ts'],
        pendingDirtyFileTotal: 7,
        pendingCommits: 2,
      },
    ],
    ...overrides,
  };
}

function cascadeSnapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    activeChild: child('child00000000001', 'Slop removal pass'),
    childHistory: [child('child00000000002', 'Earlier pass'), child('child00000000003', 'Pass 3')],
    actions: [
      {
        id: 'delete',
        enabled: true,
        disabledReasons: [],
        impactPreview: {
          kind: 'parent_cascade_delete',
          subject: { id: ID, name: 'Search revamp' },
          categories: [
            {
              key: 'children',
              label: 'Child records removed',
              items: ['Slop removal pass', 'Earlier pass', 'Pass 3'],
            },
            { key: 'sessions', label: 'Sessions stopped', items: ['implement (s-1)'] },
            { key: 'worktrees', label: 'Worktrees removed', items: ['/w/repo-a'] },
            { key: 'branches', label: 'Branches removed', items: [] },
            { key: 'history', label: 'Relationship history removed', items: ['Earlier pass'] },
          ],
          retained: [],
        },
      },
    ],
    ...overrides,
  });
}

describe('buildDeleteImpact for a child-free feature', () => {
  it('names records, runs, copied inputs, live sessions, worktrees and branches', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: featureSnapshot({ actions: deletable, activeRun: 3 }),
      sessions: [
        session(),
        session({ id: 'ended', status: 'completed' }),
        session({ id: 'other', featureId: 'ffff0000ffff0000' }),
      ],
      repositories: preflight(),
    });
    expect(impact.mode).toBe('single');
    expect(impact.blockers).toEqual([]);
    const group = (key: string) => impact.groups.find((candidate) => candidate.key === key)!;
    expect(group('record').entries[0]?.primary).toBe('Search revamp');
    expect(group('runs').entries[0]?.primary).toBe('Runs 1–3');
    expect(group('inputs').entries.map((entry) => entry.primary)).toEqual(['Stage diagram.png']);
    expect(group('sessions').entries.map((entry) => entry.key)).toEqual([
      'session:session-aaaa1111',
    ]);
    expect(group('worktrees').entries[0]).toMatchObject({ primary: 'repo-a' });
    expect(group('branches').entries[0]).toMatchObject({ primary: 'feature/search-revamp' });
    expect(impact.sourceRevision).toBe('rev-1');
    expect(deleteButtonLabel(impact, false)).toBe('Delete feature');
  });

  it('labels unavailable details instead of inferring no impact', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: featureSnapshot({ actions: deletable, setup: undefined }),
      sessions: [],
      repositories: null,
    });
    const group = (key: string) => impact.groups.find((candidate) => candidate.key === key)!;
    expect(group('inputs').empty).toMatch(/^Unavailable/);
    expect(group('branches').empty).toMatch(/^Unavailable/);
    expect(group('worktrees').entries[0]?.secondary).toMatch(/not reported/);
    expect(impact.repositories[0]?.inspection.kind).toBe('not-inspected');
    expect(impact.sourceRevision).toBeUndefined();
  });

  it('blocks when the server no longer offers Delete', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: featureSnapshot({
        actions: [
          {
            id: 'delete',
            enabled: false,
            disabledReasons: [{ code: 'running', message: 'delete is disabled while running' }],
          },
        ],
      }),
      sessions: [],
      repositories: null,
    });
    expect(impact.blockers).toEqual(['delete is disabled while running']);
  });

  it('blocks a snapshot for another feature', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: featureSnapshot({ id: 'ffff0000ffff0000', actions: deletable }),
      sessions: [],
      repositories: null,
    });
    expect(impact.blockers[0]).toMatch(/different feature/);
  });
});

describe('buildDeleteImpact for a feature with passes', () => {
  it('requires and shows the complete server preview, naming the scope', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: cascadeSnapshot(),
      sessions: [],
      repositories: null,
    });
    expect(impact.blockers).toEqual([]);
    expect(impact.projectionProblem).toBe(false);
    expect(impact.passCount).toBe(3);
    expect(deleteButtonLabel(impact, false)).toBe('Delete feature and 3 passes');
    const headings = impact.groups.map((group) => group.heading);
    expect(headings).toContain('Passes deleted (not discarded)');
    expect(headings).toContain('Branches removed');
    expect(headings).toContain('Kept');
    expect(impact.groups.find((group) => group.key === 'retained')?.empty).toMatch(
      /Nothing is kept/,
    );
    expect(impact.passIds).toEqual(['child00000000001', 'child00000000002', 'child00000000003']);
  });

  it('never infers no impact from a missing preview', () => {
    const snapshot = cascadeSnapshot({ actions: deletable });
    const impact = buildDeleteImpact(ID, { snapshot, sessions: [], repositories: null });
    expect(impact.projectionProblem).toBe(true);
    expect(impact.blockers[0]).toMatch(/did not send the deletion preview/);
  });

  it('blocks a preview for another subject', () => {
    const snapshot = cascadeSnapshot();
    const action = snapshot.actions[0]!;
    action.impactPreview = { ...action.impactPreview!, subject: { id: 'x', name: 'Other' } };
    const impact = buildDeleteImpact(ID, { snapshot, sessions: [], repositories: null });
    expect(impact.blockers.some((blocker) => blocker.includes('“Other”'))).toBe(true);
    expect(impact.projectionProblem).toBe(true);
  });

  it('blocks incomplete relationships and missing categories', () => {
    const snapshot = cascadeSnapshot({ childHistoryTotal: 5 });
    const action = snapshot.actions[0]!;
    action.impactPreview = {
      ...action.impactPreview!,
      categories: action.impactPreview!.categories.filter((category) => category.key !== 'history'),
    };
    const impact = buildDeleteImpact(ID, { snapshot, sessions: [], repositories: null });
    expect(impact.blockers).toEqual([
      expect.stringMatching(/does not account for history/),
      expect.stringMatching(/lists 3 passes, but this feature has 6 passes/),
    ]);
  });

  it('refuses a pass: deletion belongs to its parent', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: featureSnapshot({ parentId: 'parent0000000000', actions: deletable }),
      sessions: [],
      repositories: null,
    });
    expect(impact.blockers[0]).toMatch(/This is a pass/);
  });
});

describe('repository warnings', () => {
  it('names known uncommitted work, incomplete inspection and never claims cleanliness', () => {
    const impact = buildDeleteImpact(ID, {
      snapshot: featureSnapshot({ actions: deletable, repos: ['repo-a', 'repo-b', 'repo-c'] }),
      sessions: [],
      repositories: preflight({
        repos: [
          { ...preflight().repos[0]! },
          { repo: 'repo-b', publishable: true, touched: false, status: 'x', pendingDirty: false },
          { repo: 'repo-c', publishable: true, touched: false, status: 'x' },
        ],
      }),
    });
    const [a, b, c] = impact.repositories.map(repositoryWarning);
    expect(a).toBe(
      '7 uncommitted files would be lost. 2 commits not yet delivered would also be lost.',
    );
    expect(b).toMatch(/No uncommitted changes were reported when inspected/);
    expect(b).not.toMatch(/clean/i);
    expect(c).toMatch(/could not be inspected\. Uncommitted work may be lost/);
    expect(impactHeadline(impact)).toMatch(/2 repositories with work at risk/);
  });
});

describe('change detection', () => {
  function single(sessions: SessionSummary[]): DeleteImpact {
    return buildDeleteImpact(ID, {
      snapshot: featureSnapshot({ actions: deletable }),
      sessions,
      repositories: null,
    });
  }

  it('detects an equal-count session swap and marks arrivals and departures', () => {
    const before = single([session({ id: 'one' })]);
    const after = single([session({ id: 'two' })]);
    expect(impactSignature(before)).not.toBe(impactSignature(after));
    const marked = markImpactChanges(before, after);
    const sessions = marked.groups.find((group) => group.key === 'sessions')!;
    expect(sessions.entries.map((entry) => [entry.key, entry.mark])).toEqual([
      ['session:two', 'added'],
      ['session:one', 'removed'],
    ]);
  });

  it('treats an identical re-read as unchanged', () => {
    expect(impactSignature(single([session()]))).toBe(impactSignature(single([session()])));
  });

  it('marks a repository whose uncommitted work changed', () => {
    const snapshot = featureSnapshot({ actions: deletable });
    const before = buildDeleteImpact(ID, { snapshot, sessions: [], repositories: preflight() });
    const after = buildDeleteImpact(ID, {
      snapshot,
      sessions: [],
      repositories: preflight({
        repos: [{ ...preflight().repos[0]!, pendingDirtyFileTotal: 9 }],
      }),
    });
    expect(markImpactChanges(before, after).repositories[0]?.mark).toBe('changed');
  });

  it('decides Continue eligibility only from the server action', () => {
    expect(deleteEligible(featureSnapshot({ actions: deletable }))).toBe(true);
    expect(
      deleteEligible(
        featureSnapshot({
          actions: [
            { id: 'delete', enabled: true, disabledReasons: [{ code: 'x', message: 'busy' }] },
          ],
        }),
      ),
    ).toBe(false);
  });
});
