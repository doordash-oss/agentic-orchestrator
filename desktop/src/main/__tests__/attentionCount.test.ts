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
import { AttentionCountTracker } from '../attentionCount';

describe('AttentionCountTracker', () => {
  it('reports a successful read as current', () => {
    const tracker = new AttentionCountTracker();
    const read = tracker.begin('server-a');
    expect(tracker.succeed(read, 4, 'server-a')).toEqual({
      attentionCount: 4,
      attentionState: 'current',
    });
  });

  it('keeps the last known count as stale when a later read fails', () => {
    const tracker = new AttentionCountTracker();
    tracker.succeed(tracker.begin('server-a'), 3, 'server-a');
    expect(tracker.fail(tracker.begin('server-a'), 'server-a')).toEqual({
      attentionCount: 3,
      attentionState: 'stale',
    });
  });

  it('reports unknown, never a confident zero, when no read has succeeded', () => {
    const tracker = new AttentionCountTracker();
    expect(tracker.fail(tracker.begin('server-a'), 'server-a')).toEqual({
      attentionCount: 0,
      attentionState: 'unknown',
    });
    // Another server's success does not vouch for this one.
    tracker.succeed(tracker.begin('server-b'), 2, 'server-b');
    expect(tracker.notReady('server-a')).toEqual({ attentionCount: 0, attentionState: 'unknown' });
  });

  it('reports the last known count as stale while the server is not ready', () => {
    const tracker = new AttentionCountTracker();
    tracker.succeed(tracker.begin('server-a'), 5, 'server-a');
    expect(tracker.notReady('server-a')).toEqual({ attentionCount: 5, attentionState: 'stale' });
  });

  it('discards an older read that finishes after a newer one', () => {
    const tracker = new AttentionCountTracker();
    const older = tracker.begin('server-a');
    const newer = tracker.begin('server-a');
    expect(tracker.succeed(newer, 1, 'server-a')).toEqual({
      attentionCount: 1,
      attentionState: 'current',
    });
    expect(tracker.succeed(older, 7, 'server-a')).toBeNull();
    expect(tracker.fail(older, 'server-a')).toBeNull();
    // The discarded result did not overwrite the last known count.
    expect(tracker.notReady('server-a')).toEqual({ attentionCount: 1, attentionState: 'stale' });
  });

  it('applies an older read when no newer result has landed yet', () => {
    const tracker = new AttentionCountTracker();
    const older = tracker.begin('server-a');
    tracker.begin('server-a');
    expect(tracker.succeed(older, 2, 'server-a')).toEqual({
      attentionCount: 2,
      attentionState: 'current',
    });
  });

  it('discards a result for a server other than the current one', () => {
    const tracker = new AttentionCountTracker();
    const read = tracker.begin('server-a');
    expect(tracker.succeed(read, 3, 'server-b')).toBeNull();
    expect(tracker.notReady('server-a')).toEqual({ attentionCount: 0, attentionState: 'unknown' });
  });

  it('discards a read still in flight when the server stops being ready', () => {
    const tracker = new AttentionCountTracker();
    const read = tracker.begin('server-a');
    tracker.notReady('server-a');
    expect(tracker.succeed(read, 3, 'server-a')).toBeNull();
  });
});
