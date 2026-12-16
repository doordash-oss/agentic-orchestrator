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

import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '../../../../shared/ipc';
import { installAgenticoMock } from '../../test/agenticoMock';
import {
  DESKTOP_TARGET,
  SettingsTargetProvider,
  TargetBinder,
  abbreviateHome,
  nextSettingsTarget,
  settingsScopeLabel,
  useSettingsTarget,
  useTargetBoundRequest,
  type SettingsTarget,
} from './settingsTarget';

afterEach(cleanup);

const LOCAL_KEY = 'a1b2c3d4e5f6'.padEnd(32, '0');
const REMOTE_KEY = 'ff00ee11dd22'.padEnd(32, '9');
const OTHER_REMOTE_KEY = 'ff00ab12cd34'.padEnd(32, '9');

function ready(overrides: Partial<Extract<ConnectionState, { status: 'ready' }>> = {}) {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Connected.',
    ownership: 'external',
    kind: 'local',
    serverKey: LOCAL_KEY,
    serverName: 'laptop',
    connectedRuntimeDir: '/home/sam/.agentico',
    ...overrides,
  } as ConnectionState;
}

const CRASHED: ConnectionState = {
  status: 'crashed',
  stage: 'connect',
  detail: 'The server stopped.',
  ownership: 'none',
  error: { code: 'E_CRASHED', message: 'The server stopped.' },
} as unknown as ConnectionState;

const CONNECTING: ConnectionState = {
  status: 'connecting',
  stage: 'authenticate',
  detail: 'Authenticating…',
  ownership: 'external',
};

describe('nextSettingsTarget', () => {
  it('names a ready local server by path and a ready remote by name and short ID', () => {
    const local = nextSettingsTarget(null, ready());
    expect(local).toMatchObject({
      scope: 'server',
      serverKey: LOCAL_KEY,
      kind: 'local',
      displayName: 'laptop',
      localPath: '/home/sam/.agentico',
      status: 'ready',
      generation: 1,
    });
    expect(settingsScopeLabel(local)).toBe('Local · ~/.agentico');

    const remote = nextSettingsTarget(
      local,
      ready({ kind: 'remote', serverKey: REMOTE_KEY, serverName: 'build-box' }),
    );
    expect(remote.localPath).toBeNull();
    expect(remote.shortId).toBe('ff00ee');
    expect(settingsScopeLabel(remote)).toBe('Remote · build-box · ff00ee');
  });

  it('tells two same-named remotes apart by short ID', () => {
    const a = nextSettingsTarget(
      null,
      ready({ kind: 'remote', serverKey: REMOTE_KEY, serverName: 'box' }),
    );
    const b = nextSettingsTarget(
      null,
      ready({ kind: 'remote', serverKey: OTHER_REMOTE_KEY, serverName: 'box' }),
    );
    expect(settingsScopeLabel(a)).not.toBe(settingsScopeLabel(b));
  });

  it('keeps a lost remote as a remote with its owner, and bumps the generation', () => {
    const remote = nextSettingsTarget(
      null,
      ready({ kind: 'remote', serverKey: REMOTE_KEY, serverName: 'build-box' }),
    );
    const lost = nextSettingsTarget(remote, CRASHED);
    expect(lost).toMatchObject({
      serverKey: REMOTE_KEY,
      kind: 'remote',
      displayName: 'build-box',
      status: 'lost',
      generation: remote.generation + 1,
    });
    const reconnecting = nextSettingsTarget(lost, CONNECTING);
    expect(reconnecting.status).toBe('connecting');
    expect(reconnecting.kind).toBe('remote');
  });

  it('gives a return to the same server a new generation', () => {
    const first = nextSettingsTarget(null, ready());
    const lost = nextSettingsTarget(first, CRASHED);
    const back = nextSettingsTarget(lost, ready());
    expect(back.serverKey).toBe(first.serverKey);
    expect(back.status).toBe('ready');
    expect(back.generation).toBeGreaterThan(first.generation);
  });

  it('returns the same object when nothing observable changed', () => {
    const first = nextSettingsTarget(null, ready());
    expect(nextSettingsTarget(first, ready({ detail: 'Still connected.' }))).toBe(first);
  });

  it('adopts a new in-flight target with its own identity', () => {
    const first = nextSettingsTarget(null, ready());
    const switching = nextSettingsTarget(first, {
      ...CONNECTING,
      target: { serverKey: REMOTE_KEY, kind: 'remote', name: 'far' },
    } as ConnectionState);
    expect(switching).toMatchObject({
      serverKey: REMOTE_KEY,
      kind: 'remote',
      displayName: 'far',
      status: 'connecting',
    });
  });

  it('labels the desktop scope plainly', () => {
    expect(settingsScopeLabel(DESKTOP_TARGET)).toBe('This desktop');
    expect(abbreviateHome('/Users/sam/runtimes/a')).toBe('~/runtimes/a');
    expect(abbreviateHome('/srv/agentico')).toBe('/srv/agentico');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('TargetBinder', () => {
  const local = nextSettingsTarget(null, ready());

  it('applies a result only while the target, generation and key are current', async () => {
    const binder = new TargetBinder(local);
    const read = deferred<string>();
    const result = binder.run('roots', () => read.promise);
    read.resolve('rows');
    await expect(result).resolves.toEqual({ status: 'current', value: 'rows' });
  });

  it('rejects an old result after switching away and back to the same server, and aborts it', async () => {
    const binder = new TargetBinder(local);
    const read = deferred<string>();
    let signal: AbortSignal | null = null;
    const pending = binder.run('roots', (s) => {
      signal = s;
      return read.promise;
    });

    const away = nextSettingsTarget(local, CRASHED);
    binder.setTarget(away);
    const back = nextSettingsTarget(away, ready());
    binder.setTarget(back);
    expect(back.serverKey).toBe(local.serverKey);
    expect(signal!.aborted).toBe(true);

    read.resolve('rows from before the drop');
    await expect(pending).resolves.toEqual({ status: 'superseded' });
    expect(binder.isCurrent(local)).toBe(false);
    expect(binder.isCurrent(back)).toBe(true);
  });

  it('lets a newer operation with the same key supersede and abort the older one', async () => {
    const binder = new TargetBinder(local);
    const first = deferred<number>();
    const second = deferred<number>();
    const signals: AbortSignal[] = [];
    const older = binder.run('save', (s) => {
      signals.push(s);
      return first.promise;
    });
    const newer = binder.run('save', (s) => {
      signals.push(s);
      return second.promise;
    });
    const other = binder.run('other', () => Promise.resolve('independent'));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    second.resolve(2);
    first.resolve(1);
    await expect(newer).resolves.toEqual({ status: 'current', value: 2 });
    await expect(older).resolves.toEqual({ status: 'superseded' });
    await expect(other).resolves.toEqual({ status: 'current', value: 'independent' });
  });

  it('reports a failure only while it still matters', async () => {
    const binder = new TargetBinder(local);
    const failing = deferred<never>();
    const pending = binder.run('roots', () => failing.promise);
    failing.reject(new Error('boom'));
    await expect(pending).resolves.toMatchObject({ status: 'failed' });

    const late = deferred<never>();
    const stale = binder.run('roots', () => late.promise);
    binder.setTarget(nextSettingsTarget(local, CRASHED));
    late.reject(new Error('late'));
    await expect(stale).resolves.toEqual({ status: 'superseded' });
  });

  it('dispatches nothing to a server that is not ready', async () => {
    const binder = new TargetBinder(nextSettingsTarget(local, CRASHED));
    const operation = vi.fn(() => Promise.resolve(1));
    await expect(binder.run('roots', operation)).resolves.toEqual({ status: 'unavailable' });
    expect(operation).not.toHaveBeenCalled();
    await expect(binder.run('roots', operation, { allowUnready: true })).resolves.toEqual({
      status: 'current',
      value: 1,
    });
  });

  it('never gates desktop work on the connection', async () => {
    const binder = new TargetBinder(DESKTOP_TARGET);
    await expect(binder.run('prefs', () => Promise.resolve('ok'))).resolves.toEqual({
      status: 'current',
      value: 'ok',
    });
  });

  it('aborts and drops everything on dispose', async () => {
    const binder = new TargetBinder(local);
    const read = deferred<string>();
    let signal: AbortSignal | null = null;
    const pending = binder.run('roots', (s) => {
      signal = s;
      return read.promise;
    });
    binder.dispose();
    expect(signal!.aborted).toBe(true);
    read.resolve('late');
    await expect(pending).resolves.toEqual({ status: 'superseded' });
  });
});

describe('SettingsTargetProvider and useTargetBoundRequest', () => {
  function Probe() {
    const target = useSettingsTarget();
    return (
      <p data-testid="probe">
        {settingsScopeLabel(target)}|{target.status}|{target.generation}
      </p>
    );
  }

  it('updates the scope and generation together on a switch', async () => {
    const mock = installAgenticoMock({ connection: ready() });
    render(
      <SettingsTargetProvider>
        <Probe />
      </SettingsTargetProvider>,
    );
    await screen.findByText(/Local · ~\/\.agentico\|ready/);
    const before = Number(screen.getByTestId('probe').textContent!.split('|')[2]);

    act(() =>
      mock.emitConnection(ready({ kind: 'remote', serverKey: REMOTE_KEY, serverName: 'far' })),
    );
    const [label, status, generation] = screen.getByTestId('probe').textContent!.split('|');
    expect(label).toBe('Remote · far · ff00ee');
    expect(status).toBe('ready');
    expect(Number(generation)).toBeGreaterThan(before);
  });

  it('rejects a read that resolves after the pane re-bound to a returning server', async () => {
    const mock = installAgenticoMock({ connection: ready() });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SettingsTargetProvider>{children}</SettingsTargetProvider>
    );
    const { result } = renderHook(() => useTargetBoundRequest(), { wrapper });
    await vi.waitFor(() => expect(result.current.target.status).toBe('ready'));

    const read = deferred<string>();
    let signal: AbortSignal | null = null;
    let outcome: Promise<unknown> = Promise.resolve();
    act(() => {
      outcome = result.current.run('roots', (s) => {
        signal = s;
        return read.promise;
      });
    });
    const started: SettingsTarget = result.current.target;

    act(() => mock.emitConnection(CRASHED));
    act(() => mock.emitConnection(ready()));
    expect(result.current.target.serverKey).toBe(started.serverKey);
    expect(result.current.isCurrent(started)).toBe(false);
    expect(signal!.aborted).toBe(true);

    read.resolve('stale rows');
    await expect(outcome).resolves.toEqual({ status: 'superseded' });
  });

  it('drops a pending result when the pane unmounts', async () => {
    installAgenticoMock({ connection: ready() });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SettingsTargetProvider>{children}</SettingsTargetProvider>
    );
    const { result, unmount } = renderHook(() => useTargetBoundRequest(), { wrapper });
    await vi.waitFor(() => expect(result.current.target.status).toBe('ready'));
    const read = deferred<string>();
    let outcome: Promise<unknown> = Promise.resolve();
    act(() => {
      outcome = result.current.run('roots', () => read.promise);
    });
    unmount();
    read.resolve('late');
    await expect(outcome).resolves.toEqual({ status: 'superseded' });
  });
});
