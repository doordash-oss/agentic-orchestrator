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

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeatureSnapshot, SessionSummary } from '../../../../shared/ipc';
import { buildCanonicalError, CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../../shared/errors';
import { featureSnapshot, installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { featureCommandContextOf } from '../featureCommands';
import { resetOperationLedgerForTests, unresolvedChecks } from './operationLedger';
import { StopSheet } from './StopSheet';

/** The sheet's state notice (a polite status; alerts belong to ErrorSurface). */
async function findNotice(): Promise<HTMLElement> {
  return waitFor(() => {
    const notice = document.querySelector<HTMLElement>('.operation-sheet__notice');
    expect(notice).not.toBeNull();
    return notice!;
  });
}

const SERVER = 'server-a';

function running(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    status: 'Implementing',
    currentPhase: 'Implement',
    activeRun: 2,
    actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
    ...overrides,
  });
}

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    featureId: running().id,
    runNumber: 2,
    phase: 'implement',
    kind: 'implementer',
    repo: 'repo-a',
    status: 'running',
    startedAt: '2026-12-15T09:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
    ...overrides,
  } as SessionSummary;
}

function canonicalRejection(code: string) {
  const error = buildCanonicalError(code as never);
  return new Error(`${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(error)}`);
}

function serverRejection() {
  return new Error(
    `${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify({
      code: 'action_not_allowed',
      class: 'blocking',
      title: 'Action not allowed',
      summary: 'The feature is not running.',
    })}`,
  );
}

describe('StopSheet', () => {
  let mock: AgenticoMock;
  const onDismiss = vi.fn();
  const onSettled = vi.fn();

  beforeEach(() => {
    resetOperationLedgerForTests();
    onDismiss.mockReset();
    onSettled.mockReset();
    mock = installAgenticoMock({ feature: running(), sessions: [session('s-1')] });
    mock.api.getFeature.mockResolvedValue(running());
  });
  afterEach(() => resetOperationLedgerForTests());

  function renderSheet(snapshot = running()) {
    return render(
      <StopSheet
        serverKey={SERVER}
        snapshot={snapshot}
        openedContext={featureCommandContextOf(SERVER, snapshot)}
        onDismiss={onDismiss}
        onSettled={onSettled}
      />,
    );
  }

  it('names the target and each live session, excluding other runs and finished work', async () => {
    mock.api.listSessions.mockResolvedValue([
      session('s-1', { label: 'Implementer' }),
      session('s-2', { label: 'Reviewer', kind: 'reviewer', repo: 'repo-b' }),
      session('old', { runNumber: 1 }),
      session('done', { status: 'completed' }),
      session('other', { featureId: 'ffff0000ffff0000' }),
    ]);
    renderSheet();
    const dialog = screen.getByRole('dialog', { name: 'Stop Search revamp?' });
    const ledger = await within(dialog).findByRole('region', {
      name: 'Interrupts 2 live sessions',
    });
    expect(within(ledger).getAllByRole('listitem')).toHaveLength(2);
    expect(ledger).toHaveTextContent('Implementer');
    expect(ledger).toHaveTextContent('Reviewer');
    expect(ledger).toHaveTextContent('repo-b');
    expect(within(dialog).getByRole('group', { name: 'Target' })).toHaveTextContent('Run 2');
    expect(dialog).toHaveTextContent('Their transcripts stay available to read.');
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toHaveFocus();
  });

  it('adds a short id when two sessions would read the same', async () => {
    mock.api.listSessions.mockResolvedValue([
      session('aaaaaaaa-1', { label: 'Implementer' }),
      session('bbbbbbbb-2', { label: 'Implementer' }),
    ]);
    renderSheet();
    const ledger = await screen.findByRole('region', { name: 'Interrupts 2 live sessions' });
    expect(ledger).toHaveTextContent('aaaaaaaa');
    expect(ledger).toHaveTextContent('bbbbbbbb');
  });

  it('still allows stopping further phase work when zero sessions are verified', async () => {
    mock.api.listSessions.mockResolvedValue([]);
    renderSheet();
    expect(
      await screen.findByText(/No sessions are running right now\. Stop still prevents/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop feature' })).toBeEnabled();
  });

  it('offers Retry and keeps confirmation unavailable when sessions cannot be read', async () => {
    mock.api.listSessions.mockRejectedValueOnce(canonicalRejection('E_GATEWAY'));
    renderSheet();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('button', { name: 'Stop feature' })).not.toBeInTheDocument();
    await userEvent.setup().click(retry);
    expect(await screen.findByRole('button', { name: 'Stop feature' })).toBeEnabled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('shows arrivals and departures at the same count, refocuses Keep running and asks again', async () => {
    mock.api.listSessions
      .mockResolvedValueOnce([session('s-1', { label: 'Implementer' })])
      .mockResolvedValueOnce([session('s-2', { label: 'Reviewer' })])
      .mockResolvedValue([session('s-2', { label: 'Reviewer' })]);
    renderSheet();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));
    const ledger = await screen.findByRole('region', { name: 'Interrupts 1 live session' });
    await waitFor(() => expect(ledger).toHaveTextContent('New since you opened this'));
    expect(ledger).toHaveTextContent('No longer affected');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Keep running' })).toHaveFocus());
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('The running sessions changed');

    await user.click(screen.getByRole('button', { name: 'Stop feature' }));
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
  });

  it('refuses in place when the run changed, never retargeting', async () => {
    renderSheet();
    const user = userEvent.setup();
    const confirm = await screen.findByRole('button', { name: 'Stop feature' });
    mock.api.getFeature.mockResolvedValue(running({ activeRun: 3 }));
    await user.click(confirm);
    expect(await findNotice()).toHaveTextContent('The feature changed');
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('refuses when Stop turned into cancelling a scheduled resume', async () => {
    renderSheet();
    const user = userEvent.setup();
    const confirm = await screen.findByRole('button', { name: 'Stop feature' });
    const scheduled = running({
      autoResume: {
        provider: 'claude',
        resetAt: '2026-12-15T12:00:00Z',
        resumeAt: '2026-12-15T12:01:00Z',
        scheduledAt: '2026-12-15T10:00:00Z',
      },
    });
    mock.api.getFeature.mockResolvedValue(scheduled);
    await user.click(confirm);
    expect(await findNotice()).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('records the check before sending and sends exactly once on repeated activation', async () => {
    let resolve!: () => void;
    mock.api.dispatchFeatureAction.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = () =>
            done({ featureId: running().id, action: 'pause-stop', result: 'stopped' });
        }),
    );
    renderSheet();
    const user = userEvent.setup();
    const confirm = await screen.findByRole('button', { name: 'Stop feature' });
    confirm.focus();
    await user.keyboard('{Enter}{Enter}');
    await user.click(confirm);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.recordOperationCheck).toHaveBeenCalledTimes(1);
    const recorded = vi.mocked(mock.api.recordOperationCheck).mock.calls[0]![0];
    expect(Object.keys(recorded).sort()).toEqual(
      ['effect', 'featureId', 'id', 'serverKey', 'sourceRun'].sort(),
    );
    expect(vi.mocked(mock.api.recordOperationCheck).mock.invocationCallOrder[0]).toBeLessThan(
      mock.api.dispatchFeatureAction.mock.invocationCallOrder[0]!,
    );
    // Labels hold during progress.
    expect(screen.getByRole('button', { name: 'Stop feature' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    await act(async () => resolve());
    await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(mock.api.clearOperationCheck).toHaveBeenCalledOnce();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('makes no change when dismissed before submission', async () => {
    renderSheet();
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Stop feature' });
    await user.keyboard('{Escape}');
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('withholds dispatch when the check cannot be saved, then allows an acknowledged Stop', async () => {
    vi.mocked(mock.api.recordOperationCheck).mockRejectedValue(
      canonicalRejection('E_OPERATION_CHECK_SAVE_FAILED'),
    );
    renderSheet();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));
    expect(await screen.findByRole('button', { name: 'Retry saving' })).toBeInTheDocument();
    expect(screen.getByText(/lasts only while the app stays open/)).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Retry saving' }));
    await waitFor(() => expect(mock.api.recordOperationCheck).toHaveBeenCalledTimes(2));
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Stop without saving the check' }));
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
  });

  it('sends nothing until the saved checks are read, and Retry reads them again', async () => {
    mock.api.listOperationChecks.mockRejectedValueOnce(canonicalRejection('E_INTERNAL'));
    renderSheet();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));
    expect(
      await screen.findByText(/saved operation checks could not be read, so nothing was sent/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop feature' })).toBeNull();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.listOperationChecks).toHaveBeenCalledTimes(2);
  });

  it('refuses Stop for a feature whose earlier operation is still unresolved', async () => {
    mock.api.listOperationChecks.mockResolvedValue([
      {
        id: '44444444-4444-4444-8444-444444444444',
        serverKey: SERVER,
        featureId: running().id,
        sourceRun: 2,
        effect: 'stop',
        recordedAt: '2026-12-15T10:00:00.000Z',
        status: 'uncertain',
      },
    ]);
    renderSheet();
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Stop feature' }));
    expect(await findNotice()).toHaveTextContent('Another change to this feature');
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('clears the check and shows the server error on a definitive rejection', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(serverRejection());
    renderSheet();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));
    expect(await screen.findByText('The feature is not running.')).toBeInTheDocument();
    expect(mock.api.clearOperationCheck).toHaveBeenCalledOnce();
    expect(unresolvedChecks(SERVER)).toHaveLength(0);
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('keeps an uncertain Stop unresolved after one read-only check and never resends', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    renderSheet();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));
    expect(await screen.findByText(/Stop will not be sent again/)).toBeInTheDocument();
    expect(mock.api.updateOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'uncertain',
        error: expect.objectContaining({ code: 'E_REQUEST_TIMEOUT' }),
      }),
    );
    expect(mock.api.clearOperationCheck).not.toHaveBeenCalled();
    expect(unresolvedChecks(SERVER)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Stop feature' })).not.toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('reports a verified stop after a lost reply without claiming who caused it', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    renderSheet();
    const user = userEvent.setup();
    const confirm = await screen.findByRole('button', { name: 'Stop feature' });
    mock.api.getFeature
      .mockResolvedValueOnce(running())
      .mockResolvedValue(running({ status: 'Interrupted', actions: [] }));
    mock.api.listSessions.mockResolvedValueOnce([session('s-1')]).mockResolvedValue([]);
    await user.click(confirm);
    await waitFor(() =>
      expect(onSettled).toHaveBeenCalledWith({
        message: 'Run 2 is stopped. No sessions are running.',
        settled: true,
      }),
    );
    expect(mock.api.clearOperationCheck).toHaveBeenCalledOnce();
  });
});
