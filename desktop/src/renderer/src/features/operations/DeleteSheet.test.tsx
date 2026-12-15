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
import type { FeatureSnapshot, OperationCheck, SessionSummary } from '../../../../shared/ipc';
import {
  featureSnapshot,
  installAgenticoMock,
  ipcError,
  type AgenticoMock,
} from '../../test/agenticoMock';
import { ReviewEditsContext } from '../reviewDraft/reviewEditSession';
import { ReviewEditStore } from '../reviewDraft/reviewEditStore';
import { ContinueDeletionAction, DeleteSheet, resetDeleteSheetForTests } from './DeleteSheet';
import { resetOperationLedgerForTests, unresolvedChecks } from './operationLedger';

/** The sheet's state notice (a polite status; alerts belong to ErrorSurface). */
async function findNotice(): Promise<HTMLElement> {
  return waitFor(() => {
    const notice = document.querySelector<HTMLElement>('.operation-sheet__notice');
    expect(notice).not.toBeNull();
    return notice!;
  });
}

const SERVER = 'server-a';
const ID = 'abcd1234ef567890';
const deletable = [{ id: 'delete', enabled: true, disabledReasons: [] }];

function feature(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({ status: 'Done', actions: deletable, ...overrides });
}

function session(id: string): SessionSummary {
  return {
    id,
    featureId: ID,
    runNumber: 1,
    phase: 'implement',
    kind: 'implementer',
    label: `Implementer ${id}`,
    status: 'running',
    startedAt: '2026-12-15T10:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
  } as SessionSummary;
}

function incompleteCheck(overrides: Partial<OperationCheck> = {}): OperationCheck {
  return {
    id: '7d1c2a3e-1111-4222-8333-944455556666',
    serverKey: SERVER,
    featureId: ID,
    sourceRun: 1,
    effect: 'delete',
    recordedAt: '2026-12-15T00:00:00.000Z',
    status: 'incomplete',
    serverOperationId: `cascade:${ID}`,
    deletionStatus: 'cleanup_pending',
    ...overrides,
  };
}

describe('DeleteSheet', () => {
  let mock: AgenticoMock;
  let store: ReviewEditStore;
  const onDismiss = vi.fn();
  const onDeleted = vi.fn();
  const onSettled = vi.fn();

  beforeEach(() => {
    resetOperationLedgerForTests();
    resetDeleteSheetForTests();
    onDismiss.mockReset();
    onDeleted.mockReset();
    onSettled.mockReset();
    mock = installAgenticoMock({ feature: feature(), sessions: [] });
    mock.api.deleteFeatureCascade.mockResolvedValue({
      featureId: ID,
      operationId: `cascade:${ID}`,
      status: 'completed',
      diagnostics: [],
    });
    store = new ReviewEditStore({
      save: (request) => window.agentico.saveLocalReviewDraft(request),
      discard: (key) => window.agentico.discardLocalReviewDraft(key),
    });
  });
  afterEach(() => {
    resetOperationLedgerForTests();
    resetDeleteSheetForTests();
  });

  function renderSheet(snapshot: FeatureSnapshot = feature(), continuing?: OperationCheck) {
    mock.api.getFeature.mockResolvedValue(snapshot);
    return render(
      <ReviewEditsContext.Provider value={store}>
        <DeleteSheet
          serverKey={SERVER}
          snapshot={snapshot}
          continuing={continuing}
          onDismiss={onDismiss}
          onDeleted={onDeleted}
          onSettled={onSettled}
        />
      </ReviewEditsContext.Provider>,
    );
  }

  async function ready(label = 'Delete feature') {
    const button = await screen.findByRole('button', { name: label });
    await waitFor(() => expect(button).toBeEnabled());
    return button;
  }

  it('focuses Keep feature and never dispatches on Keep feature or Escape', async () => {
    renderSheet();
    const dialog = screen.getByRole('dialog', { name: 'Delete Search revamp?' });
    expect(within(dialog).getByRole('button', { name: 'Keep feature' })).toHaveFocus();
    await ready();
    const user = userEvent.setup();
    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('button', { name: 'Keep feature' }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(mock.api.deleteFeatureCascade).not.toHaveBeenCalled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('dispatches once on repeated activation and completes through onDeleted', async () => {
    const marked = vi.spyOn(store, 'markFeatureDeleted');
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.dblClick(button);
    button.focus();
    await user.keyboard('{Enter>3/}');
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(ID));
    expect(mock.api.deleteFeatureCascade).toHaveBeenCalledTimes(1);
    expect(mock.api.recordOperationCheck).toHaveBeenCalledTimes(1);
    expect(mock.api.recordOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ serverKey: SERVER, featureId: ID, effect: 'delete' }),
    );
    expect(mock.api.clearOperationCheck).toHaveBeenCalledTimes(1);
    expect(marked).toHaveBeenCalledWith(SERVER, ID);
    expect(unresolvedChecks(SERVER)).toHaveLength(0);
  });

  it('keeps labels stable and ignores Escape while the deletion is in flight', async () => {
    let answer: (value: unknown) => void = () => {};
    mock.api.deleteFeatureCascade.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderSheet();
    const user = userEvent.setup();
    await user.click(await ready());
    const dialog = screen.getByRole('dialog', { name: 'Delete Search revamp?' });
    await waitFor(() => expect(dialog).toHaveAttribute('aria-busy', 'true'));
    await waitFor(() => expect(mock.api.deleteFeatureCascade).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByRole('button', { name: 'Delete feature' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(within(dialog).getByRole('button', { name: 'Keep feature' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(onDismiss).not.toHaveBeenCalled();
    answer({ featureId: ID, operationId: `cascade:${ID}`, status: 'completed', diagnostics: [] });
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(ID));
  });

  it('sends the reviewed worktree revision when the repository inspection has one', async () => {
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: ID,
      sourceRevision: 'rev-9',
      canMarkDone: false,
      repos: [
        {
          repo: 'repo-a',
          publishable: true,
          touched: true,
          status: 'eligible',
          pendingDirty: true,
          pendingDirtyFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
          pendingDirtyFileTotal: 6,
        },
      ],
    });
    renderSheet();
    const button = await ready();
    const repositories = screen.getByRole('region', { name: 'Repositories (1)' });
    expect(repositories).toHaveTextContent('6 uncommitted files would be lost.');
    expect(within(repositories).getByText('Show 1 more in repo-a')).toBeInTheDocument();
    await userEvent.setup().click(button);
    await waitFor(() =>
      expect(mock.api.deleteFeatureCascade).toHaveBeenCalledWith({
        featureId: ID,
        sourceRevision: 'rev-9',
      }),
    );
  });

  it('withdraws consent when the sessions change before sending, even at the same count', async () => {
    mock.api.listSessions.mockResolvedValue([session('one')]);
    renderSheet();
    const button = await ready();
    expect(screen.getByRole('region', { name: 'Sessions stopped (1)' })).toHaveTextContent(
      'Implementer one',
    );
    mock.api.listSessions.mockResolvedValue([session('two')]);
    const user = userEvent.setup();
    await user.click(button);
    const sessions = await screen.findByRole('region', { name: 'Sessions stopped (1)' });
    await waitFor(() => expect(sessions).toHaveTextContent('New since you opened this'));
    expect(sessions).toHaveTextContent('No longer affected');
    expect(mock.api.deleteFeatureCascade).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Keep feature' })).toHaveFocus());
    await user.click(await ready());
    await waitFor(() => expect(mock.api.deleteFeatureCascade).toHaveBeenCalledTimes(1));
  });

  it('re-reads on invalidation and marks what moved', async () => {
    renderSheet();
    await ready();
    mock.api.listSessions.mockResolvedValue([session('arrived')]);
    mock.emitAppEvent({ type: 'invalidated', kind: 'session_started', featureId: ID });
    const sessions = await screen.findByRole('region', { name: 'Sessions stopped (1)' });
    expect(sessions).toHaveTextContent('New since you opened this');
    expect(mock.api.deleteFeatureCascade).not.toHaveBeenCalled();
  });

  it('blocks a preview for another subject with Refresh', async () => {
    const snapshot = feature({
      activeChild: undefined,
      childHistory: [],
      childHistoryTotal: 1,
      actions: [
        {
          id: 'delete',
          enabled: true,
          disabledReasons: [],
          impactPreview: {
            kind: 'parent_cascade_delete',
            subject: { id: 'ffff0000ffff0000', name: 'Other feature' },
            categories: [
              { key: 'children', label: 'Child records removed', items: ['Pass'] },
              { key: 'sessions', label: 'Sessions stopped', items: [] },
              { key: 'worktrees', label: 'Worktrees removed', items: [] },
              { key: 'branches', label: 'Branches removed', items: [] },
              { key: 'history', label: 'Relationship history removed', items: [] },
            ],
            retained: [],
          },
        },
      ],
    });
    renderSheet(snapshot);
    const alert = await findNotice();
    expect(alert).toHaveTextContent('describes “Other feature”, not this feature');
    expect(within(alert).getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Delete feature and 1 pass' })).toBeDisabled();
    expect(screen.getByText('E_IMPACT_PROJECTION_STALE')).toBeInTheDocument();
  });

  it('names every pass, explicit empty groups and the scope for a parent', async () => {
    const snapshot = feature({
      activeChild: undefined,
      childHistoryTotal: 2,
      actions: [
        {
          id: 'delete',
          enabled: true,
          disabledReasons: [],
          impactPreview: {
            kind: 'parent_cascade_delete',
            subject: { id: ID, name: 'Search revamp' },
            categories: [
              { key: 'children', label: 'Child records removed', items: ['Pass A', 'Pass B'] },
              { key: 'sessions', label: 'Sessions stopped', items: [] },
              { key: 'worktrees', label: 'Worktrees removed', items: ['/w/a'] },
              { key: 'branches', label: 'Branches removed', items: [] },
              { key: 'history', label: 'Relationship history removed', items: ['Pass A'] },
            ],
            retained: [],
          },
        },
      ],
    });
    renderSheet(snapshot);
    await ready('Delete feature and 2 passes');
    expect(
      screen.getByRole('region', { name: 'Passes deleted (not discarded) (2)' }),
    ).toHaveTextContent('Pass APass B');
    expect(screen.getByRole('region', { name: 'Branches removed (0)' })).toHaveTextContent('None');
    expect(screen.getByRole('region', { name: 'Kept (0)' })).toHaveTextContent('Nothing is kept');
    expect(screen.getByText(/not discarded: no pass history is kept/)).toBeInTheDocument();
  });

  it('blocks with Refresh when the feature cannot be read', async () => {
    mock.api.getFeature.mockRejectedValue(ipcError('E_REQUEST_TIMEOUT', 'Timed out.'));
    render(
      <ReviewEditsContext.Provider value={store}>
        <DeleteSheet
          serverKey={SERVER}
          snapshot={feature()}
          onDismiss={onDismiss}
          onDeleted={onDeleted}
          onSettled={onSettled}
        />
      </ReviewEditsContext.Provider>,
    );
    const refresh = await screen.findByRole('button', { name: 'Refresh' });
    expect(screen.getByRole('button', { name: 'Delete feature' })).toBeDisabled();
    mock.api.getFeature.mockResolvedValue(feature());
    await userEvent.setup().click(refresh);
    await ready();
  });

  it('withholds dispatch when the pending check cannot be saved, then retries saving', async () => {
    vi.mocked(mock.api.recordOperationCheck).mockRejectedValueOnce(
      ipcError('E_OPERATION_CHECK_SAVE_FAILED', 'The check could not be saved.'),
    );
    renderSheet();
    const user = userEvent.setup();
    await user.click(await ready());
    const retry = await screen.findByRole('button', { name: 'Retry saving' });
    expect(mock.api.deleteFeatureCascade).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /without saving/i })).not.toBeInTheDocument();
    await user.click(retry);
    await waitFor(() => expect(mock.api.deleteFeatureCascade).toHaveBeenCalledTimes(1));
  });

  it('records an uncertain outcome, checks once and never retries', async () => {
    mock.api.deleteFeatureCascade.mockRejectedValue(ipcError('E_REQUEST_TIMEOUT', 'Timed out.'));
    renderSheet();
    await userEvent.setup().click(await ready());
    expect(await screen.findByText('Deletion outcome unknown')).toBeInTheDocument();
    expect(screen.getByText(/still present, so the deletion may not have started/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^Delete/ })).not.toBeInTheDocument();
    expect(mock.api.deleteFeatureCascade).toHaveBeenCalledTimes(1);
    expect(mock.api.updateOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'uncertain' }),
    );
    expect(unresolvedChecks(SERVER)).toEqual([expect.objectContaining({ status: 'uncertain' })]);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('treats an uncertain reply as deleted only on the server’s not_found', async () => {
    mock.api.deleteFeatureCascade.mockRejectedValue(ipcError('E_REQUEST_TIMEOUT', 'Timed out.'));
    renderSheet();
    const button = await ready();
    // The pre-send re-read still finds the feature; the one check after the
    // lost reply reads the server's own absence.
    mock.api.getFeature
      .mockResolvedValueOnce(feature())
      .mockRejectedValue(ipcError('not_found', 'No such feature.'));
    await userEvent.setup().click(button);
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(ID));
    expect(unresolvedChecks(SERVER)).toHaveLength(0);
  });

  it('clears the check and shows a definitive rejection in the sheet', async () => {
    mock.api.deleteFeatureCascade.mockRejectedValue(ipcError('conflict', 'Work is running.'));
    renderSheet();
    await userEvent.setup().click(await ready());
    expect(await screen.findByText('The deletion was not accepted')).toBeInTheDocument();
    expect(screen.getByText('Work is running.')).toBeInTheDocument();
    expect(unresolvedChecks(SERVER)).toHaveLength(0);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('keeps an incomplete deletion on the feature with its diagnostics and next step', async () => {
    mock.api.deleteFeatureCascade.mockResolvedValue({
      featureId: ID,
      operationId: `cascade:${ID}`,
      status: 'cleanup_pending',
      diagnostics: [{ code: 'branch_cleanup', message: 'retry cleanup' }],
    });
    renderSheet();
    await userEvent.setup().click(await ready());
    const state = await screen.findByRole('region', { name: 'Deletion state' });
    expect(state).toHaveTextContent('cleanup is still pending');
    expect(state).toHaveTextContent('branch_cleanup retry cleanup');
    expect(state).toHaveTextContent('Continue deletion resumes this same operation');
    expect(mock.api.updateOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'incomplete',
        serverOperationId: `cascade:${ID}`,
        deletionStatus: 'cleanup_pending',
      }),
    );
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('continues the same known deletion without recording another check', async () => {
    const check = incompleteCheck();
    vi.mocked(mock.api.listOperationChecks).mockResolvedValue([check]);
    renderSheet(feature(), check);
    expect(screen.getByRole('dialog', { name: 'Continue deleting Search revamp?' })).toBeVisible();
    await userEvent.setup().click(await ready('Continue deletion'));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(ID));
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(mock.api.deleteFeatureCascade).toHaveBeenCalledTimes(1);
    expect(mock.api.clearOperationCheck).toHaveBeenCalledWith({ id: check.id, serverKey: SERVER });
  });
});

describe('ContinueDeletionAction', () => {
  it('offers Continue deletion only for a known operation on an eligible parent', async () => {
    const onOpen = vi.fn();
    const check = incompleteCheck();
    const { rerender } = render(
      <ContinueDeletionAction check={check} snapshot={feature()} onOpen={onOpen} />,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Continue deletion' }));
    expect(onOpen).toHaveBeenCalledWith(check);

    rerender(
      <ContinueDeletionAction
        check={check}
        snapshot={feature({
          actions: [
            {
              id: 'delete',
              enabled: false,
              disabledReasons: [{ code: 'busy', message: 'sessions are still draining' }],
            },
          ],
        })}
        onOpen={onOpen}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Continue deletion' })).not.toBeInTheDocument();
    expect(screen.getByText(/sessions are still draining/)).toBeInTheDocument();

    // An uncertain first request has no known server operation: checking only.
    rerender(
      <ContinueDeletionAction
        check={incompleteCheck({
          status: 'uncertain',
          serverOperationId: undefined,
          deletionStatus: undefined,
        })}
        snapshot={feature()}
        onOpen={onOpen}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Continue deletion' })).not.toBeInTheDocument();
  });
});
