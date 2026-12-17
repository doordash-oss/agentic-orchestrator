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
import type { AttentionClickEvent } from '../../shared/attentionClick';
import { AttentionClickRouter, type AttentionClickConnection } from '../attentionClicks';
import type { AttentionNotice } from '../notifications';

const MAIN = 7;

function notice(noticeId: string, overrides: Partial<AttentionNotice> = {}): AttentionNotice {
  return {
    noticeId,
    serverKey: 'server-a',
    generation: 1,
    kind: 'permission',
    id: `perm-${noticeId}`,
    occurrence: 'abc123',
    ...overrides,
  };
}

function harness() {
  const state = {
    connection: { ready: true, serverKey: 'server-a', generation: 1 } as AttentionClickConnection,
    current: new Set<string>(),
    nativeModal: false,
    settingsBlocking: false,
    alive: true,
  };
  const sent: Array<{ receiver: number; event: AttentionClickEvent }> = [];
  let clickCount = 0;
  const deps = {
    connection: () => state.connection,
    isNoticeCurrent: (candidate: AttentionNotice) => state.current.has(candidate.noticeId),
    nativeModalOpen: () => state.nativeModal,
    settingsBlocking: () => state.settingsBlocking,
    raiseMain: vi.fn(),
    focusNativeModal: vi.fn(),
    revealMainBehindSettings: vi.fn(),
    makeClickId: () => `click-${++clickCount}`,
    deliver: vi.fn((receiver: number, event: AttentionClickEvent) => {
      if (!state.alive) return false;
      sent.push({ receiver, event });
      return true;
    }),
  };
  const router = new AttentionClickRouter(deps);
  const clicks = () => sent.flatMap(({ event }) => (event.type === 'click' ? [event.click] : []));
  return { router, deps, state, sent, clicks };
}

describe('AttentionClickRouter', () => {
  it('raises the main window and waits for the renderer before delivering', () => {
    const { router, deps, state, clicks } = harness();
    state.current.add('n1');
    router.activate(notice('n1'));
    expect(deps.raiseMain).toHaveBeenCalledOnce();
    expect(clicks()).toEqual([]);
    router.setReady(MAIN, true);
    expect(clicks()).toEqual([
      {
        clickId: 'click-1',
        kind: 'permission',
        id: 'perm-n1',
        occurrence: 'abc123',
        status: 'live',
      },
    ]);
  });

  it('keeps only the latest click when two arrive before readiness', () => {
    const { router, state, clicks } = harness();
    state.current.add('a').add('b');
    router.activate(notice('a'));
    router.activate(notice('b'));
    router.setReady(MAIN, true);
    expect(clicks().map((click) => click.id)).toEqual(['perm-b']);
  });

  it('delivers an expired latest click without falling back to the older one', () => {
    const { router, state, clicks } = harness();
    state.current.add('a');
    router.activate(notice('a'));
    router.activate(notice('b'));
    router.setReady(MAIN, true);
    expect(clicks()).toEqual([expect.objectContaining({ id: 'perm-b', status: 'expired' })]);
  });

  it('redelivers after a reload before acknowledgment, never after it', () => {
    const { router, state, clicks } = harness();
    state.current.add('n1');
    router.activate(notice('n1'));
    router.setReady(MAIN, true);
    router.rendererGone(MAIN);
    router.setReady(MAIN + 1, true);
    expect(clicks().map((click) => click.clickId)).toEqual(['click-1', 'click-1']);
    expect(router.acknowledge(MAIN + 1, 'click-1')).toEqual({ accepted: true });
    router.rendererGone(MAIN + 1);
    router.setReady(MAIN + 2, true);
    expect(clicks()).toHaveLength(2);
  });

  it('ignores obsolete and foreign acknowledgments', () => {
    const { router, state, clicks } = harness();
    state.current.add('a').add('b');
    router.activate(notice('a'));
    router.setReady(MAIN, true);
    router.activate(notice('b'));
    expect(router.acknowledge(MAIN, 'click-1')).toEqual({ accepted: false });
    expect(router.acknowledge(99, 'click-2')).toEqual({ accepted: false });
    router.rendererGone(MAIN);
    router.setReady(MAIN, true);
    expect(clicks().map((click) => click.clickId)).toEqual(['click-1', 'click-2', 'click-2']);
  });

  it('holds a click until the connection is ready', () => {
    const { router, state, clicks } = harness();
    state.current.add('n1');
    state.connection = { ready: false, serverKey: 'server-a', generation: 1 };
    router.activate(notice('n1'));
    router.setReady(MAIN, true);
    expect(clicks()).toEqual([]);
    state.connection = { ready: true, serverKey: 'server-a', generation: 1 };
    router.connectionChanged();
    expect(clicks()).toHaveLength(1);
  });

  it('judges a click from another server or an older connection', () => {
    const { router, state, clicks } = harness();
    state.current.add('n1').add('n2');
    state.connection = { ready: true, serverKey: 'server-b', generation: 2 };
    router.setReady(MAIN, true);
    router.activate(notice('n1'));
    state.connection = { ready: true, serverKey: 'server-a', generation: 3 };
    router.activate(notice('n2'));
    expect(clicks().map((click) => click.status)).toEqual(['foreign-server', 'expired']);
  });

  it('rechecks the delivered click for its renderer only', () => {
    const { router, state } = harness();
    state.current.add('n1');
    router.setReady(MAIN, true);
    router.activate(notice('n1'));
    router.acknowledge(MAIN, 'click-1');
    expect(router.check(MAIN, 'click-1')).toEqual({ status: 'live' });
    expect(router.check(99, 'click-1')).toEqual({ status: 'expired' });
    expect(router.check(MAIN, 'other')).toEqual({ status: 'expired' });
    state.current.delete('n1');
    expect(router.check(MAIN, 'click-1')).toEqual({ status: 'expired' });
  });

  it('treats a second activation of the same alert as a new click', () => {
    const { router, state, clicks } = harness();
    state.current.add('n1');
    router.setReady(MAIN, true);
    router.activate(notice('n1'));
    router.acknowledge(MAIN, 'click-1');
    router.activate(notice('n1'));
    expect(clicks().map((click) => click.clickId)).toEqual(['click-1', 'click-2']);
  });

  it('keeps a native dialog in front and forgets the click', () => {
    const { router, deps, state, clicks } = harness();
    state.current.add('n1');
    state.nativeModal = true;
    router.setReady(MAIN, true);
    router.activate(notice('n1'));
    expect(deps.focusNativeModal).toHaveBeenCalledOnce();
    expect(deps.raiseMain).not.toHaveBeenCalled();
    expect(clicks()).toEqual([]);
  });

  it('reveals the main window behind a Settings confirmation and forgets the click', () => {
    const { router, deps, state, clicks } = harness();
    state.current.add('n1');
    state.settingsBlocking = true;
    router.setReady(MAIN, true);
    router.activate(notice('n1'));
    expect(deps.revealMainBehindSettings).toHaveBeenCalledOnce();
    expect(deps.raiseMain).not.toHaveBeenCalled();
    state.settingsBlocking = false;
    router.setReady(MAIN, true);
    expect(clicks()).toEqual([]);
  });

  it('cancels a pending click on hide and tells the renderer', () => {
    const { router, state, sent, clicks } = harness();
    state.current.add('n1');
    router.activate(notice('n1'));
    router.cancel();
    router.setReady(MAIN, true);
    expect(clicks()).toEqual([]);
    router.activate(notice('n1'));
    router.cancel();
    expect(sent.at(-1)?.event).toEqual({ type: 'cancel' });
    expect(router.check(MAIN, 'click-2')).toEqual({ status: 'expired' });
  });

  it('drops a destroyed renderer and waits for the next one', () => {
    const { router, state, clicks } = harness();
    state.current.add('n1');
    router.setReady(MAIN, true);
    state.alive = false;
    router.activate(notice('n1'));
    state.alive = true;
    router.setReady(MAIN + 1, true);
    expect(clicks().map((click) => click.clickId)).toEqual(['click-1']);
  });
});
