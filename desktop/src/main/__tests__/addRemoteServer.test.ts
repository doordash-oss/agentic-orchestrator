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
import { applyServersPatch, type ServersPrefs } from '../../shared/ipc';
import { serverKeyForBaseUrl } from '../connectionString';
import {
  addRemoteServer,
  renewRemoteServer,
  type AddRemoteServerDeps,
} from '../gateway/addRemoteServer';
import { REMOTE_HEALTH_PROBE_MS } from '../gateway/attachProfiles';
import type { HttpResult } from '../gateway/runtimeGateway';
import { DESKTOP_SCHEMA_VERSION } from '../gateway/compatibility';

const TOKEN = 'tok-secret-xyz';
const BASE_URL = 'http://10.1.2.3:8080';
const CONNECTION_STRING = `agentico://${TOKEN}@10.1.2.3:8080`;
const SERVER_KEY = serverKeyForBaseUrl(BASE_URL);
const STATE_DIR = '/srv/remote/features';

const COMPATIBILITY = {
  api_version: 'v1',
  schema_version: DESKTOP_SCHEMA_VERSION,
  min_client_schema: DESKTOP_SCHEMA_VERSION,
  runtime_policy: 'network-bearer-v1',
  server_build: { version: 'v1.2.3' },
};

function healthyBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'ok',
    compatibility: COMPATIBILITY,
    runtime: { state_dir: STATE_DIR },
    ...extra,
  };
}

type Handler = (options: { token?: string }) => HttpResult | Promise<never>;

interface Harness {
  prefs: ServersPrefs;
  blobs: Map<string, string>;
  secrets: string[];
  logs: string[];
  answers: Map<string, Handler>;
  encryptionAvailable: boolean;
  deps: AddRemoteServerDeps;
  run(connectionString?: string): Promise<unknown>;
}

function makeHarness(): Harness {
  const harness = {} as Harness;
  harness.prefs = { known: [], lastUsed: null };
  harness.blobs = new Map();
  harness.secrets = [];
  harness.logs = [];
  harness.answers = new Map();
  harness.encryptionAvailable = true;

  const deps: AddRemoteServerDeps = {
    fetchJson: async (url, options) => {
      const handler = harness.answers.get(url);
      if (handler === undefined) {
        throw new Error('connection refused');
      }
      return handler(options);
    },
    scanRegistry: () => ({ candidates: [], pruned: 0, rejected: [] }),
    knownServers: () => harness.prefs,
    upsertRemoteEntry: (entry) => {
      harness.prefs = applyServersPatch(harness.prefs, { upsertKnown: entry });
    },
    remoteTokens: {
      save: (serverKey, token) => {
        harness.secrets.push(token);
        if (!harness.encryptionAvailable) {
          return { status: 'unavailable' };
        }
        harness.blobs.set(serverKey, token);
        return { status: 'saved' };
      },
    },
    registerSecret: (secret) => harness.secrets.push(secret),
    log: (line) => harness.logs.push(line),
    now: () => Date.parse('2026-08-10T12:00:00.000Z'),
    timeouts: { healthProbeMs: REMOTE_HEALTH_PROBE_MS },
  };
  harness.deps = deps;
  harness.run = (connectionString = CONNECTION_STRING) =>
    addRemoteServer({ connectionString }, deps);
  return harness;
}

/** Happy-path answers: healthy probe with an optional name, token-checked readiness. */
function scriptHappyPath(harness: Harness, options: { name?: string } = {}): void {
  harness.answers.set(`${BASE_URL}/api/v1/health`, () => ({
    status: 200,
    body: healthyBody(options.name === undefined ? {} : { name: options.name }),
  }));
  harness.answers.set(`${BASE_URL}/api/v1/readiness/runtime`, ({ token }) => ({
    status: token === TOKEN ? 200 : 401,
    body: {},
  }));
}

function registryCandidate(serverKey: string, stateDir: string) {
  return {
    serverKey,
    runtimeDir: '/rt/alpha',
    record: {
      schema_version: 1 as const,
      api_version: 'v1' as const,
      base_url: 'http://127.0.0.1:51001',
      auth_token: 'tok-registry',
      name: 'alpha',
      runtime: {
        runtime_dir: '/rt/alpha',
        state_dir: stateDir,
        config_path: '/rt/alpha/config.yaml',
      },
      pid: 4242,
      started_at: '2026-07-14T00:00:00Z',
    },
  };
}

describe('addRemoteServer', () => {
  it('happy path: probe name wins, entry + token blob persisted, added returned', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness, { name: 'buildbox' });

    const result = await harness.run();

    expect(result).toEqual({ status: 'added', serverKey: SERVER_KEY });
    expect(harness.prefs.known).toEqual([
      {
        serverKey: SERVER_KEY,
        kind: 'remote',
        name: 'buildbox',
        baseUrl: BASE_URL,
        lastSeenAt: '2026-08-10T12:00:00.000Z',
      },
    ]);
    expect(harness.blobs.get(SERVER_KEY)).toBe(TOKEN);
    expect(harness.prefs.lastUsed).toBeNull();
  });

  it('happy path: connection-string name wins over the probe name', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness, { name: 'buildbox' });

    await harness.run(`${CONNECTION_STRING}?name=pasted-name`);

    expect(harness.prefs.known[0]?.name).toBe('pasted-name');
  });

  it('happy path: host-derived fallback name when neither string nor probe carry one', async () => {
    const harness = makeHarness();
    harness.answers.set(`${BASE_URL}/api/v1/health`, () => ({
      status: 200,
      body: { status: 'ok', compatibility: COMPATIBILITY },
    }));
    harness.answers.set(`${BASE_URL}/api/v1/readiness/runtime`, () => ({ status: 200, body: {} }));

    await harness.run();

    expect(harness.prefs.known[0]?.name).toBe('10.1.2.3:8080');
  });

  it('wrong token (401): E_REMOTE_AUTH_REJECTED with remediation, nothing persisted', async () => {
    const harness = makeHarness();
    harness.answers.set(`${BASE_URL}/api/v1/health`, () => ({ status: 200, body: healthyBody() }));
    harness.answers.set(`${BASE_URL}/api/v1/readiness/runtime`, () => ({ status: 401, body: {} }));

    await expect(harness.run()).rejects.toMatchObject({
      canonical: {
        code: 'E_REMOTE_AUTH_REJECTED',
        class: 'needs_action',
        title: 'The token was rejected',
        remediation: { hint: expect.stringContaining('FULL connection string') },
      },
    });
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.size).toBe(0);
  });

  it('dead host: E_REMOTE_UNREACHABLE with remediation, nothing persisted', async () => {
    const harness = makeHarness();
    // No answers scripted: every fetch throws.

    await expect(harness.run()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CanonicalErrorException &&
        err.canonical.code === 'E_REMOTE_UNREACHABLE' &&
        err.canonical.class === 'needs_action' &&
        err.canonical.title === 'The server could not be reached' &&
        err.canonical.remediation?.hint !== undefined,
    );
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.size).toBe(0);
  });

  it('incompatible server (unknown runtime policy): E_REMOTE_INCOMPATIBLE, nothing persisted', async () => {
    const harness = makeHarness();
    harness.answers.set(`${BASE_URL}/api/v1/health`, () => ({
      status: 200,
      body: healthyBody({
        compatibility: { ...COMPATIBILITY, runtime_policy: 'mystery-v9' },
      }),
    }));
    harness.answers.set(`${BASE_URL}/api/v1/readiness/runtime`, () => ({ status: 200, body: {} }));

    await expect(harness.run()).rejects.toMatchObject({
      canonical: { code: 'E_REMOTE_INCOMPATIBLE', class: 'blocking' },
    });
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.size).toBe(0);
  });

  it('malformed string: parse error code surfaces as-is, nothing persisted', async () => {
    const harness = makeHarness();

    await expect(harness.run('https://no-scheme.example')).rejects.toMatchObject({
      canonical: { code: 'E_CONNECTION_STRING_SCHEME', class: 'needs_action' },
    });
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.size).toBe(0);
  });

  it('duplicate guard: registry candidate with matching state_dir → duplicate-local steering', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness);
    const localKey = 'a'.repeat(32);
    harness.deps.scanRegistry = () => ({
      candidates: [registryCandidate(localKey, STATE_DIR)],
      pruned: 0,
      rejected: [],
    });

    const result = await harness.run();

    expect(result).toEqual({ status: 'duplicate-local', serverKey: localKey });
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.size).toBe(0);
  });

  it('duplicate guard: persisted known-local entry with matching state dir → duplicate-local', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness);
    const localKey = 'b'.repeat(32);
    harness.prefs = {
      known: [
        {
          serverKey: localKey,
          kind: 'local',
          name: 'alpha',
          baseUrl: 'http://127.0.0.1:51001',
          runtimeDir: '/srv/remote',
          lastSeenAt: '2026-07-14T00:00:00Z',
        },
      ],
      lastUsed: null,
    };

    const result = await harness.run();

    expect(result).toEqual({ status: 'duplicate-local', serverKey: localKey });
    expect(harness.prefs.known).toHaveLength(1);
    expect(harness.blobs.size).toBe(0);
  });

  it('keychain unavailable: fails with a distinct code and persists nothing', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness);
    harness.encryptionAvailable = false;

    const error = await harness.run().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CanonicalErrorException);
    expect((error as CanonicalErrorException).canonical.code).toBe('E_REMOTE_KEYCHAIN_UNAVAILABLE');
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.size).toBe(0);
    // The token was still registered for log redaction on receipt, and no
    // log line or error text carries it.
    expect(harness.secrets).toContain(TOKEN);
    expect(harness.logs.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify((error as CanonicalErrorException).canonical)).not.toContain(TOKEN);
  });

  it('rejects a paste longer than 2,048 characters before any probe', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness);
    const probed: string[] = [];
    const fetchJson = harness.deps.fetchJson;
    harness.deps.fetchJson = (url, options) => {
      probed.push(url);
      return fetchJson(url, options);
    };

    const error = await harness
      .run(`agentico://${'t'.repeat(2100)}@10.1.2.3:8080`)
      .catch((e: unknown) => e);

    expect((error as CanonicalErrorException).canonical.code).toBe('E_CONNECTION_STRING_TOO_LONG');
    expect(probed).toEqual([]);
    expect(harness.blobs.size).toBe(0);
  });

  it('a re-add of a saved remote keeps its nickname', async () => {
    const harness = makeHarness();
    scriptHappyPath(harness);
    harness.prefs = applyServersPatch(harness.prefs, {
      upsertKnown: {
        serverKey: SERVER_KEY,
        kind: 'remote',
        name: 'old',
        nickname: 'rack',
        baseUrl: BASE_URL,
        lastSeenAt: '2026-08-01T00:00:00.000Z',
      },
    });

    await harness.run();

    expect(harness.prefs.known[0]).toMatchObject({ serverKey: SERVER_KEY, nickname: 'rack' });
  });
});

describe('renewRemoteServer', () => {
  const NEW_TOKEN = 'tok-renewed-synthetic-777';
  const SAVED = {
    serverKey: SERVER_KEY,
    kind: 'remote' as const,
    name: 'far-box',
    nickname: 'rack mount',
    baseUrl: BASE_URL,
    lastSeenAt: '2026-08-01T00:00:00.000Z',
  };

  function renewHarness(): Harness {
    const harness = makeHarness();
    harness.prefs = { known: [SAVED], lastUsed: null };
    harness.blobs.set(SERVER_KEY, 'tok-old');
    harness.answers.set(`${BASE_URL}/api/v1/health`, () => ({ status: 200, body: healthyBody() }));
    harness.answers.set(`${BASE_URL}/api/v1/readiness/runtime`, ({ token }) => ({
      status: token === NEW_TOKEN ? 200 : 401,
      body: {},
    }));
    return harness;
  }

  it('stores the verified credential, keeps the nickname and returns renewed', async () => {
    const harness = renewHarness();

    const result = await renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: `agentico://${NEW_TOKEN}@10.1.2.3:8080?name=x` },
      harness.deps,
    );

    expect(result).toEqual({ status: 'renewed', serverKey: SERVER_KEY });
    expect(harness.blobs.get(SERVER_KEY)).toBe(NEW_TOKEN);
    expect(harness.prefs.known).toEqual([{ ...SAVED, lastSeenAt: '2026-08-10T12:00:00.000Z' }]);
    expect(harness.logs.join('\n')).not.toContain(NEW_TOKEN);
  });

  it('keeps a nickname changed during verification', async () => {
    const harness = renewHarness();
    const renewal = renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: `agentico://${NEW_TOKEN}@10.1.2.3:8080` },
      harness.deps,
    );
    harness.prefs.known = [{ ...SAVED, nickname: 'new nickname' }];
    await expect(renewal).resolves.toMatchObject({ status: 'renewed' });
    expect(harness.prefs.known[0]?.nickname).toBe('new nickname');
    expect(harness.blobs.get(SERVER_KEY)).toBe(NEW_TOKEN);
  });

  it('does not restore a server removed during verification', async () => {
    const harness = renewHarness();
    const renewal = renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: `agentico://${NEW_TOKEN}@10.1.2.3:8080` },
      harness.deps,
    );
    harness.prefs.known = [];
    harness.blobs.delete(SERVER_KEY);
    await expect(renewal).rejects.toMatchObject({ canonical: { code: 'E_SERVER_UNKNOWN' } });
    expect(harness.prefs.known).toEqual([]);
    expect(harness.blobs.has(SERVER_KEY)).toBe(false);
  });

  it('rejects a different server identity before probing or storing anything', async () => {
    const harness = renewHarness();
    const probed: string[] = [];
    const fetchJson = harness.deps.fetchJson;
    harness.deps.fetchJson = (url, options) => {
      probed.push(url);
      return fetchJson(url, options);
    };

    const error = await renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: `agentico://${NEW_TOKEN}@10.9.9.9:8080` },
      harness.deps,
    ).catch((e: unknown) => e);

    expect((error as CanonicalErrorException).canonical.code).toBe('E_REMOTE_RENEW_MISMATCH');
    expect(probed).toEqual([]);
    expect(harness.blobs.get(SERVER_KEY)).toBe('tok-old');
    expect(harness.prefs.known).toEqual([SAVED]);
    expect(harness.secrets).not.toContain(NEW_TOKEN);
  });

  it('keeps the old credential when the new token is rejected', async () => {
    const harness = renewHarness();

    const error = await renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: 'agentico://tok-wrong@10.1.2.3:8080' },
      harness.deps,
    ).catch((e: unknown) => e);

    expect((error as CanonicalErrorException).canonical.code).toBe('E_REMOTE_AUTH_REJECTED');
    expect(harness.blobs.get(SERVER_KEY)).toBe('tok-old');
    expect(harness.prefs.known).toEqual([SAVED]);
  });

  it('saves nothing when the keychain is unavailable', async () => {
    const harness = renewHarness();
    harness.encryptionAvailable = false;

    const error = await renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: `agentico://${NEW_TOKEN}@10.1.2.3:8080` },
      harness.deps,
    ).catch((e: unknown) => e);

    expect((error as CanonicalErrorException).canonical.code).toBe('E_REMOTE_KEYCHAIN_UNAVAILABLE');
    expect(harness.blobs.get(SERVER_KEY)).toBe('tok-old');
    expect(harness.prefs.known).toEqual([SAVED]);
  });

  it('refuses a server that is not a saved remote', async () => {
    const harness = renewHarness();
    harness.prefs = { known: [], lastUsed: null };

    const error = await renewRemoteServer(
      { serverKey: SERVER_KEY, connectionString: `agentico://${NEW_TOKEN}@10.1.2.3:8080` },
      harness.deps,
    ).catch((e: unknown) => e);

    expect((error as CanonicalErrorException).canonical.code).toBe('E_SERVER_UNKNOWN');
  });
});
