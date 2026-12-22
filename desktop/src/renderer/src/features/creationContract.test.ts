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
import type { CreationDefaults, RepositoryOriginStatusSnapshot } from '../../../shared/ipc';
import { mockRepoIdentity } from '../test/agenticoMock';
import {
  effectiveCheckpoints,
  groupModelEffort,
  inheritedChanges,
  inheritedCheckpoints,
  publishingSummary,
  reviewStopsText,
  withCheckpointChange,
} from './creationContract';
import { checkpointsForPipeline } from './runContract';

const WORKSPACE: CreationDefaults['defaults'] = {
  pipeline: 'medium',
  inquireness: 'high',
  models: [
    { phase: 'Planning', model: 'model-a' },
    { phase: 'Implementation', model: 'model-a' },
    { phase: 'Review', model: 'model-b' },
  ],
  effort: [{ phase: 'Review', effort: 'high' }],
  useCurrentBranch: false,
  checkpoints: {
    inquiryReview: true,
    researchReview: false,
    designReview: false,
    roadmapReview: false,
    phasePlanReview: false,
    manualPublish: false,
    draftPublish: true,
  },
};

function origin(
  repoKey: string,
  status: RepositoryOriginStatusSnapshot['status'],
): RepositoryOriginStatusSnapshot {
  return {
    repoKey,
    identity: mockRepoIdentity(`/work/${repoKey}`),
    mode: 'default',
    kind: 'branch',
    branch: 'main',
    status,
  } as RepositoryOriginStatusSnapshot;
}

describe('inherited checkpoints', () => {
  it('uses the workspace values, including explicit off values, over the depth preset', () => {
    const inherited = inheritedCheckpoints(WORKSPACE, 'moonshot');
    expect(inherited.source).toBe('workspace');
    expect(inherited.values.manualPublish).toBe(false);
    expect(inherited.values.inquiryReview).toBe(true);
  });

  it('falls back to the depth preset only when the workspace exposes none', () => {
    const { checkpoints: _omitted, ...withoutCheckpoints } = WORKSPACE;
    const inherited = inheritedCheckpoints(withoutCheckpoints, 'moonshot');
    expect(inherited.source).toBe('preset');
    expect(inherited.values).toEqual(checkpointsForPipeline('moonshot'));
  });
});

describe('effective checkpoints', () => {
  const inherited = inheritedCheckpoints(WORKSPACE, 'large').values;

  it('keeps a hidden override out of the run and restores it when the gate applies again', () => {
    const overrides = withCheckpointChange({}, inherited, 'designReview', true);
    expect(effectiveCheckpoints(inherited, overrides, 'large').designReview).toBe(true);
    expect(effectiveCheckpoints(inherited, overrides, 'medium').designReview).toBe(false);
    expect(effectiveCheckpoints(inherited, overrides, 'moonshot').designReview).toBe(true);
  });

  it('carries phase-plan review with roadmap review and drops back to inheritance', () => {
    const on = withCheckpointChange({}, inherited, 'roadmapReview', true);
    expect(on).toEqual({ roadmapReview: true, phasePlanReview: true });
    expect(withCheckpointChange(on, inherited, 'roadmapReview', false)).toEqual({});
  });

  it('offers Pick a look only where the server reports it and the depth runs it', () => {
    const inherited = { ...WORKSPACE.checkpoints!, pickLook: true };
    expect(effectiveCheckpoints(inherited, {}, 'large').pickLook).toBe(true);
    expect(effectiveCheckpoints(inherited, { pickLook: false }, 'large').pickLook).toBe(false);
    expect(effectiveCheckpoints(inherited, {}, 'medium').pickLook).toBe(false);
    expect(reviewStopsText(inherited, 'large')).toBe('Inquiry review, Pick a look');
    expect(effectiveCheckpoints(WORKSPACE.checkpoints!, {}, 'large')).not.toHaveProperty(
      'pickLook',
    );
  });

  it('passes the inherited draft publishing through untouched', () => {
    expect(effectiveCheckpoints(inherited, {}, 'medium').draftPublish).toBe(true);
  });

  it('names only applicable review stops', () => {
    expect(reviewStopsText(effectiveCheckpoints(inherited, {}, 'large'), 'large')).toBe(
      'Inquiry review',
    );
    expect(reviewStopsText(effectiveCheckpoints(inherited, {}, 'medium'), 'medium')).toBe(
      'No review stops',
    );
  });
});

describe('model and effort groups', () => {
  it('groups identical combinations and marks overrides', () => {
    const groups = groupModelEffort(
      'medium',
      { review: 'model-a' },
      { review: 'high' },
      { planning: 'model-a', implementation: 'model-a', review: 'model-b' },
      { review: 'high' },
    );
    expect(groups).toEqual([
      {
        model: 'model-a',
        effort: undefined,
        phases: ['Planning', 'Implementation'],
        overridden: false,
      },
      { model: 'model-a', effort: 'high', phases: ['Review'], overridden: true },
    ]);
  });

  it('includes Clarify and Research only for larger depths', () => {
    const phases = groupModelEffort('large', {}, {}, {}, {}).flatMap((group) => group.phases);
    expect(phases).toEqual(['Clarify', 'Research', 'Planning', 'Implementation', 'Review']);
  });
});

describe('publishing', () => {
  const automatic = effectiveCheckpoints(
    inheritedCheckpoints(WORKSPACE, 'medium').values,
    {},
    'medium',
  );

  it('promises automatic publishing only when every repository has an origin', () => {
    expect(
      publishingSummary(automatic, ['a', 'b'], [origin('a', 'up_to_date'), origin('b', 'behind')])
        .kind,
    ).toBe('automatic');
    const unverified = publishingSummary(
      automatic,
      ['a', 'b'],
      [origin('a', 'up_to_date'), origin('b', 'checking')],
    );
    expect(unverified.kind).toBe('unverified');
    expect(unverified.text).toContain('not yet confirmed for b');
    expect(publishingSummary(automatic, ['a'], null).kind).toBe('unverified');
  });

  it('states that a repository without origin prevents automatic publishing', () => {
    const summary = publishingSummary(
      automatic,
      ['a', 'b'],
      [origin('a', 'up_to_date'), origin('b', 'no_origin')],
    );
    expect(summary.kind).toBe('no_origin');
    expect(summary.text).toContain('b has no origin remote');
    expect(summary.draftText).toBeNull();
  });

  it('keeps manual publishing explicit with the inherited draft behavior', () => {
    const manual = { ...automatic, manualPublish: true };
    const summary = publishingSummary(manual, ['a'], [origin('a', 'no_origin')]);
    expect(summary.kind).toBe('manual');
    expect(summary.draftText).toMatch(/drafts/);
  });
});

describe('inherited changes', () => {
  const context = {
    pipeline: 'medium' as const,
    inquireness: 'high',
    checkpointOverrides: {},
    modelChoices: {},
    effortChoices: {},
  };

  it('reports changed inherited values the run would use', () => {
    const after: CreationDefaults['defaults'] = {
      ...WORKSPACE,
      inquireness: 'none',
      models: [{ phase: 'Planning', model: 'model-z' }, ...WORKSPACE.models.slice(1)],
      checkpoints: { ...WORKSPACE.checkpoints!, manualPublish: true },
    };
    expect(inheritedChanges(WORKSPACE, after, context)).toEqual([
      { label: 'Planning questions', before: 'high', after: 'none' },
      { label: 'Manual publish', before: 'Off', after: 'On' },
      { label: 'Planning model', before: 'model-a', after: 'model-z' },
    ]);
  });

  it('ignores overridden, hidden and unchanged values', () => {
    const after: CreationDefaults['defaults'] = {
      ...WORKSPACE,
      models: [{ phase: 'Planning', model: 'model-z' }, ...WORKSPACE.models.slice(1)],
      checkpoints: { ...WORKSPACE.checkpoints!, manualPublish: true, designReview: true },
    };
    expect(
      inheritedChanges(WORKSPACE, after, {
        ...context,
        modelChoices: { planning: 'mine' },
        checkpointOverrides: { manualPublish: false },
      }),
    ).toEqual([]);
    expect(inheritedChanges(WORKSPACE, WORKSPACE, context)).toEqual([]);
  });
});
