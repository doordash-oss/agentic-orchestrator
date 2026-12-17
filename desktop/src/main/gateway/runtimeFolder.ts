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
 * The bundled runtime's folder, as Settings › Advanced sees it: what is
 * configured, what the app-owned runtime actually runs from, and what is
 * connected. Every comparison is canonical (realpath, normalized, no
 * trailing separator).
 *
 * Invariants:
 *  - A change is pending only while the app-owned bundled runtime runs from
 *    a folder other than the configured one. Switching servers never creates
 *    or clears one.
 *  - A restart is authorized only by a check made at activation, in main:
 *    the pending folder still matches what the person was shown, the
 *    connected server is the app-owned bundled runtime, and no work is
 *    running or waiting for input. Unknown work blocks.
 *  - One activation runs one restart cycle; a second activation while one
 *    is in flight is blocked, never queued.
 *  - An external process is never signalled: only an app-owned runtime is
 *    ever restarted.
 */
import fs from 'node:fs';
import path from 'node:path';

import type {
  ConnectionState,
  RuntimeFolderSetResult,
  RuntimeFolderStatus,
  RuntimeRestartCheck,
  RuntimeRestartRequest,
  RuntimeRestartResult,
  SessionSummary,
  CloneOperation,
} from '../../shared/ipc';
import type { ActiveWorkCheck } from '../quitCoordinator';
import { registryEntryKey } from './registry';
import type { SelectedRuntime } from './runtimeGateway';

export interface RuntimeFolderDeps {
  /** The persisted preference (`settings.runtime.selection`). */
  getSelection(): string | null;
  /** Persists the preference immediately. */
  setSelection(selection: string): void;
  /** Resolves a selection to its canonical runtime folders. */
  resolve(selection: string | null): SelectedRuntime;
  /** The live connection state. */
  connection(): ConnectionState;
  /** The folder the live app-owned bundled runtime runs from, or null. */
  ownedRuntimeDir(): string | null;
  /** Sessions on the connected server (throws when unreadable). */
  listSessions(): Promise<SessionSummary[]>;
  connectionGeneration(): number;
  detectActiveWork(): Promise<ActiveWorkCheck>;
  listClones(): Promise<{ operations: Pick<CloneOperation, 'state'>[]; nextPageToken?: string }>;
  /** The existing graceful restart cycle (stops only the app-owned child). */
  restart(): Promise<ConnectionState>;
  log(line: string): void;
  /** Canonicalizes an absolute path; injectable for tests. */
  canonical?(candidate: string): string;
}

const TERMINAL_SESSION_STATUSES = new Set([
  'failed',
  'error',
  'cancelled',
  'canceled',
  'stopped',
  'crashed',
  'complete',
  'completed',
  'done',
  'ended',
  'succeeded',
]);
const WAITING_TURN = /wait|input|question|permission|prompt/i;

/** realpath when the folder exists, else a normalized absolute path; never a trailing separator. */
export function canonicalFolder(candidate: string): string {
  let resolved = path.resolve(candidate);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // A folder that does not exist yet still compares by its normalized form.
  }
  const normalized = path.normalize(resolved);
  const root = path.parse(normalized).root;
  return normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized;
}

export class RuntimeFolderCoordinator {
  private inFlight: Promise<RuntimeRestartResult> | null = null;
  private readonly canonical: (candidate: string) => string;

  constructor(private readonly deps: RuntimeFolderDeps) {
    this.canonical = deps.canonical ?? canonicalFolder;
  }

  status(): RuntimeFolderStatus {
    const selection = this.deps.getSelection();
    const configured = this.canonical(this.deps.resolve(selection).runtimeDir);
    const ownedRaw = this.deps.ownedRuntimeDir();
    const owned = ownedRaw === null ? null : this.canonical(ownedRaw);
    const bundledKey = registryEntryKey(owned ?? configured);
    const state = this.deps.connection();
    let connected: RuntimeFolderStatus['connected'] = null;
    if (state.status === 'ready') {
      const runtimeDir =
        state.kind === 'local' &&
        state.connectedRuntimeDir !== undefined &&
        state.connectedRuntimeDir !== null
          ? this.canonical(state.connectedRuntimeDir)
          : null;
      connected = {
        serverKey: state.serverKey ?? null,
        kind: state.kind,
        runtimeDir,
        ownership: state.ownership,
        isBundled:
          state.kind === 'local' &&
          state.ownership === 'app-owned' &&
          owned !== null &&
          runtimeDir === owned,
      };
    }
    return {
      configured: { selection, runtimeDir: configured },
      bundled: { serverKey: bundledKey, runningRuntimeDir: owned, appOwned: owned !== null },
      connected,
      pendingRuntimeDir: owned !== null && owned !== configured ? configured : null,
      restarting: this.inFlight !== null,
    };
  }

  /** Persists a picked folder unless it is canonically the configured one. */
  set(picked: string): RuntimeFolderSetResult {
    const current = this.canonical(this.deps.resolve(this.deps.getSelection()).runtimeDir);
    const next = this.canonical(this.deps.resolve(picked).runtimeDir);
    if (next === current) {
      return { changed: false, status: this.status() };
    }
    this.deps.setSelection(picked);
    return { changed: true, status: this.status() };
  }

  /** The activation-time eligibility check; never trusts an earlier answer. */
  async check(request: RuntimeRestartRequest): Promise<RuntimeRestartCheck> {
    if (this.inFlight !== null) return { eligible: false, reason: 'restarting' };
    return this.evaluate(request);
  }

  private async evaluate(request: RuntimeRestartRequest): Promise<RuntimeRestartCheck> {
    const status = this.status();
    if (status.pendingRuntimeDir === null) {
      return { eligible: false, reason: status.bundled.appOwned ? 'not-pending' : 'not-owned' };
    }
    if (status.pendingRuntimeDir !== this.canonical(request.runtimeDir)) {
      return { eligible: false, reason: 'path-changed' };
    }
    if (status.connected === null) return { eligible: false, reason: 'not-connected' };
    if (!status.connected.isBundled) return { eligible: false, reason: 'connected-elsewhere' };

    let sessions: SessionSummary[];
    const generation = this.deps.connectionGeneration();
    let work: ActiveWorkCheck;
    let clones: Awaited<ReturnType<RuntimeFolderDeps['listClones']>>;
    try {
      [sessions, work, clones] = await Promise.all([
        this.deps.listSessions(),
        this.deps.detectActiveWork(),
        this.deps.listClones(),
      ]);
    } catch {
      return { eligible: false, reason: 'unknown' };
    }
    // The work read must still describe the same pending change.
    const after = this.status();
    if (
      after.pendingRuntimeDir !== status.pendingRuntimeDir ||
      after.connected?.isBundled !== true
    ) {
      return { eligible: false, reason: 'path-changed' };
    }
    if (work.detectionFailed || generation !== this.deps.connectionGeneration()) {
      return { eligible: false, reason: 'unknown' };
    }
    const cloning = clones.operations.some(({ state }) =>
      ['accepted', 'running', 'finalizing', 'cancelling'].includes(state),
    );
    // Unresolved clones sort first. A full page of cleanup records could hide live work.
    if (
      !cloning &&
      clones.nextPageToken &&
      clones.operations.every(({ state }) => state === 'cleanup_pending')
    ) {
      return { eligible: false, reason: 'unknown' };
    }
    const active = sessions.filter(
      (session) => !TERMINAL_SESSION_STATUSES.has(session.status.trim().toLowerCase()),
    );
    const waitingSession = active.some((session) => WAITING_TURN.test(session.turnState ?? ''));
    const { supervisorWaiting, supervisorActive: supervisorWorking } = work;
    if (supervisorWaiting || waitingSession) {
      return {
        eligible: false,
        reason: 'waiting',
        activeSessions: active.length,
        ...(supervisorWaiting ? { supervisor: 'waiting' as const } : {}),
      };
    }
    if (active.length > 0 || supervisorWorking || work.featureIds.length > 0 || cloning) {
      return {
        eligible: false,
        reason: 'busy',
        activeSessions: active.length,
        ...(supervisorWorking ? { supervisor: 'working' as const } : {}),
      };
    }
    return { eligible: true, runtimeDir: status.pendingRuntimeDir };
  }

  /**
   * Rechecks, then runs exactly one restart cycle and verifies where the
   * connection landed. A duplicate activation while one runs is blocked.
   */
  apply(request: RuntimeRestartRequest): Promise<RuntimeRestartResult> {
    if (this.inFlight !== null) {
      return Promise.resolve({
        status: 'blocked',
        check: { eligible: false, reason: 'restarting' },
      });
    }
    const run = this.runApply(request).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async runApply(request: RuntimeRestartRequest): Promise<RuntimeRestartResult> {
    const check = await this.evaluate(request);
    if (!check.eligible) return { status: 'blocked', check };
    const expected = check.runtimeDir;
    this.deps.log('runtime-folder: restarting the bundled runtime to apply the configured folder');
    let state: ConnectionState;
    try {
      state = await this.deps.restart();
    } catch {
      this.deps.log('runtime-folder: restart cycle failed');
      return { status: 'failed' };
    }
    if (state.status !== 'ready') {
      this.deps.log(`runtime-folder: restart ended in ${state.status}`);
      return { status: 'failed' };
    }
    const connectedDir =
      state.kind === 'local' &&
      state.connectedRuntimeDir !== undefined &&
      state.connectedRuntimeDir !== null
        ? this.canonical(state.connectedRuntimeDir)
        : null;
    if (connectedDir !== expected) {
      this.deps.log('runtime-folder: restart connected to a different folder');
      return { status: 'different-destination', connectedRuntimeDir: connectedDir };
    }
    return { status: 'applied', runtimeDir: connectedDir };
  }
}
