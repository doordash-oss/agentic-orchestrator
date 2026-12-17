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
 * Settings › Providers: setup's readiness language per provider, blocking
 * issues apart from advisory warnings, and a Recheck bound to the workspace
 * it was asked of.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConnectionState,
  ModelCatalogue,
  ProviderModelRefreshResult,
  ProviderReadiness,
  ReadinessSnapshot,
} from '../../../../shared/ipc';
import { installAgenticoMock, ipcError, readySnapshot } from '../../test/agenticoMock';
import { SettingsPaneHost } from './SettingsPaneHost';

afterEach(cleanup);

const ALPHA: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'external',
  kind: 'remote',
  serverKey: 'a'.repeat(32),
  serverName: 'build-box',
};

const BETA: ConnectionState = { ...ALPHA, serverKey: 'b'.repeat(32), serverName: 'other-box' };

const LOST = {
  status: 'crashed',
  stage: 'connect',
  detail: 'The server stopped.',
  ownership: 'none',
  error: { code: 'E_CRASHED', message: 'The server stopped.' },
} as unknown as ConnectionState;

const CATALOGUE: ModelCatalogue = {
  providerOrder: ['claude'],
  providerModels: { claude: [{ id: 'new' }] },
  phaseDefaults: {},
  phaseProviderModels: {},
};

const UNAUTHENTICATED: ProviderReadiness = {
  name: 'claude',
  installed: true,
  version: '2.1.0',
  ready: false,
  issue: {
    code: 'unauthenticated',
    class: 'blocking',
    title: 'Unauthenticated',
    summary: 'A provider CLI is installed but its authentication flow has not been completed.',
    remediation: { hint: 'claude login' },
  },
};

const READY_CLAUDE: ProviderReadiness = {
  name: 'claude',
  installed: true,
  version: '2.1.4',
  ready: true,
};

const UNREACHABLE: ProviderReadiness = {
  name: 'opencode',
  installed: true,
  version: '1.18.25',
  ready: true,
  endpointReachable: false,
  warning: {
    code: 'provider_endpoint_unreachable',
    class: 'warning',
    title: 'Provider endpoint unreachable',
    summary: 'Provider endpoint gw.example.team (opencode) is unreachable.',
    remediation: { hint: 'Check your VPN or network connection, then check readiness again.' },
  },
};

function snapshot(providers: ProviderReadiness[]): ReadinessSnapshot {
  return readySnapshot({ providers });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function providerRow(name: string): Promise<HTMLElement> {
  const region = await screen.findByRole('region', { name: 'Provider readiness' });
  const heading = await within(region).findByText(name, { selector: '.settings-provider__name' });
  return heading.closest('li')!;
}

function fact(row: HTMLElement, term: string): string | null {
  const dt = within(row).getByText(term, { selector: 'dt' });
  return dt.nextElementSibling?.textContent ?? null;
}

describe('ProvidersPane rows', () => {
  it('shows installation, version and sign-in evidence in setup’s words, never an identity', async () => {
    installAgenticoMock({
      connection: ALPHA,
      readiness: snapshot([UNAUTHENTICATED, { ...READY_CLAUDE, name: 'codex' }]),
    });
    render(<SettingsPaneHost pane="providers" />);

    const claude = await providerRow('claude');
    expect(within(claude).getByText('Needs attention')).toBeVisible();
    expect(fact(claude, 'Executable')).toBe('installed');
    expect(fact(claude, 'Version')).toBe('2.1.0');
    expect(fact(claude, 'Authentication')).toBe('not signed in');

    const codex = await providerRow('codex');
    expect(within(codex).getByText('Ready')).toBeVisible();
    expect(fact(codex, 'Authentication')).toBe('signed in');
    expect(codex).not.toHaveTextContent(/@|account/i);
  });

  it('keeps the blocking issue, its copyable command and where to run it beside the provider', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNAUTHENTICATED]) });
    render(<SettingsPaneHost pane="providers" />);

    const row = await providerRow('claude');
    const issue = within(row).getByRole('group', { name: 'Blocking issue' });
    expect(within(issue).getByRole('alert')).toHaveTextContent('unauthenticated');
    expect(within(issue).getByText('claude login', { selector: 'code' })).toBeVisible();
    expect(issue).toHaveTextContent(/remote host that runs “build-box”/);

    await user.click(within(issue).getByRole('button', { name: 'Copy the claude command' }));
    expect(writeText).toHaveBeenCalledWith('claude login');
    expect(await screen.findByText('Copied the claude command.')).toBeInTheDocument();
  });

  it('separates an advisory endpoint warning from blocking issues', async () => {
    installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNREACHABLE]) });
    render(<SettingsPaneHost pane="providers" />);

    const row = await providerRow('opencode');
    expect(within(row).getByText('Ready')).toBeVisible();
    expect(within(row).queryByRole('group', { name: 'Blocking issue' })).toBeNull();
    const advisory = within(row).getByRole('group', { name: 'Advisory' });
    expect(advisory).toHaveTextContent('does not block');
    const warning = within(advisory).getByRole('status');
    expect(warning).toHaveTextContent('provider_endpoint_unreachable');
    expect(warning).toHaveTextContent('gw.example.team');
    expect(within(row).getByRole('button', { name: 'Recheck' })).toBeEnabled();
    expect(fact(row, 'Endpoint')).toBe('unreachable');
  });

  it('says so when the server reports no providers', async () => {
    installAgenticoMock({ connection: ALPHA, readiness: snapshot([]) });
    render(<SettingsPaneHost pane="providers" />);
    expect(await screen.findByText(/reported no providers/)).toBeVisible();
  });
});

describe('ProvidersPane recheck', () => {
  it('shows progress, keeps focus and applies the result and models for the same workspace', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNAUTHENTICATED]) });
    const check = deferred<ProviderModelRefreshResult>();
    mock.api.refreshProviderModels.mockReturnValue(check.promise);
    render(<SettingsPaneHost pane="providers" />);

    const row = await providerRow('claude');
    const recheck = within(row).getByRole('button', { name: 'Recheck' });
    await user.click(recheck);

    expect(mock.api.refreshProviderModels).toHaveBeenCalledWith('claude');
    expect(recheck).toHaveTextContent('Rechecking…');
    expect(recheck).toHaveAttribute('aria-disabled', 'true');
    expect(recheck).toHaveFocus();
    expect(row).toHaveAttribute('aria-busy', 'true');
    // A second press while one is running sends nothing.
    await user.click(recheck);
    expect(mock.api.refreshProviderModels).toHaveBeenCalledTimes(1);

    await act(async () => {
      check.resolve({ readiness: snapshot([READY_CLAUDE]), catalogue: CATALOGUE });
      await check.promise;
    });

    const updated = await providerRow('claude');
    expect(within(updated).getByText('Ready')).toBeVisible();
    expect(fact(updated, 'Version')).toBe('2.1.4');
    expect(within(updated).getByRole('button', { name: 'Recheck' })).toHaveFocus();
    expect(screen.getByText('claude rechecked.')).toBeInTheDocument();
  });

  it('drops a late result after a switch and never shows it under the new server', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNAUTHENTICATED]) });
    const check = deferred<ProviderModelRefreshResult>();
    mock.api.refreshProviderModels.mockReturnValue(check.promise);
    render(<SettingsPaneHost pane="providers" />);
    await user.click(within(await providerRow('claude')).getByRole('button', { name: 'Recheck' }));

    // The other server's own readiness: the same provider, still unauthenticated.
    mock.api.getReadiness.mockResolvedValue(snapshot([{ ...UNAUTHENTICATED, version: '9.9.9' }]));
    act(() => mock.emitConnection(BETA));
    await waitFor(async () => expect(fact(await providerRow('claude'), 'Version')).toBe('9.9.9'));

    await act(async () => {
      check.resolve({ readiness: snapshot([READY_CLAUDE]), catalogue: CATALOGUE });
      await check.promise;
    });

    const row = await providerRow('claude');
    expect(within(row).getByText('Needs attention')).toBeVisible();
    expect(fact(row, 'Version')).toBe('9.9.9');
    expect(screen.queryByText('claude rechecked.')).toBeNull();
    expect(within(row).getByRole('button', { name: 'Recheck' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('keeps the last result marked when a check fails, never a false healthy one', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNAUTHENTICATED]) });
    mock.api.refreshProviderModels.mockRejectedValue(
      ipcError('E_INTERNAL', 'Model refresh failed. Retry the provider.'),
    );
    render(<SettingsPaneHost pane="providers" />);
    await user.click(within(await providerRow('claude')).getByRole('button', { name: 'Recheck' }));

    const row = await providerRow('claude');
    const failure = await within(row).findByRole('group', { name: 'Recheck failed' });
    expect(within(failure).getByRole('alert')).toHaveTextContent('E_INTERNAL');
    expect(failure).toHaveTextContent('Model refresh failed');
    expect(failure).toHaveTextContent(/still the result read at/);
    expect(within(row).getByText('Needs attention')).toBeVisible();
    expect(within(row).getByRole('button', { name: 'Recheck' })).toBeEnabled();
  });

  it('drops a check main discarded because the server switched', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNAUTHENTICATED]) });
    mock.api.refreshProviderModels.mockRejectedValue(ipcError('E_SERVER_SWITCHED', 'Switched.'));
    render(<SettingsPaneHost pane="providers" />);
    await user.click(within(await providerRow('claude')).getByRole('button', { name: 'Recheck' }));
    await waitFor(() => expect(mock.api.refreshProviderModels).toHaveBeenCalled());
    const row = await providerRow('claude');
    await waitFor(() =>
      expect(within(row).getByRole('button', { name: 'Recheck' })).toHaveTextContent(/^Recheck$/),
    );
    expect(within(row).queryByRole('group', { name: 'Recheck failed' })).toBeNull();
  });

  it('pauses rechecks and labels last-known rows while the server is away', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: ALPHA, readiness: snapshot([UNAUTHENTICATED]) });
    render(<SettingsPaneHost pane="providers" />);
    await providerRow('claude');

    act(() => mock.emitConnection(LOST));

    const note = await screen.findByText(/Last read from build-box \(aaaaaa\)/);
    expect(note).toHaveTextContent(/reconnect to edit/);
    const row = await providerRow('claude');
    const recheck = within(row).getByRole('button', { name: 'Recheck' });
    expect(recheck).toHaveAttribute('aria-disabled', 'true');
    await user.click(recheck);
    expect(mock.api.refreshProviderModels).not.toHaveBeenCalled();
  });

  it('re-reads on a resync and on a provider recheck broadcast', async () => {
    const mock = installAgenticoMock({ connection: ALPHA, readiness: snapshot([READY_CLAUDE]) });
    render(<SettingsPaneHost pane="providers" />);
    await providerRow('claude');
    await waitFor(() => expect(mock.api.getReadiness).toHaveBeenCalledTimes(1));

    mock.api.getReadiness.mockResolvedValue(snapshot([UNAUTHENTICATED]));
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'config.providers.rechecked' }));
    expect(await screen.findByText('Needs attention')).toBeVisible();
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'resync' }));
    await waitFor(() => expect(mock.api.getReadiness).toHaveBeenCalledTimes(3));
  });
});
