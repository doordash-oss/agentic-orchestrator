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
 * Drives the connected server's own update endpoints (GET /api/v1/update,
 * POST check/install, DELETE install) and projects the wire snapshot onto the
 * renderer-safe ServerUpdateState. Distinct from updates.ts, which updates
 * this app.
 */
import {
  CanonicalErrorSchema,
  WireResponseSchema,
  type WireSnapshotSchema,
} from '../shared/api/parse';
import type { z } from 'zod';
import {
  ServerUpdateStateSchema,
  type ServerListRow,
  type ServerUpdateBinding,
  type ServerUpdateCancelRequest,
  type ServerUpdateExpectation,
  type ServerUpdateInstallRequest,
  type ServerUpdateState,
} from '../shared/ipc';
import { buildCanonicalError, CanonicalErrorException } from '../shared/errors';
import { supervisorActivitySentence } from './quitCoordinator';
import { mapServerError, type ServerTransport } from './serverClient';
import { defined, definedNonEmpty } from '../shared/defined';

type WireSnapshot = z.output<typeof WireSnapshotSchema>;

export function describeActiveWork(
  summary: WireSnapshot['active_work_summary'],
): string | undefined {
  if (summary.detection_failed)
    return 'Activity detection failed; the server refuses to install now.';
  const parts: string[] = [];
  const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  if (summary.feature_count > 0) parts.push(plural(summary.feature_count, 'feature'));
  const repository = summary.clone_count + summary.upload_count + summary.origin_check_count;
  if (repository > 0) parts.push(plural(repository, 'repository operation'));
  const supervisor = supervisorActivitySentence({
    supervisorActive: summary.supervisor_active,
    supervisorWaiting: summary.supervisor_waiting,
  });
  const last = parts.pop();
  const list =
    last === undefined ? null : parts.length === 0 ? last : `${parts.join(', ')} and ${last}`;
  const sentences = [
    list === null ? null : `${list.charAt(0).toUpperCase()}${list.slice(1)} active on the server.`,
    supervisor,
  ].filter((sentence): sentence is string => sentence !== null);
  return sentences.length === 0 ? undefined : sentences.join(' ');
}

const RECEIPT_OUTCOMES = new Set(['pending', 'confirmed', 'rolled_back']);
/** Operation states an explicit cancel can still withdraw. */
const CANCELLABLE = new Set(['downloading', 'verified', 'scheduled']);
const OPERATION_ACTIVE = new Set([
  'downloading',
  'verified',
  'scheduled',
  'draining',
  'restarting',
]);

export function projectServerUpdate(
  raw: unknown,
  binding?: ServerUpdateBinding,
): ServerUpdateState {
  const wire = WireResponseSchema.parse(raw).update;
  const error = CanonicalErrorSchema.safeParse(wire.error);
  const summary = wire.active_work_summary;
  const receipt = wire.receipt;
  return ServerUpdateStateSchema.parse({
    status: wire.status,
    policy: wire.policy,
    ...defined('binding', binding),
    currentVersion: wire.current_version,
    installation: wire.installation,
    signature: wire.signature,
    ...definedNonEmpty('latestVersion', wire.latest_version ?? undefined),
    ...definedNonEmpty('targetVersion', wire.target_version ?? undefined),
    ...definedNonEmpty('releaseUrl', wire.latest_release_url ?? undefined),
    ...definedNonEmpty('remediation', wire.remediation ?? undefined),
    ...definedNonEmpty('method', wire.method ?? undefined),
    ...defined('stopActiveWork', wire.stop_active_work),
    ...definedNonEmpty('scheduledFor', wire.scheduled_for ?? undefined),
    ...definedNonEmpty('lastCheckAt', wire.last_check_at ?? undefined),
    ...definedNonEmpty('lastSuccessAt', wire.last_success_at ?? undefined),
    ...definedNonEmpty('nextCheckAt', wire.next_check_at ?? undefined),
    ...definedNonEmpty('retryNotBefore', wire.retry_not_before ?? undefined),
    ...definedNonEmpty('activeWorkSummary', describeActiveWork(summary)),
    activity: {
      features: summary.feature_count,
      supervisorActive: summary.supervisor_active,
      supervisorWaiting: summary.supervisor_waiting,
      repository: summary.clone_count + summary.upload_count + summary.origin_check_count,
      pendingAdmissions: summary.pending_admissions,
      detectionFailed: summary.detection_failed,
    },
    ...(error.success && error.data.code === 'update_rolled_back' ? { rolledBack: true } : {}),
    ...(receipt !== undefined && RECEIPT_OUTCOMES.has(receipt.outcome)
      ? {
          receipt: {
            outcome: receipt.outcome,
            fromVersion: receipt.from_version,
            toVersion: receipt.to_version,
            ...definedNonEmpty('completedAt', receipt.completed_at),
          },
        }
      : {}),
    ...(error.success ? { error: error.data } : {}),
  });
}

/** Which server and connection main is talking to right now. */
export interface ServerUpdateIdentity {
  serverKey(): string | null;
  generation(): number;
}

const SINGLE_SERVER: ServerUpdateIdentity = {
  serverKey: () => 'default-runtime',
  generation: () => 0,
};

function stale(): CanonicalErrorException {
  return new CanonicalErrorException(buildCanonicalError('E_UPDATE_CHOICE_STALE'));
}

/**
 * Every mutation is bound to the reading it was chosen from: the same server,
 * connection generation and release. Main re-reads a fresh snapshot before
 * acting, sends the reviewed version through the server's version option and
 * reconciles a cancellation by reading again, because the server cancels
 * whatever is current without a version check.
 */
export class ServerUpdateService {
  private last: ServerUpdateState | null = null;
  private mutation: Promise<ServerUpdateState> | null = null;

  constructor(
    private readonly transport: ServerTransport,
    private readonly identity: ServerUpdateIdentity = SINGLE_SERVER,
  ) {}

  async get(): Promise<ServerUpdateState> {
    return this.request('/api/v1/update', undefined);
  }

  async check(): Promise<ServerUpdateState> {
    return this.request('/api/v1/update/check', { method: 'POST', body: {} });
  }

  install(request: ServerUpdateInstallRequest): Promise<ServerUpdateState> {
    return this.exclusive(async () => {
      const { expected } = request;
      this.assertCurrent(expected);
      let fresh = await this.get();
      this.assertCurrent(expected);
      if (fresh.rolledBack === true) throw stale();
      // Activity alone can change without an update event: a new manual
      // choice needs a successful reading, and an immediate install without
      // stop permission needs that reading to be idle.
      if (fresh.activity?.detectionFailed !== false) throw stale();
      if (request.when === 'now' && request.stopActiveWork !== true && busy(fresh)) {
        throw stale();
      }
      const promoting =
        request.when === 'now' && fresh.method === 'idle' && fresh.status === 'scheduled';
      if (promoting) {
        if (fresh.targetVersion !== expected.version) throw stale();
        fresh = await this.cancelAndReconcile(expected);
        this.assertCurrent(expected);
      }
      if (fresh.latestVersion !== expected.version) throw stale();
      if (!promoting && OPERATION_ACTIVE.has(fresh.status)) throw stale();
      return this.request('/api/v1/update/install', {
        method: 'POST',
        body: {
          consent: true,
          when: request.when,
          version: expected.version,
          ...(request.when === 'now' && request.stopActiveWork === true
            ? { stop_active_work: true }
            : {}),
        },
      });
    });
  }

  cancel(request: ServerUpdateCancelRequest): Promise<ServerUpdateState> {
    return this.exclusive(async () => {
      const { expected } = request;
      this.assertCurrent(expected);
      const fresh = await this.get();
      this.assertCurrent(expected);
      const retained = retainedFailure(fresh);
      if (!OPERATION_ACTIVE.has(fresh.status) && !retained) return fresh;
      if (!retained && !CANCELLABLE.has(fresh.status)) throw stale();
      if (fresh.targetVersion !== undefined && fresh.targetVersion !== expected.version) {
        throw stale();
      }
      return this.cancelAndReconcile(expected);
    });
  }

  /** Best-effort refresh after a server-side change; never throws. */
  async refresh(): Promise<void> {
    try {
      await this.get();
    } catch {
      this.last = null;
    }
  }

  /** The switcher badge for the connected server, from a reading on this connection. */
  switcherBadge(): ServerListRow['serverUpdate'] | undefined {
    const state = this.last;
    if (state === null || state.latestVersion === undefined) return undefined;
    if (!this.matchesCurrent(state.binding)) return undefined;
    if (state.rolledBack === true) return { available: false, latest: state.latestVersion };
    const available = ['available', 'downloading', 'verified', 'scheduled'].includes(state.status);
    return { available, latest: state.latestVersion };
  }

  /**
   * DELETE, then read again: success is claimed only from a fresh snapshot
   * with no active operation. A lost or failed response is reconciled the
   * same way before anything else is offered.
   */
  private async cancelAndReconcile(expected: ServerUpdateExpectation): Promise<ServerUpdateState> {
    let refusal: unknown = null;
    try {
      await this.request('/api/v1/update/install', { method: 'DELETE', body: {} });
    } catch (error) {
      refusal = error;
    }
    this.assertCurrent(expected);
    let after: ServerUpdateState;
    try {
      after = await this.get();
    } catch {
      throw new CanonicalErrorException(buildCanonicalError('E_UPDATE_CANCEL_UNCERTAIN'));
    }
    if (OPERATION_ACTIVE.has(after.status) || retainedFailure(after)) {
      // A server-authored refusal (draining began) keeps its own message;
      // a transport failure or desktop-side mapping stays uncertain.
      if (refusal instanceof CanonicalErrorException && !refusal.canonical.code.startsWith('E_')) {
        throw refusal;
      }
      throw new CanonicalErrorException(buildCanonicalError('E_UPDATE_CANCEL_UNCERTAIN'));
    }
    return after;
  }

  private async exclusive(run: () => Promise<ServerUpdateState>): Promise<ServerUpdateState> {
    if (this.mutation !== null) {
      throw new CanonicalErrorException(buildCanonicalError('E_UPDATE_ACTION_IN_FLIGHT'));
    }
    this.mutation = run().finally(() => {
      this.mutation = null;
    });
    return this.mutation;
  }

  private matchesCurrent(binding: ServerUpdateBinding | undefined): boolean {
    return (
      binding !== undefined &&
      binding.serverKey === this.identity.serverKey() &&
      binding.generation === this.identity.generation()
    );
  }

  private assertCurrent(expected: ServerUpdateBinding): void {
    if (!this.matchesCurrent(expected)) throw stale();
  }

  private async request(
    path: string,
    init: { method: 'POST' | 'DELETE'; body: unknown } | undefined,
  ): Promise<ServerUpdateState> {
    const serverKey = this.identity.serverKey();
    if (serverKey === null) {
      throw new CanonicalErrorException(buildCanonicalError('E_NOT_CONNECTED'));
    }
    const binding = { serverKey, generation: this.identity.generation() };
    const result = await this.transport.apiRequest(path, init);
    // A reply from a previous server or connection never becomes current.
    if (!this.matchesCurrent(binding)) {
      throw new CanonicalErrorException(buildCanonicalError('E_SERVER_SWITCHED'));
    }
    if (result.status < 200 || result.status >= 300) {
      throw mapServerError(result);
    }
    const state = projectServerUpdate(result.body, binding);
    this.last = state;
    return state;
  }
}

/** A failed operation the server still holds: it needs cancelling or cleanup retry. */
export function retainedFailure(state: ServerUpdateState): boolean {
  return state.status === 'failed' && state.method !== undefined;
}

function busy(state: ServerUpdateState): boolean {
  const activity = state.activity;
  return (
    activity === undefined ||
    activity.features > 0 ||
    activity.supervisorActive ||
    activity.pendingAdmissions > 0
  );
}
