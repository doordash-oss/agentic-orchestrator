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
import { canonicalWarning, featureSnapshot } from '../../test/agenticoMock';
import type {
  AttentionItem,
  FeatureSnapshot,
  OwnedError,
  RelationshipChildView,
} from '../../../../shared/ipc';
import { actionableAttentionCount } from '../../../../shared/ipc';
import { buildSidebarModel, groupLabel, rowPresentation, type SidebarModel } from './sidebarGroups';

function snapshot(
  id: string,
  status: string,
  createdAt: string,
  overrides: Partial<FeatureSnapshot> = {},
): FeatureSnapshot {
  return featureSnapshot({
    id,
    name: `Feature ${id}`,
    status,
    createdAt,
    setup: { status: 'done', attempt: 1, tasks: [] },
    actions: [],
    ...overrides,
  });
}

function blocking(featureId: string, title = 'Iteration budget exhausted'): OwnedError {
  return {
    ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId },
    error: { code: 'iteration_budget_exhausted', class: 'blocking', title, summary: 'Stopped.' },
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

function question(id: string, featureId: string, parentFeatureId?: string): AttentionItem {
  return {
    kind: 'questions',
    id,
    featureId,
    ...(parentFeatureId === undefined ? {} : { parentFeatureId }),
    waitingSince: '2026-07-30T10:00:00Z',
    questions: [{ question: 'Which?', options: [], multiSelect: false }],
  } as unknown as AttentionItem;
}

function permission(id: string, featureId: string): AttentionItem {
  return {
    kind: 'permission',
    id,
    featureId,
    toolName: 'Bash',
    waitingSince: '2026-07-30T10:00:00Z',
  };
}

function coordinating(id: string, featureId: string): AttentionItem {
  return {
    kind: 'help',
    id,
    featureId,
    waitingSince: '2026-07-30T10:00:00Z',
    prompt: 'Waiting on the reviewer agent',
    waitingKind: 'coordinating',
  };
}

const recovery: AttentionItem = {
  kind: 'recovery',
  id: 'recovery',
  waitingSince: '2026-07-30T10:00:00Z',
  liveCount: 1,
  deadCount: 1,
};

function ids(model: SidebarModel): Record<string, string[]> {
  return Object.fromEntries(
    model.groups.map((group) => [group.group, group.rows.map((row) => row.feature.id)]),
  );
}

describe('buildSidebarModel — Needs you', () => {
  it('lists blocking failures before waiting work, whatever their dates', () => {
    const model = buildSidebarModel(
      [
        snapshot('w-new', 'PlanNeedsReview', '2026-07-20T00:00:00Z'),
        snapshot('f-old', 'Implementing', '2026-07-01T00:00:00Z', { errors: [blocking('f-old')] }),
      ],
      [],
    );
    expect(ids(model)['needs-you']).toStrictEqual(['f-old', 'w-new']);
    expect(model.rows.get('f-old')?.state).toBe('failed');
    expect(model.rows.get('w-new')?.state).toBe('waiting');
  });

  it('promotes the owner of a real request to waiting, but never a failed one', () => {
    const model = buildSidebarModel(
      [
        snapshot('running', 'Implementing', '2026-07-02T00:00:00Z'),
        snapshot('failed', 'Implementing', '2026-07-01T00:00:00Z', {
          errors: [blocking('failed')],
        }),
      ],
      [permission('p1', 'running'), permission('p2', 'failed')],
    );
    expect(model.rows.get('running')?.state).toBe('waiting');
    expect(model.rows.get('failed')?.state).toBe('failed');
  });

  it('routes a child pass request to its parent', () => {
    const model = buildSidebarModel(
      [snapshot('parent', 'Published', '2026-07-02T00:00:00Z', { activeChild: child() })],
      [question('q1', 'child1234ef567890', 'parent')],
    );
    expect(model.rows.get('parent')?.state).toBe('waiting');
    expect(rowPresentation(model.rows.get('parent')!).detail).toBe('Answer 1 question');
  });

  it('names a look to pick instead of counting it as a review', () => {
    const model = buildSidebarModel(
      [snapshot('look', 'LookNeedsReview', '2026-07-01T00:00:00Z', { currentPhase: 'Design' })],
      [
        {
          kind: 'review',
          id: 'review:look:1:design:LookNeedsReview',
          featureId: 'look',
          waitingSince: '2026-07-30T10:00:00Z',
          reviewKind: 'Look',
          phase: 'design',
        },
      ],
    );
    expect(rowPresentation(model.rows.get('look')!)).toStrictEqual({
      compact: 'Waiting',
      detail: 'Pick a look',
    });
  });

  it('distinguishes a pause with no request from a question to answer', () => {
    const model = buildSidebarModel(
      [
        snapshot('paused', 'Interrupted', '2026-07-02T00:00:00Z', { currentPhase: 'Implement' }),
        snapshot('asked', 'Interrupted', '2026-07-01T00:00:00Z'),
      ],
      [question('q1', 'asked')],
    );
    const paused = model.rows.get('paused')!;
    const asked = model.rows.get('asked')!;
    expect(paused.state).toBe('paused');
    expect(rowPresentation(paused)).toStrictEqual({
      compact: 'Paused',
      detail: 'Interrupted in Implement',
    });
    expect(asked.state).toBe('waiting');
    expect(rowPresentation(asked)).toStrictEqual({
      compact: 'Waiting',
      detail: 'Answer 1 question',
    });
  });

  it('keeps the blocking error title on a failed row', () => {
    const model = buildSidebarModel(
      [
        snapshot('f', 'Implementing', '2026-07-01T00:00:00Z', {
          errors: [blocking('f', 'Tests keep failing')],
        }),
      ],
      [],
    );
    expect(rowPresentation(model.rows.get('f')!)).toStrictEqual({
      compact: 'Failed',
      detail: 'Tests keep failing',
    });
  });
});

describe('buildSidebarModel — Running', () => {
  it('includes active phases, running setup and active child work on a published parent', () => {
    const model = buildSidebarModel(
      [
        snapshot('phase', 'Implementing', '2026-07-03T00:00:00Z'),
        snapshot('setup', 'Created', '2026-07-02T00:00:00Z', {
          setup: { status: 'running', attempt: 1, tasks: [] },
        }),
        snapshot('child', 'Published', '2026-07-01T00:00:00Z', { activeChild: child() }),
      ],
      [],
    );
    expect(ids(model)).toStrictEqual({ running: ['phase', 'setup', 'child'] });
    expect(rowPresentation(model.rows.get('child')!).detail).toBe('Refactor pass');
  });

  it('does not treat a merely created child as activity', () => {
    const model = buildSidebarModel(
      [
        snapshot('parent', 'Published', '2026-07-01T00:00:00Z', {
          activeChild: child({ status: 'Created' }),
        }),
      ],
      [],
    );
    expect(model.rows.get('parent')?.state).toBe('published');
  });

  it('shows coordination as Coordinating in Running and never promotes it', () => {
    const items = [coordinating('h1', 'busy')];
    const model = buildSidebarModel(
      [snapshot('busy', 'Implementing', '2026-07-01T00:00:00Z', { currentPhase: 'Implement' })],
      items,
    );
    expect(ids(model)).toStrictEqual({ running: ['busy'] });
    expect(model.rows.get('busy')?.state).toBe('coordinating');
    expect(rowPresentation(model.rows.get('busy')!).compact).toBe('Coordinating');
    expect(actionableAttentionCount(items)).toBe(0);
  });

  it('shows the phase as the compact state of an ordinary running row', () => {
    const model = buildSidebarModel(
      [snapshot('r', 'Planning', '2026-07-01T00:00:00Z', { currentPhase: 'plan' })],
      [],
    );
    expect(rowPresentation(model.rows.get('r')!)).toStrictEqual({ compact: 'Plan' });
  });
});

describe('buildSidebarModel — Ready & past', () => {
  const rows = [
    snapshot('done-new', 'Done', '2026-07-09T00:00:00Z'),
    snapshot('pub-mid', 'Published', '2026-07-05T00:00:00Z'),
    snapshot('rest-old', 'CodeReady', '2026-07-01T00:00:00Z'),
    snapshot('done-old', 'Done', '2026-07-02T00:00:00Z'),
    snapshot('rest-new', 'Created', '2026-07-08T00:00:00Z'),
    snapshot('pub-new', 'Published', '2026-07-07T00:00:00Z'),
  ];

  it('orders resting, published, then done, newest first within each, with interleaved dates', () => {
    const model = buildSidebarModel(rows, []);
    expect(ids(model)).toStrictEqual({
      ready: ['rest-new', 'rest-old', 'pub-new', 'pub-mid', 'done-new', 'done-old'],
    });
    expect(model.groups.map((group) => groupLabel(group.group))).toStrictEqual(['Ready & past']);
    expect(rowPresentation(model.rows.get('pub-new')!)).toStrictEqual({ compact: 'Published' });
  });

  it('gives the same order for reversed arrival', () => {
    expect(buildSidebarModel([...rows].reverse(), []).order).toStrictEqual(
      buildSidebarModel(rows, []).order,
    );
  });

  it('breaks equal timestamps by identity, not arrival', () => {
    const same = '2026-07-01T00:00:00Z';
    const a = snapshot('b-id', 'Done', same);
    const b = snapshot('a-id', 'Done', same);
    expect(buildSidebarModel([a, b], []).order).toStrictEqual(['a-id', 'b-id']);
    expect(buildSidebarModel([b, a], []).order).toStrictEqual(['a-id', 'b-id']);
  });

  it('sorts promoted rows by creation among the waiting rows they join', () => {
    const model = buildSidebarModel(
      [
        snapshot('waiting-old', 'PlanNeedsReview', '2026-07-01T00:00:00Z'),
        snapshot('promoted-new', 'CodeReady', '2026-07-05T00:00:00Z'),
        snapshot('waiting-mid', 'PlanNeedsReview', '2026-07-03T00:00:00Z'),
      ],
      [question('q', 'promoted-new')],
    );
    expect(ids(model)['needs-you']).toStrictEqual(['promoted-new', 'waiting-mid', 'waiting-old']);
  });

  it('re-sorts when late detail changes a row, without depending on the previous order', () => {
    const summary = snapshot('x', 'Created', '2026-07-02T00:00:00Z');
    const other = snapshot('y', 'Created', '2026-07-01T00:00:00Z');
    const detail = { ...summary, setup: { status: 'running' as const, attempt: 1, tasks: [] } };
    expect(ids(buildSidebarModel([summary, other], []))).toStrictEqual({ ready: ['x', 'y'] });
    expect(ids(buildSidebarModel([other, detail], []))).toStrictEqual({
      running: ['x'],
      ready: ['y'],
    });
  });

  it('places unparseable dates after dated rows', () => {
    const model = buildSidebarModel(
      [
        snapshot('undated', 'Done', 'not a date'),
        snapshot('dated', 'Done', '2026-07-01T00:00:00Z'),
      ],
      [],
    );
    expect(model.order).toStrictEqual(['dated', 'undated']);
  });
});

describe('buildSidebarModel — groups and counts', () => {
  it('hides empty groups', () => {
    const model = buildSidebarModel([snapshot('r', 'Implementing', '2026-07-01T00:00:00Z')], []);
    expect(model.groups.map((group) => group.group)).toStrictEqual(['running']);
    expect(buildSidebarModel([], []).groups).toStrictEqual([]);
  });

  it('counts each parent once for three requests on two owners, aligned with the inbox total', () => {
    const items = [
      question('q1', 'one'),
      permission('p1', 'one'),
      question('q2', 'child1234ef567890', 'two'),
      recovery,
      coordinating('h', 'three'),
    ];
    const model = buildSidebarModel(
      [
        snapshot('one', 'Implementing', '2026-07-03T00:00:00Z'),
        snapshot('two', 'Published', '2026-07-02T00:00:00Z', { activeChild: child() }),
        snapshot('three', 'Implementing', '2026-07-01T00:00:00Z'),
      ],
      items,
    );
    expect(model.counts).toStrictEqual({ 'needs-you': 2, running: 1, ready: 0 });
    expect(actionableAttentionCount(items)).toBe(3);
    expect(rowPresentation(model.rows.get('one')!).detail).toBe('Answer 1 question');
  });

  it('lets a warning change neither classification nor count', () => {
    const plain = [
      snapshot('a', 'Implementing', '2026-07-02T00:00:00Z'),
      snapshot('b', 'Done', '2026-07-01T00:00:00Z'),
    ];
    const warned = plain.map((feature) => ({
      ...feature,
      warnings: [canonicalWarning()],
    }));
    const before = buildSidebarModel(plain, []);
    const after = buildSidebarModel(warned, []);
    expect(ids(after)).toStrictEqual(ids(before));
    expect(after.counts).toStrictEqual(before.counts);
  });

  it('lists the full display order across groups for the number shortcuts', () => {
    const model = buildSidebarModel(
      [
        snapshot('done', 'Done', '2026-07-04T00:00:00Z'),
        snapshot('run', 'Implementing', '2026-07-03T00:00:00Z'),
        snapshot('fail', 'Implementing', '2026-07-02T00:00:00Z', { errors: [blocking('fail')] }),
      ],
      [],
    );
    expect(model.order).toStrictEqual(['fail', 'run', 'done']);
  });

  it('shows each feature once even if a list repeats it', () => {
    const row = snapshot('dup', 'Done', '2026-07-01T00:00:00Z');
    expect(buildSidebarModel([row, row], []).order).toStrictEqual(['dup']);
  });
});
