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
 * The renderer's registry of unsaved editors, keyed by the server (and, for
 * feature configuration, the feature and run) the edits belong to.
 *
 * Module-level and in memory only: it outlives pane switches — panes unmount
 * when hidden, so an editor parks its draft here and restores it on return —
 * but it is never persisted and dies with the window. Each window has its
 * own registry.
 */
import { useCallback, useSyncExternalStore } from 'react';

export type DraftEditor = 'workspace-defaults' | 'feature-config';

export interface DraftKey {
  serverKey: string;
  editor: DraftEditor;
  featureId?: string;
  runId?: string;
}

export interface DraftEntry<T = unknown> {
  key: DraftKey;
  /** The editor's unsaved values, opaque to the registry. */
  draft: T;
  /** A short human name for reminders ("Workspace defaults", a feature name). */
  label?: string;
  /** Epoch milliseconds of the latest markDirty. */
  updatedAt: number;
}

export type DraftChange =
  | { type: 'dirty'; entry: DraftEntry }
  | { type: 'cleared'; key: DraftKey }
  | { type: 'discarded'; key: DraftKey };

/** Stable identity string of a key; optional parts are part of the identity. */
export function draftKeyId(key: DraftKey): string {
  return JSON.stringify([key.serverKey, key.editor, key.featureId ?? null, key.runId ?? null]);
}

const entries = new Map<string, DraftEntry>();
const listeners = new Set<(change: DraftChange) => void>();
let version = 0;
let snapshotCache: { version: number; serverKey: string | undefined; list: DraftEntry[] }[] = [];

function emit(change: DraftChange): void {
  version += 1;
  snapshotCache = [];
  for (const listener of [...listeners]) listener(change);
}

/** Records (or replaces) the unsaved draft of one editor. */
export function markDirty<T>(key: DraftKey, draft: T, meta: { label?: string } = {}): void {
  const entry: DraftEntry<T> = {
    key: { ...key },
    draft,
    updatedAt: Date.now(),
    ...(meta.label === undefined ? {} : { label: meta.label }),
  };
  entries.set(draftKeyId(key), entry);
  emit({ type: 'dirty', entry });
}

/** The editor's draft, or undefined when it has none. */
export function getDraft<T>(key: DraftKey): DraftEntry<T> | undefined {
  return entries.get(draftKeyId(key)) as DraftEntry<T> | undefined;
}

/** Forgets a draft because it was saved or reset to its baseline. */
export function clear(key: DraftKey): void {
  if (entries.delete(draftKeyId(key))) emit({ type: 'cleared', key: { ...key } });
}

/** Forgets a draft because the person explicitly chose to discard it. */
export function discard(key: DraftKey): void {
  if (entries.delete(draftKeyId(key))) emit({ type: 'discarded', key: { ...key } });
}

/** Every draft, or only those for one server, oldest first. */
export function list(serverKey?: string): DraftEntry[] {
  const all = [...entries.values()];
  return serverKey === undefined ? all : all.filter((entry) => entry.key.serverKey === serverKey);
}

/** True when any editor (optionally for one server) holds unsaved edits. */
export function hasDirty(serverKey?: string): boolean {
  if (serverKey === undefined) return entries.size > 0;
  for (const entry of entries.values()) if (entry.key.serverKey === serverKey) return true;
  return false;
}

/** Listens for every change; returns the unsubscribe function. */
export function subscribe(listener: (change: DraftChange) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function cachedList(serverKey: string | undefined): DraftEntry[] {
  const hit = snapshotCache.find(
    (item) => item.version === version && item.serverKey === serverKey,
  );
  if (hit !== undefined) return hit.list;
  const fresh = list(serverKey);
  snapshotCache.push({ version, serverKey, list: fresh });
  return fresh;
}

/** The live list of drafts (optionally for one server); re-renders on change. */
export function useSettingsDrafts(serverKey?: string): readonly DraftEntry[] {
  const getSnapshot = useCallback(() => cachedList(serverKey), [serverKey]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Test-only: empties the registry and drops listeners between cases. */
export function resetSettingsDraftsForTests(): void {
  entries.clear();
  listeners.clear();
  version += 1;
  snapshotCache = [];
}

/** Namespaced access, for call sites that read better as `settingsDrafts.markDirty`. */
export const settingsDrafts = {
  markDirty,
  getDraft,
  clear,
  discard,
  list,
  hasDirty,
  subscribe,
} as const;
