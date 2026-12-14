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
 * The renderer's single owner of "where am I" per server, held above the
 * readiness gate so a disconnect, a server switch or a failed switch that
 * unmounts the workspace never loses it.
 *
 * Each server has an in-memory session history of destinations — the
 * Supervisor page or one feature — with a current position: entries before
 * it are the Back stops and entries after it the Forward stops. It is seeded
 * once per server (from the main process's session map on the first
 * ordinary visit), and a later visit pushes only when the destination
 * actually changes, so a remount, a re-render or an overlay (creation,
 * Recovery, setup, Settings) never adds an entry. Back and Forward move the
 * position without pushing; only a new distinct choice clears Forward. A
 * keyboard scan through the list collapses to its origin and final stop.
 * Everything is keyed by server, so identical feature ids on two servers
 * never collide. Nothing here is persisted: the main process keeps the
 * session's current destination for reloads and recreated windows, and a
 * new app process starts empty.
 *
 * The store also claims routed requests, so a request raised once is
 * consumed once even when the workspace remounts (reconnect, switch)
 * while the request is still the latest one.
 */
import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';
import { SESSION_VIEW_SLOT_SCHEMAS } from '../../../shared/ipc';
import type { SessionHandoff, SessionViewSlot } from '../../../shared/ipc';

export type Destination = { kind: 'supervisor' } | { kind: 'feature'; featureId: string };

/** One server's slice of the main-process session handoff. */
export type SessionHandoffServer = SessionHandoff['servers'][number];

/** The remembered-view slot holding a destination's last pane focus. */
export const PANE_FOCUS_VIEW_SLOT: SessionViewSlot = 'paneFocus';

const HANDOFF_SLOTS = Object.keys(SESSION_VIEW_SLOT_SCHEMAS) as SessionViewSlot[];

/** The slot's value when it is a valid handoff value for that slot, else undefined. */
function handoffSlotValue(slot: SessionViewSlot, value: unknown): unknown {
  const parsed = SESSION_VIEW_SLOT_SCHEMAS[slot].safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export const SUPERVISOR_DESTINATION: Destination = Object.freeze({ kind: 'supervisor' });

/** How many entries one server's session history keeps. */
export const MAX_SESSION_HISTORY = 50;

/** The stored shell value ("no feature" is home) as a destination. */
export function destinationFromFeatureId(featureId: string | null): Destination {
  return featureId === null ? SUPERVISOR_DESTINATION : { kind: 'feature', featureId };
}

/** The destination as the stored shell value. */
export function destinationFeatureId(destination: Destination): string | null {
  return destination.kind === 'feature' ? destination.featureId : null;
}

export function sameDestination(a: Destination, b: Destination): boolean {
  return a.kind === 'feature'
    ? b.kind === 'feature' && a.featureId === b.featureId
    : b.kind === 'supervisor';
}

interface ServerHistory {
  entries: Destination[];
  /** The current position; entries after it are the Forward stops. */
  index: number;
}

/** What a feature's removal did to one server's history. */
export interface FeatureRemoval {
  /** True when any entry or the scan changed. */
  changed: boolean;
  /** True when the removed feature was the current destination. */
  wasCurrent: boolean;
}

function destinationKey(destination: Destination): string {
  return destination.kind === 'feature' ? `f:${destination.featureId}` : 's';
}

function copyHistory(history: ServerHistory): ServerHistory {
  return { entries: [...history.entries], index: history.index };
}

/** Drops the oldest entries past the bound, keeping the position on the same entry. */
function bound(history: ServerHistory): void {
  const excess = history.entries.length - MAX_SESSION_HISTORY;
  if (excess <= 0) return;
  history.entries.splice(0, excess);
  history.index = Math.max(0, history.index - excess);
}

export class SessionNavigation {
  private readonly histories = new Map<string, ServerHistory>();
  /**
   * The position a keyboard scan started from, per server. While a scan is
   * open each preview replaces the scan's single stop instead of pushing, and
   * a preview back onto the origin restores this snapshot whole — Forward
   * included.
   */
  private readonly scans = new Map<string, ServerHistory>();
  /** The latest usable view of each destination, keyed by server and destination. */
  private readonly views = new Map<
    string,
    { serverKey: string; destination: Destination; slots: Map<string, unknown> }
  >();
  private readonly viewListeners = new Set<() => void>();
  private readonly claimedRoutes = new WeakSet<object>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  /** The server's current destination, or null before its first visit. */
  current(serverKey: string): Destination | null {
    const history = this.histories.get(serverKey);
    return history?.entries[history.index] ?? null;
  }

  history(serverKey: string): readonly Destination[] {
    return this.histories.get(serverKey)?.entries ?? [];
  }

  /** The destination one Back reaches, or null when there is none. */
  backTarget(serverKey: string): Destination | null {
    const history = this.histories.get(serverKey);
    if (history === undefined || history.index === 0) return null;
    return history.entries[history.index - 1] ?? null;
  }

  /** The destination one Forward reaches, or null when there is none. */
  forwardTarget(serverKey: string): Destination | null {
    const history = this.histories.get(serverKey);
    return history?.entries[history.index + 1] ?? null;
  }

  /** A counter that changes whenever any position, entry or scan changes. */
  snapshot(): number {
    return this.version;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Records the server's initial destination unless the session already
   * has one, and returns whichever is current: a remount re-seeding with an
   * older stored value keeps what this session last chose.
   */
  seed(serverKey: string, destination: Destination): Destination {
    const current = this.current(serverKey);
    if (current !== null) return current;
    this.histories.set(serverKey, { entries: [destination], index: 0 });
    this.changed();
    return destination;
  }

  /**
   * Moves the server to `destination`; true when that is a new entry, false
   * when it is already current (a remount or a repeated selection, which
   * keeps Forward). A new distinct choice clears Forward and ends any scan.
   */
  visit(serverKey: string, destination: Destination): boolean {
    this.scans.delete(serverKey);
    const history = this.histories.get(serverKey);
    if (history === undefined) {
      this.histories.set(serverKey, { entries: [destination], index: 0 });
      this.changed();
      return true;
    }
    const current = history.entries[history.index];
    if (current !== undefined && sameDestination(current, destination)) return false;
    this.pushOnto(history, destination);
    this.changed();
    return true;
  }

  /**
   * A keyboard-scan move: the first preview opens a scan at the current
   * position; later previews replace its single stop, so the whole scan is
   * undone by one Back. Previewing the origin restores history and Forward.
   */
  preview(serverKey: string, destination: Destination): void {
    const history = this.histories.get(serverKey);
    if (history === undefined) {
      this.visit(serverKey, destination);
      return;
    }
    let origin = this.scans.get(serverKey);
    if (origin === undefined) {
      origin = copyHistory(history);
      this.scans.set(serverKey, origin);
    }
    const start = origin.entries[origin.index];
    const next = copyHistory(origin);
    if (start === undefined || !sameDestination(start, destination)) {
      this.pushOnto(next, destination);
    }
    this.histories.set(serverKey, next);
    this.changed();
  }

  scanning(serverKey: string): boolean {
    return this.scans.has(serverKey);
  }

  /** Commits an open scan: the next preview starts a new one. */
  endScan(serverKey: string): void {
    this.scans.delete(serverKey);
  }

  /** Steps one entry back without pushing; null (and no change) when there is none. */
  back(serverKey: string): Destination | null {
    return this.step(serverKey, -1);
  }

  /** Steps one entry forward without pushing; null (and no change) when there is none. */
  forward(serverKey: string): Destination | null {
    return this.step(serverKey, 1);
  }

  /**
   * Repairs one server's history after a confirmed deletion: every inactive
   * occurrence is skipped, an active one becomes Supervisor in place (so
   * both directions survive), adjacent duplicates collapse, and the
   * feature's remembered views are dropped. Other servers are never touched.
   */
  removeFeature(serverKey: string, featureId: string): FeatureRemoval {
    const scanOpen = this.scans.delete(serverKey);
    const viewsChanged = this.forgetViews(serverKey, { kind: 'feature', featureId });
    const history = this.histories.get(serverKey);
    if (history === undefined) return { changed: scanOpen || viewsChanged, wasCurrent: false };
    const isRemoved = (entry: Destination) =>
      entry.kind === 'feature' && entry.featureId === featureId;
    const wasCurrent = isRemoved(history.entries[history.index] ?? SUPERVISOR_DESTINATION);
    const entries: Destination[] = [];
    let index = 0;
    history.entries.forEach((entry, position) => {
      const isCurrentEntry = position === history.index;
      let kept: Destination | null = entry;
      if (isRemoved(entry)) kept = isCurrentEntry ? SUPERVISOR_DESTINATION : null;
      if (kept === null) {
        if (isCurrentEntry) index = Math.max(0, entries.length - 1);
        return;
      }
      const previous = entries.at(-1);
      if (previous !== undefined && sameDestination(previous, kept)) {
        if (isCurrentEntry) index = entries.length - 1;
        return;
      }
      entries.push(kept);
      if (isCurrentEntry) index = entries.length - 1;
    });
    const changed = entries.length !== history.entries.length || wasCurrent;
    if (entries.length === 0) entries.push(SUPERVISOR_DESTINATION);
    history.entries = entries;
    history.index = Math.min(index, entries.length - 1);
    if (changed || scanOpen) this.changed();
    return { changed: changed || scanOpen || viewsChanged, wasCurrent };
  }

  /** Records the latest usable view of one part (`slot`) of a destination. */
  rememberView(serverKey: string, destination: Destination, slot: string, view: unknown): void {
    const key = `${serverKey}\u0000${destinationKey(destination)}`;
    let record = this.views.get(key);
    if (record === undefined) {
      record = { serverKey, destination, slots: new Map() };
      this.views.set(key, record);
    }
    record.slots.set(slot, view);
    for (const listener of this.viewListeners) listener();
  }

  recallView(serverKey: string, destination: Destination, slot: string): unknown {
    return this.views.get(`${serverKey}\u0000${destinationKey(destination)}`)?.slots.get(slot);
  }

  /** Forgets every remembered view of a destination; true when one existed. */
  forgetViews(serverKey: string, destination: Destination): boolean {
    return this.views.delete(`${serverKey}\u0000${destinationKey(destination)}`);
  }

  /** Notified whenever a remembered view changes (positions, not history). */
  subscribeViews(listener: () => void): () => void {
    this.viewListeners.add(listener);
    return () => {
      this.viewListeners.delete(listener);
    };
  }

  /**
   * The text-free state a reload or recreated window resumes: each server's
   * history and position, and the registered view slots (see
   * SESSION_VIEW_SLOT_SCHEMAS) of each remembered destination still in that
   * history. An open scan is committed as it
   * stands.
   */
  exportHandoff(): SessionHandoffServer[] {
    const servers: SessionHandoffServer[] = [];
    for (const [serverKey, history] of this.histories) {
      const keys = new Set(history.entries.map(destinationKey));
      const views: SessionHandoffServer['views'] = [];
      for (const record of this.views.values()) {
        if (record.serverKey !== serverKey || !keys.has(destinationKey(record.destination))) {
          continue;
        }
        const view: SessionHandoffServer['views'][number] = { destination: record.destination };
        let any = false;
        for (const slot of HANDOFF_SLOTS) {
          // An invalid or oversized slot is left behind rather than failing
          // the whole handoff.
          const value = handoffSlotValue(slot, record.slots.get(slot));
          if (value === undefined) continue;
          (view as Record<string, unknown>)[slot] = value;
          any = true;
        }
        if (any) views.push(view);
      }
      servers.push({ serverKey, entries: [...history.entries], index: history.index, views });
    }
    return servers;
  }

  /**
   * Resumes a handed-off session before anything seeds: every server's
   * history, position and remembered positions. Servers already visited in
   * this renderer keep their own state.
   */
  importHandoff(servers: readonly SessionHandoffServer[]): void {
    for (const server of servers) {
      if (this.histories.has(server.serverKey)) continue;
      const entries = server.entries.slice(-MAX_SESSION_HISTORY);
      const index = Math.min(
        Math.max(0, server.index - (server.entries.length - entries.length)),
        entries.length - 1,
      );
      if (entries.length === 0) continue;
      this.histories.set(server.serverKey, { entries, index });
      for (const view of server.views) {
        for (const slot of HANDOFF_SLOTS) {
          const value = handoffSlotValue(slot, (view as Record<string, unknown>)[slot]);
          if (value !== undefined)
            this.rememberView(server.serverKey, view.destination, slot, value);
        }
      }
    }
    this.changed();
  }

  /** True the first time a routed request is seen; false on every replay. */
  claimRoute(request: object): boolean {
    if (this.claimedRoutes.has(request)) return false;
    this.claimedRoutes.add(request);
    return true;
  }

  private step(serverKey: string, delta: -1 | 1): Destination | null {
    this.scans.delete(serverKey);
    const history = this.histories.get(serverKey);
    if (history === undefined) return null;
    const target = history.entries[history.index + delta];
    if (target === undefined) return null;
    history.index += delta;
    this.changed();
    return target;
  }

  private pushOnto(history: ServerHistory, destination: Destination): void {
    history.entries.splice(history.index + 1);
    history.entries.push(destination);
    history.index = history.entries.length - 1;
    bound(history);
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

export const SessionNavigationContext = createContext<SessionNavigation | null>(null);

/**
 * The provided session store, or — for a workspace rendered without App — a
 * store scoped to this mount.
 */
export function useSessionNavigation(): SessionNavigation {
  const provided = useContext(SessionNavigationContext);
  const fallback = useRef<SessionNavigation | null>(null);
  if (provided !== null) return provided;
  if (fallback.current === null) fallback.current = new SessionNavigation();
  return fallback.current;
}

/**
 * Re-renders the caller whenever the store's positions change, and returns
 * the change counter so memoised values can depend on it.
 */
export function useSessionNavigationVersion(navigation: SessionNavigation): number {
  const subscribe = useCallback(
    (listener: () => void) => navigation.subscribe(listener),
    [navigation],
  );
  const snapshot = useCallback(() => navigation.snapshot(), [navigation]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** True while a modal dialog owns the window: nothing navigates beneath it. */
export function blockingModalOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

/**
 * Reads one history keystroke: macOS ⌘[ / ⌘] (and their shifted ⌘{ / ⌘}
 * aliases), elsewhere Alt+Left / Alt+Right. Null for anything else, including
 * IME composition and keys a focused control already consumed.
 */
export function historyKeyDirection(
  event: Pick<
    KeyboardEvent,
    | 'key'
    | 'code'
    | 'metaKey'
    | 'ctrlKey'
    | 'altKey'
    | 'shiftKey'
    | 'isComposing'
    | 'defaultPrevented'
  >,
  isMac: boolean,
): 'back' | 'forward' | null {
  if (event.isComposing || event.defaultPrevented) return null;
  if (isMac) {
    if (!event.metaKey || event.ctrlKey || event.altKey) return null;
    if (event.code === 'BracketLeft' || event.key === '[' || event.key === '{') return 'back';
    if (event.code === 'BracketRight' || event.key === ']' || event.key === '}') return 'forward';
    return null;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (event.key === 'ArrowLeft') return 'back';
  if (event.key === 'ArrowRight') return 'forward';
  return null;
}
