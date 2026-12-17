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
 * What a Settings pane is acting on, and the guard that keeps every read and
 * write bound to it.
 *
 * A pane is either about this desktop (preferences stored by the app) or
 * about the connected server. A server target carries the full identity —
 * key, locality, display name, a stable short ID and, for a local server, its
 * runtime path — plus a readiness status and a `generation` that increments
 * on every identity or readiness change. Two snapshots of the same server
 * taken across a disconnect therefore never compare equal, so a response that
 * left before the drop is rejected after the return.
 *
 * The target keeps the last server's identity while the connection is lost or
 * reconnecting to that same server: panes show last-known data under the
 * owner's name, and a disconnected remote keeps its remote identity instead of
 * falling back to local folder controls.
 */
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { ConnectionState } from '../../../../shared/ipc';
import { serverShortId } from '../../components/serverLabels';
import { useConnectionState } from '../../hooks';

export type SettingsScope = 'desktop' | 'server';

/**
 * `ready`: connected and usable. `connecting`: an attempt is in flight (first
 * connect, reconnect or switch). `lost`: the attempt failed or the server went
 * away; only last-known data can be shown.
 */
export type SettingsTargetStatus = 'ready' | 'connecting' | 'lost';

export interface SettingsTarget {
  scope: SettingsScope;
  /** The server's opaque identity; null for desktop scope or before one is known. */
  serverKey: string | null;
  kind: 'local' | 'remote' | null;
  /** The owner's name as people read it ("This desktop", a server name). */
  displayName: string;
  /** Key-derived ID that tells same-named servers apart; null when not a server. */
  shortId: string | null;
  /** A local server's runtime path; null for remote servers and desktop scope. */
  localPath: string | null;
  status: SettingsTargetStatus;
  /** Increments on every identity or readiness change of the connection. */
  generation: number;
}

export const DESKTOP_DISPLAY_NAME = 'This desktop';

/** The desktop scope: always ready, never changes generation. */
export const DESKTOP_TARGET: SettingsTarget = Object.freeze({
  scope: 'desktop',
  serverKey: null,
  kind: null,
  displayName: DESKTOP_DISPLAY_NAME,
  shortId: null,
  localPath: null,
  status: 'ready',
  generation: 0,
});

const LOST_STATUSES: ReadonlySet<ConnectionState['status']> = new Set([
  'incompatible',
  'resources-missing',
  'launch-failed',
  'crashed',
  'error',
]);

function statusOf(connection: ConnectionState): SettingsTargetStatus {
  if (connection.status === 'ready') return 'ready';
  return LOST_STATUSES.has(connection.status) ? 'lost' : 'connecting';
}

function nonEmpty(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value;
}

/** The server a connection state names, ready or in flight; null when none yet. */
function namedServerKey(connection: ConnectionState): string | null {
  return nonEmpty(connection.serverKey) ?? nonEmpty(connection.target?.serverKey);
}

function fallbackName(kind: 'local' | 'remote' | null): string {
  if (kind === 'local') return 'Local server';
  if (kind === 'remote') return 'Remote server';
  return 'Server';
}

/**
 * The next server target for a connection state. Pure: the same inputs give
 * the same output, so it is safe to evaluate during render.
 *
 * Identity is carried over from `previous` while the connection names no
 * server or names the same one, so a disconnect keeps the owner visible.
 * `generation` increments whenever key, locality or status changes.
 */
export function nextSettingsTarget(
  previous: SettingsTarget | null,
  connection: ConnectionState,
): SettingsTarget {
  const status = statusOf(connection);
  const named = namedServerKey(connection);
  const sameServer = previous !== null && (named === null || named === previous.serverKey);
  const serverKey = sameServer ? previous.serverKey : named;

  let kind: SettingsTarget['kind'];
  let displayName: string;
  let localPath: string | null;
  if (connection.status === 'ready') {
    kind = connection.kind;
    displayName = nonEmpty(connection.serverName) ?? fallbackName(kind);
    localPath = kind === 'local' ? nonEmpty(connection.connectedRuntimeDir) : null;
  } else if (sameServer) {
    kind = previous.kind;
    displayName = previous.displayName;
    localPath = previous.localPath;
  } else {
    const target = connection.target;
    kind = target?.kind ?? null;
    displayName = nonEmpty(target?.name) ?? fallbackName(kind);
    localPath = kind === 'local' ? nonEmpty(target?.runtimeDir) : null;
  }

  const shortId = serverKey === null ? null : serverShortId(serverKey);
  const changed =
    previous === null ||
    previous.serverKey !== serverKey ||
    previous.kind !== kind ||
    previous.status !== status;
  const generation = previous === null ? 1 : previous.generation + (changed ? 1 : 0);
  const next: SettingsTarget = {
    scope: 'server',
    serverKey,
    kind,
    displayName,
    shortId,
    localPath,
    status,
    generation,
  };
  if (
    previous !== null &&
    !changed &&
    previous.displayName === displayName &&
    previous.localPath === localPath
  ) {
    // Keep the reference stable so effects keyed on the target do not re-run.
    return previous;
  }
  return next;
}

/** True when two snapshots name the same owner at the same generation. */
export function sameSettingsTarget(a: SettingsTarget, b: SettingsTarget): boolean {
  return (
    a.scope === b.scope &&
    a.serverKey === b.serverKey &&
    a.kind === b.kind &&
    a.generation === b.generation
  );
}

/** True when the two snapshots name the same owner, whatever the generation. */
export function sameSettingsOwner(a: SettingsTarget, b: SettingsTarget): boolean {
  return a.scope === b.scope && a.serverKey === b.serverKey && a.kind === b.kind;
}

/** A home-relative rendering of a local path, so the scope label stays short. */
export function abbreviateHome(path: string): string {
  const match = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=$|[/\\])/.exec(path);
  return match === null ? path : `~${path.slice(match[0].length)}`;
}

/**
 * The short scope label a pane keeps beside its heading: "This desktop",
 * "Local · ~/runtime" or "Remote · build-box · ab12cd". Server names never
 * stand alone, so two remotes with the same name are told apart by short ID
 * and two locals by path.
 */
export function settingsScopeLabel(target: SettingsTarget): string {
  if (target.scope === 'desktop') return target.displayName;
  if (target.kind === 'local') {
    return target.localPath === null
      ? `Local · ${target.displayName}`
      : `Local · ${abbreviateHome(target.localPath)}`;
  }
  if (target.kind === 'remote') {
    return target.shortId === null
      ? `Remote · ${target.displayName}`
      : `Remote · ${target.displayName} · ${target.shortId}`;
  }
  return target.status === 'ready' ? target.displayName : 'No server connected';
}

/** The full, unabbreviated owner description for the scope label's title. */
export function settingsScopeDescription(target: SettingsTarget): string {
  if (target.scope === 'desktop') return 'Stored on this desktop for every server.';
  const where =
    target.kind === 'local'
      ? `local server ${target.displayName}${target.localPath === null ? '' : ` at ${target.localPath}`}`
      : target.kind === 'remote'
        ? `remote server ${target.displayName}${target.shortId === null ? '' : ` (${target.shortId})`}`
        : 'the connected server';
  const state =
    target.status === 'ready'
      ? ''
      : target.status === 'connecting'
        ? ' — connecting'
        : ' — connection lost';
  return `Applies to the ${where}${state}.`;
}

// --- Provider ---------------------------------------------------------------

interface SettingsTargetContextValue {
  connection: ConnectionState;
  target: SettingsTarget;
}

const SettingsTargetContext = createContext<SettingsTargetContextValue | null>(null);

/**
 * Derives the server target once for every pane underneath, so all panes and
 * the frame agree on the owner and generation, and a pane switch does not
 * reset the generation count.
 */
export function SettingsTargetProvider({ children }: { children: ReactNode }) {
  const connection = useConnectionState();
  const [state, setState] = useState<SettingsTargetContextValue>(() => ({
    connection,
    target: nextSettingsTarget(null, connection),
  }));
  let value = state;
  if (state.connection !== connection) {
    // Derived during render so the scope label and the data guarded by the
    // generation change in the same commit.
    value = { connection, target: nextSettingsTarget(state.target, connection) };
    setState(value);
  }
  return createElement(SettingsTargetContext.Provider, { value }, children);
}

function useSettingsTargetContext(): SettingsTargetContextValue {
  const value = useContext(SettingsTargetContext);
  if (value === null) {
    throw new Error('Settings panes must render inside <SettingsTargetProvider>.');
  }
  return value;
}

/** The connected server's target (scope `server`). */
export function useSettingsTarget(): SettingsTarget {
  return useSettingsTargetContext().target;
}

/** The raw connection state the target was derived from, for existing consumers. */
export function useSettingsConnection(): ConnectionState {
  return useSettingsTargetContext().connection;
}

// --- Target-bound requests --------------------------------------------------

/**
 * The outcome of one bound operation. Only `current` results may be applied;
 * `superseded` covers a changed target or generation, a newer operation with
 * the same key and an unmounted owner; `unavailable` means the target was not
 * ready at dispatch, so nothing was sent.
 */
export type BoundResult<T> =
  | { status: 'current'; value: T }
  | { status: 'failed'; error: unknown }
  | { status: 'superseded' }
  | { status: 'unavailable' };

export interface BoundRunOptions {
  /** Dispatch even when the target is not ready (default: false for server scope). */
  allowUnready?: boolean;
}

/**
 * Binds async work to one target at a time. Framework-free so the staleness
 * rules are unit-testable; `useTargetBoundRequest` wires it to a pane.
 */
export class TargetBinder {
  private target: SettingsTarget;
  private disposed = false;
  private readonly latest = new Map<string, number>();
  private readonly controllers = new Map<string, AbortController>();
  private seq = 0;

  constructor(target: SettingsTarget) {
    this.target = target;
  }

  current(): SettingsTarget {
    return this.target;
  }

  /** Moves to a new target; every in-flight operation for the old one is aborted. */
  setTarget(target: SettingsTarget): void {
    if (sameSettingsTarget(this.target, target)) {
      this.target = target;
      return;
    }
    this.target = target;
    this.abortAll();
  }

  /** True when `snapshot` still names the bound target at the same generation. */
  isCurrent(snapshot: SettingsTarget): boolean {
    return !this.disposed && sameSettingsTarget(this.target, snapshot);
  }

  /**
   * Runs `operation` for the current target. A newer `run` with the same key
   * supersedes (and aborts) this one; a target change or `dispose` aborts all.
   */
  async run<T>(
    key: string,
    operation: (signal: AbortSignal) => Promise<T>,
    options: BoundRunOptions = {},
  ): Promise<BoundResult<T>> {
    if (this.disposed) return { status: 'superseded' };
    const snapshot = this.target;
    if (
      snapshot.scope === 'server' &&
      snapshot.status !== 'ready' &&
      options.allowUnready !== true
    ) {
      return { status: 'unavailable' };
    }
    const id = ++this.seq;
    this.latest.set(key, id);
    this.controllers.get(key)?.abort();
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const stillCurrent = (): boolean =>
      !this.disposed && this.latest.get(key) === id && sameSettingsTarget(this.target, snapshot);
    try {
      const value = await operation(controller.signal);
      return stillCurrent() ? { status: 'current', value } : { status: 'superseded' };
    } catch (error: unknown) {
      return stillCurrent() ? { status: 'failed', error } : { status: 'superseded' };
    } finally {
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
    }
  }

  /** Aborts and supersedes the operation running under `key`, if any. */
  cancel(key: string): void {
    this.latest.delete(key);
    this.controllers.get(key)?.abort();
    this.controllers.delete(key);
  }

  /** Re-arms a binder whose owner mounted again (React StrictMode remounts). */
  activate(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    this.abortAll();
  }

  private abortAll(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.latest.clear();
  }
}

/** Binds async work to `target` for a standalone (non-React) caller. */
export function bindToTarget(target: SettingsTarget): TargetBinder {
  return new TargetBinder(target);
}

export interface TargetBoundRequest {
  /** The target the next `run` will be bound to. */
  target: SettingsTarget;
  run<T>(
    key: string,
    operation: (signal: AbortSignal) => Promise<T>,
    options?: BoundRunOptions,
  ): Promise<BoundResult<T>>;
  /** True when `snapshot` is still the bound target at the same generation. */
  isCurrent(snapshot: SettingsTarget): boolean;
  cancel(key: string): void;
}

/**
 * A pane's request guard. Defaults to the connected server's target; pass
 * `DESKTOP_TARGET` for desktop-scoped work. The binder moves to the new
 * target before any of the pane's effects run, aborts on every target change
 * and disposes on unmount, so an unmounted pane never applies a late result.
 */
export function useTargetBoundRequest(target?: SettingsTarget): TargetBoundRequest {
  const serverTarget = useSettingsTarget();
  const bound = target ?? serverTarget;
  const binderRef = useRef<TargetBinder | null>(null);
  if (binderRef.current === null) binderRef.current = new TargetBinder(bound);
  const binder = binderRef.current;

  useLayoutEffect(() => {
    binder.setTarget(bound);
  }, [binder, bound]);

  useEffect(() => {
    binder.activate();
    return () => binder.dispose();
  }, [binder]);

  const run = useCallback(
    <T>(
      key: string,
      operation: (signal: AbortSignal) => Promise<T>,
      options?: BoundRunOptions,
    ): Promise<BoundResult<T>> => binder.run(key, operation, options),
    [binder],
  );
  const isCurrent = useCallback((snapshot: SettingsTarget) => binder.isCurrent(snapshot), [binder]);
  const cancel = useCallback((key: string) => binder.cancel(key), [binder]);
  return { target: bound, run, isCurrent, cancel };
}
