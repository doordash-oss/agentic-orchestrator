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
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState } from '../../../../shared/ipc';
import { installAgenticoMock } from '../../test/agenticoMock';
import { FreshnessNote } from './FreshnessNote';
import {
  settingsFreshness,
  settingsWritesAllowed,
  useSettingsRead,
  type LastRead,
} from './settingsFreshness';
import {
  DESKTOP_TARGET,
  SettingsTargetProvider,
  nextSettingsTarget,
  type SettingsTarget,
} from './settingsTarget';

afterEach(cleanup);

const KEY_A = 'a'.repeat(32);
const KEY_B = 'b'.repeat(32);

function ready(serverKey = KEY_A): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Connected.',
    ownership: 'external',
    kind: 'remote',
    serverKey,
    serverName: serverKey === KEY_A ? 'alpha' : 'beta',
  };
}

const LOST = {
  status: 'crashed',
  stage: 'connect',
  detail: 'Stopped.',
  ownership: 'none',
  error: { code: 'E_CRASHED', message: 'Stopped.' },
} as unknown as ConnectionState;

const CONNECTING: ConnectionState = {
  status: 'connecting',
  stage: 'authenticate',
  detail: 'Authenticating…',
  ownership: 'external',
};

const alpha = nextSettingsTarget(null, ready());
const alphaLost = nextSettingsTarget(alpha, LOST);
const alphaConnecting = nextSettingsTarget(alpha, CONNECTING);
const beta = nextSettingsTarget(alpha, ready(KEY_B));

function read<T>(value: T, owner: SettingsTarget = alpha): LastRead<T> {
  return { value, owner, readAt: Date.UTC(2026, 11, 16, 10, 42) };
}

describe('settingsFreshness', () => {
  it('distinguishes loading, verified empty, ready and refreshing', () => {
    const base = { target: alpha, error: null, isEmpty: (v: string[]) => v.length === 0 };
    expect(settingsFreshness({ ...base, lastRead: null, pending: true }).freshness).toBe('loading');
    expect(settingsFreshness({ ...base, lastRead: read([]), pending: false }).freshness).toBe(
      'empty',
    );
    expect(settingsFreshness({ ...base, lastRead: read(['x']), pending: false }).freshness).toBe(
      'ready',
    );
    expect(settingsFreshness({ ...base, lastRead: read(['x']), pending: true }).freshness).toBe(
      'refreshing',
    );
  });

  it('keeps last-known data as stale when the owner disconnects or a read fails', () => {
    const lost = settingsFreshness({
      target: alphaLost,
      lastRead: read(['x']),
      pending: false,
      error: null,
    });
    expect(lost).toMatchObject({ freshness: 'stale', staleReason: 'disconnected' });
    expect(lost.lastRead?.value).toEqual(['x']);
    expect(
      settingsFreshness({ target: alphaConnecting, lastRead: read(1), pending: false, error: null })
        .staleReason,
    ).toBe('connecting');
    expect(
      settingsFreshness({ target: alpha, lastRead: read(1), pending: false, error: new Error() }),
    ).toMatchObject({ freshness: 'stale', staleReason: 'read-failed' });
  });

  it('reports failed when there is nothing to show', () => {
    expect(
      settingsFreshness({ target: alpha, lastRead: null, pending: false, error: new Error() })
        .freshness,
    ).toBe('failed');
    expect(
      settingsFreshness({ target: alphaLost, lastRead: null, pending: false, error: null })
        .freshness,
    ).toBe('failed');
    expect(
      settingsFreshness({ target: alphaConnecting, lastRead: null, pending: false, error: null })
        .freshness,
    ).toBe('loading');
  });

  it("never shows another server's data under the current one", () => {
    const view = settingsFreshness({
      target: beta,
      lastRead: read(['alpha rows']),
      pending: false,
      error: null,
    });
    expect(view.lastRead).toBeNull();
    expect(view.freshness).toBe('failed');
  });

  it('pauses server writes until fresh matching data returns; desktop never pauses', () => {
    expect(settingsWritesAllowed('ready', alpha)).toBe(true);
    expect(settingsWritesAllowed('empty', alpha)).toBe(true);
    expect(settingsWritesAllowed('refreshing', alpha)).toBe(false);
    expect(settingsWritesAllowed('stale', alphaLost)).toBe(false);
    expect(settingsWritesAllowed('ready', alphaLost)).toBe(false);
    expect(settingsWritesAllowed('stale', DESKTOP_TARGET)).toBe(true);
  });
});

describe('FreshnessNote', () => {
  it('labels last-known data with its owner, time and recovery action', async () => {
    const onRecover = vi.fn();
    render(
      <FreshnessNote
        freshness="stale"
        staleReason="disconnected"
        owner="alpha (aaaaaa)"
        readAt={Date.UTC(2026, 11, 16, 10, 42)}
        onRecover={onRecover}
      />,
    );
    const note = screen.getByRole('status');
    expect(note).toHaveTextContent(/^Last read from alpha \(aaaaaa\) at .+ — reconnect to edit\./);
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onRecover).toHaveBeenCalledTimes(1);
  });

  it('offers Retry for a failed read and stays silent when fresh', () => {
    const { rerender } = render(
      <FreshnessNote freshness="failed" owner="alpha" subject="roots" onRecover={() => {}} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Couldn’t read roots from alpha.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    rerender(<FreshnessNote freshness="ready" owner="alpha" />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('useSettingsRead', () => {
  it('reads on ready, keeps data stale on loss, and reads again on return', async () => {
    const mock = installAgenticoMock({ connection: ready() });
    const load = vi.fn((_signal: AbortSignal) => Promise.resolve(['row']));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SettingsTargetProvider>{children}</SettingsTargetProvider>
    );
    const { result } = renderHook(() => useSettingsRead('rows', load), { wrapper });

    await vi.waitFor(() => expect(result.current.freshness).toBe('ready'));
    expect(load).toHaveBeenCalledTimes(1);

    act(() => mock.emitConnection(LOST));
    expect(result.current.freshness).toBe('stale');
    expect(result.current.staleReason).toBe('disconnected');
    expect(result.current.lastRead?.value).toEqual(['row']);

    act(() => mock.emitConnection(ready()));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(result.current.freshness).toBe('ready'));
  });

  it("drops the previous server's rows on a switch", async () => {
    const mock = installAgenticoMock({ connection: ready() });
    let resolveBeta: ((rows: string[]) => void) | undefined;
    const load = vi.fn((_signal: AbortSignal) =>
      load.mock.calls.length === 1
        ? Promise.resolve(['alpha row'])
        : new Promise<string[]>((resolve) => {
            resolveBeta = resolve;
          }),
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SettingsTargetProvider>{children}</SettingsTargetProvider>
    );
    const { result } = renderHook(() => useSettingsRead('rows', load), { wrapper });
    await vi.waitFor(() => expect(result.current.freshness).toBe('ready'));

    act(() => mock.emitConnection(ready(KEY_B)));
    expect(result.current.lastRead).toBeNull();
    expect(result.current.freshness).toBe('loading');
    await act(async () => {
      resolveBeta!(['beta row']);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(result.current.lastRead?.value).toEqual(['beta row']));
  });
});
