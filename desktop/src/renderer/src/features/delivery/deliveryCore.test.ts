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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { featureCommandViews } from '../../../../shared/commands';
import { buildCanonicalError } from '../../../../shared/errors';
import type { OperationCheck } from '../../../../shared/ipc';
import { installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { featureCommandContextOf, featureCommandOwnerOf } from '../featureCommands';
import { resetOperationLedgerForTests, unresolvedChecks } from '../operations/operationLedger';
import { verifyOperation } from '../operations/operationVerifiers';
import {
  classifyDeliveryError,
  isStaleRejection,
  runDeliveryAttempt,
  ADMISSION_REFUSED_REASON,
} from './deliveryAttempt';
import {
  canonicalRejection,
  deliveryAction,
  deliveryPreflight,
  deliverySnapshot,
  preflightRepo,
  DELIVERY_FEATURE_ID,
} from './deliveryFixtures';
import {
  deliveryVerbModels,
  PUBLISH_LOCKED_REASON,
  PREFLIGHT_UNAVAILABLE_REASON,
  withDeliveryCommands,
} from './deliveryGate';
import { classifyRepo, classifyRepos, publishTargets } from './deliveryRepos';
import { isPublishLocked, resetPublishLocksForTests } from './publishLocks';
import { CONTEXT_CHANGED_REASON, EFFECT_CHANGED_REASON, judgeReading } from './useDeliveryReview';

const SERVER = 'server-a';

function commandsFor(snapshot = deliverySnapshot()) {
  return featureCommandViews(snapshot.actions, featureCommandOwnerOf(snapshot), {
    hasSelection: true,
  });
}

describe('repository classification', () => {
  it('leads with a failure even while the server still calls the repository eligible', () => {
    const failed = classifyRepo(
      preflightRepo('api', {
        error: {
          code: 'publish_pull_request_failed',
          class: 'needs_action',
          title: 'T',
          summary: 'S',
        },
      }),
    );
    expect(failed).toMatchObject({ state: 'failed', outstanding: true, verb: 'publish' });
  });

  it('separates first delivery from later unpublished and unmerged work', () => {
    const repos = classifyRepos(
      deliveryPreflight([
        preflightRepo('web', { status: 'unpublished_changes', prUrl: 'https://x/pull/1' }),
        preflightRepo('api'),
        preflightRepo('lib', { publishable: false }),
        preflightRepo('cli', { publishable: false, status: 'unmerged_changes' }),
      ]),
    );
    expect(repos.map((r) => [r.repo, r.state, r.firstDelivery])).toEqual([
      ['api', 'ready-publish', true],
      ['lib', 'ready-merge', true],
      ['web', 'unpublished', false],
      ['cli', 'unmerged', false],
    ]);
  });

  it('never calls an untouched, local-only or unknown repository delivered', () => {
    const repos = classifyRepos(
      deliveryPreflight([
        preflightRepo('a', { touched: false, status: 'untouched' }),
        preflightRepo('b', { publishable: false, touched: false, status: 'ineligible' }),
        preflightRepo('c', { status: 'something_new' }),
      ]),
    );
    expect(repos.map((r) => r.state)).toEqual(['unknown', 'untouched', 'local-only']);
    expect(repos.every((r) => !r.outstanding)).toBe(true);
  });

  it('reads a Done publishable repository as having a pull request, not as merged', () => {
    expect(
      classifyRepo(preflightRepo('api', { status: 'completed', prUrl: 'https://x/pull/1' })).state,
    ).toBe('published');
  });

  it('retries a failed repository as a new pull request or as an update by its link', () => {
    const error = {
      code: 'publish_push_failed',
      class: 'needs_action' as const,
      title: 'T',
      summary: 'S',
    };
    const { newPullRequests, updates } = publishTargets(
      classifyRepos(
        deliveryPreflight([
          preflightRepo('api', { error }),
          preflightRepo('web', { error, prUrl: 'https://x/pull/2', status: 'unpublished_changes' }),
        ]),
      ),
    );
    expect(newPullRequests.map((r) => r.repo)).toEqual(['api']);
    expect(updates.map((r) => r.repo)).toEqual(['web']);
  });
});

describe('delivery verb gate', () => {
  it('chooses one primary action in Publish, Merge, Mark done, Clean up order', () => {
    const preflight = deliveryPreflight();
    const models = deliveryVerbModels({
      commands: commandsFor(),
      preflight,
      repos: classifyRepos(preflight),
      preflightState: 'ready',
      publishLocked: false,
    });
    expect(models.map((m) => [m.verb, m.label, m.enabled, m.primary])).toEqual([
      ['publish', 'Publish', true, true],
      ['merge', 'Merge', false, false],
      ['mark-done', 'Mark done', true, false],
      ['cleanup', 'Clean up', true, false],
    ]);
    expect(models[1]?.reason).toBe('No repository has work to merge.');
  });

  it('never lets repository eligibility override a disabled feature command', () => {
    const snapshot = deliverySnapshot({
      status: 'Done',
      actions: [
        deliveryAction('publish', false, { code: 'done', message: 'Feature is done.' }),
        deliveryAction('mark-done', false, { code: 'done', message: 'Feature is done.' }),
        deliveryAction('cleanup'),
      ],
    });
    const preflight = deliveryPreflight([
      preflightRepo('web', { status: 'unpublished_changes', prUrl: 'https://x/pull/1' }),
    ]);
    const models = deliveryVerbModels({
      commands: commandsFor(snapshot),
      preflight,
      repos: classifyRepos(preflight),
      preflightState: 'ready',
      publishLocked: false,
    });
    const publish = models.find((m) => m.verb === 'publish')!;
    expect(publish).toMatchObject({
      label: 'Publish updates',
      enabled: false,
      reason: 'Feature is done.',
      pendingWork: true,
    });
    expect(models.find((m) => m.primary)?.verb).toBe('cleanup');
  });

  it('holds every verb while delivery status is unavailable, and Publish while locked', () => {
    const failed = deliveryVerbModels({
      commands: commandsFor(),
      preflight: deliveryPreflight(),
      repos: classifyRepos(deliveryPreflight()),
      preflightState: 'failed',
      publishLocked: false,
    });
    expect(failed.every((m) => !m.enabled && m.reason === PREFLIGHT_UNAVAILABLE_REASON)).toBe(true);
    const locked = deliveryVerbModels({
      commands: commandsFor(),
      preflight: deliveryPreflight(),
      repos: classifyRepos(deliveryPreflight()),
      preflightState: 'ready',
      publishLocked: true,
    });
    expect(locked[0]).toMatchObject({ enabled: false, reason: PUBLISH_LOCKED_REASON });
    expect(locked.find((m) => m.primary)?.verb).toBe('mark-done');
  });

  it('gives the palette and native menu the same label, effect and reason', () => {
    const commands = commandsFor();
    const preflight = deliveryPreflight([
      preflightRepo('web', { status: 'unpublished_changes', prUrl: 'https://x/pull/1' }),
    ]);
    const models = deliveryVerbModels({
      commands,
      preflight,
      repos: classifyRepos(preflight),
      preflightState: 'ready',
      publishLocked: false,
    });
    const merged = withDeliveryCommands(commands, models)!;
    expect(merged.find((v) => v.id === 'feature.publish')).toMatchObject({
      label: 'Publish updates',
      effect: 'publish:updates',
      enabled: true,
    });
    expect(merged.find((v) => v.id === 'feature.merge')).toMatchObject({
      enabled: false,
      reason: 'No repository has work to merge.',
    });
    expect(merged.find((v) => v.id === 'feature.start')).toEqual(
      commands.find((v) => v.id === 'feature.start'),
    );
  });
});

describe('fresh review judgment', () => {
  const snapshot = deliverySnapshot();
  const context = featureCommandContextOf(SERVER, snapshot);
  const base = {
    serverKey: SERVER,
    openedContext: context,
    verb: 'publish' as const,
    openedEffect: 'publish:publish',
    snapshot,
    preflight: deliveryPreflight(),
    publishLocked: false,
  };

  it('accepts the same server, feature, run, effect and a current revision', () => {
    expect(judgeReading(base).ok).toBe(true);
  });

  it('refuses another server, run or pass', () => {
    expect(judgeReading({ ...base, serverKey: 'server-b' })).toMatchObject({
      ok: false,
      reason: CONTEXT_CHANGED_REASON,
    });
    expect(judgeReading({ ...base, snapshot: deliverySnapshot({ activeRun: 4 }) })).toMatchObject({
      ok: false,
      reason: CONTEXT_CHANGED_REASON,
    });
  });

  it('refuses a changed effect, an empty revision, a lock and a held gate', () => {
    const updatesOnly = deliveryPreflight([
      preflightRepo('web', { status: 'unpublished_changes', prUrl: 'https://x/pull/1' }),
    ]);
    expect(judgeReading({ ...base, preflight: updatesOnly })).toMatchObject({
      ok: false,
      reason: EFFECT_CHANGED_REASON,
    });
    expect(
      judgeReading({ ...base, preflight: deliveryPreflight(undefined, { sourceRevision: ' ' }) }),
    ).toMatchObject({ ok: false });
    expect(judgeReading({ ...base, publishLocked: true })).toMatchObject({
      ok: false,
      reason: PUBLISH_LOCKED_REASON,
    });
    expect(judgeReading({ ...base, gate: 'unresolved' }).ok).toBe(false);
  });
});

describe('delivery attempt', () => {
  let mock: AgenticoMock;
  beforeEach(() => {
    resetOperationLedgerForTests();
    resetPublishLocksForTests();
    mock = installAgenticoMock({ feature: deliverySnapshot() });
  });
  afterEach(() => {
    resetOperationLedgerForTests();
    resetPublishLocksForTests();
  });

  const request = {
    featureId: DELIVERY_FEATURE_ID,
    action: 'publish' as const,
    body: { source_revision: 'rev-1', repos: ['api'], title: 'Ship it' },
  };

  it('saves a minimal check before sending once, then clears it on success', async () => {
    const order: string[] = [];
    mock.api.recordOperationCheck.mockImplementation(
      (r: Parameters<typeof window.agentico.recordOperationCheck>[0]) => {
        order.push('record');
        return Promise.resolve({ ...r, recordedAt: 'now', status: 'pending' } as OperationCheck);
      },
    );
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      order.push('send');
      return Promise.resolve({
        featureId: DELIVERY_FEATURE_ID,
        action: 'publish',
        result: 'published',
      });
    });
    const outcome = await runDeliveryAttempt({
      serverKey: SERVER,
      snapshot: deliverySnapshot(),
      effect: 'publish',
      targets: [{ repo: 'api', kind: 'publish-new' }],
      request,
    });
    expect(outcome.kind).toBe('accepted');
    expect(order).toEqual(['record', 'send']);
    const saved = mock.api.recordOperationCheck.mock.calls[0]![0];
    expect(Object.keys(saved).sort()).toEqual(
      ['effect', 'featureId', 'id', 'serverKey', 'sourceRun', 'targets'].sort(),
    );
    expect(JSON.stringify(saved)).not.toContain('Ship it');
    expect(mock.api.clearOperationCheck).toHaveBeenCalledTimes(1);
    expect(unresolvedChecks(SERVER)).toEqual([]);
  });

  it('withholds the send when the check cannot be saved', async () => {
    mock.api.recordOperationCheck.mockRejectedValue(
      canonicalRejection('E_OPERATION_CHECK_SAVE_FAILED'),
    );
    const outcome = await runDeliveryAttempt({
      serverKey: SERVER,
      snapshot: deliverySnapshot(),
      effect: 'merge',
      request: { featureId: DELIVERY_FEATURE_ID, action: 'merge', body: { source_revision: 'r' } },
    });
    expect(outcome.kind).toBe('save-failed');
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('admits one mutation across competing entry points', async () => {
    let release!: () => void;
    mock.api.dispatchFeatureAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ featureId: DELIVERY_FEATURE_ID, action: 'publish', result: 'ok' });
        }),
    );
    const first = runDeliveryAttempt({
      serverKey: SERVER,
      snapshot: deliverySnapshot(),
      effect: 'publish',
      request,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await runDeliveryAttempt({
      serverKey: SERVER,
      snapshot: deliverySnapshot(),
      effect: 'mark-done',
      request: {
        featureId: DELIVERY_FEATURE_ID,
        action: 'mark-done',
        body: { source_revision: 'r' },
      },
    });
    expect(second).toEqual({ kind: 'refused', reason: ADMISSION_REFUSED_REASON });
    release();
    expect((await first).kind).toBe('accepted');
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('keeps the check, locks publishing and never resends after a lost Publish reply', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    mock.api.getFeature.mockResolvedValue(deliverySnapshot());
    mock.api.preflightCompletion.mockResolvedValue(deliveryPreflight());
    const outcome = await runDeliveryAttempt({
      serverKey: SERVER,
      snapshot: deliverySnapshot(),
      effect: 'publish',
      targets: [{ repo: 'api', kind: 'publish-new' }],
      request,
    });
    expect(outcome).toMatchObject({ kind: 'uncertain', resolved: false });
    expect(isPublishLocked(SERVER, DELIVERY_FEATURE_ID)).toBe(true);
    expect(mock.api.lockPublish).toHaveBeenCalledWith({
      serverKey: SERVER,
      featureId: DELIVERY_FEATURE_ID,
    });
    expect(mock.api.updateOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'uncertain' }),
    );
    expect(mock.api.clearOperationCheck).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('classifies stale, before-effect and possibly partial failures', () => {
    const stale = {
      code: 'conflict',
      class: 'blocking' as const,
      title: 'Conflict',
      summary: 'The request conflicts with the current state.',
      diagnostics: 'stale completion preflight: source revision "a" is not current ("b")',
    };
    expect(isStaleRejection(stale)).toBe(true);
    expect(classifyDeliveryError('publish', stale)).toBe('stale');
    expect(classifyDeliveryError('merge', { ...stale, diagnostics: 'other' })).toBe('rejected');
    const bad = { code: 'bad_request', class: 'blocking' as const, title: 'B', summary: 'S' };
    expect(classifyDeliveryError('merge', bad)).toBe('failed');
    expect(classifyDeliveryError('mark-done', bad)).toBe('rejected');
    expect(classifyDeliveryError('cleanup', buildCanonicalError('E_SERVER_SWITCHED'))).toBe(
      'uncertain',
    );
  });
});

describe('delivery verifiers', () => {
  let mock: AgenticoMock;
  beforeEach(() => {
    mock = installAgenticoMock({ feature: deliverySnapshot() });
  });

  function check(overrides: Partial<OperationCheck>): OperationCheck {
    return {
      id: '11111111-1111-4111-8111-111111111111',
      serverKey: SERVER,
      featureId: DELIVERY_FEATURE_ID,
      sourceRun: 3,
      effect: 'publish',
      recordedAt: '2026-12-15T10:00:00.000Z',
      status: 'uncertain',
      ...overrides,
    };
  }

  it('proves a new pull request only by its new link', async () => {
    mock.api.getFeature.mockResolvedValue(deliverySnapshot());
    mock.api.preflightCompletion.mockResolvedValue(deliveryPreflight());
    const pending = await verifyOperation(
      check({ targets: [{ repo: 'api', kind: 'publish-new' }] }),
    );
    expect(pending.kind).toBe('inconclusive');
    mock.api.preflightCompletion.mockResolvedValue(
      deliveryPreflight([
        preflightRepo('api', {
          status: 'already_published',
          prUrl: 'https://x/pull/9',
          pendingCommits: 0,
        }),
      ]),
    );
    expect(
      (await verifyOperation(check({ targets: [{ repo: 'api', kind: 'publish-new' }] }))).kind,
    ).toBe('applied');
  });

  it('never treats an old pull request as a published update', async () => {
    mock.api.getFeature.mockResolvedValue(deliverySnapshot());
    mock.api.preflightCompletion.mockResolvedValue(
      deliveryPreflight([
        preflightRepo('web', {
          status: 'unpublished_changes',
          prUrl: 'https://x/pull/41',
          pendingCommits: 3,
        }),
      ]),
    );
    expect(
      (await verifyOperation(check({ targets: [{ repo: 'web', kind: 'publish-update' }] }))).kind,
    ).toBe('inconclusive');
  });

  it('treats a failed read and an unrecorded cleanup as inconclusive', async () => {
    mock.api.getFeature.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    expect((await verifyOperation(check({ effect: 'mark-done' }))).kind).toBe('inconclusive');
    mock.api.getFeature.mockResolvedValue(deliverySnapshot());
    expect((await verifyOperation(check({ effect: 'cleanup' }))).kind).toBe('inconclusive');
  });

  it('confirms Mark done by Done and reports a newer run as superseding', async () => {
    mock.api.getFeature.mockResolvedValue(deliverySnapshot({ status: 'Done' }));
    expect((await verifyOperation(check({ effect: 'mark-done' }))).kind).toBe('applied');
    mock.api.getFeature.mockResolvedValue(deliverySnapshot({ activeRun: 4 }));
    mock.api.preflightCompletion.mockResolvedValue(deliveryPreflight());
    expect((await verifyOperation(check({ effect: 'merge' }))).kind).toBe('superseded');
  });
});
