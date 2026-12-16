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

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ConnectionState,
  RuntimeFolderStatus,
  RuntimeRestartCheck,
  RuntimeRestartResult,
} from '../../../../shared/ipc';
import { installAgenticoMock, readySnapshot, type AgenticoMock } from '../../test/agenticoMock';
import { resetAdvancedOffersForTests } from './AdvancedPane';
import { SettingsPaneHost } from './SettingsPaneHost';

const OLD = '/home/me/rt-old';
const NEW = '/home/me/rt-new';
const BUNDLED_KEY = 'b'.repeat(32);

const READY_BUNDLED: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'app-owned',
  kind: 'local',
  serverKey: BUNDLED_KEY,
  connectedRuntimeDir: OLD,
};

function folderStatus(overrides: Partial<RuntimeFolderStatus> = {}): RuntimeFolderStatus {
  return {
    configured: { selection: NEW, runtimeDir: NEW },
    bundled: { serverKey: BUNDLED_KEY, runningRuntimeDir: OLD, appOwned: true },
    connected: {
      serverKey: BUNDLED_KEY,
      kind: 'local',
      runtimeDir: OLD,
      ownership: 'app-owned',
      isBundled: true,
    },
    pendingRuntimeDir: NEW,
    restarting: false,
    ...overrides,
  };
}

const IDLE: RuntimeRestartCheck = { eligible: true, runtimeDir: NEW };

function install(options: {
  status?: RuntimeFolderStatus;
  check?: RuntimeRestartCheck;
  connection?: ConnectionState;
}): AgenticoMock {
  const mock = installAgenticoMock({
    readiness: readySnapshot(),
    connection: options.connection ?? READY_BUNDLED,
  });
  mock.api.getRuntimeFolderStatus.mockResolvedValue(options.status ?? folderStatus());
  mock.api.checkRuntimeRestart.mockResolvedValue(options.check ?? IDLE);
  return mock;
}

async function advancedPane() {
  return screen.findByRole('region', { name: 'Advanced' });
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  resetAdvancedOffersForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Settings advanced pane: folders', () => {
  it('distinguishes the connected server, the bundled runtime and its configured folder', async () => {
    install({
      status: folderStatus({
        pendingRuntimeDir: null,
        bundled: { serverKey: BUNDLED_KEY, runningRuntimeDir: NEW, appOwned: true },
        configured: { selection: null, runtimeDir: NEW },
      }),
    });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    await waitFor(() => expect(pane).toHaveTextContent(`Running from ${NEW}`));
    expect(pane).toHaveTextContent('Connected server');
    expect(pane).toHaveTextContent('Bundled runtime');
    expect(pane).toHaveTextContent(`Configured folder${NEW} (default)`);
    expect(pane).toHaveTextContent(/saved immediately/);
    expect(within(pane).queryByRole('group', { name: 'Pending runtime folder change' })).toBeNull();
  });

  it('a cancelled picker changes nothing', async () => {
    const user = userEvent.setup();
    const mock = install({});
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: null });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    await user.click(await within(pane).findByRole('button', { name: 'Change folder…' }));

    expect(mock.api.pickWorkspaceDirectory).toHaveBeenCalledTimes(1);
    expect(mock.api.setRuntimeFolder).not.toHaveBeenCalled();
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('says so when the picked folder is canonically the configured one', async () => {
    const user = userEvent.setup();
    const mock = install({});
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: `${NEW}/` });
    mock.api.setRuntimeFolder.mockResolvedValue({ changed: false, status: folderStatus() });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    await user.click(await within(pane).findByRole('button', { name: 'Change folder…' }));

    expect(mock.api.setRuntimeFolder).toHaveBeenCalledWith({ path: `${NEW}/` });
    expect(await within(pane).findByText(/already the configured folder/)).toBeVisible();
  });

  it('never shows a pending change that main does not report (a server switch alone)', async () => {
    install({
      connection: {
        ...READY_BUNDLED,
        kind: 'remote',
        serverKey: 'r'.repeat(32),
        connectedRuntimeDir: null,
        ownership: 'external',
      },
      status: folderStatus({
        pendingRuntimeDir: null,
        connected: {
          serverKey: 'r'.repeat(32),
          kind: 'remote',
          runtimeDir: null,
          ownership: 'external',
          isBundled: false,
        },
      }),
    });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    await waitFor(() => expect(pane).toHaveTextContent(/remote; it keeps its own folder/));
    expect(within(pane).queryByRole('group', { name: 'Pending runtime folder change' })).toBeNull();
  });
});

describe('Settings advanced pane: pending restart', () => {
  it('offers Restart now / Later once per pending folder, inline and not as a dialog', async () => {
    const user = userEvent.setup();
    install({});
    const view = render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await within(banner).findByRole('button', { name: 'Later' });
    expect(banner).toHaveTextContent('The runtime is idle and ready to restart.');
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(within(banner).getByRole('button', { name: 'Later' }));
    // Later keeps the reminder and a deliberate restart.
    expect(within(banner).getByRole('button', { name: 'Restart now' })).toBeVisible();
    expect(within(banner).queryByRole('button', { name: 'Later' })).toBeNull();

    // Coming back to the pane does not offer the same folder again.
    view.rerender(<SettingsPaneHost pane="appearance" />);
    view.rerender(<SettingsPaneHost pane="advanced" />);
    const back = await advancedPane();
    const again = await within(back).findByRole('group', { name: 'Pending runtime folder change' });
    await waitFor(() => expect(again).toHaveTextContent('ready to restart'));
    expect(within(again).queryByRole('button', { name: 'Later' })).toBeNull();
  });

  it('does not offer while the window is not focused', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    install({});
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await waitFor(() => expect(banner).toHaveTextContent('ready to restart'));
    expect(within(banner).queryByRole('button', { name: 'Later' })).toBeNull();
  });

  it('shows the reason and Check again when the Supervisor waits for input', async () => {
    const user = userEvent.setup();
    const mock = install({
      check: { eligible: false, reason: 'waiting', activeSessions: 0, supervisor: 'waiting' },
    });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await waitFor(() => expect(banner).toHaveTextContent(/Supervisor is waiting for your answer/));
    mock.api.checkRuntimeRestart.mockResolvedValue(IDLE);
    await user.click(within(banner).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(banner).toHaveTextContent('ready to restart'));
  });

  it('a stale idle prompt cannot authorize: main blocks at activation and nothing restarts', async () => {
    const user = userEvent.setup();
    const mock = install({});
    const blocked: RuntimeRestartResult = {
      status: 'blocked',
      check: { eligible: false, reason: 'busy', activeSessions: 2 },
    };
    mock.api.applyRuntimeRestart.mockResolvedValue(blocked);
    mock.api.checkRuntimeRestart.mockResolvedValueOnce(IDLE).mockResolvedValue(blocked.check);
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    // The idle offer is showing; the work changes before the person answers.
    await within(banner).findByRole('button', { name: 'Later' });
    await user.click(within(banner).getByRole('button', { name: 'Restart now' }));

    expect(mock.api.applyRuntimeRestart).toHaveBeenCalledWith({ runtimeDir: NEW });
    expect(mock.api.restartConnection).not.toHaveBeenCalled();
    await waitFor(() => expect(banner).toHaveTextContent(/2 sessions are running/));
    expect(within(banner).getByRole('button', { name: 'Check again' })).toBeVisible();
  });

  it('one activation starts one restart and confirms the connected folder', async () => {
    const user = userEvent.setup();
    const mock = install({});
    let release: ((result: RuntimeRestartResult) => void) | undefined;
    mock.api.applyRuntimeRestart.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await within(banner).findByRole('button', { name: 'Later' });
    await user.click(within(banner).getByRole('button', { name: 'Restart now' }));
    expect(await within(banner).findByRole('button', { name: 'Restarting…' })).toBeDisabled();
    await user.click(within(banner).getByRole('button', { name: 'Restarting…' }));
    expect(mock.api.applyRuntimeRestart).toHaveBeenCalledTimes(1);

    mock.api.getRuntimeFolderStatus.mockResolvedValue(
      folderStatus({
        pendingRuntimeDir: null,
        bundled: { serverKey: BUNDLED_KEY, runningRuntimeDir: NEW, appOwned: true },
      }),
    );
    await act(async () => release!({ status: 'applied', runtimeDir: NEW }));
    await waitFor(() =>
      expect(pane).toHaveTextContent(`Restarted. The bundled runtime now runs from ${NEW}.`),
    );
    await waitFor(() =>
      expect(
        within(pane).queryByRole('group', { name: 'Pending runtime folder change' }),
      ).toBeNull(),
    );
  });

  it('keeps the change pending after a restart lands elsewhere', async () => {
    const user = userEvent.setup();
    const mock = install({});
    mock.api.applyRuntimeRestart.mockResolvedValue({
      status: 'different-destination',
      connectedRuntimeDir: '/srv/other',
    });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await within(banner).findByRole('button', { name: 'Later' });
    await user.click(within(banner).getByRole('button', { name: 'Restart now' }));

    await waitFor(() =>
      expect(pane).toHaveTextContent(
        /connected to \/srv\/other. The folder change is still pending/,
      ),
    );
    expect(
      within(pane).getByRole('group', { name: 'Pending runtime folder change' }),
    ).toBeVisible();
  });

  it('when connected elsewhere offers the switch back before checking idle', async () => {
    const user = userEvent.setup();
    const mock = install({
      connection: {
        ...READY_BUNDLED,
        serverKey: 'r'.repeat(32),
        kind: 'remote',
        connectedRuntimeDir: null,
        ownership: 'external',
        serverName: 'far-box',
      },
      status: folderStatus({
        connected: {
          serverKey: 'r'.repeat(32),
          kind: 'remote',
          runtimeDir: null,
          ownership: 'external',
          isBundled: false,
        },
      }),
    });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await waitFor(() => expect(banner).toHaveTextContent(/You’re connected to far-box/));
    expect(banner).toHaveTextContent(OLD);
    expect(mock.api.checkRuntimeRestart).not.toHaveBeenCalled();
    expect(within(banner).queryByRole('button', { name: 'Restart now' })).toBeNull();

    await user.click(within(banner).getByRole('button', { name: 'Switch to This machine' }));
    expect(mock.api.startLocalRuntime).toHaveBeenCalledTimes(1);
    expect(mock.api.applyRuntimeRestart).not.toHaveBeenCalled();
  });

  it('drops an idle answer that arrives after the connection changed', async () => {
    const mock = install({});
    let answer: ((check: RuntimeRestartCheck) => void) | undefined;
    mock.api.checkRuntimeRestart.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    mock.api.checkRuntimeRestart.mockResolvedValue({
      eligible: false,
      reason: 'busy',
      activeSessions: 1,
    });
    render(<SettingsPaneHost pane="advanced" />);

    const pane = await advancedPane();
    await waitFor(() => expect(answer).toBeDefined());
    // The connection drops and returns before the first answer lands.
    act(() =>
      mock.emitConnection({
        status: 'connecting',
        stage: 'authenticate',
        detail: 'Reconnecting.',
        ownership: 'app-owned',
        target: { serverKey: BUNDLED_KEY, kind: 'local', name: null, runtimeDir: OLD },
      } as ConnectionState),
    );
    act(() => mock.emitConnection(READY_BUNDLED));
    await act(async () => answer!(IDLE));

    const banner = await within(pane).findByRole('group', {
      name: 'Pending runtime folder change',
    });
    await waitFor(() => expect(banner).toHaveTextContent(/1 session is running/));
    expect(within(banner).queryByRole('button', { name: 'Later' })).toBeNull();
  });

  it('checks on server invalidations instead of polling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mock = install({});
    render(<SettingsPaneHost pane="advanced" />);
    const pane = await advancedPane();
    await waitFor(() => expect(pane).toHaveTextContent('ready to restart'));
    const settled = mock.api.getRuntimeFolderStatus.mock.calls.length;

    // Time alone triggers nothing.
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(mock.api.getRuntimeFolderStatus).toHaveBeenCalledTimes(settled);

    // A burst of invalidations settles into one check.
    act(() => {
      mock.emitAppEvent({ type: 'invalidated', kind: 'session.updated' });
      mock.emitAppEvent({ type: 'invalidated', kind: 'session.updated' });
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    await waitFor(() => expect(mock.api.getRuntimeFolderStatus).toHaveBeenCalledTimes(settled + 1));
    expect(mock.api.listSessions).not.toHaveBeenCalled();
  });
});
