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

import { describe, expect, it } from 'vitest';
import { CanonicalErrorException } from '../../shared/errors';
import type { ServerTransport } from '../serverClient';
import { ServerUpdateService, describeActiveWork, projectServerUpdate } from '../serverUpdates';

const IDLE_SUMMARY = {
  feature_count: 0,
  supervisor_active: false,
  supervisor_waiting: false,
  clone_count: 0,
  upload_count: 0,
  origin_check_count: 0,
  pending_admissions: 0,
  parked_count: 0,
  detection_failed: false,
};

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    api_version: 'v1',
    update: {
      status: 'available',
      policy: 'auto',
      channel: 'stable',
      strategy: 'idle',
      current_version: '1.0.0',
      latest_version: '2.0.0',
      installation: 'tarball',
      signature: 'unverified',
      check_interval_seconds: 21600,
      scheduled_for: null,
      active_work_summary: IDLE_SUMMARY,
      ...overrides,
    },
  };
}

function transport(
  answer: (path: string, init: unknown) => { status: number; body: unknown },
): ServerTransport & { calls: Array<{ path: string; init: unknown }> } {
  const calls: Array<{ path: string; init: unknown }> = [];
  return {
    calls,
    apiRequest: (path, init) => {
      calls.push({ path, init });
      return Promise.resolve(answer(path, init));
    },
  };
}

describe('projectServerUpdate', () => {
  it('maps the wire snapshot onto the renderer-safe state and drops nulls', () => {
    const state = projectServerUpdate(
      snapshot({
        status: 'scheduled',
        method: 'idle',
        stop_active_work: false,
        target_version: '2.0.0',
        scheduled_for: '2026-09-17T01:00:00Z',
        active_work_summary: { ...IDLE_SUMMARY, feature_count: 2, supervisor_active: true },
      }),
    );
    expect(state).toMatchObject({
      status: 'scheduled',
      policy: 'auto',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      targetVersion: '2.0.0',
      method: 'idle',
      stopActiveWork: false,
      scheduledFor: '2026-09-17T01:00:00Z',
      activeWorkSummary: '2 features active on the server. The supervisor is working.',
    });
    expect(projectServerUpdate(snapshot())).not.toHaveProperty('scheduledFor');
  });

  it('keeps a canonical server error and ignores anything else', () => {
    const error = {
      code: 'update_install_failed',
      class: 'warning',
      title: 'Install failed',
      summary: 'Signature verification failed for 2.0.0.',
    };
    expect(projectServerUpdate(snapshot({ status: 'failed', error })).error).toMatchObject({
      code: 'update_install_failed',
    });
    expect(projectServerUpdate(snapshot({ error: 'garbage' }))).not.toHaveProperty('error');
  });
});

describe('describeActiveWork', () => {
  it('summarizes live work as one sentence and stays silent when idle', () => {
    expect(describeActiveWork(IDLE_SUMMARY)).toBeUndefined();
    expect(describeActiveWork({ ...IDLE_SUMMARY, feature_count: 1 })).toBe(
      '1 feature active on the server.',
    );
    expect(describeActiveWork({ ...IDLE_SUMMARY, supervisor_active: true })).toBe(
      'The supervisor is working.',
    );
    expect(
      describeActiveWork({ ...IDLE_SUMMARY, supervisor_active: true, supervisor_waiting: true }),
    ).toBe('The supervisor is waiting for your answer.');
    expect(
      describeActiveWork({
        ...IDLE_SUMMARY,
        feature_count: 1,
        clone_count: 1,
        supervisor_active: true,
      }),
    ).toBe('1 feature and 1 repository operation active on the server. The supervisor is working.');
    expect(describeActiveWork({ ...IDLE_SUMMARY, clone_count: 1, upload_count: 2 })).toBe(
      '3 repository operations active on the server.',
    );
    expect(describeActiveWork({ ...IDLE_SUMMARY, detection_failed: true })).toMatch(/detection/);
  });
});

const EXPECTED = { serverKey: 'default-runtime', generation: 0, version: '2.0.0' };

function methods(calls: Array<{ path: string; init: unknown }>): string[] {
  return calls.map((call) =>
    call.init === undefined ? 'GET' : (call.init as { method: string }).method,
  );
}

describe('projectServerUpdate structured fields', () => {
  it('projects unsupported installs, retry deadlines, counts, receipts and rollbacks', () => {
    const state = projectServerUpdate(
      snapshot({
        status: 'unsupported',
        remediation: 'Update with Homebrew.',
        retry_not_before: '2026-09-17T01:00:00Z',
        last_success_at: '2026-09-16T01:00:00Z',
        receipt: { outcome: 'rolled_back', from_version: '1.0.0', to_version: '2.0.0' },
        error: {
          code: 'update_rolled_back',
          class: 'warning',
          title: 'Rolled back',
          summary: '2.0.0 failed its health check.',
        },
        active_work_summary: { ...IDLE_SUMMARY, clone_count: 1, upload_count: 1 },
      }),
      { serverKey: 'a', generation: 3 },
    );
    expect(state).toMatchObject({
      status: 'unsupported',
      binding: { serverKey: 'a', generation: 3 },
      remediation: 'Update with Homebrew.',
      retryNotBefore: '2026-09-17T01:00:00Z',
      lastSuccessAt: '2026-09-16T01:00:00Z',
      rolledBack: true,
      receipt: { outcome: 'rolled_back', fromVersion: '1.0.0', toVersion: '2.0.0' },
      activity: { repository: 2, features: 0, detectionFailed: false },
    });
  });
});

describe('ServerUpdateService', () => {
  it('reads fresh state, then installs the reviewed version through the version option', async () => {
    const client = transport(() => ({ status: 200, body: snapshot({ policy: 'notify' }) }));
    const service = new ServerUpdateService(client);
    await service.check();
    await service.install({ when: 'idle', expected: EXPECTED });
    await service.install({ when: 'now', stopActiveWork: true, expected: EXPECTED });
    expect(client.calls).toEqual([
      { path: '/api/v1/update/check', init: { method: 'POST', body: {} } },
      { path: '/api/v1/update', init: undefined },
      {
        path: '/api/v1/update/install',
        init: { method: 'POST', body: { consent: true, when: 'idle', version: '2.0.0' } },
      },
      { path: '/api/v1/update', init: undefined },
      {
        path: '/api/v1/update/install',
        init: {
          method: 'POST',
          body: { consent: true, when: 'now', version: '2.0.0', stop_active_work: true },
        },
      },
    ]);
  });

  it('rejects a choice made on another server, connection or release without requesting it', async () => {
    let key = 'a';
    let generation = 1;
    const client = transport(() => ({ status: 200, body: snapshot() }));
    const service = new ServerUpdateService(client, {
      serverKey: () => key,
      generation: () => generation,
    });
    const expected = { serverKey: 'a', generation: 1, version: '2.0.0' };
    key = 'b';
    await expect(service.install({ when: 'idle', expected })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_CHOICE_STALE' },
    });
    key = 'a';
    generation = 2;
    await expect(service.cancel({ expected })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_CHOICE_STALE' },
    });
    generation = 1;
    await expect(
      service.install({ when: 'idle', expected: { ...expected, version: '3.0.0' } }),
    ).rejects.toMatchObject({ canonical: { code: 'E_UPDATE_CHOICE_STALE' } });
    expect(methods(client.calls)).toEqual(['GET']);
  });

  it('refuses an immediate install without stop permission once fresh activity is busy, and any choice without a reading', async () => {
    let summary = { ...IDLE_SUMMARY, feature_count: 1 };
    const client = transport(() => ({
      status: 200,
      body: snapshot({ active_work_summary: summary }),
    }));
    const service = new ServerUpdateService(client);
    await expect(service.install({ when: 'now', expected: EXPECTED })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_CHOICE_STALE' },
    });
    // Install when idle may wait for busy work.
    await service.install({ when: 'idle', expected: EXPECTED });
    summary = { ...IDLE_SUMMARY, detection_failed: true };
    await expect(service.install({ when: 'idle', expected: EXPECTED })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_CHOICE_STALE' },
    });
    expect(methods(client.calls)).toEqual(['GET', 'GET', 'POST', 'GET']);
  });

  it('never offers a suppressed rollback as installable', async () => {
    const client = transport(() => ({
      status: 200,
      body: snapshot({
        error: { code: 'update_rolled_back', class: 'warning', title: 'x', summary: 'y' },
      }),
    }));
    const service = new ServerUpdateService(client);
    await expect(service.install({ when: 'idle', expected: EXPECTED })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_CHOICE_STALE' },
    });
    await service.get();
    expect(service.switcherBadge()).toEqual({ available: false, latest: '2.0.0' });
  });

  it('moves a scheduled idle wait to now by cancelling, re-reading, then requesting the same version', async () => {
    let scheduled = true;
    const client = transport((_, init) => {
      if ((init as { method?: string } | undefined)?.method === 'DELETE') scheduled = false;
      return {
        status: 200,
        body: scheduled
          ? snapshot({ status: 'scheduled', method: 'idle', target_version: '2.0.0' })
          : snapshot(),
      };
    });
    const service = new ServerUpdateService(client);
    await service.install({ when: 'now', expected: EXPECTED });
    expect(methods(client.calls)).toEqual(['GET', 'DELETE', 'GET', 'POST']);
  });

  it('never proceeds to now after an uncertain cancellation', async () => {
    const client = transport((_, init) => {
      if ((init as { method?: string } | undefined)?.method === 'DELETE') {
        return { status: 504, body: { api_version: 'v1' } };
      }
      return {
        status: 200,
        body: snapshot({ status: 'scheduled', method: 'idle', target_version: '2.0.0' }),
      };
    });
    const service = new ServerUpdateService(client);
    await expect(service.install({ when: 'now', expected: EXPECTED })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_CANCEL_UNCERTAIN' },
    });
    expect(methods(client.calls)).toEqual(['GET', 'DELETE', 'GET']);
  });

  it('reconciles a cancellation from a fresh reading, including a lost response', async () => {
    let active = true;
    const client = transport((_, init) => {
      if ((init as { method?: string } | undefined)?.method === 'DELETE') {
        active = false;
        return { status: 502, body: { api_version: 'v1' } };
      }
      return {
        status: 200,
        body: active
          ? snapshot({ status: 'verified', method: 'now', target_version: '2.0.0' })
          : snapshot(),
      };
    });
    const service = new ServerUpdateService(client);
    await expect(service.cancel({ expected: EXPECTED })).resolves.toMatchObject({
      status: 'available',
    });
    expect(methods(client.calls)).toEqual(['GET', 'DELETE', 'GET']);
  });

  it('keeps the server refusal when draining already began', async () => {
    const refusal = {
      status: 409,
      body: {
        api_version: 'v1',
        error: { code: 'update_in_progress', class: 'warning', title: 'x', summary: 'Draining.' },
      },
    };
    let draining = false;
    const client = transport((_, init) => {
      if ((init as { method?: string } | undefined)?.method === 'DELETE') {
        draining = true;
        return refusal;
      }
      return {
        status: 200,
        body: snapshot({
          status: draining ? 'draining' : 'scheduled',
          method: 'idle',
          target_version: '2.0.0',
        }),
      };
    });
    const service = new ServerUpdateService(client);
    await expect(service.cancel({ expected: EXPECTED })).rejects.toMatchObject({
      canonical: { code: 'update_in_progress' },
    });
  });

  it('rejects duplicate activation while a mutation is in flight', async () => {
    let open: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const client: ServerTransport = {
      apiRequest: async () => {
        await gate;
        return { status: 200, body: snapshot() };
      },
    };
    const service = new ServerUpdateService(client);
    const first = service.install({ when: 'idle', expected: EXPECTED });
    await expect(service.install({ when: 'idle', expected: EXPECTED })).rejects.toMatchObject({
      canonical: { code: 'E_UPDATE_ACTION_IN_FLIGHT' },
    });
    open!();
    await expect(first).resolves.toMatchObject({ status: 'available' });
  });

  it('discards a reply that arrives after a server switch and hides the old badge', async () => {
    let key = 'a';
    const client: ServerTransport = {
      apiRequest: () => {
        key = 'b';
        return Promise.resolve({ status: 200, body: snapshot() });
      },
    };
    const service = new ServerUpdateService(client, {
      serverKey: () => key,
      generation: () => 0,
    });
    await expect(service.get()).rejects.toMatchObject({ canonical: { code: 'E_SERVER_SWITCHED' } });
    expect(service.switcherBadge()).toBeUndefined();
  });

  it('exposes the switcher badge after reading update state', async () => {
    const current = new ServerUpdateService(transport(() => ({ status: 200, body: snapshot() })));
    expect(current.switcherBadge()).toBeUndefined();
    await current.get();
    expect(current.switcherBadge()).toEqual({ available: true, latest: '2.0.0' });
  });

  it('maps a refused mutation onto the canonical error', async () => {
    const service = new ServerUpdateService(
      transport(() => ({
        status: 409,
        body: {
          api_version: 'v1',
          error: {
            code: 'update_blocked_active_work',
            class: 'warning',
            title: 'Work is active',
            summary: 'Two features are still running.',
          },
        },
      })),
    );
    await expect(service.get()).rejects.toBeInstanceOf(CanonicalErrorException);
  });
});
