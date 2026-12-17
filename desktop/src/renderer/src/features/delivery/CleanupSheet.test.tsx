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
import type {
  CompletionPreflightResult,
  FeatureActionResult,
  FeatureSnapshot,
} from '../../../../shared/ipc';
import { installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { featureCommandContextOf } from '../featureCommands';
import { resetOperationLedgerForTests } from '../operations/operationLedger';
import {
  canonicalRejection,
  deliveryPreflight,
  deliverySnapshot,
  preflightRepo,
  DELIVERY_FEATURE_ID,
} from './deliveryFixtures';
import { confirmedSteps, resetDeliverySessionForTests } from './deliverySession';
import { resetPublishLocksForTests } from './publishLocks';
import { CleanupSheet, LOSS_ACK_LABEL } from './CleanupSheet';

const SERVER = 'server-a';

let mock: AgenticoMock;
let server: { snapshot: FeatureSnapshot; preflight: CompletionPreflightResult };

const accepted: FeatureActionResult = {
  featureId: DELIVERY_FEATURE_ID,
  action: 'cleanup',
  result: 'cleaned',
};

function cleanPreflight() {
  return deliveryPreflight([
    preflightRepo('api', { status: 'completed', prUrl: 'https://x/pull/1', pendingCommits: 0 }),
    preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
  ]);
}

beforeEach(() => {
  resetOperationLedgerForTests();
  resetPublishLocksForTests();
  resetDeliverySessionForTests();
  mock = installAgenticoMock({ feature: deliverySnapshot() });
  server = { snapshot: deliverySnapshot({ status: 'Done' }), preflight: cleanPreflight() };
  mock.api.getFeature.mockImplementation(() => Promise.resolve(server.snapshot));
  mock.api.preflightCompletion.mockImplementation(() => Promise.resolve(server.preflight));
});

afterEach(() => {
  resetOperationLedgerForTests();
  resetPublishLocksForTests();
  resetDeliverySessionForTests();
});

function renderSheet() {
  const snapshot = deliverySnapshot({ status: 'Done' });
  const handlers = {
    onDismiss: vi.fn(),
    onDelivered: vi.fn(),
    onRefresh: vi.fn(() => Promise.resolve()),
  };
  render(
    <CleanupSheet
      serverKey={SERVER}
      snapshot={snapshot}
      openedContext={featureCommandContextOf(SERVER, snapshot)}
      openedEffect={null}
      {...handlers}
    />,
  );
  return handlers;
}

async function removed(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: 'Working copies removed' });
}

function removeButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Remove worktrees' });
}

describe('CleanupSheet', () => {
  it('separates removed working copies from what is kept, and focuses Cancel first', async () => {
    renderSheet();
    const list = await removed();
    expect(screen.getByRole('dialog', { name: 'Clean up worktrees' })).toBeInTheDocument();
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('aria-label')),
    ).toEqual(['api', 'tools']);
    expect(within(list).getByRole('listitem', { name: 'api' })).toHaveTextContent(
      'path not reported by the server',
    );
    const kept = screen.getByRole('region', { name: 'Kept' });
    for (const item of [
      'Branches',
      'Feature and run history',
      'Artifacts',
      'Pull request metadata',
    ]) {
      expect(within(kept).getByText(item)).toBeVisible();
    }
    expect(screen.getByText(/Only this feature’s worktrees are removed/)).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    // Every working copy reports clean: no acknowledgment is needed.
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(removeButton()).toBeEnabled();
  });

  it('shows known changes and gaps by repository and requires the loss acknowledgment', async () => {
    server.preflight = deliveryPreflight([
      preflightRepo('api', {
        pendingDirty: true,
        pendingDirtyFiles: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
        pendingDirtyFileTotal: 12,
      }),
      preflightRepo('web', { pendingDirty: undefined }),
      preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
    ]);
    renderSheet();
    const list = await removed();
    const api = within(list).getByRole('listitem', { name: 'api' });
    expect(api).toHaveTextContent('12 uncommitted files');
    expect(within(api).getByText('+2 more in api')).toBeInTheDocument();
    expect(api).toHaveTextContent('+5 more not listed by the server.');
    expect(within(list).getByRole('listitem', { name: 'web' })).toHaveTextContent(
      'not reported by the server',
    );
    expect(within(list).getByRole('listitem', { name: 'tools' })).toHaveTextContent(
      'No uncommitted changes reported.',
    );
    const ack = screen.getByRole('checkbox', { name: LOSS_ACK_LABEL });
    expect(ack).not.toBeChecked();
    expect(removeButton()).toBeDisabled();
    await userEvent.click(ack);
    expect(removeButton()).toBeEnabled();
  });

  it('sends nothing on Cancel or Escape', async () => {
    const { onDismiss } = renderSheet();
    await removed();
    await userEvent.keyboard('{Escape}');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('sends once with the worktrees target and reviewed revision, then records the step', async () => {
    let release!: (value: FeatureActionResult) => void;
    mock.api.dispatchFeatureAction.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    const { onDelivered, onRefresh } = renderSheet();
    await removed();
    await userEvent.click(removeButton());
    await userEvent.click(removeButton());
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: DELIVERY_FEATURE_ID,
      action: 'cleanup',
      body: { source_revision: 'rev-1', target: 'worktrees' },
    });
    expect(screen.getByText(/Clean up keeps running on the server/)).toBeVisible();
    await act(async () => release(accepted));
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalled();
    expect(onDelivered.mock.calls[0]![0]).toMatchObject({ verb: 'cleanup' });
    expect(confirmedSteps(SERVER, DELIVERY_FEATURE_ID, 3)).toMatchObject([
      { verb: 'cleanup', accepted: true },
    ]);
  });

  it('withdraws consent when the reported changes move at the recheck', async () => {
    server.preflight = deliveryPreflight([
      preflightRepo('api', { pendingDirty: true, pendingDirtyFiles: ['a'] }),
    ]);
    renderSheet();
    await removed();
    await userEvent.click(screen.getByRole('checkbox', { name: LOSS_ACK_LABEL }));
    server.preflight = deliveryPreflight([
      preflightRepo('api', { pendingDirty: true, pendingDirtyFiles: ['b'] }),
    ]);
    await userEvent.click(removeButton());
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: LOSS_ACK_LABEL })).not.toBeChecked(),
    );
    expect(within(await removed()).getByRole('listitem', { name: 'api' })).toHaveTextContent(
      'Changed since you reviewed this',
    );
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('reports a partial removal honestly with no per-repository retry', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(
      canonicalRejection({
        code: 'bad_request',
        class: 'blocking',
        title: 'Bad request',
        summary: 'Cleanup failed.',
        diagnostics: 'tools: remove worktree: permission denied',
      }),
    );
    const { onDelivered } = renderSheet();
    await removed();
    await userEvent.click(removeButton());
    const outcome = await screen.findByRole('region', { name: 'What Clean up did' });
    expect(within(outcome).getByRole('listitem', { name: 'tools' })).toHaveTextContent('Failed');
    expect(within(outcome).getByRole('listitem', { name: 'api' })).toHaveTextContent('Unknown');
    expect(screen.getByText(/Confirmed: none/)).toBeVisible();
    expect(screen.getByText(/there is no retry for a single repository/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Remove worktrees|Retry/ })).toBeNull();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(confirmedSteps(SERVER, DELIVERY_FEATURE_ID, 3)).toMatchObject([
      { verb: 'cleanup', accepted: false },
    ]);
    // A later attempt starts from a fresh impact review.
    const reads = mock.api.preflightCompletion.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Review again' }));
    await removed();
    expect(mock.api.preflightCompletion.mock.calls.length).toBeGreaterThan(reads);
    expect(removeButton()).toBeEnabled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('never confirms from a failed read; Retry reads again', async () => {
    mock.api.getFeature.mockRejectedValueOnce(canonicalRejection('E_IPC_UNREACHABLE'));
    renderSheet();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(removeButton()).toBeDisabled();
    await userEvent.click(retry);
    await removed();
    expect(removeButton()).toBeEnabled();
  });

  it('withholds the send when the check cannot be saved', async () => {
    mock.api.recordOperationCheck.mockRejectedValueOnce(
      canonicalRejection('E_OPERATION_CHECK_SAVE_FAILED'),
    );
    renderSheet();
    await removed();
    await userEvent.click(removeButton());
    expect(await screen.findByRole('button', { name: 'Retry saving' })).toBeVisible();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('never resends a stale rejection or an unknown outcome', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValueOnce(
      canonicalRejection({
        code: 'conflict',
        class: 'blocking',
        title: 'Conflict',
        summary: 'Conflict.',
        diagnostics: 'stale completion preflight: source revision is not current',
      }),
    );
    renderSheet();
    await removed();
    await userEvent.click(removeButton());
    expect(
      await screen.findByText(/Nothing was removed, and it will not be sent again/),
    ).toBeVisible();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('explains an unknown outcome', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    const { onDelivered } = renderSheet();
    await removed();
    await userEvent.click(removeButton());
    expect(await screen.findByText(/keeps this with Check again/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Remove worktrees' })).toBeNull();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });
});
