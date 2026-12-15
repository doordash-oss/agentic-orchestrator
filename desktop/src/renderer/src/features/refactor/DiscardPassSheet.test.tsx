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

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FeatureActionView,
  FeatureSnapshot,
  OperationCheck,
  OperationCheckRecordRequest,
} from '../../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../../test/agenticoMock';
import { canonicalRejection } from '../delivery/deliveryFixtures';
import { resetOperationLedgerForTests, unresolvedChecks } from '../operations/operationLedger';
import { DiscardPassSheet } from './DiscardPassSheet';
import { armAutoStart, autoStartIntent, resetPassAutoStartForTests } from './passAutoStart';

const PARENT = 'parent1234ef5678';
const CHILD = 'child1234ef567890';

function discardAction(worktrees: string[] = ['alpha · pass worktree']): FeatureActionView {
  return {
    id: 'discard',
    enabled: true,
    disabledReasons: [],
    impactPreview: {
      kind: 'child_discard',
      subject: { id: CHILD, name: 'Slop removal pass' },
      categories: [
        { key: 'sessions', label: 'Sessions stopped', items: [] },
        { key: 'worktrees', label: 'Disposable worktrees removed', items: worktrees },
        { key: 'branches', label: 'Temporary branches removed', items: ['agentico/slop'] },
      ],
      retained: ['Review configuration', 'Discarded history entry'],
    },
  };
}

function child(action: FeatureActionView = discardAction()): FeatureSnapshot {
  return featureSnapshot({
    id: CHILD,
    name: 'Slop removal pass',
    parentId: PARENT,
    status: 'Implementing',
    repos: ['alpha'],
    actions: [action],
  });
}

function parent(): FeatureSnapshot {
  return featureSnapshot({
    id: PARENT,
    name: 'Electron app',
    status: 'Published',
    activeChild: {
      id: CHILD,
      name: 'Slop removal pass',
      kind: 'refactor',
      displayToken: 'refactor:x',
      displayState: 'Active',
      pipeline: 'medium',
      status: 'Implementing',
      startedAt: '2026-12-15T10:00:00Z',
      cost: { totalUsd: 0, byPhase: {} },
      integrationState: 'pending',
      warnings: [],
    },
  });
}

let childRead: () => FeatureSnapshot;

function install() {
  const mock = installAgenticoMock();
  childRead = () => child();
  mock.api.getFeature.mockImplementation((id: string) =>
    Promise.resolve(id === CHILD ? childRead() : parent()),
  );
  mock.api.listSessions.mockResolvedValue([]);
  mock.api.preflightCompletion.mockRejectedValue(new Error('not inspectable'));
  mock.api.recordOperationCheck.mockImplementation((request: OperationCheckRecordRequest) =>
    Promise.resolve({
      ...request,
      recordedAt: '2026-12-15T10:00:00Z',
      status: 'pending',
    } as OperationCheck),
  );
  mock.api.clearOperationCheck.mockResolvedValue(undefined);
  window.agentico.updateOperationCheck = vi.fn(() => Promise.resolve(null));
  mock.api.discardRefactorChild.mockResolvedValue({
    childId: CHILD,
    result: 'Discarded.',
    status: 'completed',
  });
  return mock;
}

function renderSheet(onClose = vi.fn(), onSettled = vi.fn()) {
  render(
    <DiscardPassSheet
      serverKey="local"
      parentId={PARENT}
      parentName="Electron app"
      childId={CHILD}
      childName="Slop removal pass"
      pendingRequests={2}
      onClose={onClose}
      onSettled={onSettled}
    />,
  );
  return { onClose, onSettled };
}

beforeEach(() => {
  resetOperationLedgerForTests();
  resetPassAutoStartForTests();
});
afterEach(cleanup);

describe('DiscardPassSheet', () => {
  it('leads with irreversible loss, names both records and focuses Keep the pass', async () => {
    install();
    renderSheet();
    const dialog = screen.getByRole('dialog', { name: 'Discard pass' });
    expect(dialog).toHaveTextContent('This permanently removes the pass’s work');
    expect(within(dialog).getByRole('group', { name: 'Target' })).toHaveTextContent(
      'Electron app · kept',
    );
    await screen.findByText('alpha · pass worktree');
    expect(dialog).toHaveTextContent('2 waiting requests close unanswered.');
    expect(
      within(dialog).getByRole('region', { name: /Local changes by repository/ }),
    ).toHaveTextContent(/may be lost/);
    expect(within(dialog).getByRole('region', { name: 'Kept (2)' })).toHaveTextContent(
      'Discarded history entry',
    );
  });

  it('requires the acknowledgment and dispatches once with a minimal pending check', async () => {
    const mock = install();
    const { onSettled } = renderSheet();
    const user = userEvent.setup();
    await screen.findByText('alpha · pass worktree');
    const discard = screen.getByRole('button', { name: 'Discard pass' });
    expect(discard).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /may be lost/ }));
    await user.click(discard);
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
    expect(mock.api.discardRefactorChild).toHaveBeenCalledTimes(1);
    expect(mock.api.discardRefactorChild).toHaveBeenCalledWith({ childId: CHILD });
    expect(mock.api.recordOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ featureId: PARENT, passId: CHILD, effect: 'discard-pass' }),
    );
    expect(unresolvedChecks('local')).toHaveLength(0);
  });

  it('withdraws consent when the impact changes at confirmation and sends nothing', async () => {
    const mock = install();
    renderSheet();
    const user = userEvent.setup();
    await screen.findByText('alpha · pass worktree');
    await user.click(screen.getByRole('checkbox', { name: /may be lost/ }));
    childRead = () => child(discardAction(['alpha · pass worktree', 'beta · pass worktree']));
    await user.click(screen.getByRole('button', { name: 'Discard pass' }));
    await screen.findByText('beta · pass worktree');
    expect(screen.getByRole('checkbox', { name: /may be lost/ })).not.toBeChecked();
    expect(mock.api.discardRefactorChild).not.toHaveBeenCalled();
  });

  it('blocks a wrong-subject or missing preview and offers Refresh', async () => {
    install();
    const bare: FeatureActionView = { id: 'discard', enabled: true, disabledReasons: [] };
    childRead = () => child(bare);
    renderSheet();
    expect(await screen.findByText(/did not send what discarding this pass removes/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Discard pass' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible();
  });

  it('Keep sends nothing and releases a held automatic start', async () => {
    const mock = install();
    armAutoStart('local', PARENT, CHILD);
    const { onClose } = renderSheet();
    await screen.findByText('alpha · pass worktree');
    expect(autoStartIntent('local', CHILD)?.held).toBe(true);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Keep the pass' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock.api.discardRefactorChild).not.toHaveBeenCalled();
  });

  it('keeps an uncertain outcome checkable and never resends', async () => {
    const mock = install();
    mock.api.discardRefactorChild.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    renderSheet();
    const user = userEvent.setup();
    await screen.findByText('alpha · pass worktree');
    await user.click(screen.getByRole('checkbox', { name: /may be lost/ }));
    await user.click(screen.getByRole('button', { name: 'Discard pass' }));
    expect(await screen.findByText('Discard outcome unknown')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Discard pass' })).not.toBeInTheDocument();
    expect(mock.api.discardRefactorChild).toHaveBeenCalledTimes(1);
    expect(unresolvedChecks('local')).toHaveLength(1);
  });
});
