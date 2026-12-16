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

import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ConnectionStateSchema, type ConnectionState } from '../../../shared/ipc';
import { buildCanonicalError, CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../shared/errors';
import { ConnectionShell } from './ConnectionShell';
import { installAgenticoMock } from '../test/agenticoMock';

/** Builds a state through the schema, so tests can only emit valid variants. */
function state(overrides: Record<string, unknown>): ConnectionState {
  return ConnectionStateSchema.parse({
    status: 'discovering',
    stage: 'discover',
    detail: 'Looking for a running Agentico runtime.',
    ownership: 'none',
    // Ready states carry main-owned locality; default it so tests that do not
    // pin locality still emit a schema-valid ready state.
    ...(overrides.status === 'ready' ? { kind: 'local' } : {}),
    ...overrides,
  });
}

describe('ConnectionShell', () => {
  it('shows the app identity with a mono build version', async () => {
    installAgenticoMock();
    render(<ConnectionShell />);
    expect(screen.getByRole('heading', { name: /agentico/i })).toBeInTheDocument();
    expect(screen.getByText(/v\d+\.\d+\.\d+/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));
  });

  it('renders the initial state fetched over the preload API', async () => {
    installAgenticoMock({
      connection: state({ detail: 'Waiting.' }),
    });
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Waiting.'));
  });

  it('gives every status a text label', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));

    const failure = {
      error: { code: 'E_X', class: 'blocking', title: 'Failed', summary: 'failed' },
    };
    const cases = [
      { status: 'idle', stage: 'resolve-runtime', label: /idle/i },
      { status: 'resolving-runtime', stage: 'resolve-runtime', label: /resolving/i },
      { status: 'discovering', stage: 'discover', label: /discovering/i },
      { status: 'attaching', stage: 'connect', label: /attaching/i },
      { status: 'launching', stage: 'connect', label: /launching/i },
      {
        status: 'waiting-health',
        stage: 'wait-health',
        label: /waiting for health/i,
        extra: { ownership: 'app-owned' },
      },
      {
        status: 'connecting',
        stage: 'authenticate',
        label: /authenticating/i,
        extra: { ownership: 'app-owned' },
      },
      { status: 'ready', stage: 'ready', label: /ready/i, extra: { ownership: 'app-owned' } },
      {
        status: 'incompatible',
        label: /incompatible/i,
        stage: 'connect',
        extra: { ownership: 'external', ...failure },
      },
      {
        status: 'resources-missing',
        stage: 'connect',
        label: /resources missing/i,
        extra: failure,
      },
      { status: 'launch-failed', stage: 'connect', label: /launch failed/i, extra: failure },
      { status: 'crashed', stage: 'connect', label: /crashed/i, extra: failure },
      { status: 'error', stage: 'connect', label: /error/i, extra: failure },
    ] as const;
    for (const { status, stage, label, ...rest } of cases) {
      act(() => {
        mock.emitConnection(
          state({
            status,
            stage,
            detail: `now ${status}`,
            ...('extra' in rest ? rest.extra : {}),
          }),
        );
      });
      expect(screen.getByRole('status')).toHaveTextContent(label);
    }
  });

  it('labels external versus app-owned server ownership', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));

    act(() => {
      mock.emitConnection(state({ status: 'ready', stage: 'ready', ownership: 'external' }));
    });
    const view = screen.getByRole('region', { name: 'Agentico connection' });
    expect(view).toHaveTextContent('External runtime');
    expect(view).toHaveTextContent('Managed outside Agentico. Agentico never stops it.');

    act(() => {
      mock.emitConnection(state({ status: 'ready', stage: 'ready', ownership: 'app-owned' }));
    });
    expect(view).toHaveTextContent('App-managed runtime');
    expect(view).toHaveTextContent('Agentico started this server and stops it when you quit.');

    // Unknown ownership never implies control.
    act(() => {
      mock.emitConnection(state({ status: 'discovering', stage: 'discover' }));
    });
    expect(view).toHaveTextContent('Not known yet');
    expect(view).not.toHaveTextContent('App-managed runtime');
  });

  it('shows the server build identity beside the desktop build when known', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));
    act(() => {
      mock.emitConnection(
        state({
          status: 'ready',
          stage: 'ready',
          ownership: 'external',
          serverBuild: { version: 'v9.9.9-other' },
        }),
      );
    });
    expect(screen.getByText('v9.9.9-other')).toBeInTheDocument();
    expect(screen.getByText(/^v\d+\.\d+\.\d+$/)).toBeInTheDocument();
  });

  it('shows the reported server name beside the build chip', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));
    act(() => {
      mock.emitConnection(
        state({
          status: 'ready',
          stage: 'ready',
          ownership: 'external',
          serverBuild: { version: 'v9.9.9-other' },
          serverName: 'frothy-macchiato',
        }),
      );
    });
    expect(screen.getByText('frothy-macchiato')).toBeInTheDocument();
    expect(screen.getByText('v9.9.9-other')).toBeInTheDocument();
  });

  it('announces changes politely via a live region', async () => {
    installAgenticoMock();
    render(<ConnectionShell />);
    const region = await screen.findByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
  });

  it('explains all six stages on demand and keeps them open through updates', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));
    act(() => {
      mock.emitConnection(state({ status: 'discovering', stage: 'discover' }));
      mock.emitConnection(
        state({ status: 'attaching', stage: 'connect', detail: 'Checking the running runtime.' }),
      );
      mock.emitConnection(
        state({
          status: 'connecting',
          stage: 'authenticate',
          detail: 'auth',
          ownership: 'external',
        }),
      );
    });
    expect(screen.getByText('Step 5 of 6: Authenticate')).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Connection steps' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).toBeNull();

    await userEvent.click(toggle);
    const stages = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(stages.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^.Resolve runtimeDone/),
      expect.stringMatching(/^.DiscoverDone/),
      expect.stringMatching(/^.ConnectDone/),
      expect.stringMatching(/^.Wait for healthSkipped/),
      expect.stringMatching(/^.AuthenticateIn progress/),
      expect.stringMatching(/^.ReadyNot reached/),
    ]);

    // A later transition of the same attempt keeps the deliberate expansion.
    act(() => {
      mock.emitConnection(
        state({
          status: 'error',
          stage: 'authenticate',
          ownership: 'external',
          detail: 'Could not authenticate with the running runtime.',
          error: { code: 'E_ATTACH_AUTH', class: 'blocking', title: 'Auth failed', summary: 'x' },
        }),
      );
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByRole('list')).getAllByRole('listitem')[4]).toHaveTextContent(
      'Failed',
    );
  });

  it('presents incompatible servers with guidance and no way to stop them', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));

    act(() => {
      mock.emitConnection(
        state({
          status: 'incompatible',
          stage: 'connect',
          ownership: 'external',
          detail: 'A running Agentico runtime is not compatible with this app.',
          error: {
            code: 'E_INCOMPATIBLE_SERVER',
            class: 'blocking',
            title: 'The server is not compatible with this app',
            summary: 'The server declares schema series 9.',
            remediation: { hint: 'Update the Agentico desktop app and the agentico runtime.' },
          },
        }),
      );
    });
    expect(screen.getByText('E_INCOMPATIBLE_SERVER')).toBeInTheDocument();
    expect(screen.getByText(/update the agentico desktop app/i)).toBeInTheDocument();
    // Recovery can retry or choose another server, never stop the external server.
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Retry',
      'Choose another server',
      '▸ Connection steps',
    ]);
  });

  it('offers retry on a crash and routes it through the retry IPC op', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));

    act(() => {
      mock.emitConnection(
        state({
          status: 'crashed',
          stage: 'connect',
          detail: 'The app-managed runtime exited unexpectedly.',
          error: {
            code: 'E_SERVER_CRASHED',
            class: 'blocking',
            title: 'The app-managed runtime crashed',
            summary: 'The app-managed Agentico runtime exited unexpectedly.',
          },
        }),
      );
    });
    // One blocking alert carries the failure: code tag and catalog title;
    // the recovery actions sit beside it.
    const surface = screen.getByRole('alert');
    expect(within(surface).getByText('E_SERVER_CRASHED')).toBeInTheDocument();
    expect(within(surface).getByText('The app-managed runtime crashed')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mock.api.retryConnection).toHaveBeenCalledTimes(1);
  });

  it('shows bounded app-runtime diagnostics behind a disclosure', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));
    act(() => {
      mock.emitConnection(
        state({
          status: 'crashed',
          stage: 'connect',
          detail: 'The app-managed runtime exited unexpectedly.',
          error: {
            code: 'E_SERVER_CRASHED',
            class: 'blocking',
            title: 'The app-managed runtime crashed',
            summary: 'The app-managed Agentico runtime exited unexpectedly.',
            // The gateway folds the launch command context and bounded log
            // tail into the canonical error's diagnostics string.
            diagnostics:
              'bundled agentico server --config [path] --state-dir [path] --updates=off\n' +
              'startup failed at [path]\n' +
              'credential=[redacted]',
          },
        }),
      );
    });

    // The gateway folds the launch command context and bounded log tail into
    // the canonical error's diagnostics string; the surface's own disclosure
    // is the only place it renders.
    const disclosure = screen.getByText('More detail');
    expect(disclosure).toBeInTheDocument();
    await userEvent.click(disclosure);
    const diagnostics = screen.getByText(/bundled agentico server/);
    expect(diagnostics).toHaveTextContent(/startup failed at \[path\]/);
    expect(diagnostics).toHaveTextContent('credential=[redacted]');
  });

  it('keeps the retry button reachable and focusable by keyboard', async () => {
    const mock = installAgenticoMock();
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/resolving/i));
    act(() => {
      mock.emitConnection(
        state({
          status: 'launch-failed',
          stage: 'connect',
          detail: 'x',
          error: { code: 'E_X', class: 'blocking', title: 'Failed', summary: 'm' },
        }),
      );
    });
    await userEvent.tab();
    expect(screen.getByRole('button', { name: /retry/i })).toHaveFocus();
  });

  it('unsubscribes from connection events on unmount', async () => {
    const mock = installAgenticoMock();
    const { unmount } = render(<ConnectionShell />);
    await waitFor(() => expect(mock.listenerCount()).toBe(1));
    unmount();
    expect(mock.listenerCount()).toBe(0);
  });

  it('fails to a safe error state when the preload API rejects', async () => {
    const mock = installAgenticoMock();
    // The preload rethrows envelope errors as sentinel-prefixed canonical
    // payloads; the shell recovers the canonical from the message.
    mock.api.getConnectionStatus.mockRejectedValueOnce(
      new Error(
        CANONICAL_ERROR_MESSAGE_PREFIX + JSON.stringify(buildCanonicalError('E_IPC_PROTOCOL')),
      ),
    );
    render(<ConnectionShell />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/error/i));
    expect(screen.getByText(/E_IPC_PROTOCOL/)).toBeInTheDocument();
  });
});

describe('ConnectionShell server picker', () => {
  const candidates = [
    {
      serverKey: 'key-alpha',
      kind: 'local',
      name: 'alpha',
      runtimeDir: '/home/u/.agentic-orchestrator',
    },
    { serverKey: 'key-beta', kind: 'local', name: 'beta', runtimeDir: '/srv/runtimes/beta' },
    { serverKey: 'key-gamma', kind: 'local', name: null, runtimeDir: '/srv/runtimes/gamma' },
  ] as const;

  function awaiting(): ConnectionState {
    return state({
      status: 'awaiting-server-choice',
      stage: 'connect',
      detail: 'Choose which Agentico server to connect to.',
      candidates: [...candidates],
    });
  }

  it('renders every candidate with its name (or fallback) and runtime dir, marked running', async () => {
    installAgenticoMock({ connection: awaiting() });
    render(<ConnectionShell />);

    await screen.findByRole('listbox', { name: /running agentico servers/i });
    expect(screen.getByRole('status')).toHaveTextContent(/choose a server/i);
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAccessibleName(/alpha/);
    expect(options[0]).toHaveAccessibleName(/\.agentic-orchestrator/);
    expect(options[0]).toHaveTextContent(/running/i);
    expect(options[2]).toHaveTextContent(/unnamed server/i);
    expect(options[2]).toHaveTextContent('/srv/runtimes/gamma');
  });

  it('waits on the choice with the still A and its notch, named by the status words', async () => {
    installAgenticoMock({ connection: awaiting() });
    const { container } = render(<ConnectionShell />);

    await screen.findByRole('listbox');
    const mark = container.querySelector('.connection__emblem .agentico-activity-mark');
    expect(mark).toHaveAttribute('data-state', 'waiting');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark?.querySelector('.agentico-activity-mark__notch')).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(/choose a server/i);
  });

  it('choosing a candidate sends its identity key over IPC', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: awaiting() });
    render(<ConnectionShell />);

    await screen.findByRole('listbox');
    await user.click(screen.getByRole('option', { name: /beta/ }));
    expect(mock.api.chooseConnectionServer).toHaveBeenCalledWith({ serverKey: 'key-beta' });
  });

  it('arrow keys move the highlighted option with wrap-around and roving tabindex', async () => {
    const user = userEvent.setup();
    installAgenticoMock({ connection: awaiting() });
    render(<ConnectionShell />);

    const options = await screen.findAllByRole('option');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[0]).toHaveAttribute('tabindex', '0');
    expect(options[1]).toHaveAttribute('aria-selected', 'false');
    expect(options[1]).toHaveAttribute('tabindex', '-1');

    (options[0] as HTMLElement).focus();
    await user.keyboard('{ArrowDown}');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(options[2]).toHaveAttribute('aria-selected', 'true');

    // Wraps around at both ends.
    await user.keyboard('{ArrowDown}');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowUp}');
    expect(options[2]).toHaveAttribute('aria-selected', 'true');
  });

  it('renders a remote candidate with its kind badge, probe health, and no runtime dir', async () => {
    installAgenticoMock({
      connection: state({
        status: 'awaiting-server-choice',
        stage: 'connect',
        candidates: [
          {
            serverKey: 'key-alpha',
            kind: 'local',
            name: 'alpha',
            runtimeDir: '/home/u/.agentic-orchestrator',
          },
          { serverKey: 'key-remote', kind: 'remote', name: 'far-box', health: 'unreachable' },
        ],
      }),
    });
    render(<ConnectionShell />);

    await screen.findByRole('listbox', { name: /running agentico servers/i });
    const remote = screen.getByRole('option', { name: /far-box/ });
    // "on a remote host" stands where a local row names its runtime dir.
    expect(remote).toHaveAccessibleName('Connect to far-box on a remote host');
    expect(within(remote).getByText('Remote')).toBeVisible();
    expect(remote).toHaveTextContent('Unreachable');
    // The local row keeps its established "Running" state.
    expect(screen.getByRole('option', { name: /alpha/ })).toHaveTextContent(/running/i);
  });

  it('offers no add-server affordance in the picker', async () => {
    installAgenticoMock({ connection: awaiting() });
    render(<ConnectionShell />);
    await screen.findByRole('listbox', { name: /running agentico servers/i });
    expect(screen.queryByRole('button', { name: /add server/i })).not.toBeInTheDocument();
  });

  it('keyboard selection attaches the highlighted server and no spawn affordance exists', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: awaiting() });
    render(<ConnectionShell />);

    const options = await screen.findAllByRole('option');
    (options[0] as HTMLElement).focus();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(mock.api.chooseConnectionServer).toHaveBeenCalledWith({ serverKey: 'key-beta' });

    // Attach-only: nothing in the picker offers starting a new server.
    expect(screen.queryByRole('button', { name: /start|launch|spawn/i })).not.toBeInTheDocument();
  });
});

describe('ConnectionShell failed switch', () => {
  function failedSwitch(): ConnectionState {
    return state({
      status: 'error',
      stage: 'connect',
      error: {
        code: 'E_SWITCH_UNAVAILABLE',
        class: 'blocking',
        title: 'The selected server is unavailable',
        summary: 'The selected Agentico server is no longer running.',
      },
      switchContext: {
        attempted: { serverKey: 'key-beta', kind: 'local', name: 'beta', runtimeDir: '/rt/beta' },
        previous: { serverKey: 'key-alpha', kind: 'local', name: 'alpha', runtimeDir: '/rt/alpha' },
      },
    });
  }

  it('offers retry-the-target and back-to-previous, both through switchConnectionServer', async () => {
    const mock = installAgenticoMock({ connection: failedSwitch() });
    render(<ConnectionShell />);

    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(mock.api.switchConnectionServer).toHaveBeenCalledWith({ serverKey: 'key-beta' });

    await userEvent.click(screen.getByRole('button', { name: 'Back to alpha' }));
    expect(mock.api.switchConnectionServer).toHaveBeenCalledWith({ serverKey: 'key-alpha' });
    // The plain retry path stays out of a switch failure.
    expect(mock.api.retryConnection).not.toHaveBeenCalled();
  });

  it('offers only retry when there is no previous server to return to', async () => {
    const orphan = failedSwitch();
    if (orphan.status !== 'error' || orphan.switchContext === undefined) throw new Error('shape');
    installAgenticoMock({
      connection: { ...orphan, switchContext: { ...orphan.switchContext, previous: null } },
    });
    render(<ConnectionShell />);

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Back to/ })).not.toBeInTheDocument();
  });

  it('keeps the plain retry button for non-switch failures', async () => {
    const mock = installAgenticoMock({
      connection: state({
        status: 'error',
        stage: 'connect',
        error: { code: 'E_X', class: 'blocking', title: 'Failed', summary: 'failed' },
      }),
    });
    render(<ConnectionShell />);

    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(mock.api.retryConnection).toHaveBeenCalled();
    expect(mock.api.switchConnectionServer).not.toHaveBeenCalled();
    // The start-local escape hatch is reserved for a failed link launch.
    expect(screen.queryByRole('button', { name: 'Start bundled runtime' })).toBeNull();
  });

  it('Retry of a failed start-local re-invokes start-local, Back still switches', async () => {
    const failed = failedSwitch();
    if (failed.status !== 'error' || failed.switchContext === undefined) throw new Error('shape');
    const mock = installAgenticoMock({
      connection: state({
        ...failed,
        switchContext: {
          ...failed.switchContext,
          attempted: { serverKey: 'key-bundled', kind: 'local', name: null, runtimeDir: '/rt/me' },
          startLocal: true,
        },
      }),
    });
    render(<ConnectionShell />);

    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(mock.api.startLocalRuntime).toHaveBeenCalledTimes(1);
    // A plain switch would only re-check the registry and never spawn.
    expect(mock.api.switchConnectionServer).not.toHaveBeenCalled();
    expect(mock.api.retryConnection).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Back to alpha' }));
    expect(mock.api.switchConnectionServer).toHaveBeenCalledWith({ serverKey: 'key-alpha' });
  });
});

describe('ConnectionShell failed link launch', () => {
  function failedLink(): ConnectionState {
    return state({
      status: 'error',
      stage: 'connect',
      detail: 'The server this launch was linked to could not be added.',
      error: {
        code: 'E_REMOTE_UNREACHABLE',
        class: 'blocking',
        title: 'The remote server is unreachable',
        summary: 'No server answered at the linked address.',
        remediation: { hint: 'Make the linked server reachable and retry.' },
      },
      startupLink: true,
    });
  }

  it('offers Start bundled runtime beside Retry, each on its own IPC path', async () => {
    const mock = installAgenticoMock({ connection: failedLink() });
    render(<ConnectionShell />);

    const start = await screen.findByRole('button', { name: 'Start bundled runtime' });
    await userEvent.click(start);
    expect(mock.api.startLocalRuntime).toHaveBeenCalledTimes(1);
    expect(mock.api.retryConnection).not.toHaveBeenCalled();

    // Retry still re-attempts the link (the main process owns that choice).
    await userEvent.click(screen.getByRole('button', { name: 'Retry link' }));
    expect(mock.api.retryConnection).toHaveBeenCalledTimes(1);
    expect(mock.api.switchConnectionServer).not.toHaveBeenCalled();
  });

  it('keeps the escape hatch keyboard reachable', async () => {
    installAgenticoMock({ connection: failedLink() });
    render(<ConnectionShell />);

    const start = await screen.findByRole('button', { name: 'Start bundled runtime' });
    start.focus();
    expect(start).toHaveFocus();
  });
});

describe('ConnectionShell ordering and recovery', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('lets a live transition win over an older initial read', async () => {
    const mock = installAgenticoMock();
    const initial = deferred<ConnectionState>();
    mock.api.getConnectionStatus.mockReturnValueOnce(initial.promise);
    render(<ConnectionShell />);
    act(() => {
      mock.emitConnection(
        state({
          status: 'connecting',
          stage: 'authenticate',
          detail: 'Signing in.',
          ownership: 'external',
        }),
      );
    });
    await act(async () => {
      initial.resolve(state({ status: 'discovering', stage: 'discover', detail: 'Old read.' }));
      await initial.promise;
    });
    expect(screen.getByRole('status')).toHaveTextContent('Signing in.');
    expect(screen.getByRole('status')).not.toHaveTextContent('Old read.');
  });

  it('ignores an IPC failure that a live transition already superseded', async () => {
    const mock = installAgenticoMock();
    const initial = deferred<ConnectionState>();
    mock.api.getConnectionStatus.mockReturnValueOnce(initial.promise);
    render(<ConnectionShell />);
    act(() => {
      mock.emitConnection(state({ status: 'launching', stage: 'connect', detail: 'Starting.' }));
    });
    await act(async () => {
      initial.reject(new Error('ipc closed'));
      await initial.promise.catch(() => undefined);
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Starting.');
  });

  it('offers recovery for a genuine IPC failure', async () => {
    const mock = installAgenticoMock();
    mock.api.getConnectionStatus.mockRejectedValueOnce(new Error('ipc closed'));
    render(<ConnectionShell />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mock.api.retryConnection).toHaveBeenCalledTimes(1);
  });

  it('cannot start competing attempts from repeated Retry', async () => {
    const mock = installAgenticoMock({
      connection: state({
        status: 'crashed',
        stage: 'connect',
        error: { code: 'E_SERVER_CRASHED', class: 'blocking', title: 'Crashed', summary: 'x' },
        retryScope: 'discovery',
      }),
    });
    const pending = deferred<ConnectionState>();
    mock.api.retryConnection.mockReturnValue(pending.promise);
    render(<ConnectionShell />);
    const retry = await screen.findByRole('button', { name: 'Retry discovery' });
    await userEvent.click(retry);
    await userEvent.click(retry);
    await userEvent.keyboard('{Enter}');
    expect(mock.api.retryConnection).toHaveBeenCalledTimes(1);
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    expect(
      screen.getByText(
        /Retry discovery looks for running servers again\. It may connect to a different server or start the bundled runtime\./,
      ),
    ).toBeInTheDocument();
  });

  it("shows main's automatic recovery and its end without promising more", async () => {
    const mock = installAgenticoMock({
      connection: state({
        status: 'error',
        stage: 'connect',
        ownership: 'external',
        error: {
          code: 'E_REMOTE_SERVER_LOST_REPROBING',
          class: 'warning',
          title: 'Lost',
          summary: 'x',
        },
        retryScope: 'remote',
        recovery: { owner: 'remote', state: 'scheduled', attempt: 1 },
        target: { serverKey: 'r1', kind: 'remote', name: 'far' },
      }),
    });
    render(<ConnectionShell />);
    expect(await screen.findByText('Reconnecting to far')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Reconnecting automatically. Agentico keeps checking the server for a few minutes.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

    act(() => {
      mock.emitConnection(
        state({
          status: 'error',
          stage: 'connect',
          ownership: 'external',
          error: { code: 'E_REMOTE_SERVER_LOST', class: 'blocking', title: 'Lost', summary: 'x' },
          retryScope: 'remote',
          recovery: { owner: 'remote', state: 'exhausted', attempt: 9 },
          target: { serverKey: 'r1', kind: 'remote', name: 'far' },
        }),
      );
    });
    expect(screen.getByText('Lost the connection to far')).toBeInTheDocument();
    expect(screen.queryByText(/Reconnecting automatically/)).toBeNull();
    expect(
      screen.getByText('Automatic reconnect stopped. The server did not answer in time.'),
    ).toBeInTheDocument();
  });

  it('leads with Back for a credential failure and says where to renew credentials', async () => {
    const remote = { serverKey: '3f9a'.padEnd(32, '0'), kind: 'remote', name: 'far' };
    const twin = { serverKey: '8d21'.padEnd(32, '0'), kind: 'remote', name: 'far' };
    const mock = installAgenticoMock({
      connection: state({
        status: 'error',
        stage: 'authenticate',
        error: {
          code: 'E_REMOTE_TOKEN_MISSING',
          class: 'needs_action',
          title: 'Re-enter',
          summary: 'x',
        },
        switchContext: {
          attempted: twin,
          previous: remote,
        },
      }),
    });
    mock.api.listServers.mockResolvedValue({
      rows: [
        { ...remote, current: false, health: 'healthy' },
        { ...twin, current: false, health: 'healthy' },
      ],
    });
    render(<ConnectionShell />);
    // The duplicate names carry their key-derived short IDs into recovery labels.
    const back = await screen.findByRole('button', { name: 'Back to far (3f9a)' });
    expect(screen.getByText('Could not switch to far (8d21)')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button').map((button) => button.textContent);
    expect(buttons.slice(0, 3)).toEqual(['Back to far (3f9a)', 'Retry', 'Choose another server']);
    expect(
      screen.getByText(/open Settings → Servers and paste this server's connection string again/),
    ).toBeInTheDocument();
    await userEvent.click(back);
    expect(mock.api.switchConnectionServer).toHaveBeenCalledWith({ serverKey: remote.serverKey });
    expect(mock.api.retryConnection).not.toHaveBeenCalled();
  });

  it('reports the recovery chooser opening so the app can hold the view', async () => {
    const mock = installAgenticoMock({
      connection: state({
        status: 'error',
        stage: 'connect',
        error: { code: 'E_ATTACH_UNREACHABLE', class: 'blocking', title: 'Gone', summary: 'x' },
      }),
    });
    mock.api.listServers.mockResolvedValue({ rows: [] });
    const changes: boolean[] = [];
    render(<ConnectionShell onChooserOpenChange={(open) => changes.push(open)} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Choose another server' }));
    expect(changes.at(-1)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(changes.at(-1)).toBe(false);
  });

  it('keeps the open chooser through a reconnection and marks the restored row', async () => {
    const mock = installAgenticoMock({
      connection: state({
        status: 'error',
        stage: 'connect',
        ownership: 'external',
        error: {
          code: 'E_REMOTE_SERVER_LOST_REPROBING',
          class: 'warning',
          title: 'Lost',
          summary: 'x',
        },
        recovery: { owner: 'remote', state: 'scheduled', attempt: 1 },
        target: { serverKey: 'r1'.padEnd(32, '0'), kind: 'remote', name: 'far' },
      }),
    });
    const rows = [
      {
        serverKey: 'r1'.padEnd(32, '0'),
        kind: 'remote' as const,
        name: 'far',
        current: false,
        health: 'unreachable' as const,
      },
      {
        serverKey: 'l1',
        kind: 'local' as const,
        name: 'near',
        runtimeDir: '/rt/near',
        current: false,
        health: 'healthy' as const,
      },
    ];
    mock.api.listServers.mockResolvedValue({ rows });
    mock.api.probeServers.mockResolvedValue({ rows });
    render(<ConnectionShell />);
    await userEvent.click(await screen.findByRole('button', { name: 'Choose another server' }));
    const near = await screen.findByRole('option', { name: 'near at /rt/near — Available' });
    act(() => near.focus());

    act(() => {
      mock.emitConnection(
        state({
          status: 'ready',
          stage: 'ready',
          ownership: 'external',
          kind: 'remote',
          serverKey: 'r1'.padEnd(32, '0'),
          serverName: 'far',
        }),
      );
    });
    expect(screen.getByRole('option', { name: 'far — Connected' })).toBeVisible();
    expect(near).toHaveFocus();
    expect(
      screen.getByText('Connected to far again. Press Escape to return to it.'),
    ).toBeInTheDocument();
    expect(mock.api.switchConnectionServer).not.toHaveBeenCalled();
  });
});
