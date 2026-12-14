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
import {
  destinationFeatureId,
  destinationFromFeatureId,
  historyKeyDirection,
  MAX_SESSION_HISTORY,
  PANE_FOCUS_VIEW_SLOT,
  sameDestination,
  SessionNavigation,
  SUPERVISOR_DESTINATION,
} from './sessionNavigation';

const feature = (featureId: string) => ({ kind: 'feature', featureId }) as const;

describe('SessionNavigation', () => {
  it('is unseeded until the first ordinary visit and seeds exactly once', () => {
    const nav = new SessionNavigation();
    expect(nav.current('a')).toBeNull();
    expect(nav.history('a')).toEqual([]);

    expect(nav.seed('a', feature('f1'))).toEqual(feature('f1'));
    // A remount re-seeding with a different (stale) value keeps the session's own.
    expect(nav.seed('a', SUPERVISOR_DESTINATION)).toEqual(feature('f1'));
    expect(nav.history('a')).toEqual([feature('f1')]);
  });

  it('pushes a new destination and treats a same-destination visit as a remount no-op', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    expect(nav.visit('a', feature('f1'))).toBe(true);
    expect(nav.visit('a', feature('f1'))).toBe(false);
    expect(nav.visit('a', SUPERVISOR_DESTINATION)).toBe(true);
    expect(nav.visit('a', SUPERVISOR_DESTINATION)).toBe(false);
    expect(nav.history('a')).toEqual([
      SUPERVISOR_DESTINATION,
      feature('f1'),
      SUPERVISOR_DESTINATION,
    ]);
  });

  it('seeds an unseeded server from its first visit', () => {
    const nav = new SessionNavigation();
    expect(nav.visit('a', feature('f1'))).toBe(true);
    expect(nav.history('a')).toEqual([feature('f1')]);
    // Seeding after the fact never overrides what was visited.
    expect(nav.seed('a', SUPERVISOR_DESTINATION)).toEqual(feature('f1'));
  });

  it('keeps identical feature ids on two servers independent', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.seed('b', SUPERVISOR_DESTINATION);
    nav.visit('a', feature('same-id'));
    expect(nav.current('a')).toEqual(feature('same-id'));
    expect(nav.current('b')).toEqual(SUPERVISOR_DESTINATION);

    nav.visit('b', feature('same-id'));
    nav.visit('a', SUPERVISOR_DESTINATION);
    expect(nav.current('b')).toEqual(feature('same-id'));
    expect(nav.history('a')).toEqual([
      SUPERVISOR_DESTINATION,
      feature('same-id'),
      SUPERVISOR_DESTINATION,
    ]);
    expect(nav.history('b')).toEqual([SUPERVISOR_DESTINATION, feature('same-id')]);
  });

  it('bounds each server history in memory', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    for (let index = 0; index < MAX_SESSION_HISTORY + 5; index += 1) {
      nav.visit('a', feature(`f${String(index)}`));
    }
    expect(nav.history('a')).toHaveLength(MAX_SESSION_HISTORY);
    expect(nav.current('a')).toEqual(feature(`f${String(MAX_SESSION_HISTORY + 4)}`));
  });

  it('claims a routed request exactly once, across remounts', () => {
    const nav = new SessionNavigation();
    const request = { id: 1, event: { target: 'new-conversation' as const } };
    expect(nav.claimRoute(request)).toBe(true);
    expect(nav.claimRoute(request)).toBe(false);
    // A distinct request object with the same id (a fresh renderer) is new.
    expect(nav.claimRoute({ ...request })).toBe(true);
  });
});

describe('destination helpers', () => {
  it('maps the stored feature id to a destination and back', () => {
    expect(destinationFromFeatureId(null)).toEqual(SUPERVISOR_DESTINATION);
    expect(destinationFromFeatureId('f1')).toEqual(feature('f1'));
    expect(destinationFeatureId(SUPERVISOR_DESTINATION)).toBeNull();
    expect(destinationFeatureId(feature('f1'))).toBe('f1');
    expect(sameDestination(feature('f1'), feature('f1'))).toBe(true);
    expect(sameDestination(feature('f1'), feature('f2'))).toBe(false);
    expect(sameDestination(SUPERVISOR_DESTINATION, { kind: 'supervisor' })).toBe(true);
  });
});

describe('SessionNavigation traversal', () => {
  const walk = (nav: SessionNavigation, ...ids: string[]) => {
    nav.seed('a', SUPERVISOR_DESTINATION);
    for (const id of ids) nav.visit('a', feature(id));
  };

  it('moves Back and Forward without pushing and reports both targets', () => {
    const nav = new SessionNavigation();
    walk(nav, 'A', 'B');
    expect(nav.backTarget('a')).toEqual(feature('A'));
    expect(nav.forwardTarget('a')).toBeNull();

    expect(nav.back('a')).toEqual(feature('A'));
    expect(nav.current('a')).toEqual(feature('A'));
    expect(nav.forwardTarget('a')).toEqual(feature('B'));
    expect(nav.back('a')).toEqual(SUPERVISOR_DESTINATION);
    expect(nav.back('a')).toBeNull();
    expect(nav.forward('a')).toEqual(feature('A'));
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('A'), feature('B')]);
  });

  it('keeps Forward on a repeated selection and clears it only on a new distinct choice', () => {
    const nav = new SessionNavigation();
    walk(nav, 'A', 'B');
    nav.back('a');
    expect(nav.visit('a', feature('A'))).toBe(false);
    expect(nav.forwardTarget('a')).toEqual(feature('B'));
    expect(nav.visit('a', feature('C'))).toBe(true);
    expect(nav.forwardTarget('a')).toBeNull();
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('A'), feature('C')]);
  });

  it('keeps the current position when the bound drops old entries', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    for (let index = 0; index < MAX_SESSION_HISTORY + 3; index += 1) {
      nav.visit('a', feature(`f${String(index)}`));
    }
    nav.back('a');
    expect(nav.current('a')).toEqual(feature(`f${String(MAX_SESSION_HISTORY + 1)}`));
    expect(nav.forwardTarget('a')).toEqual(feature(`f${String(MAX_SESSION_HISTORY + 2)}`));
  });

  it('remembers the latest view of each destination per server', () => {
    const nav = new SessionNavigation();
    nav.rememberView('a', feature('A'), 'changes', { file: 'x' });
    nav.rememberView('a', feature('A'), 'changes', { file: 'y' });
    expect(nav.recallView('a', feature('A'), 'changes')).toEqual({ file: 'y' });
    expect(nav.recallView('b', feature('A'), 'changes')).toBeUndefined();
    nav.forgetViews('a', feature('A'));
    expect(nav.recallView('a', feature('A'), 'changes')).toBeUndefined();
  });

  it('notifies subscribers on every position change', () => {
    const nav = new SessionNavigation();
    let calls = 0;
    const off = nav.subscribe(() => (calls += 1));
    walk(nav, 'A');
    nav.back('a');
    nav.forward('a');
    expect(calls).toBeGreaterThanOrEqual(3);
    off();
    const before = calls;
    nav.back('a');
    expect(calls).toBe(before);
  });
});

describe('SessionNavigation scans', () => {
  it('collapses a keyboard scan to its origin and final stop', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.preview('a', feature('A'));
    nav.preview('a', feature('B'));
    nav.preview('a', feature('C'));
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('C')]);
    expect(nav.back('a')).toEqual(SUPERVISOR_DESTINATION);
    expect(nav.forward('a')).toEqual(feature('C'));
  });

  it('leaves history and Forward intact when a scan returns to its start', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.visit('a', feature('A'));
    nav.visit('a', feature('B'));
    nav.back('a');
    nav.preview('a', feature('X'));
    nav.preview('a', feature('A'));
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('A'), feature('B')]);
    expect(nav.forwardTarget('a')).toEqual(feature('B'));
  });

  it('starts a fresh scan after the previous one ends', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.preview('a', feature('A'));
    nav.endScan('a');
    nav.preview('a', feature('B'));
    nav.preview('a', feature('C'));
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('A'), feature('C')]);
  });

  it('ends a scan on Back, so Forward returns to the last preview', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.preview('a', feature('A'));
    nav.preview('a', feature('B'));
    nav.back('a');
    expect(nav.scanning('a')).toBe(false);
    nav.forward('a');
    expect(nav.current('a')).toEqual(feature('B'));
  });
});

describe('SessionNavigation deletion repair', () => {
  it('replaces an active deleted stop with Supervisor and keeps both directions', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    ['A', 'B', 'C'].forEach((id) => nav.visit('a', feature(id)));
    nav.back('a');
    const result = nav.removeFeature('a', 'B');
    expect(result).toEqual({ changed: true, wasCurrent: true });
    expect(nav.current('a')).toEqual(SUPERVISOR_DESTINATION);
    expect(nav.backTarget('a')).toEqual(feature('A'));
    expect(nav.forwardTarget('a')).toEqual(feature('C'));
    nav.visit('a', feature('D'));
    expect(nav.forwardTarget('a')).toBeNull();
  });

  it('skips every inactive occurrence and collapses adjacent duplicates', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    ['A', 'B', 'A', 'B', 'C'].forEach((id) => nav.visit('a', feature(id)));
    expect(nav.removeFeature('a', 'B')).toEqual({ changed: true, wasCurrent: false });
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('A'), feature('C')]);
    expect(nav.current('a')).toEqual(feature('C'));
    expect(nav.removeFeature('a', 'B')).toEqual({ changed: false, wasCurrent: false });
  });

  it('never touches another server with the same feature id', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.seed('b', SUPERVISOR_DESTINATION);
    nav.visit('a', feature('A'));
    nav.visit('b', feature('A'));
    nav.rememberView('b', feature('A'), 'changes', 1);
    nav.removeFeature('a', 'A');
    expect(nav.current('b')).toEqual(feature('A'));
    expect(nav.recallView('b', feature('A'), 'changes')).toBe(1);
  });

  it('drops a deleted feature from an in-progress scan and its remembered views', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.visit('a', feature('A'));
    nav.rememberView('a', feature('A'), 'changes', 1);
    nav.preview('a', feature('B'));
    nav.removeFeature('a', 'A');
    expect(nav.recallView('a', feature('A'), 'changes')).toBeUndefined();
    expect(nav.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('B')]);
  });
});

describe('historyKeyDirection', () => {
  const key = (overrides: Partial<KeyboardEvent>) =>
    ({
      key: '',
      code: '',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
      ...overrides,
    }) as KeyboardEvent;

  it('reads ⌘[ ⌘] and the shifted aliases on macOS', () => {
    expect(historyKeyDirection(key({ metaKey: true, key: '[', code: 'BracketLeft' }), true)).toBe(
      'back',
    );
    expect(historyKeyDirection(key({ metaKey: true, shiftKey: true, key: '{' }), true)).toBe(
      'back',
    );
    expect(historyKeyDirection(key({ metaKey: true, key: ']' }), true)).toBe('forward');
    expect(historyKeyDirection(key({ metaKey: true, shiftKey: true, key: '}' }), true)).toBe(
      'forward',
    );
    expect(historyKeyDirection(key({ altKey: true, key: 'ArrowLeft' }), true)).toBeNull();
  });

  it('reads Alt+Left and Alt+Right elsewhere and leaves other chords alone', () => {
    expect(historyKeyDirection(key({ altKey: true, key: 'ArrowLeft' }), false)).toBe('back');
    expect(historyKeyDirection(key({ altKey: true, key: 'ArrowRight' }), false)).toBe('forward');
    expect(
      historyKeyDirection(key({ altKey: true, shiftKey: true, key: 'ArrowLeft' }), false),
    ).toBeNull();
    expect(historyKeyDirection(key({ ctrlKey: true, key: 'ArrowLeft' }), false)).toBeNull();
    expect(historyKeyDirection(key({ metaKey: true, key: '[' }), false)).toBeNull();
  });

  it('ignores composition and keys a control already consumed', () => {
    expect(
      historyKeyDirection(key({ altKey: true, key: 'ArrowLeft', isComposing: true }), false),
    ).toBeNull();
    expect(
      historyKeyDirection(key({ altKey: true, key: 'ArrowLeft', defaultPrevented: true }), false),
    ).toBeNull();
  });
});

describe('SessionNavigation handoff', () => {
  const focus = {
    key: 'supervisor-composer',
    selection: { start: 3, end: 15, direction: 'backward' as const },
  };

  it('round-trips each server history, position and pane positions, never other slots', () => {
    const before = new SessionNavigation();
    before.visit('a', SUPERVISOR_DESTINATION);
    before.visit('a', feature('f1'));
    before.visit('a', feature('f2'));
    before.back('a');
    before.visit('b', feature('f1'));
    before.rememberView('a', SUPERVISOR_DESTINATION, PANE_FOCUS_VIEW_SLOT, focus);
    before.rememberView('a', feature('f1'), 'some-other-slot', { text: 'never handed off' });

    const handoff = before.exportHandoff();
    expect(JSON.stringify(handoff)).not.toContain('never handed off');

    const after = new SessionNavigation();
    after.importHandoff(handoff);
    expect(after.history('a')).toEqual([SUPERVISOR_DESTINATION, feature('f1'), feature('f2')]);
    expect(after.current('a')).toEqual(feature('f1'));
    expect(after.forwardTarget('a')).toEqual(feature('f2'));
    expect(after.current('b')).toEqual(feature('f1'));
    expect(after.recallView('a', SUPERVISOR_DESTINATION, PANE_FOCUS_VIEW_SLOT)).toEqual(focus);
    // Identical ids on two servers stay apart.
    expect(after.recallView('b', feature('f1'), PANE_FOCUS_VIEW_SLOT)).toBeUndefined();
    // A seed after the import keeps the resumed position.
    expect(after.seed('a', SUPERVISOR_DESTINATION)).toEqual(feature('f1'));
  });

  it('drops positions of destinations no longer in the history', () => {
    const navigation = new SessionNavigation();
    navigation.visit('a', SUPERVISOR_DESTINATION);
    navigation.visit('a', feature('gone'));
    navigation.rememberView('a', feature('gone'), PANE_FOCUS_VIEW_SLOT, { key: 'x' });
    navigation.removeFeature('a', 'gone');
    expect(navigation.exportHandoff()[0]?.views).toEqual([]);
  });

  it('never overwrites a server this renderer already visited', () => {
    const navigation = new SessionNavigation();
    navigation.visit('a', feature('mine'));
    navigation.importHandoff([{ serverKey: 'a', entries: [feature('old')], index: 0, views: [] }]);
    expect(navigation.current('a')).toEqual(feature('mine'));
  });

  it('notifies view subscribers on every remembered position', () => {
    const navigation = new SessionNavigation();
    let calls = 0;
    const unsubscribe = navigation.subscribeViews(() => {
      calls += 1;
    });
    navigation.rememberView('a', SUPERVISOR_DESTINATION, PANE_FOCUS_VIEW_SLOT, focus);
    unsubscribe();
    navigation.rememberView('a', SUPERVISOR_DESTINATION, PANE_FOCUS_VIEW_SLOT, focus);
    expect(calls).toBe(1);
  });
});
