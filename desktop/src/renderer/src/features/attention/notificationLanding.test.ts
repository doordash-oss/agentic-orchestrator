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
import {
  attentionClickOccurrence,
  type AttentionClick,
  type AttentionClickCheck,
  type AttentionClickEvent,
} from '../../../../shared/attentionClick';
import type { AttentionItem } from '../../../../shared/ipc';
import type { AttentionRefreshResult } from './attentionRead';
import { NotificationLandingController, type LandingTarget } from './notificationLanding';

const permission = (id: string): AttentionItem => ({
  kind: 'permission',
  id,
  featureId: 'feature-1',
  toolName: 'Bash',
  waitingSince: '2026-12-01T10:00:00.000Z',
});
const question = (id: string): AttentionItem => ({
  kind: 'questions',
  id,
  featureId: 'feature-2',
  waitingSince: '2026-12-01T10:00:00.000Z',
  questions: [{ index: 1, question: 'Which?', header: 'Which?', multiSelect: false, options: [] }],
});

function clickFor(item: AttentionItem, overrides: Partial<AttentionClick> = {}): AttentionClick {
  return {
    clickId: `click-${item.kind}-${item.id}`,
    kind: item.kind as AttentionClick['kind'],
    id: item.id,
    occurrence: attentionClickOccurrence(item),
    status: 'live',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(items: AttentionItem[] = [permission('p-1'), question('q-2')]) {
  let listener: ((event: AttentionClickEvent) => void) | null = null;
  const state = {
    items,
    readState: 'current' as AttentionRefreshResult['state'],
    unverified: undefined as string[] | undefined,
    check: { status: 'live' } as AttentionClickCheck,
    interactions: 0,
    navigation: 0,
    blocked: false,
  };
  const reads: Array<ReturnType<typeof deferred<AttentionRefreshResult>>> = [];
  let manualReads = false;
  const deps = {
    refresh: vi.fn(() => {
      if (manualReads) {
        const read = deferred<AttentionRefreshResult>();
        reads.push(read);
        return read.promise;
      }
      return Promise.resolve({
        state: state.readState,
        items: state.items,
        ...(state.unverified === undefined ? {} : { unverifiedFeatureIds: state.unverified }),
      });
    }),
    check: vi.fn(() => Promise.resolve(state.check)),
    acknowledge: vi.fn(),
    setReady: vi.fn(),
    subscribeClicks: vi.fn((next: (event: AttentionClickEvent) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    }),
    interactions: () => state.interactions,
    navigation: () => state.navigation,
  };
  const controller = new NotificationLandingController(deps);
  const stop = controller.start();
  const land = vi.fn(() => true);
  const target: LandingTarget = { kind: 'workspace', blocked: () => state.blocked, land };
  const unregister = controller.register(target);
  const emit = (event: AttentionClickEvent) => listener?.(event);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    controller,
    deps,
    state,
    land,
    emit,
    settle,
    stop,
    unregister,
    reads,
    manual: () => {
      manualReads = true;
    },
  };
}

describe('NotificationLandingController', () => {
  it('lands the exact non-first request after a fresh read and a main recheck', async () => {
    const h = harness();
    const target = question('q-2');
    h.emit({ type: 'click', click: clickFor(target) });
    await h.settle();
    expect(h.deps.acknowledge).toHaveBeenCalledWith('click-questions-q-2');
    expect(h.deps.refresh).toHaveBeenCalledOnce();
    expect(h.deps.check).toHaveBeenCalledWith('click-questions-q-2');
    expect(h.land).toHaveBeenCalledExactlyOnceWith(target);
    expect(h.controller.getOutcome()).toEqual({ kind: 'idle' });
  });

  it('never matches by id alone: same id, other kind, is not the target', async () => {
    const h = harness([question('shared')]);
    h.emit({ type: 'click', click: clickFor(permission('shared')) });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'expired' });
  });

  it('explains a replaced occurrence as expired rather than opening the new one', async () => {
    const h = harness([{ ...permission('p-1'), waitingSince: '2026-12-01T11:00:00.000Z' }]);
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'expired' });
  });

  it('explains an expired or foreign click without reading or offering Retry', async () => {
    const h = harness();
    h.emit({ type: 'click', click: clickFor(permission('p-1'), { status: 'expired' }) });
    expect(h.controller.getOutcome()).toEqual({ kind: 'expired' });
    h.controller.retry();
    h.emit({
      type: 'click',
      click: clickFor(question('q-2'), { clickId: 'other', status: 'foreign-server' }),
    });
    await h.settle();
    expect(h.controller.getOutcome()).toEqual({ kind: 'foreign-server' });
    expect(h.deps.refresh).not.toHaveBeenCalled();
  });

  it('ignores a duplicate delivery of the same click', async () => {
    const h = harness();
    const click = clickFor(permission('p-1'));
    h.emit({ type: 'click', click });
    h.emit({ type: 'click', click });
    await h.settle();
    expect(h.land).toHaveBeenCalledOnce();
    expect(h.deps.acknowledge).toHaveBeenCalledOnce();
  });

  it('lets only the newer click win when it arrives during a read (both orders)', async () => {
    const h = harness();
    h.manual();
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    h.emit({ type: 'click', click: clickFor(question('q-2')) });
    // The older read lands last.
    h.reads[1]!.resolve({ state: 'current', items: h.state.items });
    h.reads[0]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).toHaveBeenCalledExactlyOnceWith(question('q-2'));

    const g = harness();
    g.manual();
    g.emit({ type: 'click', click: clickFor(permission('p-1')) });
    g.emit({ type: 'click', click: clickFor(question('q-2')) });
    // The older read lands first.
    g.reads[0]!.resolve({ state: 'current', items: g.state.items });
    g.reads[1]!.resolve({ state: 'current', items: g.state.items });
    await g.settle();
    expect(g.land).toHaveBeenCalledExactlyOnceWith(question('q-2'));
  });

  it('keeps an expired newer click from falling back to the older one', async () => {
    const h = harness();
    h.manual();
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    h.emit({ type: 'click', click: clickFor(question('q-9')) });
    h.reads[0]!.resolve({ state: 'current', items: h.state.items });
    h.reads[1]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'expired' });
  });

  it('offers Retry after a failed read, and Retry runs a fresh guarded check', async () => {
    const h = harness();
    h.state.readState = 'stale';
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    await h.settle();
    expect(h.controller.getOutcome()).toEqual({ kind: 'unverified' });
    expect(h.land).not.toHaveBeenCalled();
    h.state.readState = 'current';
    h.controller.retry();
    expect(h.controller.getOutcome()).toEqual({ kind: 'checking', deliberate: true });
    await h.settle();
    expect(h.deps.refresh).toHaveBeenCalledTimes(2);
    expect(h.land).toHaveBeenCalledOnce();
    // Repeated activation after landing cannot jump again.
    h.controller.retry();
    await h.settle();
    expect(h.land).toHaveBeenCalledOnce();
  });

  it('treats a missing child review as unverified when its child read failed', async () => {
    const review: AttentionItem = {
      kind: 'review',
      id: 'review:child-1:2:plan:plan_review',
      featureId: 'child-1',
      parentFeatureId: 'feature-1',
      waitingSince: '2026-12-01T10:00:00.000Z',
      reviewKind: 'Plan',
      phase: 'plan',
    };
    const h = harness([]);
    h.state.unverified = ['child-1'];
    h.emit({ type: 'click', click: clickFor(review) });
    await h.settle();
    expect(h.controller.getOutcome()).toEqual({ kind: 'unverified' });
    h.state.unverified = undefined;
    h.state.items = [review];
    h.controller.retry();
    await h.settle();
    expect(h.land).toHaveBeenCalledExactlyOnceWith(review);
  });

  it('expires the click when main reports a changed connection', async () => {
    const h = harness();
    h.state.check = { status: 'expired' };
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'expired' });
  });

  it('protects newer typing with an Open action that survives more typing', async () => {
    const h = harness();
    h.manual();
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    h.state.interactions += 1;
    h.reads[0]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'interrupted' });
    h.state.interactions += 5;
    expect(h.controller.getOutcome()).toEqual({ kind: 'interrupted' });
    h.controller.retry();
    h.reads[1]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).toHaveBeenCalledOnce();
  });

  it('lets newer navigation cancel the jump silently', async () => {
    const h = harness();
    h.manual();
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    h.state.navigation += 1;
    h.reads[0]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'idle' });
  });

  it('stops before moving when a blocker is open at activation or appears during the check', async () => {
    const h = harness();
    h.state.blocked = true;
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    await h.settle();
    expect(h.deps.refresh).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'blocked', where: 'dialog' });

    const g = harness();
    g.manual();
    g.emit({ type: 'click', click: clickFor(permission('p-1')) });
    g.state.blocked = true;
    g.reads[0]!.resolve({ state: 'current', items: g.state.items });
    await g.settle();
    expect(g.land).not.toHaveBeenCalled();
    expect(g.controller.getOutcome()).toEqual({ kind: 'blocked', where: 'dialog' });
    // Closing the form never replays the click.
    g.state.blocked = false;
    g.controller.dismiss();
    g.controller.retry();
    await g.settle();
    expect(g.land).not.toHaveBeenCalled();
  });

  it('holds a click at the setup gate and never replays it after setup', async () => {
    const h = harness();
    h.unregister();
    const setupLand = vi.fn(() => true);
    const unregisterSetup = h.controller.register({
      kind: 'setup',
      blocked: () => true,
      land: setupLand,
    });
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    await h.settle();
    expect(h.controller.getOutcome()).toEqual({ kind: 'blocked', where: 'setup' });
    unregisterSetup();
    h.controller.register({ kind: 'workspace', blocked: () => false, land: h.land });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(setupLand).not.toHaveBeenCalled();
  });

  it('cancels a pending check on hide and when its workspace unmounts', async () => {
    const h = harness();
    h.manual();
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    h.emit({ type: 'cancel' });
    h.reads[0]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
    expect(h.controller.getOutcome()).toEqual({ kind: 'idle' });

    h.emit({ type: 'click', click: clickFor(question('q-2')) });
    h.unregister();
    expect(h.deps.setReady).toHaveBeenLastCalledWith(false);
    h.reads[1]!.resolve({ state: 'current', items: h.state.items });
    await h.settle();
    expect(h.land).not.toHaveBeenCalled();
  });

  it('releases its click subscription on stop', () => {
    const h = harness();
    h.stop();
    h.emit({ type: 'click', click: clickFor(permission('p-1')) });
    expect(h.deps.acknowledge).not.toHaveBeenCalled();
  });
});
