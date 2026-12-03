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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fetchJson, MAX_PROBE_RESPONSE_BYTES, selectRuntime } from '../gateway/wiring';
import { probeAuthExemptHealth } from '../gateway/attachProfiles';
import { MAX_PAYLOAD_BYTES } from '../../shared/sanitize';

/** Installs a fetch that never answers until the caller's signal aborts. */
function withStalledFetch(run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const abort = new Error('This operation was aborted');
        abort.name = 'AbortError';
        reject(abort);
      });
    })) as unknown as typeof fetch;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

describe('fetchJson', () => {
  it('encodes JSON and octets through the same bounded request', async () => {
    const original = globalThis.fetch;
    const calls: RequestInit[] = [];
    globalThis.fetch = ((_url: string, init: RequestInit) => {
      calls.push(init);
      return Promise.resolve({ status: 200, text: () => Promise.resolve('{}') });
    }) as unknown as typeof fetch;
    try {
      await fetchJson('http://127.0.0.1:9/api/v1/features', {
        method: 'POST',
        token: 'secret',
        timeoutMs: 1000,
        body: { name: 'x' },
      });
      await fetchJson('http://127.0.0.1:9/api/v1/uploads', {
        method: 'POST',
        token: 'secret',
        timeoutMs: 1000,
        body: new Uint8Array([1, 2]),
      });
      expect(calls.map((call) => [call.headers, call.body])).toEqual([
        [
          {
            Accept: 'application/json',
            Authorization: 'Bearer secret',
            'Content-Type': 'application/json',
            'X-Agentico-Client': 'local',
          },
          '{"name":"x"}',
        ],
        [
          {
            Accept: 'application/json',
            Authorization: 'Bearer secret',
            'Content-Type': 'application/octet-stream',
            'X-Agentico-Client': 'local',
          },
          new Uint8Array([1, 2]),
        ],
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
  it('aborts an outstanding fetch when its connection is abandoned', async () => {
    await withStalledFetch(async () => {
      const controller = new AbortController();
      const request = fetchJson('http://127.0.0.1:9/api/v1/readiness', {
        timeoutMs: 30000,
        signal: controller.signal,
      });
      const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
      controller.abort();
      await rejected;
    });
  });

  it('raises the typed timeout error when a request outruns its bound', async () => {
    await withStalledFetch(async () => {
      await expect(
        fetchJson('http://127.0.0.1:9/api/v1/features/f/actions/publish', {
          timeoutMs: 1,
          method: 'POST',
          body: {},
        }),
      ).rejects.toMatchObject({ canonical: { code: 'E_REQUEST_TIMEOUT' } });
    });
  });

  it('gates responses on the boundary cap, not the tighter probe bound', async () => {
    const original = globalThis.fetch;
    const body = JSON.stringify({ pad: 'x'.repeat(MAX_PROBE_RESPONSE_BYTES) });
    globalThis.fetch = (() =>
      Promise.resolve({
        status: 200,
        text: () => Promise.resolve(body),
      })) as unknown as typeof fetch;
    try {
      // Larger than the probe bound but well inside MAX_PAYLOAD_BYTES.
      await expect(
        fetchJson('http://127.0.0.1:9/api/v1/features', { timeoutMs: 1000 }),
      ).resolves.toMatchObject({ status: 200 });
      // A caller that opts into the probe bound still gets the tighter gate.
      await expect(
        fetchJson('http://127.0.0.1:9/api/v1/health', {
          timeoutMs: 1000,
          maxResponseBytes: MAX_PROBE_RESPONSE_BYTES,
        }),
      ).rejects.toMatchObject({ canonical: { code: 'E_PAYLOAD_TOO_LARGE' } });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('rejects responses past the boundary cap', async () => {
    const original = globalThis.fetch;
    const body = JSON.stringify({ pad: 'x'.repeat(MAX_PAYLOAD_BYTES) });
    globalThis.fetch = (() =>
      Promise.resolve({
        status: 200,
        text: () => Promise.resolve(body),
      })) as unknown as typeof fetch;
    try {
      await expect(
        fetchJson('http://127.0.0.1:9/api/v1/features', { timeoutMs: 1000 }),
      ).rejects.toMatchObject({ canonical: { code: 'E_PAYLOAD_TOO_LARGE' } });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('leaves other transport failures unmapped', async () => {
    const original = globalThis.fetch;
    const failure = new Error('connect ECONNREFUSED');
    globalThis.fetch = (() => Promise.reject(failure)) as unknown as typeof fetch;
    try {
      await expect(fetchJson('http://127.0.0.1:9/api/v1/health', { timeoutMs: 1000 })).rejects.toBe(
        failure,
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('probeAuthExemptHealth', () => {
  it('uses the probe response bound and preserves four outcomes', async () => {
    const calls: Array<{ url: string; timeoutMs: number; maxResponseBytes: number }> = [];
    const fetchProbe = async (
      url: string,
      options: { timeoutMs: number; maxResponseBytes: number },
    ): Promise<{ status: number; body: unknown }> => {
      calls.push({ url, ...options });
      return { status: 200, body: { status: 'ok', name: 'runtime' } };
    };
    await expect(
      probeAuthExemptHealth(fetchProbe, 'http://localhost:9/', 123),
    ).resolves.toMatchObject({
      kind: 'healthy',
      probe: { name: 'runtime' },
    });
    expect(calls).toEqual([
      {
        url: 'http://localhost:9/api/v1/health',
        timeoutMs: 123,
        maxResponseBytes: MAX_PROBE_RESPONSE_BYTES,
      },
    ]);
    await expect(
      probeAuthExemptHealth(async () => ({ status: 503, body: {} }), 'http://localhost:9', 123),
    ).resolves.toEqual({ kind: 'bad-status' });
    await expect(
      probeAuthExemptHealth(
        async () => ({ status: 200, body: { status: 'down' } }),
        'http://localhost:9',
        123,
      ),
    ).resolves.toEqual({ kind: 'bad-payload' });
    await expect(
      probeAuthExemptHealth(
        async () => {
          throw new Error('offline');
        },
        'http://localhost:9',
        123,
      ),
    ).resolves.toEqual({ kind: 'unreachable' });
  });
});

describe('selectRuntime', () => {
  it('uses the current runtime parent when only the legacy parent exists', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentico-runtime-'));
    fs.mkdirSync(path.join(homeDir, '.agentic-workflow'));

    try {
      expect(selectRuntime(null, homeDir)).toStrictEqual({
        runtimeDir: path.join(homeDir, '.agentic-orchestrator'),
        stateDir: path.join(homeDir, '.agentic-orchestrator', 'features'),
        configPath: path.join(homeDir, '.agentic-orchestrator', 'config.yaml'),
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('preserves an explicit legacy-named runtime selection', () => {
    const homeDir = path.join(path.sep, 'home', 'agentico-user');

    expect(selectRuntime('~/.agentic-workflow', homeDir)).toStrictEqual({
      runtimeDir: path.join(homeDir, '.agentic-workflow'),
      stateDir: path.join(homeDir, '.agentic-workflow', 'features'),
      configPath: path.join(homeDir, '.agentic-workflow', 'config.yaml'),
    });
  });
});
