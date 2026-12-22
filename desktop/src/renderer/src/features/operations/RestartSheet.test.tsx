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

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalError, FeatureSnapshot } from '../../../../shared/ipc';
import { CANONICAL_ERROR_MESSAGE_PREFIX, buildCanonicalError } from '../../../../shared/errors';
import { featureSnapshot, installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { featureCommandContextOf } from '../featureCommands';
import { ReviewEditsContext } from '../reviewDraft/reviewEditSession';
import { ReviewEditStore } from '../reviewDraft/reviewEditStore';
import { resetOperationLedgerForTests, unresolvedChecks } from './operationLedger';
import { RestartSheet } from './RestartSheet';

const SERVER = 'server-a';

const budgetFailure: CanonicalError = {
  code: 'iteration_budget_exhausted',
  class: 'blocking',
  title: 'Iteration budget exhausted',
  summary: 'The phase used all its iterations.',
};

function failed(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    status: 'Failed',
    currentPhase: 'Implement',
    activeRun: 4,
    repos: ['repo-a', 'repo-b'],
    actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
    ...overrides,
  });
}

function timeout() {
  return new Error(
    `${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(buildCanonicalError('E_REQUEST_TIMEOUT'))}`,
  );
}

describe('RestartSheet', () => {
  let mock: AgenticoMock;
  let store: ReviewEditStore;
  const onSettled = vi.fn();
  const onDismiss = vi.fn();

  beforeEach(() => {
    resetOperationLedgerForTests();
    onSettled.mockReset();
    onDismiss.mockReset();
    mock = installAgenticoMock({ feature: failed(), sessions: [] });
    store = new ReviewEditStore({
      save: (request) => window.agentico.saveLocalReviewDraft(request),
      discard: (key) => window.agentico.discardLocalReviewDraft(key),
    });
  });
  afterEach(() => resetOperationLedgerForTests());

  function renderSheet(snapshot: FeatureSnapshot) {
    mock.api.getFeature.mockResolvedValue(snapshot);
    return render(
      <ReviewEditsContext.Provider value={store}>
        <RestartSheet
          serverKey={SERVER}
          snapshot={snapshot}
          openedContext={featureCommandContextOf(SERVER, snapshot)}
          onDismiss={onDismiss}
          onSettled={onSettled}
        />
      </ReviewEditsContext.Provider>,
    );
  }

  it('explains Restart against Resume, Retry and Rewind and focuses Cancel', () => {
    renderSheet(failed());
    const dialog = screen.getByRole('dialog', { name: 'Restart Search revamp?' });
    expect(dialog).toHaveTextContent('Restart reruns Implement in Run 4');
    expect(dialog).toHaveTextContent('Resume continues interrupted work');
    expect(dialog).toHaveTextContent('Retry repeats only the step that failed');
    expect(dialog).toHaveTextContent('Rewind seals this run');
    expect(within(dialog).getByRole('group', { name: 'Target' })).toHaveTextContent(
      'repo-a, repo-b',
    );
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('names closing work: a scheduled automatic resume', () => {
    renderSheet(
      failed({
        autoResume: {
          provider: 'claude',
          resetAt: '2026-12-15T12:00:00Z',
          resumeAt: '2026-12-15T12:01:00Z',
          scheduledAt: '2026-12-15T10:00:00Z',
        },
      }),
    );
    expect(screen.getByRole('region', { name: 'Closes' })).toHaveTextContent(
      'scheduled automatic resume is cancelled',
    );
  });

  it('says that waiting mockups open again instead of being remade', () => {
    renderSheet(failed({ status: 'LookNeedsReview', currentPhase: 'Design' }));
    expect(screen.getByRole('region', { name: 'Mockups' })).toHaveTextContent(
      'The same mockups open again. To get new ones, use Make another round instead.',
    );
    expect(screen.queryByRole('region', { name: 'Closes' })).not.toBeInTheDocument();
  });

  it('applies the planning extension only during Plan', async () => {
    renderSheet(failed({ currentPhase: 'Plan', failure: budgetFailure }));
    expect(screen.getByRole('region', { name: 'Iteration budget' })).toHaveTextContent(
      'Adds 10 more iterations and 2 more planning iterations.',
    );
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Restart with more iterations' }));
    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: failed().id,
        action: 'restart',
        body: { max_iterations_delta: 10, max_plan_iterations_delta: 2 },
      }),
    );
  });

  it('replaces the summary and asks again when the budget effect changes before sending', async () => {
    renderSheet(failed());
    const user = userEvent.setup();
    mock.api.getFeature.mockResolvedValue(failed({ failure: budgetFailure }));
    await user.click(screen.getByRole('button', { name: 'Restart phase' }));
    const budget = await screen.findByRole('region', { name: 'Iteration budget' });
    await waitFor(() => expect(budget).toHaveTextContent('Adds 10 more iterations.'));
    expect(budget).toHaveTextContent('Changed since you opened this');
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Restart with more iterations' }));
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.recordOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ effect: 'restart-extend', sourceRun: 4 }),
    );
  });

  it('reports acceptance without claiming a new run or success', async () => {
    renderSheet(failed());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restart phase' }));
    await waitFor(() =>
      expect(onSettled).toHaveBeenCalledWith({
        message: 'Restart accepted for Implement in Run 4. Waiting for the phase to start.',
        settled: true,
      }),
    );
  });

  it('names unsent review edits, flushes them first and withholds Restart when they cannot be saved', async () => {
    const key = {
      runtimeId: SERVER,
      featureId: failed().id,
      reviewId: 'review-1',
      baseDraftRevision: 'rev-1',
    };
    store.edit(key, 'unsent text', {
      label: 'Phase plan',
      baseText: 'server text',
      destinationFeatureId: failed().id,
    });
    vi.mocked(mock.api.saveLocalReviewDraft).mockRejectedValue(
      new Error(
        `${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(buildCanonicalError('E_INTERNAL'))}`,
      ),
    );
    renderSheet(failed());
    const group = screen.getByRole('region', { name: 'Unsent review edits (1)' });
    expect(group).toHaveTextContent('Phase plan');
    expect(group).toHaveTextContent('They are not sent');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restart phase' }));
    expect(await screen.findByText(/an unsent review edit could not be saved/)).toBeInTheDocument();
    expect(mock.api.saveLocalReviewDraft).toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('never re-sends or re-applies an extension after an uncertain reply', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(timeout());
    renderSheet(failed({ failure: budgetFailure }));
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Restart with more iterations' }));
    expect(
      await screen.findByText(/no budget extension will be applied again/),
    ).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(unresolvedChecks(SERVER)).toHaveLength(1);
    expect(
      screen.queryByRole('button', { name: 'Restart with more iterations' }),
    ).not.toBeInTheDocument();
  });

  it('verifies a lost reply only from newly started work in the same run', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(timeout());
    mock.api.listSessions.mockResolvedValue([
      {
        id: 'fresh',
        featureId: failed().id,
        runNumber: 4,
        phase: 'implement',
        kind: 'implementer',
        status: 'running',
        startedAt: new Date(Date.now() + 1000).toISOString(),
        taskActivities: [],
        runningTaskCount: 0,
        usage: {},
      },
    ]);
    renderSheet(failed());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restart phase' }));
    await waitFor(() =>
      expect(onSettled).toHaveBeenCalledWith({
        message: 'Implement is running again in Run 4.',
        settled: true,
      }),
    );
  });
});
