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

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { OrphanSessions } from './OrphanSessions';
import { resetRecoveryScansForTests, setRecoveryServer } from './recoveryScans';
import { deadOrphan, orphan, scanOf } from './testFixtures';

beforeEach(() => setRecoveryServer('local'));
afterEach(() => {
  cleanup();
  resetRecoveryScansForTests();
});

function renderSection() {
  render(
    <OrphanSessions serverKey="local" queueActive={false} initialFocus onBusyChange={() => {}} />,
  );
}

async function openKill(user: ReturnType<typeof userEvent.setup>, index = 0) {
  const list = await screen.findByRole('list', { name: 'Orphan session rows' });
  const trigger = within(within(list).getAllByRole('listitem')[index]!).getByRole('button', {
    name: 'Kill',
  });
  await user.click(trigger);
  return { trigger, dialog: await screen.findByRole('dialog', { name: 'Confirm Kill' }) };
}

describe('Kill confirmation', () => {
  it('names the live process and its effects, focuses Cancel first, and Escape returns to the trigger without dispatch', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [orphan()]));
    renderSection();
    const user = userEvent.setup();
    const { trigger, dialog } = await openKill(user);
    expect(dialog).toHaveTextContent('Kill this running session?');
    expect(dialog).toHaveTextContent('Live target');
    expect(dialog).toHaveTextContent('repo-a');
    expect(dialog).toHaveTextContent('implement · iteration 2');
    expect(dialog).toHaveTextContent('PID 4242');
    expect(dialog).toHaveTextContent('is marked Interrupted');
    expect(dialog).toHaveTextContent('nothing is relaunched');
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    await screen.findByRole('dialog', { name: 'Confirm Kill' });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(cancel).toHaveFocus();
    // Tab stays inside the confirmation.
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Kill session' })).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Confirm Kill' })).not.toBeInTheDocument();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(trigger).toHaveFocus();
    expect(mock.api.executeRecovery).not.toHaveBeenCalled();
  });

  it('describes clearing a stopped session without a PID', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [deadOrphan()]));
    renderSection();
    const { dialog } = await openKill(userEvent.setup());
    expect(dialog).toHaveTextContent('Kill this stopped session?');
    expect(dialog).toHaveTextContent('Kill clears the recorded session state');
    expect(dialog).not.toHaveTextContent('PID 5353');
  });

  it('rechecks at confirmation: a changed PID requires a fresh review, then submits once with the new snapshot', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockResolvedValueOnce(scanOf('s2', [orphan({ pid: 7777 })]))
      .mockResolvedValueOnce(scanOf('s3', [orphan({ pid: 7777 })]));
    mock.api.executeRecovery.mockResolvedValue({ result: 'recovery executed' });
    renderSection();
    const user = userEvent.setup();
    const { dialog } = await openKill(user);
    await user.click(within(dialog).getByRole('button', { name: 'Kill session' }));
    expect(await within(dialog).findByText(/The PID changed from 4242 to 7777/)).toBeVisible();
    expect(dialog).toHaveTextContent('PID 7777');
    expect(mock.api.executeRecovery).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Kill session' }));
    expect(
      await screen.findByText(/Kill accepted — the session is being cleaned up/),
    ).toBeVisible();
    expect(mock.api.executeRecovery).toHaveBeenCalledTimes(1);
    expect(mock.api.executeRecovery).toHaveBeenCalledWith({
      snapshotId: 's3',
      actions: { [orphan().key]: 'kill' },
    });
    expect(screen.queryByRole('dialog', { name: 'Confirm Kill' })).not.toBeInTheDocument();
  });

  it('refuses a target that disappeared and only offers Cancel', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockResolvedValueOnce(scanOf('s2', []));
    renderSection();
    const user = userEvent.setup();
    const { dialog } = await openKill(user);
    await user.click(within(dialog).getByRole('button', { name: 'Kill session' }));
    expect(await within(dialog).findByText(/no longer in the scan/)).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: 'Kill session' })).not.toBeInTheDocument();
    expect(mock.api.executeRecovery).not.toHaveBeenCalled();
  });

  it('keeps the dialog and sends nothing when the confirmation check fails', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(scanOf('s1', [orphan()]))
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'The recovery scan failed.'));
    renderSection();
    const user = userEvent.setup();
    const { dialog } = await openKill(user);
    await user.click(within(dialog).getByRole('button', { name: 'Kill session' }));
    expect(await within(dialog).findByText(/Nothing was sent/)).toBeVisible();
    expect(mock.api.executeRecovery).not.toHaveBeenCalled();
  });
});
