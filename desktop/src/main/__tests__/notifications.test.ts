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

import { describe, expect, it, vi } from 'vitest';
import type { AttentionSnapshot } from '../../shared/ipc';
import { AttentionNotificationCoordinator, type NotificationHandle } from '../notifications';

const READ = {
  serverKey: 'server-a',
  generation: 1,
  previewEnabled: false,
  featureLabel: () => 'Search revamp',
};

function nextNoticeId(): () => string {
  let n = 0;
  return () => `notice-${++n}`;
}

describe('AttentionNotificationCoordinator', () => {
  it('hands the click its request identity, server and connection generation', () => {
    let activateNotification: (() => void) | undefined;
    const notification: NotificationHandle = {
      show: vi.fn(),
      on: vi.fn((_event, listener) => {
        activateNotification = listener;
      }),
    };
    const activate = vi.fn();
    const deps = {
      sink: {
        isSupported: () => true,
        create: vi.fn(() => notification),
      },
      shouldNotify: () => true,
      activate,
      makeNoticeId: () => 'notice-1',
    };
    const coordinator = new AttentionNotificationCoordinator(deps);
    const snapshot: AttentionSnapshot = {
      items: [
        {
          kind: 'permission',
          id: 'permission-1',
          featureId: 'feature-1',
          toolName: 'Bash',
          waitingSince: '2026-07-22T12:00:00.000Z',
        },
      ],
    };

    coordinator.update(snapshot, { ...READ, previewEnabled: false });
    activateNotification?.();

    expect(activate).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledWith({
      noticeId: 'notice-1',
      serverKey: 'server-a',
      generation: 1,
      kind: 'permission',
      id: 'permission-1',
      occurrence: expect.stringMatching(/^[a-z0-9]+$/),
    });
  });

  it('never notifies for synthetic help items but still notifies real help requests', () => {
    const notification: NotificationHandle = { show: vi.fn(), on: vi.fn() };
    const create = vi.fn((_options: { title: string; body: string }) => notification);
    const coordinator = new AttentionNotificationCoordinator({
      sink: { isSupported: () => true, create },
      shouldNotify: () => true,
      activate: vi.fn(),
      makeNoticeId: nextNoticeId(),
    });
    const snapshot: AttentionSnapshot = {
      items: [
        {
          kind: 'help',
          id: 'feature-1:sess-1',
          featureId: 'feature-1',
          waitingSince: '2026-07-22T12:00:00.000Z',
          prompt: 'Agent has a question',
          waitingKind: 'coordinating',
        },
        {
          kind: 'help',
          id: 'feature-2:sess-2',
          featureId: 'feature-2',
          waitingSince: '2026-07-22T12:01:00.000Z',
          prompt: 'Which deploy target?',
          waitingKind: 'question',
        },
      ],
    };

    coordinator.update(snapshot, { ...READ, previewEnabled: true });

    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]?.[0].body).toContain('Help request');
  });
});

describe('AttentionNotificationCoordinator error items', () => {
  function errorItem() {
    return {
      kind: 'error' as const,
      id: 'error:feature-1:run::iteration_budget_exhausted',
      featureId: 'feature-1',
      waitingSince: '2026-08-05T12:00:00.000Z',
      ref: { scope: 'run' as const, code: 'iteration_budget_exhausted', featureId: 'feature-1' },
      class: 'blocking' as const,
      code: 'iteration_budget_exhausted',
      title: 'Iteration budget exhausted',
    };
  }

  it('notifies once while pending and again after the item clears and returns', () => {
    const notification: NotificationHandle = { show: vi.fn(), on: vi.fn() };
    const create = vi.fn((_options: { title: string; body: string }) => notification);
    const coordinator = new AttentionNotificationCoordinator({
      sink: { isSupported: () => true, create },
      shouldNotify: () => true,
      activate: vi.fn(),
      makeNoticeId: nextNoticeId(),
    });
    const options = { ...READ, previewEnabled: true };

    coordinator.update({ items: [errorItem()] }, options);
    expect(create).toHaveBeenCalledOnce();
    // The same pending item never re-notifies.
    coordinator.update({ items: [errorItem()] }, options);
    expect(create).toHaveBeenCalledOnce();
    // Clearing the item makes it eligible again.
    coordinator.update({ items: [] }, options);
    coordinator.update({ items: [errorItem()] }, options);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('composes the preview body from the class label, feature label, and catalog title', () => {
    const notification: NotificationHandle = { show: vi.fn(), on: vi.fn() };
    const create = vi.fn((_options: { title: string; body: string }) => notification);
    const coordinator = new AttentionNotificationCoordinator({
      sink: { isSupported: () => true, create },
      shouldNotify: () => true,
      activate: vi.fn(),
      makeNoticeId: nextNoticeId(),
    });

    coordinator.update({ items: [errorItem()] }, { ...READ, previewEnabled: true });

    const body = create.mock.calls[0]?.[0]?.body ?? '';
    expect(body).toContain('Failed');
    expect(body).toContain('Search revamp');
    expect(body).toContain('Iteration budget exhausted');
  });

  it('keeps the no-preview body unchanged for error items', () => {
    const notification: NotificationHandle = { show: vi.fn(), on: vi.fn() };
    const create = vi.fn((_options: { title: string; body: string }) => notification);
    const coordinator = new AttentionNotificationCoordinator({
      sink: { isSupported: () => true, create },
      shouldNotify: () => true,
      activate: vi.fn(),
      makeNoticeId: nextNoticeId(),
    });

    coordinator.update({ items: [errorItem()] }, { ...READ, previewEnabled: false });

    expect(create.mock.calls[0]?.[0].body).toBe('Agentico needs attention.');
  });
  it('notifies supervisor permissions and questions as actionable, labelled Supervisor', () => {
    const notification: NotificationHandle = { show: vi.fn(), on: vi.fn() };
    const create = vi.fn((_options: { title: string; body: string }) => notification);
    const coordinator = new AttentionNotificationCoordinator({
      sink: { isSupported: () => true, create },
      shouldNotify: () => true,
      activate: vi.fn(),
      makeNoticeId: nextNoticeId(),
    });
    const snapshot: AttentionSnapshot = {
      items: [
        {
          kind: 'permission',
          id: 'perm-sup',
          target: 'supervisor',
          sessionId: '__supervisor__.conv-1.1',
          toolName: 'Bash',
          waitingSince: '2026-07-22T12:00:00.000Z',
        },
        {
          kind: 'questions',
          id: 'ask-sup',
          target: 'supervisor',
          sessionId: '__supervisor__.conv-1.1',
          waitingSince: '2026-07-22T12:00:01.000Z',
          questions: [
            { index: 1, question: 'Which?', header: 'Which?', multiSelect: false, options: [] },
          ],
        },
      ],
    };

    coordinator.update(snapshot, { ...READ, previewEnabled: true });

    expect(create.mock.calls.map(([options]) => options.body)).toEqual([
      'Permission · Supervisor · Bash',
      'Questions · Supervisor · Which?',
    ]);
  });
});

describe('AttentionNotificationCoordinator delivery scope', () => {
  type Item = AttentionSnapshot['items'][number];
  const permission = (id: string, waitingSince = '2026-12-01T10:00:00.000Z'): Item => ({
    kind: 'permission',
    id,
    featureId: 'feature-1',
    toolName: 'Bash',
    waitingSince,
  });
  const question = (id: string): Item => ({
    kind: 'questions',
    id,
    featureId: 'feature-1',
    waitingSince: '2026-12-01T10:00:00.000Z',
    questions: [
      { index: 1, question: 'Which?', header: 'Which?', multiSelect: false, options: [] },
    ],
  });
  const help = (prompt: string, waitingSince = '2026-12-01T10:00:00.000Z'): Item => ({
    kind: 'help',
    id: 'feature-1:session-1',
    featureId: 'feature-1',
    sessionId: 'session-1',
    waitingSince,
    prompt,
    waitingKind: 'question',
  });
  const childReview = (): Item => ({
    kind: 'review',
    id: 'review:child-1:2:plan:plan_review',
    featureId: 'child-1',
    parentFeatureId: 'feature-1',
    passName: 'Refactor pass',
    waitingSince: '2026-12-01T10:00:00.000Z',
    reviewKind: 'Plan',
    phase: 'plan',
  });

  function harness(options: { focused?: () => boolean } = {}) {
    const clicks: Array<() => void> = [];
    const create = vi.fn((_options: { title: string; body: string }) => {
      const handle: NotificationHandle = {
        show: vi.fn(),
        on: vi.fn((_event, listener) => {
          clicks.push(listener);
        }),
      };
      return handle;
    });
    const activate = vi.fn();
    const coordinator = new AttentionNotificationCoordinator({
      sink: { isSupported: () => true, create },
      shouldNotify: () => !(options.focused?.() ?? false),
      activate,
      makeNoticeId: nextNoticeId(),
    });
    return { coordinator, create, activate, clicks };
  }

  it('asks to pick a look in its own words', () => {
    const { coordinator, create } = harness();
    coordinator.update(
      {
        items: [
          {
            kind: 'review',
            id: 'review:feature-1:1:design:LookNeedsReview',
            featureId: 'feature-1',
            waitingSince: '2026-12-01T10:00:00.000Z',
            reviewKind: 'Look',
            phase: 'design',
          },
        ],
      },
      { ...READ, previewEnabled: true },
    );
    expect(create.mock.calls.map(([options]) => options.body)).toEqual([
      'Pick a look for Search revamp',
    ]);
  });

  it('stays quiet on repeated reads and on A–B–A with the same request', () => {
    const { coordinator, create } = harness();
    coordinator.update({ items: [permission('p-1')] }, READ);
    coordinator.update({ items: [permission('p-1')] }, READ);
    // Server B has nothing pending; switching back to A keeps A's history.
    coordinator.update({ items: [] }, { ...READ, serverKey: 'server-b', generation: 2 });
    coordinator.update({ items: [permission('p-1')] }, { ...READ, generation: 3 });
    expect(create).toHaveBeenCalledOnce();
  });

  it('alerts for an identical id on another server and for a different kind with the same id', () => {
    const { coordinator, create } = harness();
    coordinator.update({ items: [permission('shared')] }, READ);
    coordinator.update(
      { items: [permission('shared')] },
      { ...READ, serverKey: 'server-b', generation: 2 },
    );
    coordinator.update({ items: [permission('shared'), question('shared')] }, READ);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('keeps a suppressed request eligible for a later qualifying read', () => {
    let focused = true;
    const { coordinator, create } = harness({ focused: () => focused });
    coordinator.update({ items: [permission('p-1')] }, READ);
    expect(create).not.toHaveBeenCalled();
    focused = false;
    coordinator.update({ items: [permission('p-1')] }, READ);
    expect(create).toHaveBeenCalledOnce();
  });

  it('expires the old click after a confirmed disappearance and alerts the recurrence', () => {
    const { coordinator, create, activate, clicks } = harness();
    coordinator.update({ items: [permission('p-1')] }, READ);
    const first = () => activate.mock.calls[0]![0];
    clicks[0]!();
    expect(coordinator.isCurrent(first())).toBe(true);
    coordinator.update({ items: [] }, READ);
    expect(coordinator.isCurrent(first())).toBe(false);
    coordinator.update({ items: [permission('p-1')] }, READ);
    expect(create).toHaveBeenCalledTimes(2);
    expect(coordinator.isCurrent(first())).toBe(false);
  });

  it('never compares observations across servers', () => {
    const { coordinator, activate, clicks } = harness();
    coordinator.update({ items: [permission('p-1')] }, READ);
    clicks[0]!();
    // An empty read of server B says nothing about server A.
    coordinator.update({ items: [] }, { ...READ, serverKey: 'server-b', generation: 2 });
    expect(coordinator.isCurrent(activate.mock.calls[0]![0])).toBe(true);
  });

  it('treats a replaced help prompt at the same address as a new request', () => {
    const { coordinator, create, activate, clicks } = harness();
    coordinator.update({ items: [help('Which region?')] }, READ);
    clicks[0]!();
    coordinator.update({ items: [help('Which bucket?', '2026-12-01T10:05:00.000Z')] }, READ);
    expect(create).toHaveBeenCalledTimes(2);
    expect(coordinator.isCurrent(activate.mock.calls[0]![0])).toBe(false);
  });

  it('keeps a child review delivered when its detail read is inconclusive', () => {
    const { coordinator, create, activate, clicks } = harness();
    coordinator.update({ items: [childReview()] }, READ);
    clicks[0]!();
    coordinator.update({ items: [], unverifiedFeatureIds: ['child-1'] }, READ);
    coordinator.update({ items: [childReview()] }, READ);
    expect(create).toHaveBeenCalledOnce();
    expect(coordinator.isCurrent(activate.mock.calls[0]![0])).toBe(true);
  });

  it('keeps prompt bodies, summaries and arguments out of the click identity', () => {
    const { coordinator, activate, clicks } = harness();
    coordinator.update(
      {
        items: [
          {
            kind: 'permission',
            id: 'p-secret',
            featureId: 'feature-1',
            toolName: 'Bash',
            summary: 'curl -H "Authorization: Bearer sk-live-123"',
            input: { command: 'echo hunter2' },
            waitingSince: '2026-12-01T10:00:00.000Z',
          },
          help('My password is hunter2'),
        ],
      },
      READ,
    );
    clicks.forEach((click) => click());
    const serialized = JSON.stringify(activate.mock.calls);
    expect(serialized).not.toMatch(/hunter2|sk-live|Bearer|curl|password/);
  });

  it('redacts the whole preview before capping it at 180 characters', () => {
    const { coordinator, create } = harness();
    const secretLabel = `Deploy ${'x'.repeat(150)} Bearer abcdefghijklmnopqrstuvwxyz0123456789`;
    coordinator.update(
      { items: [permission('p-long')] },
      { ...READ, previewEnabled: true, featureLabel: () => secretLabel },
    );
    const body = create.mock.calls[0]![0].body;
    expect(body.length).toBeLessThanOrEqual(180);
    // The token straddles the cap: capping first would leave "Bearer ab".
    expect(body).not.toMatch(/Bearer\s+\w/);
  });

  it('uses the identical generic body for every request while previews are off', () => {
    const { coordinator, create } = harness();
    coordinator.update({ items: [permission('p-1'), question('q-1'), help('Why?')] }, READ);
    expect(new Set(create.mock.calls.map(([options]) => options.body))).toEqual(
      new Set(['Agentico needs attention.']),
    );
    expect(new Set(create.mock.calls.map(([options]) => options.title))).toEqual(
      new Set(['Agentico']),
    );
  });

  it('follows a preference change on the next alert only', () => {
    const { coordinator, create } = harness();
    coordinator.update({ items: [permission('p-1')] }, READ);
    coordinator.update(
      { items: [permission('p-1'), question('q-2')] },
      { ...READ, previewEnabled: true },
    );
    expect(create.mock.calls.map(([options]) => options.body)).toEqual([
      'Agentico needs attention.',
      'Questions · Search revamp · Which?',
    ]);
  });

  it('never alerts for recovery or coordination waits', () => {
    const { coordinator, create } = harness();
    coordinator.update(
      {
        items: [
          {
            kind: 'recovery',
            id: 'recovery',
            waitingSince: '2026-12-01T10:00:00.000Z',
            liveCount: 1,
            deadCount: 0,
          },
          { ...(help('parked') as Extract<Item, { kind: 'help' }>), waitingKind: 'coordinating' },
        ],
      },
      READ,
    );
    expect(create).not.toHaveBeenCalled();
  });
});
