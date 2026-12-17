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
 * How current a pane's data is, as one of six states every pane words the
 * same way:
 *
 *  - `loading`    nothing read yet and a read is in flight (or the target is
 *                 still connecting);
 *  - `empty`      a read for this target succeeded and returned nothing;
 *  - `ready`      a read for this target succeeded with data;
 *  - `refreshing` a newer read is in flight while the last result shows;
 *  - `stale`      last-known data is shown but the target is not ready, or
 *                 the latest read failed — label its owner and offer recovery;
 *  - `failed`     there is no data to show and none can be read right now.
 *
 * Data read from one server is never shown for another: a last read whose
 * owner differs from the current target counts as no data at all.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { sameSettingsOwner, useTargetBoundRequest, type SettingsTarget } from './settingsTarget';

export type SettingsFreshness = 'loading' | 'empty' | 'ready' | 'refreshing' | 'stale' | 'failed';

/** Why last-known data is stale: the connection, or the latest read. */
export type StaleReason = 'disconnected' | 'connecting' | 'read-failed';

/** One successful read and whom it came from. */
export interface LastRead<T> {
  value: T;
  owner: SettingsTarget;
  /** Epoch milliseconds of the read's completion. */
  readAt: number;
}

export interface FreshnessInput<T> {
  target: SettingsTarget;
  lastRead: LastRead<T> | null;
  /** A read is in flight. */
  pending: boolean;
  /** The latest read failed (cleared by the next success). */
  error: unknown;
  /** Verified emptiness of a successful read; defaults to "never empty". */
  isEmpty?: (value: T) => boolean;
}

export interface FreshnessView<T> {
  freshness: SettingsFreshness;
  /** Present for `stale` only. */
  staleReason: StaleReason | null;
  /** The data that may be shown, already filtered to the current owner. */
  lastRead: LastRead<T> | null;
}

/** Derives the freshness of a pane's data for the current target. */
export function settingsFreshness<T>(input: FreshnessInput<T>): FreshnessView<T> {
  const { target, pending, error } = input;
  const lastRead =
    input.lastRead !== null && sameSettingsOwner(input.lastRead.owner, target)
      ? input.lastRead
      : null;
  const hasError = error !== null && error !== undefined;

  if (lastRead === null) {
    if (target.status === 'connecting' || (pending && !hasError)) {
      return { freshness: 'loading', staleReason: null, lastRead };
    }
    return { freshness: 'failed', staleReason: null, lastRead };
  }
  if (target.status !== 'ready') {
    return {
      freshness: 'stale',
      staleReason: target.status === 'lost' ? 'disconnected' : 'connecting',
      lastRead,
    };
  }
  if (pending) return { freshness: 'refreshing', staleReason: null, lastRead };
  if (hasError) return { freshness: 'stale', staleReason: 'read-failed', lastRead };
  const empty = input.isEmpty?.(lastRead.value) ?? false;
  return { freshness: empty ? 'empty' : 'ready', staleReason: null, lastRead };
}

/**
 * Server edits and writes pause until fresh data for the same target is back:
 * only `ready` and `empty` on a ready target permit them. Desktop-scoped
 * preferences are never paused by the connection.
 */
export function settingsWritesAllowed(
  freshness: SettingsFreshness,
  target: SettingsTarget,
): boolean {
  if (target.scope === 'desktop') return true;
  return target.status === 'ready' && (freshness === 'ready' || freshness === 'empty');
}

export interface SettingsRead<T> extends FreshnessView<T> {
  /** The latest read's failure while it still matters, else null. */
  error: unknown;
  /** Starts a read now (supersedes any read in flight). */
  refresh(): void;
  /** Replaces the shown value after a verified write for the same target. */
  replace(value: T): void;
}

export interface SettingsReadOptions<T> {
  /** Defaults to the connected server's target. */
  target?: SettingsTarget;
  isEmpty?: (value: T) => boolean;
  /** Read again when the target returns to ready (default true). */
  refetchOnReady?: boolean;
}

/**
 * A pane's read of one server resource: bound to the target and generation,
 * aborted when superseded, re-run when the target becomes ready again, and
 * reported through the shared freshness model. Last-known data survives a
 * disconnect for the same owner only.
 */
export function useSettingsRead<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
  options: SettingsReadOptions<T> = {},
): SettingsRead<T> {
  const bound = useTargetBoundRequest(options.target);
  const { target, run } = bound;
  const [lastRead, setLastRead] = useState<LastRead<T> | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const pendingSeq = useRef(0);

  const refresh = useCallback(() => {
    const snapshot = target;
    const seq = ++pendingSeq.current;
    setPending(true);
    void run(key, (signal) => loadRef.current(signal)).then((result) => {
      if (seq === pendingSeq.current) setPending(false);
      if (result.status === 'current') {
        setLastRead({ value: result.value, owner: snapshot, readAt: Date.now() });
        setError(null);
      } else if (result.status === 'failed') {
        setError(result.error);
      }
    });
  }, [key, run, target]);

  const replace = useCallback(
    (value: T) => setLastRead({ value, owner: target, readAt: Date.now() }),
    [target],
  );

  const refetchOnReady = options.refetchOnReady ?? true;
  const ready = target.status === 'ready';
  useEffect(() => {
    // A new owner drops the previous owner's error with its data.
    setError(null);
    if (ready && refetchOnReady) refresh();
    else setPending(false);
    // Generation is the trigger: a reconnect to the same server reads again.
  }, [target.generation, target.serverKey, ready, refetchOnReady, refresh]);

  const view = settingsFreshness({
    target,
    lastRead,
    pending,
    error,
    ...(options.isEmpty === undefined ? {} : { isEmpty: options.isEmpty }),
  });
  return { ...view, error, refresh, replace };
}

/** "10:42" in the user's locale, for last-known labels. */
export function formatReadTime(readAt: number): string {
  return new Date(readAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
