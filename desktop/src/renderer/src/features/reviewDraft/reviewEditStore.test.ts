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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewDraftKey } from '../../../../shared/ipc';
import { ipcError } from '../../test/agenticoMock';
import { LOCAL_RECOVERY_DEBOUNCE_MS, ReviewEditStore, reviewEditId } from './reviewEditStore';

const KEY: ReviewDraftKey = {
  runtimeId: 'server-a',
  featureId: 'feature-a',
  reviewId: 'phase-plan',
  baseDraftRevision: 'rev-1',
};
const CTX = { label: 'phase-plan.md', baseText: '# Plan', destinationFeatureId: 'feature-a' };

/** An in-memory disk whose writes and discards can be held open and failed. */
function fakeDisk() {
  const files = new Map<string, string>();
  const calls: string[] = [];
  let hold: { resolve(): void; reject(error: unknown): void } | null = null;
  let holdNext = false;
  let failNext: unknown[] = [];
  const gate = (): Promise<void> => {
    const failure = failNext.shift();
    if (failure !== undefined) return Promise.reject(failure);
    if (!holdNext) return Promise.resolve();
    holdNext = false;
    return new Promise<void>((resolve, reject) => {
      hold = { resolve, reject };
    });
  };
  const bridge = {
    save: vi.fn(async (request: ReviewDraftKey & { text: string }) => {
      calls.push(`save:${request.baseDraftRevision}:${request.text}`);
      await gate();
      files.set(reviewEditId(request), request.text);
    }),
    discard: vi.fn(async (key: ReviewDraftKey) => {
      calls.push(`discard:${key.baseDraftRevision}`);
      await gate();
      return files.delete(reviewEditId(key));
    }),
  };
  return {
    files,
    calls,
    bridge,
    holdNextCall() {
      holdNext = true;
    },
    release() {
      const current = hold;
      hold = null;
      current?.resolve();
    },
    failNextCalls(...errors: unknown[]) {
      failNext = errors;
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ReviewEditStore', () => {
  it('captures each edit synchronously and writes the latest once after the debounce', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Plan!', CTX);
    store.edit(KEY, '# Plan!!', CTX);
    expect(store.latest(KEY)?.text).toBe('# Plan!!');
    expect(disk.bridge.save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS);
    expect(disk.calls).toEqual(['save:rev-1:# Plan!!']);
    expect(disk.files.get(reviewEditId(KEY))).toBe('# Plan!!');
  });

  it('flushes just before expiry with the last character and never writes twice', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Plan A', CTX);
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS - 1);
    store.edit(KEY, '# Plan AB', CTX);
    await store.flush(KEY);
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS * 2);
    expect(disk.calls).toEqual(['save:rev-1:# Plan AB']);
  });

  it('queues a flush behind an in-flight write so the disk ends on the last character', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Plan 1', CTX);
    disk.holdNextCall();
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS);
    store.edit(KEY, '# Plan 12', CTX);
    const flushed = store.flush(KEY);
    await settle();
    expect(disk.calls).toEqual(['save:rev-1:# Plan 1']);
    disk.release();
    await flushed;
    expect(disk.calls).toEqual(['save:rev-1:# Plan 1', 'save:rev-1:# Plan 12']);
    expect(disk.files.get(reviewEditId(KEY))).toBe('# Plan 12');
  });

  it('retires exactly one key: cancels its debounce and removes it after an in-flight write', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    const other = { ...KEY, baseDraftRevision: 'rev-2' };
    store.edit(other, '# Other', CTX);
    await store.flush(other);
    store.edit(KEY, '# Plan 1', CTX);
    disk.holdNextCall();
    void store.flush(KEY);
    await settle();
    store.edit(KEY, '# Plan 12', CTX);
    const retired = store.retire(KEY, CTX);
    await settle();
    disk.release();
    expect(await retired).toBe(true);
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS * 2);
    expect(disk.calls).toEqual(['save:rev-2:# Other', 'save:rev-1:# Plan 1', 'discard:rev-1']);
    expect(disk.files.has(reviewEditId(KEY))).toBe(false);
    expect(disk.files.get(reviewEditId(other))).toBe('# Other');
    expect(store.latest(KEY)?.key).toEqual(other);
  });

  it('reverting to the base text removes a copy it wrote but makes no call otherwise', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Plan!', CTX);
    store.edit(KEY, CTX.baseText, CTX);
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS);
    expect(disk.calls).toEqual([]);
    store.edit(KEY, '# Plan!', CTX);
    await store.flush(KEY);
    store.edit(KEY, CTX.baseText, CTX);
    await store.settled(KEY);
    expect(disk.calls).toEqual(['save:rev-1:# Plan!', 'discard:rev-1']);
    expect(store.latest(KEY)).toBeNull();
  });

  it('keeps a failed write in memory with a retryable problem until it actually lands', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    disk.failNextCalls(ipcError('E_INTERNAL', 'disk full'), ipcError('E_INTERNAL', 'disk full'));
    store.edit(KEY, '# Plan!', CTX);
    await store.flush(KEY);
    expect(store.problems('server-a')).toMatchObject([
      { kind: 'write', label: 'phase-plan.md', error: { code: 'E_INTERNAL' } },
    ]);
    expect(store.problems('server-b')).toEqual([]);
    expect(store.latest(KEY)?.text).toBe('# Plan!');
    // A repeated failure keeps the warning.
    await store.retry(reviewEditId(KEY));
    expect(store.problems('server-a')).toHaveLength(1);
    // A newer edit is the latest applicable operation; its success resolves it.
    store.edit(KEY, '# Plan!!', CTX);
    await store.flush(KEY);
    expect(store.problems('server-a')).toEqual([]);
    expect(disk.files.get(reviewEditId(KEY))).toBe('# Plan!!');
  });

  it('retries a failed removal even after the in-memory entry is gone', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Plan!', CTX);
    await store.flush(KEY);
    disk.failNextCalls(ipcError('E_INTERNAL', 'read-only disk'));
    expect(await store.retire(KEY, CTX)).toBe(false);
    expect(store.latest(KEY)).toBeNull();
    expect(store.problems('server-a')).toMatchObject([{ kind: 'discard' }]);
    // The retired copy is never revived by a fresh disk read.
    expect(store.isRetired(KEY)).toBe(true);
    await store.retry(reviewEditId(KEY));
    expect(store.problems('server-a')).toEqual([]);
    expect(disk.files.has(reviewEditId(KEY))).toBe(false);
    expect(store.isRetired(KEY)).toBe(false);
  });

  it('a discard of a failed write clears its warning once the removal succeeds', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    disk.failNextCalls(ipcError('E_INTERNAL', 'disk full'));
    store.edit(KEY, '# Plan!', CTX);
    await store.flush(KEY);
    expect(store.problems('server-a')).toHaveLength(1);
    expect(await store.retire(KEY, CTX)).toBe(true);
    expect(store.problems('server-a')).toEqual([]);
  });

  it('hands its edits across a reload and resumes unfinished disk work', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    disk.failNextCalls(ipcError('E_INTERNAL', 'disk full'));
    store.edit(KEY, '# Plan!', CTX);
    store.setSelection(KEY, { start: 3, end: 7 });
    await store.flush(KEY);
    const other = { ...KEY, reviewId: 'other-review' };
    store.edit(other, '# Other', CTX);
    await store.flush(other);
    disk.failNextCalls(ipcError('E_INTERNAL', 'read-only disk'));
    await store.retire(other, CTX);
    const handoff = store.exportEdits();
    expect(JSON.stringify(handoff)).toContain('# Plan!');

    const reloaded = new ReviewEditStore(disk.bridge);
    reloaded.importEdits(handoff);
    expect(reloaded.latest(KEY)).toMatchObject({
      text: '# Plan!',
      selection: { start: 3, end: 7 },
    });
    await reloaded.settled(KEY);
    await reloaded.settled(other);
    expect(disk.files.get(reviewEditId(KEY))).toBe('# Plan!');
    expect(disk.files.has(reviewEditId(other))).toBe(false);
    expect(reloaded.problems('server-a')).toEqual([]);
  });

  it('tells a handoff owner about every keystroke and caret move', () => {
    const store = new ReviewEditStore(fakeDisk().bridge);
    const listener = vi.fn();
    const stop = store.subscribeHandoff(listener);
    store.edit(KEY, '# Plan!', CTX);
    store.edit(KEY, '# Plan!!', CTX);
    store.setSelection(KEY, { start: 1, end: 2 });
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
    store.edit(KEY, '# Plan!!!', CTX);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('drops an invalid handoff instead of importing part of it', () => {
    const store = new ReviewEditStore(fakeDisk().bridge);
    store.importEdits({ edits: [{ key: KEY, text: 1 }], pendingDiscards: [] });
    expect(store.latest(KEY)).toBeNull();
  });

  it('isolates servers and marks orphans for one server and feature only', async () => {
    const store = new ReviewEditStore(fakeDisk().bridge);
    const onB = { ...KEY, runtimeId: 'server-b' };
    store.edit(KEY, '# A', CTX);
    store.edit(onB, '# B', CTX);
    expect(store.latest(onB)?.text).toBe('# B');
    store.markFeatureDeleted('server-a', 'feature-a');
    expect(store.orphans('server-a')).toMatchObject([{ orphan: 'deleted', text: '# A' }]);
    expect(store.orphans('server-b')).toEqual([]);
    store.markReviewsClosed('server-b', 'feature-a');
    expect(store.orphans('server-b')).toMatchObject([{ orphan: 'closed' }]);
    await store.dismiss(reviewEditId(KEY));
    expect(store.orphans('server-a')).toEqual([]);
  });

  it('keeps a closed marker off the review that is still open', () => {
    const store = new ReviewEditStore(fakeDisk().bridge);
    store.edit(KEY, '# A', CTX);
    store.markReviewsClosed('server-a', 'feature-a', 'phase-plan');
    expect(store.orphans('server-a')).toEqual([]);
    store.markReviewsClosed('server-a', 'feature-a', 'design-review');
    expect(store.orphans('server-a')).toHaveLength(1);
  });

  it('evicts only edits already safe on disk when over its bound', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge, { maxEdits: 2 });
    const first = { ...KEY, reviewId: 'one' };
    store.edit(first, '# one', CTX);
    await store.flush(first);
    const second = { ...KEY, reviewId: 'two' };
    store.edit(second, '# two', CTX);
    const third = { ...KEY, reviewId: 'three' };
    store.edit(third, '# three', CTX);
    expect(store.latest(first)).toBeNull();
    expect(store.latest(second)?.text).toBe('# two');
    expect(store.latest(third)?.text).toBe('# three');
  });

  it('flushes every pending edit at window teardown', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Plan!', CTX);
    store.flushAll();
    await settle();
    expect(disk.calls).toEqual(['save:rev-1:# Plan!']);
  });

  it('carries Keep mine through later edits and a same-process reload, but not to disk', async () => {
    const disk = fakeDisk();
    const store = new ReviewEditStore(disk.bridge);
    store.edit(KEY, '# Mine', CTX);
    store.keepAgainst(KEY, 'rev-2');
    // Later edits are compared with the newer server text but stay on the original base.
    store.edit(KEY, '# Mine, edited', { ...CTX, baseText: '# Theirs' });
    expect(store.latest(KEY)).toMatchObject({
      key: KEY,
      keptAgainst: 'rev-2',
      originBase: '# Plan',
    });
    await store.flush(KEY);
    expect(disk.calls).toEqual(['save:rev-1:# Mine, edited']);

    const reloaded = new ReviewEditStore(fakeDisk().bridge);
    reloaded.importEdits(store.exportEdits());
    expect(reloaded.latest(KEY)).toMatchObject({ keptAgainst: 'rev-2', originBase: null });
  });
});
