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
import { ExplainChatProvider } from '../../explainChat';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { OrphanSessions } from './OrphanSessions';
import {
  invalidateRecoveryScan,
  resetRecoveryScansForTests,
  scanRecovery,
  setRecoveryServer,
} from './recoveryScans';
import { deadOrphan, deferred, orphan, scanOf } from './testFixtures';

beforeEach(() => setRecoveryServer('local'));
afterEach(() => {
  cleanup();
  resetRecoveryScansForTests();
});

function renderSection(props: Partial<Parameters<typeof OrphanSessions>[0]> = {}) {
  const onBusyChange = vi.fn();
  render(
    <OrphanSessions
      serverKey="local"
      queueActive={false}
      initialFocus
      onBusyChange={onBusyChange}
      {...props}
    />,
  );
  return { onBusyChange };
}

const rows = () => screen.findByRole('list', { name: 'Orphan session rows' });

describe('OrphanSessions scan states', () => {
  it('shows live processes first with PID, scope, phase and iteration, and counts', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(
      scanOf('s1', [
        deadOrphan(),
        orphan(),
        deadOrphan({ key: 'x:', repoName: undefined, featureId: 'abcd1234ef567899' }),
      ]),
    );
    renderSection();
    const list = await rows();
    const items = within(list).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Running · PID 4242');
    expect(items[0]).toHaveTextContent('repo-a');
    expect(items[0]).toHaveTextContent('implement · iteration 2');
    expect(items[1]).toHaveTextContent('Not running');
    // A stopped session never shows a PID tag.
    expect(items[1]).not.toHaveTextContent('PID 5353');
    expect(screen.getByText('1 running · 2 stopped')).toBeVisible();
    expect(within(list).getByText('Feature-wide')).toBeVisible();
    expect(screen.getByText(/^Current · scanned/)).toBeVisible();
    expect(mock.api.scanRecovery).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a confirmed empty scan from a failed one, with a local retry', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'The recovery scan failed.'))
      .mockResolvedValueOnce(scanOf('s1', []));
    renderSection();
    expect(await screen.findByText('Scan failed')).toBeVisible();
    const alert = screen.getByRole('alert');
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Fresh scan' }));
    expect(await screen.findByText(/No orphan sessions\. Every recorded session/)).toBeVisible();
    expect(screen.getByText('Current · no orphan sessions')).toBeVisible();
  });

  it('adopts a newer background scan quietly, and a resync disarms actions until fresh evidence', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockResolvedValueOnce(scanOf('s2', [orphan(), deadOrphan()]));
    renderSection();
    await rows();
    await act(async () => {
      await scanRecovery('local');
    });
    expect(within(await rows()).getAllByRole('listitem')).toHaveLength(2);
    act(() => invalidateRecoveryScan('local', 'resync'));
    expect(screen.getByText(/connection to the server was re-established/)).toBeVisible();
    expect(screen.getAllByText('This scan is out of date. Run Fresh scan.')[0]).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
  });
});

describe('OrphanSessions Resume', () => {
  it('sends just the key and action with the matching snapshot, once, and keeps the old list stale', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [orphan(), deadOrphan()]));
    const reply = deferred<{ result: string }>();
    mock.api.executeRecovery.mockReturnValue(reply.promise);
    const { onBusyChange } = renderSection();
    const user = userEvent.setup();
    const list = await rows();
    const resume = within(within(list).getAllByRole('listitem')[0]!).getByRole('button', {
      name: 'Resume',
    });
    await user.click(resume);
    // Double activation cannot dispatch twice.
    await user.click(resume).catch(() => undefined);
    expect(mock.api.executeRecovery).toHaveBeenCalledTimes(1);
    expect(mock.api.executeRecovery).toHaveBeenCalledWith({
      snapshotId: 's1',
      actions: { [orphan().key]: 'resume' },
    });
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    reply.resolve({ result: 'recovery executed' });
    expect(await screen.findByText(/Resume accepted — the server is relaunching/)).toBeVisible();
    expect(screen.getByText(/not verified running yet/)).toBeVisible();
    // The whole old list stays, marked stale, with Fresh scan before anything else.
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText(/Cleanup can also remove other stopped session records/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kill' })).not.toBeInTheDocument();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it('shows a failed Resume beside the row, never retries, and keeps it through a failed refresh', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'The recovery scan failed.'))
      .mockResolvedValueOnce(scanOf('s3', []));
    mock.api.executeRecovery.mockRejectedValue(ipcError('E_CONFLICT', 'Relaunch failed.'));
    renderSection();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    expect(
      await screen.findByText(/Resume failed\. Cleanup may already have happened/),
    ).toBeVisible();
    expect(mock.api.executeRecovery).toHaveBeenCalledTimes(1);
    await user.click(screen.getAllByRole('button', { name: 'Fresh scan' })[0]!);
    expect(
      await screen.findByText("Couldn't refresh. The rows below are from the previous scan."),
    ).toBeVisible();
    expect(screen.getByText(/Resume failed\. Cleanup may already have happened/)).toBeVisible();
    await user.click(screen.getAllByRole('button', { name: 'Fresh scan' })[0]!);
    await waitFor(() => expect(screen.queryByText(/Resume failed/)).not.toBeInTheDocument());
    expect(mock.api.executeRecovery).toHaveBeenCalledTimes(1);
  });

  it('refuses a row superseded between render and click instead of redirecting work', async () => {
    const mock = installAgenticoMock();
    const background = deferred<ReturnType<typeof scanOf>>();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockReturnValueOnce(background.promise);
    mock.api.executeRecovery.mockResolvedValue({ result: 'ok' });
    renderSection({ queueActive: false });
    const button = await screen.findByRole('button', { name: 'Resume' });
    const pending = scanRecovery('local');
    // The newer scan arrives with the same key under a different PID: the
    // row is replaced before the user acts on it.
    await act(async () => {
      background.resolve(scanOf('s2', [orphan({ pid: 9999 })]));
      await pending;
    });
    expect(button).not.toBeInTheDocument();
    expect(await screen.findByText('Running · PID 9999')).toBeVisible();
    expect(mock.api.executeRecovery).not.toHaveBeenCalled();
  });
});

describe('OrphanSessions logs', () => {
  it('binds a log to its scan and row so a late reply never shows under a replacement', async () => {
    const mock = installAgenticoMock();
    const slow = deferred<{
      id: string;
      offset: number;
      limit: number;
      size: number;
      text: string;
      truncated: boolean;
    }>();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockResolvedValueOnce(scanOf('s2', [orphan()]));
    mock.api.readRecoveryLog.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({
      id: 'k',
      offset: 0,
      limit: 10,
      size: 9,
      text: 'fresh log',
      truncated: false,
    });
    renderSection();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Show recent log' }));
    expect(screen.getByText('Loading recent log…')).toBeVisible();
    await act(async () => {
      await scanRecovery('local');
    });
    expect(await screen.findByText('fresh log')).toBeVisible();
    expect(mock.api.readRecoveryLog).toHaveBeenLastCalledWith({
      snapshotId: 's2',
      key: orphan().key,
    });
    await act(async () =>
      slow.resolve({ id: 'k', offset: 0, limit: 10, size: 9, text: 'stale log', truncated: false }),
    );
    expect(screen.queryByText('stale log')).not.toBeInTheDocument();
  });
});

describe('OrphanSessions Explain in chat', () => {
  it('carries the current recovery reference, and none once the scan is stale', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [orphan()]));
    const requestRoute = vi.fn();
    render(
      <ExplainChatProvider requestRoute={requestRoute}>
        <OrphanSessions
          serverKey="local"
          queueActive={false}
          initialFocus
          onBusyChange={() => {}}
        />
      </ExplainChatProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Explain in chat' }));
    expect(requestRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: 'supervisor',
        errorReference: {
          scope: 'recovery',
          code: 'orphan_session_live',
          snapshotId: 's1',
          key: orphan().key,
        },
      }),
    );
    act(() => invalidateRecoveryScan('local', 'expired'));
    await user.click(screen.getByRole('button', { name: 'Explain in chat' }));
    expect(requestRoute.mock.lastCall![0]).not.toHaveProperty('errorReference');
  });
});
