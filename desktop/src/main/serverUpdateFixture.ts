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
 * Packaged-journey stand-in for a connected server's update endpoints. Only
 * hermetic test launches install it (the E2E user-data hook), and only for
 * `/api/v1/update*`: every request still travels the normal renderer → IPC →
 * main → ServerUpdateService path, and everything else reaches the real
 * server. It models just enough of the server contract to drive policy,
 * window, cancellation, replacement and draining outcomes without a real
 * release service or install.
 */
import type { ApiRequestInit } from './gateway/runtimeGateway';
import type { ServerTransport } from './serverClient';

export interface ServerUpdateFixture {
  /** The wire `update` snapshot the next read returns; mutations edit it. */
  update: Record<string, unknown>;
  /** Every request, in order, for the journey to assert on. */
  calls: Array<{ method: string; path: string; body?: unknown }>;
}

type FixtureGlobal = typeof globalThis & { __agenticoServerUpdateFixture?: ServerUpdateFixture };

function refusal(status: number, code: string, summary: string) {
  return {
    status,
    body: { api_version: 'v1', error: { code, class: 'warning', title: 'Refused', summary } },
  };
}

export function answerServerUpdateFixture(
  fixture: ServerUpdateFixture,
  path: string,
  init: ApiRequestInit | undefined,
): { status: number; body: unknown } {
  const method = init?.method ?? 'GET';
  fixture.calls.push({ method, path, ...(init === undefined ? {} : { body: init.body }) });
  const update = fixture.update;
  if (method === 'POST' && path === '/api/v1/update/install') {
    const body = init?.body as { when?: string; version?: string; stop_active_work?: boolean };
    if (body.version !== update.latest_version) {
      return refusal(409, 'update_unsupported_install', 'The requested version is not current.');
    }
    if (typeof update.method === 'string') {
      return refusal(409, 'update_unsupported_install', 'Another operation is active.');
    }
    update.method = body.when;
    update.target_version = body.version;
    update.status = body.when === 'idle' ? 'scheduled' : 'verified';
    if (body.stop_active_work === true) update.stop_active_work = true;
  } else if (method === 'DELETE') {
    if (update.status === 'draining' || update.status === 'restarting') {
      return refusal(409, 'update_in_progress', 'Draining has begun; the install continues.');
    }
    delete update.method;
    delete update.target_version;
    delete update.stop_active_work;
    update.status = 'available';
    update.scheduled_for = null;
  }
  return { status: method === 'POST' ? 202 : 200, body: { api_version: 'v1', update } };
}

/** Wraps the gateway so a journey-installed fixture answers update requests. */
export function withServerUpdateFixture(transport: ServerTransport): ServerTransport {
  return {
    apiRequest: (path, init) => {
      const fixture = (globalThis as FixtureGlobal).__agenticoServerUpdateFixture;
      if (fixture !== undefined && path.startsWith('/api/v1/update')) {
        return Promise.resolve(answerServerUpdateFixture(fixture, path, init));
      }
      return transport.apiRequest(path, init);
    },
  };
}
