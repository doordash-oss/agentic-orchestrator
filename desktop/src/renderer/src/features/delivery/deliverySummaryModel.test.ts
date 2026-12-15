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
import { featureCommandViews } from '../../../../shared/commands';
import type { CompletionPreflightResult, FeatureSnapshot } from '../../../../shared/ipc';
import { featureCommandOwnerOf } from '../featureCommands';
import {
  deliveryAction,
  deliveryPreflight,
  deliverySnapshot,
  preflightRepo,
} from './deliveryFixtures';
import { deliveryVerbModels, type DeliveryVerbModel } from './deliveryGate';
import { classifyRepos } from './deliveryRepos';
import type { ConfirmedStep } from './deliverySession';
import {
  attentionRepoOf,
  deliverySummaryModel,
  followUpPasses,
  GAP_DONE_HOW,
  GAP_PULL_REQUEST,
  GAP_WHEN_HOW,
  type PreflightState,
} from './deliverySummaryModel';

function verbsFor(
  snapshot: FeatureSnapshot,
  preflight: CompletionPreflightResult | null,
  preflightState: PreflightState = 'ready',
): DeliveryVerbModel[] {
  return deliveryVerbModels({
    commands: featureCommandViews(snapshot.actions, featureCommandOwnerOf(snapshot), {
      hasSelection: true,
    }),
    preflight,
    repos: classifyRepos(preflight),
    preflightState,
    publishLocked: false,
  });
}

function modelFor(
  snapshot: FeatureSnapshot,
  preflight: CompletionPreflightResult | null,
  options: { state?: PreflightState; steps?: ConfirmedStep[] } = {},
) {
  const state = options.state ?? 'ready';
  return deliverySummaryModel({
    snapshot,
    preflight,
    preflightState: state,
    verbs: verbsFor(snapshot, preflight, state),
    steps: options.steps ?? [],
  });
}

const failure = {
  code: 'publish_pull_request_failed',
  class: 'needs_action' as const,
  title: 'Pull request could not be opened',
  summary: 'GitHub refused the request.',
  remediation: { hint: 'Check repository access, then retry.' },
};

describe('outstanding work', () => {
  it('names failed and blocked repositories first, with issue and remedy', () => {
    const preflight = deliveryPreflight([
      preflightRepo('api'),
      preflightRepo('web', { status: 'blocked', blocker: 'worktree has conflicts' }),
      preflightRepo('zeta', { error: failure, prUrl: 'https://x.test/zeta/pull/9' }),
    ]);
    const model = modelFor(deliverySnapshot({ repos: ['api', 'web', 'zeta'] }), preflight);
    expect(model.outstanding.map((g) => [g.id, g.rows.map((r) => r.repo)])).toEqual([
      ['attention', ['zeta', 'web']],
      ['first', ['api']],
    ]);
    const [failed, blocked] = model.outstanding[0]!.rows;
    expect(failed).toMatchObject({
      mark: { word: 'Failed', glyph: '✕' },
      issue: 'Pull request could not be opened.',
      remedy: 'Check repository access, then retry.',
      destination: { kind: 'pull-request', label: '#9' },
      branch: 'feature/search-revamp',
    });
    expect(blocked).toMatchObject({
      mark: { word: 'Blocked' },
      issue: 'Worktree has conflicts.',
      remedy: 'Resolve this, then refresh to check again.',
    });
    expect(model.headline).toBe('Publishing zeta failed');
    expect(model.attentionRepo).toBe('zeta');
    expect(attentionRepoOf(preflight)).toBe('zeta');
  });

  it('separates first delivery from later work, with reported counts', () => {
    const preflight = deliveryPreflight([
      preflightRepo('api'),
      preflightRepo('web', {
        status: 'unpublished_changes',
        prUrl: 'https://x.test/web/pull/41',
        pendingCommits: 3,
        pendingDirty: true,
      }),
      preflightRepo('lib', {
        publishable: false,
        status: 'unmerged_changes',
        pendingCommits: 1,
        baseBranch: 'trunk',
      }),
    ]);
    const model = modelFor(deliverySnapshot({ repos: ['api', 'web', 'lib'] }), preflight);
    const first = model.outstanding.find((g) => g.id === 'first')!;
    const later = model.outstanding.find((g) => g.id === 'later')!;
    expect(first.rows.map((r) => r.repo)).toEqual(['api']);
    expect(first.rows[0]).toMatchObject({
      mark: { word: 'Ready' },
      destination: { kind: 'new-pull-request', label: 'new pull request' },
      work: '2 commits',
    });
    expect(later.rows.map((r) => r.repo)).toEqual(['web', 'lib']);
    expect(later.rows[0]).toMatchObject({
      mark: { word: 'Updates', glyph: '↑' },
      work: '3 commits · uncommitted changes',
      destination: { kind: 'pull-request', label: '#41' },
    });
    expect(later.rows[1]).toMatchObject({
      destination: { kind: 'branch', label: 'trunk' },
      issue: 'Later work isn’t merged into trunk yet.',
    });
  });

  it('never calls a pull request merged or deployed', () => {
    const preflight = deliveryPreflight([
      preflightRepo('api', { status: 'completed', prUrl: 'https://x.test/api/pull/1' }),
      preflightRepo('web', { status: 'already_published', prUrl: 'https://x.test/web/pull/2' }),
    ]);
    const model = modelFor(deliverySnapshot({ repos: ['api', 'web'] }), preflight);
    expect(model.delivered.map((r) => [r.repo, r.mark.word, r.issue])).toEqual([
      ['api', 'Published', 'Has a pull request.'],
      ['web', 'Published', 'Has a pull request.'],
    ]);
    const claims = JSON.stringify([model.headline, model.subline, model.delivered]);
    expect(claims).not.toMatch(/deployed|merged/i);
    expect(model.delivered.every((row) => row.work === undefined)).toBe(true);
  });
});

describe('not delivered', () => {
  it('distinguishes untouched, local-only and unknown from delivered', () => {
    const preflight = deliveryPreflight([
      preflightRepo('api', { touched: false }),
      preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
      preflightRepo('odd', { status: 'mystery_state' }),
      preflightRepo('web', { status: 'already_published', prUrl: 'https://x.test/web/pull/2' }),
    ]);
    const model = modelFor(
      deliverySnapshot({ repos: ['api', 'tools', 'odd', 'web', 'ghost'] }),
      preflight,
    );
    expect(model.notDelivered.map((r) => [r.repo, r.mark.word])).toEqual([
      ['odd', 'Unknown'],
      ['api', 'Untouched'],
      ['tools', 'Local only'],
      ['ghost', 'Unavailable'],
    ]);
    expect(model.notDelivered[0]!.issue).toContain('mystery_state');
    expect(model.delivered.map((r) => r.repo)).toEqual(['web']);
  });

  it('marks every repository unavailable when the preflight failed', () => {
    const model = modelFor(deliverySnapshot(), null, { state: 'failed' });
    expect(model.headline).toBe('Delivery status couldn’t be read');
    expect(model.notDelivered.map((r) => [r.repo, r.mark.word])).toEqual([
      ['api', 'Unavailable'],
      ['tools', 'Unavailable'],
      ['web', 'Unavailable'],
    ]);
    expect(model.delivered).toEqual([]);
    expect(model.primary).toBeNull();
  });

  it('claims nothing while the preflight loads', () => {
    const model = modelFor(deliverySnapshot(), null, { state: 'loading' });
    expect(model.checking).toBe(true);
    expect(model.notDelivered).toEqual([]);
    expect(model.outstanding).toEqual([]);
    expect(model.headline).toBe('The work is ready to go out');
  });
});

describe('primary verb', () => {
  it('offers exactly one primary, in Publish → Merge → Mark done → Clean up order', () => {
    const model = modelFor(deliverySnapshot(), deliveryPreflight());
    expect(model.verbs.map((v) => v.verb)).toEqual(['publish', 'merge', 'mark-done', 'cleanup']);
    expect(model.verbs.filter((v) => v.primary)).toHaveLength(1);
    expect(model.primary?.verb).toBe('publish');
  });

  it('leads with the blocker, not cleanup, when delivery is held before Done', () => {
    const snapshot = deliverySnapshot({
      actions: [
        deliveryAction('publish', false, { code: 'held', message: 'Publishing is paused' }),
        deliveryAction('merge', false, { code: 'held', message: 'Merging is paused' }),
        deliveryAction('mark-done', false, { code: 'held', message: 'Not ready' }),
        deliveryAction('cleanup'),
      ],
    });
    const preflight = deliveryPreflight([
      preflightRepo('api', { status: 'blocked', blocker: 'base branch moved' }),
    ]);
    const model = deliverySummaryModel({
      snapshot: { ...snapshot, repos: ['api'] },
      preflight,
      preflightState: 'ready',
      verbs: verbsFor(snapshot, preflight),
      steps: [],
    });
    expect(model.primary).toBeNull();
    expect(model.verbs.find((v) => v.verb === 'cleanup')).toMatchObject({
      enabled: true,
      primary: false,
    });
    expect(model.blocker).toBe('api: Base branch moved.');
  });

  it('keeps outstanding updates visible on Done with the reason they are held', () => {
    const snapshot = deliverySnapshot({
      status: 'Done',
      repos: ['web'],
      actions: [
        deliveryAction('publish', false, { code: 'feature_done', message: 'Feature is done' }),
        deliveryAction('merge', false, { code: 'feature_done', message: 'Feature is done' }),
        deliveryAction('mark-done', false, { code: 'feature_done', message: 'Feature is done' }),
        deliveryAction('cleanup'),
      ],
    });
    const preflight = deliveryPreflight([
      preflightRepo('web', {
        status: 'unpublished_changes',
        prUrl: 'https://x.test/web/pull/41',
        pendingCommits: 3,
      }),
    ]);
    const model = modelFor(snapshot, preflight);
    expect(model.headline).toBe('Done, with updates still to deliver');
    const row = model.outstanding[0]!.rows[0]!;
    expect(row).toMatchObject({ repo: 'web', destination: { label: '#41' }, work: '3 commits' });
    expect(row.remedy).toMatch(/^Publish updates isn’t available: /);
    // On Done, cleanup may lead.
    expect(model.primary?.verb).toBe('cleanup');
    expect(model.headline).not.toMatch(/merged|published/i);
  });
});

describe('completed steps', () => {
  const step = (overrides: Partial<ConfirmedStep> = {}): ConfirmedStep => ({
    verb: 'publish',
    label: 'Publish',
    confirmedAt: '2026-12-15T10:00:00Z',
    accepted: true,
    repos: [{ repo: 'api', outcome: 'published', kind: 'new', prUrl: 'https://x.test/api/pull/7' }],
    summary: 'Opened 1 pull request.',
    ...overrides,
  });

  it('uses session records, keeping Publish updates separate from Publish', () => {
    const model = modelFor(deliverySnapshot(), deliveryPreflight(), {
      steps: [step(), step({ label: 'Publish updates', repos: [] })],
    });
    expect(model.steps.map((s) => [s.id, s.title, s.source])).toEqual([
      ['delivery-step-0', 'Published', 'session'],
      ['delivery-step-1', 'Published updates', 'session'],
    ]);
    expect(model.steps[0]!.repos[0]).toMatchObject({
      result: 'Opened a pull request.',
      prUrl: 'https://x.test/api/pull/7',
    });
    expect(model.steps[0]!.gaps).toEqual([]);
  });

  it('reconstructs only supported facts after relaunch, with explicit gaps', () => {
    const snapshot = deliverySnapshot({ status: 'Done', repos: ['web', 'lib'] });
    const preflight = deliveryPreflight([
      preflightRepo('web', { status: 'completed', prUrl: 'https://x.test/web/pull/2' }),
      preflightRepo('lib', { publishable: false, status: 'completed' }),
    ]);
    const model = modelFor(snapshot, preflight);
    expect(model.steps.map((s) => [s.title, s.source])).toEqual([
      ['Published', 'reconstructed'],
      ['Merged', 'reconstructed'],
      ['Done', 'reconstructed'],
    ]);
    expect(model.steps[0]!.gaps).toEqual([GAP_WHEN_HOW, GAP_PULL_REQUEST]);
    expect(model.steps[1]!.gaps).toEqual([GAP_WHEN_HOW]);
    expect(model.steps[2]!.gaps).toEqual([GAP_WHEN_HOW, GAP_DONE_HOW]);
    expect(model.steps.every((s) => s.confirmedAt === undefined)).toBe(true);
  });

  it('does not invent a Done step when this session merged the feature to Done', () => {
    const snapshot = deliverySnapshot({ status: 'Done', repos: ['lib'] });
    const preflight = deliveryPreflight([
      preflightRepo('lib', { publishable: false, status: 'completed' }),
    ]);
    const model = modelFor(snapshot, preflight, {
      steps: [
        step({
          verb: 'merge',
          label: 'Merge',
          repos: [{ repo: 'lib', outcome: 'merged' }],
          summary: 'Merged. The feature is Done.',
        }),
      ],
    });
    expect(model.steps.map((s) => [s.title, s.source])).toEqual([['Merged', 'session']]);
  });

  it('never reconstructs cleanup', () => {
    const snapshot = deliverySnapshot({ status: 'Done', repos: [] });
    const model = modelFor(snapshot, deliveryPreflight([]));
    expect(model.steps.map((s) => s.kind)).toEqual(['mark-done']);
  });
});

describe('follow-up passes', () => {
  it('lists the pass launchers with their reasons and never the delivery verbs', () => {
    const passes = followUpPasses(deliverySnapshot());
    expect(passes.map((p) => [p.id, p.disabledReason !== undefined])).toEqual([
      ['rebase', true],
      ['refactor', false],
      ['review-feedback', true],
    ]);
  });
});
