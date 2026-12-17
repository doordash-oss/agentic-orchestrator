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
 * The one coordinator every orphan scan goes through — the quiet readiness and
 * resync scans the app runs on its own, the Recovery sheet's foreground scan,
 * the bulk preview's orphan check and the bulk queue's per-row rechecks.
 *
 * The server keeps only its latest scan: each successful scan invalidates
 * every earlier snapshot id, even when the rows are identical. So whoever
 * holds a snapshot needs to know when it stopped being the latest, and a
 * background scan must never be able to leave the sheet acting on a snapshot
 * the server has already forgotten. Every successful scan is therefore
 * published here with a sequence number, per server; a holder compares its
 * sequence with the latest and knows at once whether it is still current.
 *
 * Concurrent requests for the same server join the scan already in flight,
 * so a foreground open and a background resync never race two snapshots
 * against each other. A caller that needs evidence gathered after a given
 * moment (Kill's recheck at confirmation) asks for `fresh` and waits for a
 * scan that started after it asked. A reply that arrives after the active
 * server changed is dropped, never published under the new server.
 *
 * `invalidate` marks the latest scan untrusted without replacing it — after
 * a resync, an orphan dispatch, or a server that no longer recognises the
 * snapshot — so actions stay disarmed until fresh evidence arrives. Nothing
 * here persists: it is session memory only.
 */
import { useSyncExternalStore } from 'react';
import type { RecoverySnapshot } from '../../../../shared/ipc';

/** Why the latest scan is no longer trusted. */
export type ScanInvalidation = 'resync' | 'dispatched' | 'expired';

/** One successful scan, as published. */
export interface PublishedScan {
  readonly serverKey: string;
  /** Monotonic per server; a higher sequence supersedes every lower one. */
  readonly seq: number;
  readonly snapshot: RecoverySnapshot;
  /** `Date.now()` when the reply was accepted. */
  readonly receivedAt: number;
}

/** What a holder needs to judge its own scan. */
export interface ScanHead {
  /** Sequence of the latest successful scan; 0 before any. */
  readonly seq: number;
  /** Set when the latest scan stopped being trustworthy. */
  readonly invalidation: ScanInvalidation | null;
  /** Bumped by every `invalidate`, so a preview can tell it happened after it. */
  readonly epoch: number;
}

interface ServerState {
  seq: number;
  latest: PublishedScan | null;
  invalidation: ScanInvalidation | null;
  epoch: number;
  /** Bumped by every resync: work started under an older generation must not continue. */
  generation: number;
  inflight: { promise: Promise<PublishedScan>; startedAt: number } | null;
  head: ScanHead;
}

/** Thrown to the caller whose reply arrived for a server that is no longer active. */
export class ScanServerChangedError extends Error {
  constructor() {
    super('The active server changed while scanning.');
    this.name = 'ScanServerChangedError';
  }
}

const EMPTY_HEAD: ScanHead = Object.freeze({ seq: 0, invalidation: null, epoch: 0 });

let activeServer: string | null = null;
let clock = 0;
const states = new Map<string, ServerState>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function stateFor(serverKey: string): ServerState {
  let state = states.get(serverKey);
  if (state === undefined) {
    state = {
      seq: 0,
      latest: null,
      invalidation: null,
      epoch: 0,
      generation: 0,
      inflight: null,
      head: EMPTY_HEAD,
    };
    states.set(serverKey, state);
  }
  return state;
}

function refreshHead(state: ServerState): void {
  state.head = {
    seq: state.latest?.seq ?? 0,
    invalidation: state.invalidation,
    epoch: state.epoch,
  };
}

/** Live processes first, then by stable key, whoever asked for the scan. */
function sortSnapshot(snapshot: RecoverySnapshot): RecoverySnapshot {
  const items = [...snapshot.items].sort((a, b) => {
    if (a.processAlive !== b.processAlive) return a.processAlive ? -1 : 1;
    return a.key.localeCompare(b.key);
  });
  return { ...snapshot, items };
}

/** Called by the app root whenever the ready server changes (null while not ready). */
export function setRecoveryServer(serverKey: string | null): void {
  if (activeServer === serverKey) return;
  activeServer = serverKey;
  notify();
}

export function activeRecoveryServer(): string | null {
  return activeServer;
}

function startScan(serverKey: string, state: ServerState): Promise<PublishedScan> {
  const startedAt = ++clock;
  const promise = window.agentico.scanRecovery().then((snapshot) => {
    if (activeServer !== serverKey) throw new ScanServerChangedError();
    state.seq += 1;
    const published: PublishedScan = {
      serverKey,
      seq: state.seq,
      snapshot: sortSnapshot(snapshot),
      receivedAt: Date.now(),
    };
    state.latest = published;
    state.invalidation = null;
    refreshHead(state);
    notify();
    return published;
  });
  const settle = () => {
    if (state.inflight?.promise === promise) state.inflight = null;
  };
  promise.then(settle, settle);
  state.inflight = { promise, startedAt };
  return promise;
}

/**
 * Scans the active server, joining a scan already in flight. With `fresh`,
 * the result is guaranteed to come from a request sent after this call.
 */
export async function scanRecovery(
  serverKey: string,
  options: { fresh?: boolean } = {},
): Promise<PublishedScan> {
  if (activeServer !== serverKey) throw new ScanServerChangedError();
  const state = stateFor(serverKey);
  const asked = clock;
  const inflight = state.inflight;
  if (inflight !== null) {
    if (options.fresh !== true || inflight.startedAt > asked) return inflight.promise;
    // A scan sent before this ask cannot vouch for it: let it settle (either
    // way), then send one of our own unless someone already did.
    await inflight.promise.catch(() => undefined);
    if (activeServer !== serverKey) throw new ScanServerChangedError();
    const next = state.inflight;
    if (next !== null && next.startedAt > asked) return next.promise;
  }
  return startScan(serverKey, state);
}

/** A routine scan: never throws, never surfaces anything. */
export function backgroundRecoveryScan(serverKey: string): void {
  scanRecovery(serverKey).catch(() => {
    // Routine scans stay quiet, failures included.
  });
}

/** Marks the latest scan untrusted until another one succeeds. */
export function invalidateRecoveryScan(serverKey: string, reason: ScanInvalidation): void {
  const state = stateFor(serverKey);
  state.invalidation = reason;
  state.epoch += 1;
  if (reason === 'resync') state.generation += 1;
  refreshHead(state);
  notify();
}

/** Marks a specific scan untrusted, only if it is still the latest. */
export function invalidateRecoveryScanAt(
  serverKey: string,
  seq: number,
  reason: ScanInvalidation,
): void {
  const state = states.get(serverKey);
  if (state?.latest?.seq !== seq) return;
  invalidateRecoveryScan(serverKey, reason);
}

/** The connection generation; a resync starts a new one. */
export function recoveryConnectionGeneration(serverKey: string): number {
  return states.get(serverKey)?.generation ?? 0;
}

export function latestRecoveryScan(serverKey: string): PublishedScan | null {
  return states.get(serverKey)?.latest ?? null;
}

export function recoveryScanHead(serverKey: string): ScanHead {
  return states.get(serverKey)?.head ?? EMPTY_HEAD;
}

/** True when `scan` is the latest, trusted scan of the still-active server. */
export function isCurrentScan(scan: PublishedScan): boolean {
  if (activeServer !== scan.serverKey) return false;
  const head = recoveryScanHead(scan.serverKey);
  return head.seq === scan.seq && head.invalidation === null;
}

export function subscribeRecoveryScans(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders on every publish or invalidation for this server. */
export function useRecoveryScanHead(serverKey: string): ScanHead {
  return useSyncExternalStore(
    subscribeRecoveryScans,
    () => recoveryScanHead(serverKey),
    () => EMPTY_HEAD,
  );
}

export function resetRecoveryScansForTests(): void {
  activeServer = null;
  clock = 0;
  states.clear();
  notify();
}
