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
import type { FeatureConfig } from '../../../../shared/ipc';
import { mockWorkspaceDefaults } from '../../test/agenticoMock';
import {
  FEATURE_MERGE_UNITS,
  featureConsentScope,
  pairedBaseline,
  planPairedSave,
  resolveConflict,
  threeWayMerge,
  workspaceConsentScope,
} from './configMerge';

const BASE: FeatureConfig = {
  models: { implementation: 'opus' },
  effort: { implementation: 'high' },
  inquireness: 'medium',
  checkpoints: {
    inquiryReview: false,
    researchReview: false,
    designReview: false,
    roadmapReview: true,
    phasePlanReview: true,
    manualPublish: true,
    draftPublish: false,
  },
  pipeline: 'large',
  inputNotifications: 'default',
  automaticReviewMode: 'default',
};

describe('threeWayMerge', () => {
  it('keeps independent changes from both sides', () => {
    const mine = { ...BASE, inquireness: 'high' as const };
    const theirs = { ...BASE, inputNotifications: 'muted' as const };
    const { merged, conflicts } = threeWayMerge(FEATURE_MERGE_UNITS, BASE, mine, theirs);
    expect(conflicts).toEqual([]);
    expect(merged.inquireness).toBe('high');
    expect(merged.inputNotifications).toBe('muted');
  });

  it('reports model and effort together as one conflict with old, current and proposed', () => {
    const mine = { ...BASE, effort: { implementation: 'low' as const } };
    const theirs = { ...BASE, models: { implementation: 'sonnet' } };
    const { merged, conflicts } = threeWayMerge(FEATURE_MERGE_UNITS, BASE, mine, theirs);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toEqual({
      id: 'phase.implementation',
      label: 'Implementation model and effort',
      base: { model: 'opus', effort: 'high' },
      current: { model: 'sonnet', effort: 'high' },
      proposed: { model: 'opus', effort: 'low' },
    });
    // Until a choice is made, the draft keeps its own value.
    expect(merged.effort.implementation).toBe('low');
    const kept = resolveConflict(FEATURE_MERGE_UNITS, merged, conflicts[0]!, 'current');
    expect(kept.models.implementation).toBe('sonnet');
    expect(kept.effort.implementation).toBe('high');
  });

  it('treats Roadmap review and Phase plan review as one dependent unit', () => {
    const mine = {
      ...BASE,
      checkpoints: { ...BASE.checkpoints, roadmapReview: false, phasePlanReview: false },
    };
    const theirs = { ...BASE, checkpoints: { ...BASE.checkpoints, phasePlanReview: false } };
    const { conflicts } = threeWayMerge(FEATURE_MERGE_UNITS, BASE, mine, theirs);
    expect(conflicts.map((c) => c.id)).toEqual(['gate.roadmap']);
  });

  it('accepts the same change made on both sides without a conflict', () => {
    const both = { ...BASE, inquireness: 'none' as const };
    expect(threeWayMerge(FEATURE_MERGE_UNITS, BASE, both, both).conflicts).toEqual([]);
  });
});

describe('consent scope', () => {
  it('needs consent for explicit skip and for inheriting a workspace that skips', () => {
    const skipWorkspace = mockWorkspaceDefaults({ dangerouslySkipPermissions: true });
    const calm = mockWorkspaceDefaults();
    const explicit = { ...BASE, automaticReviewMode: 'dangerously_skip_permissions' as const };
    const baseline = { ...BASE, automaticReviewMode: 'enabled' as const };
    expect(featureConsentScope(explicit, BASE, calm, 'f', [])).not.toBeNull();
    expect(featureConsentScope(BASE, baseline, skipWorkspace, 'f', [])).not.toBeNull();
    expect(featureConsentScope(BASE, baseline, calm, 'f', [])).toBeNull();
    // An unchanged choice needs no new consent even if the workspace skips.
    expect(featureConsentScope(BASE, BASE, skipWorkspace, 'f', [])).toBeNull();
  });

  it('changes scope when the inherited workspace value or the pair changes', () => {
    const explicit = { ...BASE, automaticReviewMode: 'dangerously_skip_permissions' as const };
    const a = featureConsentScope(explicit, BASE, mockWorkspaceDefaults(), 'f', []);
    const b = featureConsentScope(explicit, BASE, mockWorkspaceDefaults(), 'f', ['f', 'child']);
    expect(a).not.toBe(b);
    const ws = mockWorkspaceDefaults();
    expect(workspaceConsentScope({ ...ws, dangerouslySkipPermissions: true }, ws, 'srv')).toBe(
      workspaceConsentScope({ ...ws, dangerouslySkipPermissions: true }, ws, 'srv'),
    );
    expect(workspaceConsentScope(ws, ws, 'srv')).toBeNull();
  });
});

describe('paired saves', () => {
  it('keeps values for stages only the other pipeline runs', () => {
    const child = {
      ...BASE,
      pipeline: 'medium',
      models: { implementation: 'opus' },
      checkpoints: { ...BASE.checkpoints, inquiryReview: false },
    };
    const parent = {
      ...BASE,
      models: { implementation: 'opus', research: 'sonnet' },
      checkpoints: { ...BASE.checkpoints, inquiryReview: true },
    };
    const union = pairedBaseline(child, parent);
    expect(union.pipeline).toBe('medium');
    expect(union.models.research).toBe('sonnet');
    expect(union.checkpoints.inquiryReview).toBe(true);
  });

  it('leaves Pick a look out of a shared write: only the parent has one', () => {
    const parent = { ...BASE, checkpoints: { ...BASE.checkpoints, pickLook: true } };
    expect(pairedBaseline(parent, BASE).checkpoints).not.toHaveProperty('pickLook');
    expect(
      pairedBaseline({ ...BASE, pipeline: 'medium' as const }, parent).checkpoints,
    ).not.toHaveProperty('pickLook');
  });

  it('omits the unchanged optional group and splits when both changed', () => {
    const gates = { ...BASE, checkpoints: { ...BASE.checkpoints, designReview: true } };
    expect(planPairedSave(gates, BASE)).toEqual(
      expect.objectContaining({
        split: false,
        omit: { checkpoints: false, automaticReviewMode: true },
      }),
    );
    const auto = { ...BASE, automaticReviewMode: 'enabled' as const };
    expect(planPairedSave(auto, BASE)).toEqual(
      expect.objectContaining({
        split: false,
        omit: { checkpoints: true, automaticReviewMode: false },
      }),
    );
    const both = {
      ...gates,
      automaticReviewMode: 'enabled' as const,
      inquireness: 'high' as const,
    };
    const plan = planPairedSave(both, BASE);
    expect(plan.split).toBe(true);
    expect(plan.omit).toEqual({ checkpoints: false, automaticReviewMode: true });
    expect(plan.config.automaticReviewMode).toBe('default');
    expect(plan.config.inquireness).toBe('high');
    expect(plan.config.checkpoints.designReview).toBe(true);
  });
});
