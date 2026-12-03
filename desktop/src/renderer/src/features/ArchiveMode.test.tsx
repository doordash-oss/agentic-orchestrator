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

import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAgenticoMock, ipcError } from '../test/agenticoMock';
import { ArchiveMode } from './ArchiveMode';

afterEach(cleanup);

describe('ArchiveMode activity', () => {
  it('pauses hidden invalidations and refreshes without showing loading on activation', async () => {
    const sealedRun = {
      runNumber: 7,
      startedAt: '2026-08-03T10:00:00.000Z',
      sealedAt: '2026-08-03T11:00:00.000Z',
      sealReason: 'Completed',
      currentPhase: 'Implement',
      artifactCount: 0,
    };
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);

    const archive = (active: boolean) => (
      <ArchiveMode
        featureId="abcd1234ef567890"
        selectedRunNumber={7}
        active={active}
        onReturnToCurrent={vi.fn()}
      />
    );
    const view = render(archive(true));
    expect(await screen.findByText('Sealed by completed')).toBeVisible();

    view.rerender(archive(false));
    const hiddenRunCalls = mock.api.getRun.mock.calls.length;
    act(() =>
      mock.emitAppEvent({
        type: 'invalidated',
        kind: 'feature.updated',
        featureId: 'abcd1234ef567890',
      }),
    );
    expect(mock.api.getRun).toHaveBeenCalledTimes(hiddenRunCalls);
    expect(screen.getByText('Sealed by completed')).toBeVisible();

    // Activation refreshes in place: the old record stays until the new one lands.
    mock.api.getRun.mockResolvedValue({ ...sealedRun, sealReason: 'Cancelled' });
    view.rerender(archive(true));
    expect(screen.getByText('Sealed by completed')).toBeVisible();
    expect(screen.queryByText('Loading run history…')).not.toBeInTheDocument();
    expect(await screen.findByText('Sealed by cancelled')).toBeVisible();
  });
});

describe('ArchiveMode error surfaces', () => {
  const FEATURE_ID = 'abcd1234ef567890';
  const sealedRun = {
    runNumber: 7,
    startedAt: '2026-08-03T10:00:00.000Z',
    sealedAt: '2026-08-03T11:00:00.000Z',
    sealReason: 'Completed',
    currentPhase: 'Implement',
    artifactCount: 0,
  };

  function renderArchive() {
    render(
      <ArchiveMode
        featureId={FEATURE_ID}
        selectedRunNumber={7}
        active
        onReturnToCurrent={vi.fn()}
      />,
    );
  }

  /** Asserts the single compact surface and drives its Retry once. */
  async function surfaceWithRetry() {
    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeInTheDocument();
    await userEvent.click(within(surface).getByRole('button', { name: 'Retry' }));
    return surface;
  }

  it('renders one compact surface with the parsed code and a Retry that reloads the archive when the run load rejects', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'run detail unavailable'))
      .mockResolvedValue(sealedRun);
    renderArchive();

    await surfaceWithRetry();
    expect(await screen.findByText('Sealed by completed')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders one compact surface with the parsed code and a Retry that reloads the artifact list', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);
    mock.api.listRunArtifacts
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'artifacts unavailable'))
      .mockResolvedValue({ artifacts: [{ id: 'phase-plan.md', runNumber: 7 }] });
    renderArchive();

    await surfaceWithRetry();
    expect(await screen.findByRole('button', { name: 'phase-plan.md' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders one compact surface with the parsed code and a Retry that reloads the historical sessions', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);
    mock.api.listRunSessions
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'historical sessions unavailable'))
      .mockResolvedValue({ runNumber: 7, sessions: [] });
    renderArchive();

    await surfaceWithRetry();
    expect(
      await screen.findByText('No completed sessions were recorded for this run.'),
    ).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders one compact surface with the parsed code and a Retry that reloads the bounded logs', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);
    mock.api.listRunLogs
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'bounded logs unavailable'))
      .mockResolvedValue({
        logs: [{ id: 'log-1', path: 'implement.log', size: 10, modifiedAt: '2026-08-03' }],
      });
    renderArchive();

    await surfaceWithRetry();
    expect(await screen.findByRole('button', { name: 'Open log implement.log' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('ArchiveMode historical sessions', () => {
  it('opens a session row from the sealed run it was recorded in', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue({
      runNumber: 7,
      startedAt: '2026-08-03T10:00:00.000Z',
      sealedAt: '2026-08-03T11:00:00.000Z',
      sealReason: 'Completed',
      currentPhase: 'Implement',
      artifactCount: 0,
    });
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 7,
      sessions: [
        {
          id: 'f-phase-01-impl-01',
          featureId: 'abcd1234ef567890',
          runNumber: 7,
          phase: 'Implement',
          kind: 'phase',
          status: 'Done',
          startedAt: '0001-01-01T00:00:00Z',
          usage: {},
          taskActivities: [],
          runningTaskCount: 0,
        },
      ],
    });
    mock.api.getSessionTranscript.mockImplementation(
      ({
        sessionId,
        featureId,
        runNumber,
      }: {
        sessionId: string;
        featureId: string;
        runNumber: number;
      }) =>
        Promise.resolve({
          sessionId,
          cursor: { total: 1, start: 0, end: 1 },
          messages: [
            {
              index: 0,
              role: 'assistant',
              type: 'text',
              text: `${sessionId} of ${featureId}, run ${runNumber}`,
            },
          ],
        }),
    );
    render(
      <ArchiveMode
        featureId="abcd1234ef567890"
        selectedRunNumber={7}
        active
        onReturnToCurrent={vi.fn()}
      />,
    );

    await userEvent.click(await screen.findByRole('button', { name: /f-phase-01-impl-01/ }));
    expect(await screen.findByText('f-phase-01-impl-01 of abcd1234ef567890, run 7')).toBeVisible();
  });
});
