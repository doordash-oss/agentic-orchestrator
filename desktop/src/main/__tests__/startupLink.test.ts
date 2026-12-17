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

import { describe, expect, it, vi } from 'vitest';
import { buildCanonicalError } from '../../shared/errors';
import type { ConnectionState } from '../../shared/ipc';
import type { AddServerLinkOutcome } from '../externalRoutes';
import { StartupLinkCoordinator } from '../startupLink';

const LINK = 'agentico://secret-token@10.0.0.9:8080?name=far';

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup() {
  let state: ConnectionState = {
    status: 'idle',
    stage: 'resolve-runtime',
    detail: 'Waiting.',
    ownership: 'none',
  };
  const linkAttempts: Array<{ resolve(outcome: AddServerLinkOutcome): void }> = [];
  const gateway = {
    start: vi.fn(async () => true),
    retry: vi.fn(async () => state),
    getState: () => state,
    failStartup: vi.fn((error, detail: string): ConnectionState => {
      state = {
        status: 'error',
        stage: 'connect',
        detail,
        ownership: 'none',
        error,
        startupLink: true,
      };
      return state;
    }),
    startLocal: vi.fn(async (): Promise<ConnectionState> => {
      state = {
        status: 'error',
        stage: 'connect',
        detail: 'The bundled runtime could not be started.',
        ownership: 'none',
        error: buildCanonicalError('E_LAUNCH_FAILED'),
      };
      return state;
    }),
    switchServer: vi.fn(async () => state),
    chooseServer: vi.fn(async () => state),
  };
  const connectFromLink = vi.fn((_link: string) => {
    const pending = deferred<AddServerLinkOutcome>();
    linkAttempts.push(pending);
    return pending.promise;
  });
  const coordinator = new StartupLinkCoordinator({ gateway, connectFromLink });
  coordinator.setColdStartLink(LINK);
  return { coordinator, gateway, connectFromLink, linkAttempts, state: () => state };
}

const unreachable: AddServerLinkOutcome = {
  added: false,
  error: buildCanonicalError('E_REMOTE_UNREACHABLE'),
};

describe('StartupLinkCoordinator', () => {
  it('starts with the link and never the standard cycle', async () => {
    const env = setup();
    env.coordinator.start();
    expect(env.connectFromLink).toHaveBeenCalledWith(LINK);
    env.linkAttempts[0]!.resolve(unreachable);
    await vi.waitFor(() => expect(env.state().status).toBe('error'));
    expect(env.gateway.start).not.toHaveBeenCalled();
    expect(env.state()).toMatchObject({ startupLink: true });
  });

  it('joins repeated Retry activations into one link attempt', async () => {
    const env = setup();
    const first = env.coordinator.retry();
    const second = env.coordinator.retry();
    expect(env.connectFromLink).toHaveBeenCalledTimes(1);
    env.linkAttempts[0]!.resolve(unreachable);
    await expect(first).resolves.toBe(await second);
    expect(env.gateway.failStartup).toHaveBeenCalledTimes(1);
  });

  it('retires the link at once on Start bundled runtime, even when the start fails', async () => {
    const env = setup();
    const pendingRetry = env.coordinator.retry();
    await env.coordinator.startLocal();
    expect(env.coordinator.pending).toBe(false);
    // The earlier link attempt fails late: it must not revive the link or
    // overwrite the replacement's failure.
    env.linkAttempts[0]!.resolve(unreachable);
    await pendingRetry;
    expect(env.gateway.failStartup).not.toHaveBeenCalled();
    expect(env.state()).toMatchObject({ error: { code: 'E_LAUNCH_FAILED' } });
    expect(env.state()).not.toHaveProperty('startupLink');

    // Retry now follows the replacement path, not the link.
    await env.coordinator.retry();
    expect(env.gateway.retry).toHaveBeenCalledTimes(1);
    expect(env.connectFromLink).toHaveBeenCalledTimes(1);
  });

  it('retires the link on an explicit switch or picker choice', async () => {
    const env = setup();
    await env.coordinator.switchServer({ serverKey: 'k1' });
    expect(env.coordinator.pending).toBe(false);
    expect(env.gateway.switchServer).toHaveBeenCalledWith({ serverKey: 'k1' });

    const other = setup();
    await other.coordinator.chooseServer({ serverKey: 'k2' });
    expect(other.coordinator.pending).toBe(false);
  });

  it('keeps the link when nothing replaced it, so Retry still re-attempts it', async () => {
    const env = setup();
    const first = env.coordinator.retry();
    env.linkAttempts[0]!.resolve(unreachable);
    await first;
    const second = env.coordinator.retry();
    expect(env.connectFromLink).toHaveBeenCalledTimes(2);
    env.linkAttempts[1]!.resolve({ added: true });
    await second;
    expect(env.coordinator.pending).toBe(false);
  });

  it('never puts the connection string in the failure it emits', async () => {
    const env = setup();
    const run = env.coordinator.retry();
    env.linkAttempts[0]!.resolve(unreachable);
    await run;
    expect(JSON.stringify(env.state())).not.toContain('secret-token');
  });
});
