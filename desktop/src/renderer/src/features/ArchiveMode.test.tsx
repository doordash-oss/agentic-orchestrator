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

  /** Opens one evidence choice; the others stay usable whatever it holds. */
  async function choose(name: RegExp) {
    await userEvent.click(await screen.findByRole('button', { name }));
  }

  it('fails one evidence list alone and retries only that list', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);
    mock.api.listRunArtifacts
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'artifacts unavailable'))
      .mockResolvedValue({ artifacts: [{ id: 'phase-plan.md', runNumber: 7 }] });
    mock.api.listRunLogs.mockResolvedValue({
      logs: [{ id: 'log-1', path: 'implement.log', size: 10, modifiedAt: '2026-08-03' }],
    });
    renderArchive();

    expect(await screen.findByRole('button', { name: "Artifacts: Couldn't load" })).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Logs: 1' })).toBeVisible();
    await choose(/^Artifacts/);
    await surfaceWithRetry();
    expect(
      await screen.findByRole('button', { name: 'Open artifact phase-plan.md' }),
    ).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mock.api.listRunLogs).toHaveBeenCalledTimes(1);
  });

  it('retries the historical sessions list and shows a true empty result', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);
    mock.api.listRunSessions
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'historical sessions unavailable'))
      .mockResolvedValue({ runNumber: 7, sessions: [] });
    renderArchive();

    await choose(/^Sessions/);
    await surfaceWithRetry();
    expect(
      await screen.findByText('No completed sessions were recorded for this run.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sessions: None recorded' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('retries the bounded logs list and groups logs by channel', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue(sealedRun);
    mock.api.listRunLogs
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'bounded logs unavailable'))
      .mockResolvedValue({
        logs: [{ id: 'log-1', path: 'implement.log', size: 10, modifiedAt: '2026-08-03' }],
      });
    renderArchive();

    await choose(/^Logs/);
    await surfaceWithRetry();
    expect(await screen.findByRole('button', { name: 'Open log implement.log' })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('ArchiveMode first visit', () => {
  it('leads with why the run ended, its last phase and real zero totals', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue({
      runNumber: 4,
      sealedAt: '2026-08-03T11:00:00.000Z',
      sealReason: 'Rewind',
      currentPhase: 'review',
      iteration: 2,
      artifactCount: 3,
      timing: { totalSeconds: 0, byPhase: {} },
      cost: { totalUsd: 0, byPhase: {} },
    });
    mock.api.listRunArtifacts.mockReturnValue(new Promise(() => {}));
    render(
      <ArchiveMode
        featureId="abcd1234ef567890"
        ownerLabel="Checkout flow"
        selectedRunNumber={4}
        onReturnToCurrent={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole('heading', { name: 'Run 4 ended: sealed by rewind' }),
    ).toBeVisible();
    expect(screen.getByText(/Last phase Review · Iteration 2/)).toBeVisible();
    expect(screen.getByText('Checkout flow · Run 4')).toBeVisible();
    // The recorded count shows while its list is still pending.
    expect(screen.getByRole('button', { name: 'Artifacts: 3' })).toBeVisible();
    const inspector = screen.getByRole('complementary', { name: 'Historical inspector' });
    expect(within(inspector).getByText('$0.00')).toBeVisible();
    expect(within(inspector).getByText('0s')).toBeVisible();
    // Return to current lives in the persistent heading, not the inspector.
    expect(
      within(inspector).queryByRole('button', { name: /Return to current/ }),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Sealed run' })).getByRole('button', {
        name: 'Return to current',
      }),
    ).toBeVisible();
    expect(mock.api.openSessionOutput).not.toHaveBeenCalled();
  });

  it('restores a remembered file and explains one that is gone', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue({ runNumber: 7, artifactCount: 1 });
    mock.api.listRunArtifacts.mockResolvedValue({
      artifacts: [{ id: 'design.md', runNumber: 7, size: 5 }],
    });
    mock.api.getRunArtifactContent.mockResolvedValue({
      id: 'design.md',
      offset: 0,
      limit: 65536,
      size: 5,
      text: 'hello',
      truncated: false,
    });
    const view = render(
      <ArchiveMode
        featureId="abcd1234ef567890"
        selectedRunNumber={7}
        initialPlace={{ section: 'artifacts', source: { kind: 'artifact', id: 'design.md' } }}
        onReturnToCurrent={vi.fn()}
      />,
    );
    expect(await screen.findByText('hello')).toBeVisible();
    view.unmount();

    render(
      <ArchiveMode
        featureId="abcd1234ef567890"
        selectedRunNumber={7}
        initialPlace={{ section: 'artifacts', source: { kind: 'artifact', id: 'gone.md' } }}
        onReturnToCurrent={vi.fn()}
      />,
    );
    expect(
      await screen.findByText('The file you last opened is no longer recorded in Run 7.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open artifact design.md' })).toBeVisible();
  });

  it('explains a closed pass instead of offering to return to it', async () => {
    const mock = installAgenticoMock();
    mock.api.getRun.mockResolvedValue({ runNumber: 2, artifactCount: 0 });
    const onReturnToPass = vi.fn();
    const view = render(
      <ArchiveMode
        featureId="abcd1234ef567890"
        selectedRunNumber={2}
        passOrigin={{ label: 'Refactor pass', open: true }}
        onReturnToPass={onReturnToPass}
        onReturnToCurrent={vi.fn()}
      />,
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Return to pass Refactor pass' }),
    );
    expect(onReturnToPass).toHaveBeenCalledTimes(1);
    view.rerender(
      <ArchiveMode
        featureId="abcd1234ef567890"
        selectedRunNumber={2}
        passOrigin={{ label: 'Refactor pass', open: false }}
        onReturnToPass={onReturnToPass}
        onReturnToCurrent={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Return to pass/ })).not.toBeInTheDocument();
    expect(screen.getByText(/The pass Refactor pass has closed/)).toBeVisible();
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

    await userEvent.click(await screen.findByRole('button', { name: /^Sessions/ }));
    await userEvent.click(await screen.findByRole('button', { name: /f-phase-01-impl-01/ }));
    expect(
      (await screen.findAllByText('f-phase-01-impl-01 of abcd1234ef567890, run 7'))[0],
    ).toBeVisible();
    expect(mock.api.openSessionOutput).not.toHaveBeenCalled();
  });
});
