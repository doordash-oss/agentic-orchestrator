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
import { afterEach, describe, expect, it } from 'vitest';
import type { DiagnosticsSnapshot } from '../../../../shared/ipc';
import { defaultDiagnostics, installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { SettingsPaneHost } from './SettingsPaneHost';

afterEach(cleanup);

/** Synthetic secrets only; none of these is a real credential. */
const SYNTHETIC_TOKEN = 'tok_SYNTH3TIC_ab12cd34ef56';
const SYNTHETIC_LINK = `agentico://${SYNTHETIC_TOKEN}@10.0.0.5:7420`;

function snapshot(): DiagnosticsSnapshot {
  return defaultDiagnostics({
    retention: {
      maxBytes: 25 * 1024 * 1024,
      maxAgeDays: 7,
      maxCrashRecords: 10,
      currentBytes: 3 * 1024,
      entryCount: 5,
      crashCount: 1,
      localEntryCount: 3,
      liveEntryCount: 2,
    },
    entries: [
      {
        id: 'server-0',
        time: '2026-07-20T10:05:00.000Z',
        source: 'server',
        level: 'info',
        message: 'server ready',
        origin: 'live',
      },
      {
        id: 'server-1',
        time: '2026-07-20T10:05:00.000Z',
        source: 'server',
        level: 'warn',
        message: 'retrying probe',
        origin: 'live',
      },
      {
        id: 'evt-1',
        time: '2026-07-20T10:00:00.000Z',
        source: 'electron',
        level: 'info',
        message: 'Agentico desktop process started.',
        origin: 'local',
      },
      {
        id: 'evt-2',
        time: '2026-07-20T10:01:00.000Z',
        source: 'server',
        level: 'error',
        message: 'gateway lost the server',
        origin: 'local',
      },
      {
        id: 'evt-3',
        time: '2026-07-20T10:02:00.000Z',
        source: 'crash',
        level: 'error',
        message: 'renderer crash recorded',
        origin: 'local',
      },
    ],
    crashes: [
      {
        id: 'crash-1',
        time: '2026-07-20T10:02:00.000Z',
        version: '0.1.0',
        platform: 'darwin',
        architecture: 'arm64',
        processRole: 'renderer',
        category: 'crashed',
      },
    ],
  });
}

function cleared(): DiagnosticsSnapshot {
  const before = snapshot();
  return {
    ...before,
    retention: {
      ...before.retention,
      currentBytes: 0,
      entryCount: 2,
      crashCount: 0,
      localEntryCount: 0,
      liveEntryCount: 2,
    },
    entries: before.entries.filter((entry) => entry.origin === 'live'),
    crashes: [],
  };
}

function setup(diagnostics: DiagnosticsSnapshot = snapshot()) {
  const mock = installAgenticoMock({ diagnostics });
  return mock;
}

async function renderPane() {
  render(<SettingsPaneHost pane="diagnostics" />);
  const pane = await screen.findByRole('region', { name: 'Diagnostics' });
  await waitFor(() => expect(within(pane).getByText('3 local records')).toBeVisible());
  return pane;
}

describe('Diagnostics pane: sources and states', () => {
  it('separates records kept on this desktop from live server entries', async () => {
    setup();
    const pane = await renderPane();

    const local = within(pane).getByRole('group', { name: 'Kept on this desktop' });
    expect(within(local).getByText('3 local records')).toBeVisible();
    expect(within(local).getByText('1 crash report')).toBeVisible();
    expect(within(local).getByText('3 KiB of 25.0 MiB')).toBeVisible();
    expect(within(local).getByText('Kept 7 days')).toBeVisible();

    const live = within(pane).getByRole('group', { name: 'Live from the running server' });
    expect(within(live).getByText('2 live entries')).toBeVisible();

    const recent = within(pane).getByRole('list', { name: 'Recent records' });
    const rows = within(recent).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Live server');
    expect(rows[0]).toHaveTextContent('server ready');
    expect(within(recent).getByText('gateway lost the server').closest('li')).toHaveTextContent(
      'This desktop',
    );
  });

  it('says it is reading before the first snapshot arrives', async () => {
    const mock = setup();
    mock.api.getDiagnostics.mockReturnValue(new Promise(() => undefined));
    render(<SettingsPaneHost pane="diagnostics" />);
    const pane = await screen.findByRole('region', { name: 'Diagnostics' });
    expect(within(pane).getByText(/Reading diagnostics from This desktop/)).toBeVisible();
    // No invented totals while loading.
    expect(within(pane).queryByText(/local records?$/)).toBeNull();
  });

  it('says so when there is nothing recorded', async () => {
    setup(
      defaultDiagnostics({
        retention: {
          ...snapshot().retention,
          entryCount: 0,
          crashCount: 0,
          localEntryCount: 0,
          liveEntryCount: 0,
          currentBytes: 0,
        },
        entries: [],
        crashes: [],
      }),
    );
    render(<SettingsPaneHost pane="diagnostics" />);
    const pane = await screen.findByRole('region', { name: 'Diagnostics' });
    expect(await within(pane).findByText('No records yet.')).toBeVisible();
    expect(within(pane).getByText('0 local records')).toBeVisible();
  });

  it('shows a read failure with Retry and recovers', async () => {
    const user = userEvent.setup();
    const mock = setup();
    mock.api.getDiagnostics.mockRejectedValueOnce(ipcError('E_INTERNAL', 'unreadable'));
    render(<SettingsPaneHost pane="diagnostics" />);
    const pane = await screen.findByRole('region', { name: 'Diagnostics' });
    expect(
      await within(pane).findByText(/Couldn’t read diagnostics from This desktop/),
    ).toBeVisible();
    await user.click(within(pane).getByRole('button', { name: 'Retry' }));
    expect(await within(pane).findByText('3 local records')).toBeVisible();
  });
});

describe('Diagnostics pane: Reveal Folder', () => {
  it('reports success', async () => {
    const user = userEvent.setup();
    const mock = setup();
    const pane = await renderPane();
    await user.click(within(pane).getByRole('button', { name: 'Reveal Folder' }));
    expect(mock.api.revealDiagnostics).toHaveBeenCalledTimes(1);
    expect(await within(pane).findByText('Opened the diagnostics folder.')).toBeVisible();
  });

  it('reports a refusal the OS returned without throwing, with a next step', async () => {
    const user = userEvent.setup();
    const mock = setup();
    mock.api.revealDiagnostics.mockResolvedValue({ ok: false, failure: 'open-failed' });
    const pane = await renderPane();
    await user.click(within(pane).getByRole('button', { name: 'Reveal Folder' }));
    expect(await within(pane).findByText(/Couldn’t open the diagnostics folder\./)).toBeVisible();
    expect(within(pane).getByText(/file manager/)).toBeVisible();
    expect(within(pane).queryByText('Opened the diagnostics folder.')).toBeNull();
  });

  it('reports a thrown reveal without echoing its text', async () => {
    const user = userEvent.setup();
    const mock = setup();
    mock.api.revealDiagnostics.mockRejectedValue(
      ipcError('E_INTERNAL', `failed for ${SYNTHETIC_LINK}`),
    );
    const pane = await renderPane();
    await user.click(within(pane).getByRole('button', { name: 'Reveal Folder' }));
    expect(await within(pane).findByText(/Couldn’t open the diagnostics folder\./)).toBeVisible();
    expect(pane.textContent).not.toContain(SYNTHETIC_TOKEN);
  });
});

describe('Diagnostics pane: Clear Diagnostics', () => {
  it('names what is at risk, focuses Cancel, and Cancel changes nothing', async () => {
    const user = userEvent.setup();
    const mock = setup();
    const pane = await renderPane();
    const trigger = within(pane).getByRole('button', { name: 'Clear Diagnostics' });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Clear diagnostics confirmation' });
    expect(dialog).toHaveTextContent('3 local records');
    expect(dialog).toHaveTextContent('1 crash report');
    expect(dialog).toHaveTextContent('3 KiB');
    expect(dialog).toHaveTextContent(/2 live server entries .* stay/);
    expect(dialog).toHaveTextContent(/Server state, credentials, work and preferences/);
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();

    await user.click(cancel);
    expect(mock.api.clearDiagnostics).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(pane).getByText('3 local records')).toBeVisible();
    expect(trigger).toHaveFocus();
  });

  it('clears once on a double click, refreshes totals and explains the live entries left', async () => {
    const user = userEvent.setup();
    const mock = setup();
    let release: ((value: DiagnosticsSnapshot) => void) | undefined;
    mock.api.clearDiagnostics.mockReturnValue(
      new Promise<DiagnosticsSnapshot>((resolve) => {
        release = resolve;
      }),
    );
    const pane = await renderPane();
    await user.click(within(pane).getByRole('button', { name: 'Clear Diagnostics' }));
    const confirm = within(
      screen.getByRole('dialog', { name: 'Clear diagnostics confirmation' }),
    ).getByRole('button', { name: 'Clear Diagnostics' });
    await user.dblClick(confirm);
    // The trigger cannot start a second clear while one runs.
    const trigger = within(pane).getByRole('button', { name: /Clear/ });
    await user.click(trigger);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.api.clearDiagnostics).toHaveBeenCalledTimes(1);

    await act(async () => {
      release!(cleared());
      await Promise.resolve();
    });
    expect(
      await within(pane).findByText(
        /Cleared 3 local records and 1 crash report\. 2 live server entries remain/,
      ),
    ).toBeVisible();
    expect(within(pane).getByText('0 local records')).toBeVisible();
    expect(within(pane).getByText('0 crash reports')).toBeVisible();
    expect(mock.api.clearDiagnostics).toHaveBeenCalledTimes(1);
  });

  it('explains a failed clear without secrets and shows the real totals', async () => {
    const user = userEvent.setup();
    const mock = setup();
    mock.api.clearDiagnostics.mockRejectedValue(
      ipcError('E_INTERNAL', `Local diagnostics could not be removed (EACCES) ${SYNTHETIC_LINK}`),
    );
    const pane = await renderPane();
    const reads = mock.api.getDiagnostics.mock.calls.length;
    await user.click(within(pane).getByRole('button', { name: 'Clear Diagnostics' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Clear diagnostics confirmation' })).getByRole(
        'button',
        { name: 'Clear Diagnostics' },
      ),
    );
    expect(await within(pane).findByText(/Couldn’t clear diagnostics\./)).toBeVisible();
    await waitFor(() => expect(mock.api.getDiagnostics.mock.calls.length).toBeGreaterThan(reads));
    expect(pane.textContent).not.toContain(SYNTHETIC_TOKEN);
    expect(within(pane).getByText('3 local records')).toBeVisible();
  });
});
