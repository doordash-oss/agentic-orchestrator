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
import type { BulkPreview, FeatureSnapshot, OperationCheck } from '../../../../shared/ipc';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { resetOperationLedgerForTests } from '../operations/operationLedger';
import { BulkRecovery } from './BulkRecovery';
import {
  invalidateRecoveryScan,
  resetRecoveryScansForTests,
  setRecoveryServer,
} from './recoveryScans';
import { BULK_IDS, bulkPreviewOf, deferred, featureWith, orphan, scanOf } from './testFixtures';

beforeEach(() => setRecoveryServer('local'));
afterEach(() => {
  cleanup();
  resetRecoveryScansForTests();
  resetOperationLedgerForTests();
});

function renderBulk(props: Partial<Parameters<typeof BulkRecovery>[0]> = {}) {
  const onActiveChange = vi.fn();
  const onShowOrphan = vi.fn();
  render(
    <BulkRecovery
      serverKey="local"
      autoPreviewKey={1}
      orphanBusy={false}
      initialFocus
      onActiveChange={onActiveChange}
      onShowOrphan={onShowOrphan}
      {...props}
    />,
  );
  return { onActiveChange, onShowOrphan };
}

const runButton = () => screen.getByRole('button', { name: /^Run \d+ actions?$/ });

describe('BulkRecovery preview', () => {
  it('starts unchecked, excludes a live orphan with its PID, and keeps Run in step with the selection', async () => {
    const mock = installAgenticoMock();
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 3)));
    mock.api.scanRecovery.mockResolvedValue(
      scanOf('s1', [
        orphan({ featureId: BULK_IDS[1]!, key: `${BULK_IDS[1]}:alpha`, repoName: 'alpha' }),
      ]),
    );
    const { onShowOrphan } = renderBulk();
    const eligible = await screen.findByRole('list', { name: 'Features that can run' });
    expect(within(eligible).getAllByRole('checkbox')).toHaveLength(2);
    for (const box of within(eligible).getAllByRole('checkbox')) expect(box).not.toBeChecked();
    expect(runButton()).toBeDisabled();
    expect(runButton()).toHaveTextContent('Run 0 actions');
    expect(screen.getByText('Select at least one feature.')).toBeVisible();

    const excluded = screen.getByRole('list', { name: 'Excluded features' });
    expect(within(excluded).queryAllByRole('checkbox')).toHaveLength(0);
    expect(excluded).toHaveTextContent('Bulk 2');
    expect(excluded).toHaveTextContent('PID 4242');
    expect(excluded).toHaveTextContent('The feature is still running.');
    const user = userEvent.setup();
    await user.click(within(excluded).getByRole('button', { name: 'Show session' }));
    expect(onShowOrphan).toHaveBeenCalledWith(`${BULK_IDS[1]}:alpha`);

    await user.click(screen.getByRole('button', { name: 'Select all eligible' }));
    expect(runButton()).toHaveTextContent('Run 2 actions');
    expect(screen.getByText('2 of 2 selected')).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: 'Select Bulk 1 to resume' }));
    expect(runButton()).toHaveTextContent('Run 1 action');
    await user.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(runButton()).toBeDisabled();
    // A preview request alone never runs anything.
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('keeps preview facts readable but blocks Run when the orphan scan fails', async () => {
    const mock = installAgenticoMock();
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 1)));
    mock.api.scanRecovery.mockRejectedValue(ipcError('E_INTERNAL', 'The recovery scan failed.'));
    renderBulk();
    await screen.findByRole('list', { name: 'Features that can run' });
    expect(
      screen.getByText(/Couldn't check for live orphan sessions, so Run stays off/),
    ).toBeVisible();
    await userEvent
      .setup()
      .click(screen.getByRole('checkbox', { name: 'Select Bulk 1 to resume' }));
    expect(runButton()).toBeDisabled();
    expect(
      screen.getByText('Run needs a successful orphan scan. Run Fresh preview.'),
    ).toBeVisible();
  });

  it('goes stale after an orphan action and disables Run until a fresh preview', async () => {
    const mock = installAgenticoMock();
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 1)));
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    renderBulk();
    await userEvent
      .setup()
      .click(await screen.findByRole('checkbox', { name: 'Select Bulk 1 to resume' }));
    act(() => invalidateRecoveryScan('local', 'dispatched'));
    expect(screen.getByText(/An orphan action ran after this preview/)).toBeVisible();
    expect(runButton()).toBeDisabled();
  });

  it('shows confirmed empty and all-excluded distinctly', async () => {
    const mock = installAgenticoMock();
    const empty: BulkPreview = { previewId: 'p', eligible: [], excluded: [] };
    mock.api.bulkPreview.mockResolvedValueOnce(empty).mockResolvedValueOnce({
      ...empty,
      excluded: bulkPreviewOf().excluded,
    });
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    renderBulk();
    expect(
      await screen.findByText(/No features to resume or retry\. Nothing is stalled/),
    ).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Fresh preview' }));
    expect(await screen.findByText(/None of these features can run now/)).toBeVisible();
  });

  it('ignores an obsolete preview reply and never restores its selection', async () => {
    const mock = installAgenticoMock();
    const first = deferred<BulkPreview>();
    mock.api.bulkPreview
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(bulkPreviewOf(BULK_IDS.slice(0, 1)));
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    const { rerender } = render(
      <BulkRecovery
        serverKey="local"
        autoPreviewKey={1}
        orphanBusy={false}
        initialFocus
        onActiveChange={() => {}}
        onShowOrphan={() => {}}
      />,
    );
    rerender(
      <BulkRecovery
        serverKey="local"
        autoPreviewKey={2}
        orphanBusy={false}
        initialFocus
        onActiveChange={() => {}}
        onShowOrphan={() => {}}
      />,
    );
    await screen.findByRole('checkbox', { name: 'Select Bulk 1 to resume' });
    await act(async () => first.resolve(bulkPreviewOf(BULK_IDS)));
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  });
});

describe('BulkRecovery queue', () => {
  it('runs five selected rows in order and reconciles a cancel during the fourth check', async () => {
    const mock = installAgenticoMock();
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf());
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    const fourth = deferred<FeatureSnapshot>();
    mock.api.getFeature.mockImplementation(async (id: string) => {
      const index = BULK_IDS.indexOf(id);
      if (index === 3) return fourth.promise;
      return featureWith(id, index % 2 === 0 ? 'resume' : 'retry', index !== 2);
    });
    mock.api.dispatchFeatureAction.mockImplementation(
      async ({ featureId }: { featureId: string }) => {
        if (featureId === BULK_IDS[1])
          throw ipcError('E_CONFLICT', 'Retry was rejected.', { title: 'Retry rejected' });
        return { result: 'accepted' };
      },
    );
    const { onActiveChange } = renderBulk();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Select all eligible' }));
    await user.click(runButton());
    expect(onActiveChange).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledWith(BULK_IDS[3]));
    expect(screen.getByText(/Checking 4 of 5 · Bulk 4/)).toBeVisible();
    const cancel = screen.getByRole('button', { name: 'Cancel after current' });
    await user.click(cancel);
    expect(screen.getByRole('button', { name: 'Cancelling after current…' })).toBeDisabled();
    expect(screen.getByText(/Cancel requested/)).toBeInTheDocument();
    await act(async () => fourth.resolve(featureWith(BULK_IDS[3]!, 'retry')));

    const summary = await screen.findByRole('region', { name: 'Outcome' });
    const tally = within(summary).getByRole('group', { name: 'Selected features by outcome' });
    expect(tally).toHaveTextContent('5 selected');
    const cell = (label: string) => within(tally).getByText(label).closest('div')!;
    expect(cell('Succeeded')).toHaveTextContent('1');
    expect(cell('Failed')).toHaveTextContent('1');
    expect(cell('Ineligible')).toHaveTextContent('1');
    expect(cell('Not started')).toHaveTextContent('2');
    expect(summary).toHaveTextContent('Cancelled after the current feature.');
    expect(summary).toHaveTextContent('Not selected: 0 · Excluded before running: 1');
    expect(mock.api.dispatchFeatureAction.mock.calls.map(([r]) => r.featureId)).toEqual([
      BULK_IDS[0],
      BULK_IDS[1],
    ]);
    expect(screen.getByText('Retry rejected')).toBeVisible();
    expect(screen.getByText('Already running again.')).toBeVisible();
    expect(onActiveChange).toHaveBeenLastCalledWith(false);
    await waitFor(() =>
      expect(within(summary).getByRole('heading', { name: 'Outcome' })).toHaveFocus(),
    );
    // Starting again needs a fresh, unchecked preview.
    expect(screen.queryByRole('button', { name: /^Run / })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Fresh preview' }));
    await screen.findByText('0 of 5 selected');
  });

  it('stops on a timed-out dispatch, marks it unconfirmed and leaves the rest not started', async () => {
    const mock = installAgenticoMock();
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 3)));
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    mock.api.getFeature.mockImplementation(async (id: string) =>
      featureWith(id, BULK_IDS.indexOf(id) % 2 === 0 ? 'resume' : 'retry'),
    );
    mock.api.dispatchFeatureAction.mockRejectedValue(ipcError('E_REQUEST_TIMEOUT', 'Timed out.'));
    renderBulk();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Select all eligible' }));
    await user.click(runButton());
    const summary = await screen.findByRole('region', { name: 'Outcome' });
    expect(summary).toHaveTextContent('did not confirm its outcome');
    expect(summary).toHaveTextContent('1 unconfirmed');
    expect(screen.getByText(/Failed · outcome unconfirmed/)).toBeVisible();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });
});

describe('BulkRecovery saved operation checks', () => {
  function savedCheck(featureId: string): OperationCheck {
    return {
      id: '33333333-3333-4333-8333-333333333333',
      serverKey: 'local',
      featureId,
      sourceRun: 1,
      effect: 'stop',
      recordedAt: '2026-12-15T10:00:00.000Z',
      status: 'uncertain',
      error: { code: 'E_REQUEST_TIMEOUT', title: 'Request timed out', summary: 'Maybe stopped.' },
    };
  }

  it('reads the saved checks when opened directly and never resumes a feature with one unresolved', async () => {
    const mock = installAgenticoMock();
    // After a relaunch only Recovery is open: nothing else has read the checks.
    mock.api.listOperationChecks.mockResolvedValue([savedCheck(BULK_IDS[0]!)]);
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 2)));
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    mock.api.getFeature.mockImplementation(async (id: string) =>
      featureWith(id, BULK_IDS.indexOf(id) % 2 === 0 ? 'resume' : 'retry'),
    );
    renderBulk();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Select all eligible' }));
    await user.click(runButton());
    const summary = await screen.findByRole('region', { name: 'Outcome' });
    expect(summary).toHaveTextContent('Finished.');
    expect(screen.getByText(/has an unconfirmed outcome/)).toBeVisible();
    expect(mock.api.listOperationChecks).toHaveBeenCalledWith('local');
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: BULK_IDS[1],
      action: 'retry',
    });
  });

  it('keeps Run off after a failed read and offers a Retry that reads again', async () => {
    const mock = installAgenticoMock();
    mock.api.listOperationChecks
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'The saved checks could not be read.'))
      .mockResolvedValue([]);
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 1)));
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    mock.api.getFeature.mockImplementation(async (id: string) => featureWith(id, 'resume'));
    renderBulk();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'Select Bulk 1 to resume' }));
    expect(
      await screen.findByText(/Couldn't read this server's saved operation checks/),
    ).toBeVisible();
    expect(runButton()).toBeDisabled();
    expect(
      screen.getByText('Run needs the saved operation checks. Retry reading them.'),
    ).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(runButton()).toBeEnabled());
    expect(screen.queryByText(/Couldn't read this server's saved operation checks/)).toBeNull();
    await user.click(runButton());
    await screen.findByRole('region', { name: 'Outcome' });
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: BULK_IDS[0],
      action: 'resume',
    });
  });
});
