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
import type { AttentionItem, AttentionSnapshot } from '../../../../shared/ipc';
import { CanonicalErrorException, buildCanonicalError } from '../../../../shared/errors';
import { AttentionReadStore } from './attentionRead';

function permission(id: string): AttentionItem {
  return {
    kind: 'permission',
    id,
    featureId: 'feature-1',
    toolName: 'Bash',
    waitingSince: '2026-12-14T10:00:00.000Z',
  };
}

/** A read the test settles by hand, in any order. */
function deferredReads() {
  const pending: {
    resolve(snapshot: AttentionSnapshot): void;
    reject(error: unknown): void;
  }[] = [];
  const read = () =>
    new Promise<AttentionSnapshot>((resolve, reject) => {
      pending.push({ resolve, reject });
    });
  return { read, pending };
}

const failure = () => new CanonicalErrorException(buildCanonicalError('E_REQUEST_TIMEOUT'));

describe('AttentionReadStore', () => {
  it('starts unknown, and a read makes the rows current', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read, () => 1000);
    store.setServer('server-a');
    expect(store.getView()).toMatchObject({ state: 'unknown', items: [], loading: false });
    const result = store.refresh();
    expect(store.getView().loading).toBe(true);
    reads.pending[0]!.resolve({ items: [permission('p1')] });
    await expect(result).resolves.toMatchObject({ state: 'current' });
    expect(store.getView()).toMatchObject({
      state: 'current',
      loading: false,
      failure: null,
      confirmedAt: 1000,
    });
    expect(store.getView().items.map((item) => item.id)).toEqual(['p1']);
  });

  it('keeps the last known rows out of date after a failed read, never treating it as resolution', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const first = store.refresh();
    reads.pending[0]!.resolve({ items: [permission('p1'), permission('p2')] });
    await first;
    const second = store.refresh();
    reads.pending[1]!.reject(failure());
    await expect(second).resolves.toMatchObject({ state: 'stale' });
    const view = store.getView();
    expect(view.state).toBe('stale');
    expect(view.items).toHaveLength(2);
    expect(view.failure?.code).toBe('E_REQUEST_TIMEOUT');
    // A current read recovers.
    const third = store.refresh();
    reads.pending[2]!.resolve({ items: [] });
    await third;
    expect(store.getView()).toMatchObject({ state: 'current', items: [], failure: null });
  });

  it('keeps a stale zero distinct from a confirmed zero', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const first = store.refresh();
    reads.pending[0]!.resolve({ items: [] });
    await first;
    const second = store.refresh();
    reads.pending[1]!.reject(failure());
    await second;
    expect(store.getView()).toMatchObject({ state: 'stale', items: [] });
  });

  it('is unknown when no read ever succeeded', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const result = store.refresh();
    reads.pending[0]!.reject(failure());
    await expect(result).resolves.toMatchObject({ state: 'unknown', items: [] });
    expect(store.getView().failure).not.toBeNull();
  });

  it('discards an older read that lands after a newer one', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const older = store.refresh();
    const newer = store.refresh();
    reads.pending[1]!.resolve({ items: [] });
    await newer;
    expect(store.getView().loading).toBe(true);
    reads.pending[0]!.resolve({ items: [permission('resolved-meanwhile')] });
    await expect(older).resolves.toMatchObject({ state: 'current', items: [] });
    expect(store.getView()).toMatchObject({ state: 'current', items: [], loading: false });
  });

  it('discards an older failure that lands after a newer success', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const older = store.refresh();
    const newer = store.refresh();
    reads.pending[1]!.resolve({ items: [permission('p1')] });
    await newer;
    reads.pending[0]!.reject(failure());
    await older;
    expect(store.getView()).toMatchObject({ state: 'current', failure: null });
  });

  it('rejects a read from a server the window has left, across A, B and back to A', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const aRead = store.refresh();
    reads.pending[0]!.resolve({ items: [permission('a-1')] });
    await aRead;
    const lateA = store.refresh();
    store.setServer('server-b');
    expect(store.getView()).toMatchObject({ serverKey: 'server-b', state: 'unknown', items: [] });
    const bRead = store.refresh();
    // A's late answer arrives while B is showing: it is obsolete.
    reads.pending[1]!.resolve({ items: [permission('a-late')] });
    await expect(lateA).resolves.toMatchObject({ state: 'obsolete' });
    expect(store.getView().items).toEqual([]);
    store.setServer('server-a');
    // Back on A: its last known rows, out of date until a read lands.
    expect(store.getView()).toMatchObject({ serverKey: 'server-a', state: 'stale' });
    expect(store.getView().items.map((item) => item.id)).toEqual(['a-1']);
    // B's answer lands after the return to A: obsolete too.
    reads.pending[2]!.resolve({ items: [permission('b-1')] });
    await expect(bRead).resolves.toMatchObject({ state: 'obsolete' });
    expect(store.getView().items.map((item) => item.id)).toEqual(['a-1']);
    const fresh = store.refresh();
    reads.pending[3]!.resolve({ items: [] });
    await fresh;
    expect(store.getView()).toMatchObject({ serverKey: 'server-a', state: 'current', items: [] });
  });

  it('treats a reconnect to the same server as a new epoch', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    store.setServer('server-a');
    const before = store.refresh();
    store.setServer(null);
    store.setServer('server-a');
    reads.pending[0]!.resolve({ items: [permission('pre-disconnect')] });
    await expect(before).resolves.toMatchObject({ state: 'obsolete' });
    expect(store.getView()).toMatchObject({ state: 'unknown', items: [] });
  });

  it('reads nothing without a server and notifies subscribers until they leave', async () => {
    const reads = deferredReads();
    const store = new AttentionReadStore(reads.read);
    await expect(store.refresh()).resolves.toMatchObject({ state: 'obsolete' });
    expect(reads.pending).toHaveLength(0);
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    store.setServer('server-a');
    expect(calls).toBe(1);
    unsubscribe();
    store.setServer('server-b');
    expect(calls).toBe(1);
  });
});
