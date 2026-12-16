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

/**
 * Publish locks: a Publish whose reply was lost may still be running on the
 * server, so publishing — the main action, the palette, the menu and every
 * repository retry — stays locked for that feature until the app fully quits.
 *
 * Electron main holds the lock for the life of the process, so closing the
 * sheet, reloading or reopening the window cannot lift it; only a quit and
 * reopen does. This module mirrors main's list per server. The local mirror
 * is set first, so a failed read or write never unlocks.
 *
 * The mirror starts unread for every server (a recreated window knows
 * nothing yet). `isPublishLocked` reports only what is known; the final
 * check before a Publish must first `ensurePublishLocks`, which refuses on a
 * failed read rather than treating an unread lock as absent.
 */
import { useEffect, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';

/** Where the mirror of one server's publish locks stands. */
export type PublishLocksRead =
  | { status: 'unread' }
  | { status: 'loading' }
  /** Read successfully at least once; later refreshes keep it ready. */
  | { status: 'ready' }
  | { status: 'failed'; error: CanonicalError };

const locked = new Map<string, Set<string>>();
const readStates = new Map<string, PublishLocksRead>();
const inflightLoads = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function setFor(serverKey: string): Set<string> {
  let set = locked.get(serverKey);
  if (set === undefined) {
    set = new Set();
    locked.set(serverKey, set);
  }
  return set;
}

export function publishLocksRead(serverKey: string): PublishLocksRead {
  return readStates.get(serverKey) ?? { status: 'unread' };
}

function setReadState(serverKey: string, state: PublishLocksRead): void {
  readStates.set(serverKey, state);
  notify();
}

/** What is known locally; see `ensurePublishLocks` before relying on a false. */
export function isPublishLocked(serverKey: string, featureId: string): boolean {
  return locked.get(serverKey)?.has(featureId) === true;
}

/** Locks locally at once, then in main; a failed write keeps the local lock. */
export async function lockPublish(serverKey: string, featureId: string): Promise<void> {
  setFor(serverKey).add(featureId);
  notify();
  await window.agentico.lockPublish({ serverKey, featureId });
}

/**
 * Merges main's list into the mirror; a lock is never removed by a read, so a
 * late response can never undo a newer lock. Rejects with the read error
 * (recorded as `failed` unless already ready).
 */
export function loadPublishLocks(serverKey: string): Promise<void> {
  if (publishLocksRead(serverKey).status !== 'ready') {
    setReadState(serverKey, { status: 'loading' });
  }
  const load = (async () => {
    let features: string[];
    try {
      features = await window.agentico.listPublishLocks(serverKey);
    } catch (error) {
      if (publishLocksRead(serverKey).status !== 'ready') {
        setReadState(serverKey, { status: 'failed', error: parseIpcError(error) });
      }
      throw error;
    }
    const set = setFor(serverKey);
    for (const featureId of features) set.add(featureId);
    setReadState(serverKey, { status: 'ready' });
  })();
  inflightLoads.set(serverKey, load);
  const forget = () => {
    if (inflightLoads.get(serverKey) === load) inflightLoads.delete(serverKey);
  };
  load.then(forget, forget);
  return load;
}

/**
 * Resolves once main's locks for the server have been read successfully,
 * starting or joining a read when needed. Rejects with the read error.
 */
export async function ensurePublishLocks(serverKey: string): Promise<void> {
  while (publishLocksRead(serverKey).status !== 'ready') {
    await (inflightLoads.get(serverKey) ?? loadPublishLocks(serverKey));
  }
}

/** Re-renders on lock changes; reads main's list on mount. */
export function usePublishLocked(serverKey: string, featureId: string): boolean {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((tick) => tick + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  useEffect(() => {
    void loadPublishLocks(serverKey).catch(() => {});
  }, [serverKey]);
  return isPublishLocked(serverKey, featureId);
}

/** Test seam: forgets the mirror (main's lock is the process's own). */
export function resetPublishLocksForTests(): void {
  locked.clear();
  readStates.clear();
  inflightLoads.clear();
  notify();
}
