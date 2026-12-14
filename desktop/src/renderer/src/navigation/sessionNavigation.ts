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
 * Supervisor page or one feature — whose last entry is the current
 * destination. It is seeded once per server (from the main process's
 * session map on the first ordinary visit), and a later visit pushes only
 * when the destination actually changes, so a remount, a re-render or an
 * overlay (creation, Recovery, setup, Settings) never adds an entry.
 * Everything is keyed by server, so identical feature ids on two servers
 * never collide. Nothing here is persisted: the main process keeps the
 * session's current destination for reloads and recreated windows, and a
 * new app process starts empty.
 *
 * The store also claims routed requests, so a request raised once is
 * consumed once even when the workspace remounts (reconnect, switch)
 * while the request is still the latest one.
 */
import { createContext, useContext, useRef } from 'react';

export type Destination = { kind: 'supervisor' } | { kind: 'feature'; featureId: string };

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

export class SessionNavigation {
  private readonly histories = new Map<string, Destination[]>();
  private readonly claimedRoutes = new WeakSet<object>();

  /** The server's current destination, or null before its first visit. */
  current(serverKey: string): Destination | null {
    return this.histories.get(serverKey)?.at(-1) ?? null;
  }

  history(serverKey: string): readonly Destination[] {
    return this.histories.get(serverKey) ?? [];
  }

  /**
   * Records the server's initial destination unless the session already
   * has one, and returns whichever is current: a remount re-seeding with an
   * older stored value keeps what this session last chose.
   */
  seed(serverKey: string, destination: Destination): Destination {
    const current = this.current(serverKey);
    if (current !== null) return current;
    this.histories.set(serverKey, [destination]);
    return destination;
  }

  /**
   * Moves the server to `destination`; true when that is a new entry, false
   * when it is already current (a remount or a repeated selection).
   */
  visit(serverKey: string, destination: Destination): boolean {
    const history = this.histories.get(serverKey);
    if (history === undefined) {
      this.histories.set(serverKey, [destination]);
      return true;
    }
    const current = history.at(-1);
    if (current !== undefined && sameDestination(current, destination)) return false;
    history.push(destination);
    if (history.length > MAX_SESSION_HISTORY)
      history.splice(0, history.length - MAX_SESSION_HISTORY);
    return true;
  }

  /** True the first time a routed request is seen; false on every replay. */
  claimRoute(request: object): boolean {
    if (this.claimedRoutes.has(request)) return false;
    this.claimedRoutes.add(request);
    return true;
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
