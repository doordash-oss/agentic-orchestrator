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
import { featureConfigSnapshot } from '../../test/agenticoMock';
import {
  editableKeys,
  effectiveShared,
  parentShared,
  reconcile,
  settingDiscrepancies,
  sharedChanges,
  sharedRequest,
} from './refactorShared';

const parent = parentShared(
  featureConfigSnapshot({
    current: {
      pipeline: 'large',
      inquireness: 'high',
      models: { research: 'model-research', planning: 'model-plan' },
      effort: { research: 'high', planning: 'medium' },
      checkpoints: {
        inquiryReview: true,
        researchReview: true,
        designReview: false,
        roadmapReview: true,
        phasePlanReview: true,
        manualPublish: false,
        draftPublish: false,
      },
    },
  }),
  { riskLevel: 'medium', exitCriteria: 'Parent criteria' },
);

describe('editableKeys', () => {
  it('never offers Pick a look to a pass, which follows its parent’s look', () => {
    expect(editableKeys('large')).toContain('gate.designReview');
    expect(editableKeys('large')).not.toContain('gate.pickLook');
  });
});

describe('effectiveShared', () => {
  it('keeps the parent’s values for stages and gates a shorter child pipeline skips', () => {
    const draft = {
      ...parent,
      'model.research': 'edited-but-skipped',
      'gate.inquiryReview': 'off',
      'model.planning': 'model-plan-new',
    };
    const effective = effectiveShared('medium', draft, parent);
    expect(effective['model.research']).toBe('model-research');
    expect(effective['effort.research']).toBe('high');
    expect(effective['gate.inquiryReview']).toBe('on');
    expect(effective['model.planning']).toBe('model-plan-new');

    // The request carries the parent's skipped-stage values so the server's
    // wholesale replacement does not erase them.
    const request = sharedRequest(effective);
    expect(request.models).toEqual({ research: 'model-research', planning: 'model-plan-new' });
    expect(request.effort).toEqual({ research: 'high', planning: 'medium' });
    expect(request.checkpoints?.inquiryReview).toBe(true);
  });

  it('treats blank exit criteria as the parent’s, so they never change the parent', () => {
    const effective = effectiveShared('large', { ...parent, exitCriteria: '  ' }, parent);
    expect(effective.exitCriteria).toBe('Parent criteria');
    expect(sharedChanges(parent, effective)).toEqual([]);
  });
});

describe('sharedChanges', () => {
  it('lists every changed parent value with its effective before and after', () => {
    const effective = effectiveShared(
      'large',
      { ...parent, risk: 'high', 'gate.manualPublish': 'on', 'model.planning': '' },
      parent,
    );
    expect(sharedChanges(parent, effective)).toEqual([
      {
        key: 'model.planning',
        label: 'Model · Planning',
        before: 'Model-plan',
        after: 'Workspace default',
      },
      { key: 'gate.manualPublish', label: 'Manual publish', before: 'Off', after: 'On' },
      { key: 'risk', label: 'Risk', before: 'Medium', after: 'High' },
    ]);
  });
});

describe('reconcile', () => {
  it('refreshes untouched values, keeps independent edits and reports differing overlaps', () => {
    const draft = { ...parent, risk: 'high', inquireness: 'none' };
    const latest = { ...parent, 'model.planning': 'model-plan-latest', inquireness: 'medium' };
    const result = reconcile(draft, parent, latest);
    expect(result.draft['model.planning']).toBe('model-plan-latest');
    expect(result.draft.risk).toBe('high');
    expect(result.refreshed).toEqual(['Model · Planning']);
    expect(result.overlaps).toEqual([
      { key: 'inquireness', label: 'Planning questions', mine: 'None', latest: 'Medium' },
    ]);
  });

  it('is silent when both sides made the same change', () => {
    const draft = { ...parent, risk: 'high' };
    const result = reconcile(draft, parent, { ...parent, risk: 'high' });
    expect(result.refreshed).toEqual([]);
    expect(result.overlaps).toEqual([]);
  });
});

describe('settingDiscrepancies', () => {
  it('flags only reviewed, editable values the created pass reports differently', () => {
    const reviewed = effectiveShared('medium', parent, parent);
    const created = { ...reviewed, 'model.planning': 'other', 'model.research': 'ignored' };
    expect(settingDiscrepancies('medium', reviewed, created)).toEqual([
      { key: 'model.planning', label: 'Model · Planning', before: 'Model-plan', after: 'Other' },
    ]);
  });
});
