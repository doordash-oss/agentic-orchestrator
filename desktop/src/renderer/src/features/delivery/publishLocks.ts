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
 * reopen does. This module mirrors main's list per server for rendering. The
 * local mirror is set first, so a failed read or write never unlocks.
 */
import { useEffect, useState } from 'react';

const locked = new Map<string, Set<string>>();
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

export function isPublishLocked(serverKey: string, featureId: string): boolean {
  return locked.get(serverKey)?.has(featureId) === true;
}

/** Locks locally at once, then in main; a failed write keeps the local lock. */
export async function lockPublish(serverKey: string, featureId: string): Promise<void> {
  setFor(serverKey).add(featureId);
  notify();
  await window.agentico.lockPublish({ serverKey, featureId });
}

/** Merges main's list into the mirror; a lock is never removed by a read. */
export async function loadPublishLocks(serverKey: string): Promise<void> {
  const features = await window.agentico.listPublishLocks(serverKey);
  const set = setFor(serverKey);
  const before = set.size;
  for (const featureId of features) set.add(featureId);
  if (set.size !== before) notify();
}

/** Re-renders on lock changes; loads main's list once per server. */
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
  notify();
}
