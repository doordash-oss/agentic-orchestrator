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
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ModelCatalogue,
  WorkspaceDefaults,
  WorkspaceDefaultsSaveRequest,
  WorkspaceDefaultsTarget,
} from '../../../../shared/ipc';
import { installAgenticoMock, mockWorkspaceDefaults } from '../../test/agenticoMock';
import {
  hasDirty,
  list as listDrafts,
  markDirty,
  resetSettingsDraftsForTests,
} from '../settings/settingsDrafts';
import { WorkspaceDefaultsEditor, type DefaultsOwner } from './WorkspaceDefaultsEditor';

afterEach(() => {
  cleanup();
  resetSettingsDraftsForTests();
});

const CATALOGUE: ModelCatalogue = {
  providerOrder: ['claude'],
  providerModels: {
    claude: [{ id: 'sonnet', displayName: 'Sonnet', effortCapabilities: ['low', 'high'] }],
  },
  phaseDefaults: { implementation: 'sonnet' },
  phaseProviderModels: { implementation: { claude: ['sonnet'] } },
};

const OWNER: DefaultsOwner = {
  serverKey: 'srv-a',
  name: 'Remote · Lab',
  status: 'ready',
  generation: 1,
};

function target(defaults: Partial<WorkspaceDefaults> = {}): WorkspaceDefaultsTarget {
  return {
    binding: { serverKey: 'srv-a', generation: 1 },
    defaults: mockWorkspaceDefaults(defaults),
    readAt: 1,
  };
}

function setup(read: () => WorkspaceDefaultsTarget = () => target()) {
  const mock = installAgenticoMock();
  mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
  mock.api.readWorkspaceDefaultsTarget.mockImplementation(() => Promise.resolve(read()));
  mock.api.saveWorkspaceDefaultsTarget.mockImplementation((request: WorkspaceDefaultsSaveRequest) =>
    Promise.resolve({ outcome: 'saved', target: target(request.defaults) }),
  );
  return mock;
}

async function ready() {
  await screen.findByRole('button', { name: 'Save changes' });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Implementation model' })).toBeEnabled(),
  );
}

const inquireness = (name: string) =>
  within(screen.getByRole('radiogroup', { name: 'Inquireness' })).getByRole('radio', {
    name: new RegExp(`^${name}`),
  });
const autoMode = (name: string) =>
  within(screen.getByRole('radiogroup', { name: 'Auto mode' })).getByRole('radio', {
    name: new RegExp(`^${name}`),
  });
const saveStatus = () =>
  screen.getAllByRole('status').find((el) => el.classList.contains('config-editor__status'));

describe('WorkspaceDefaultsEditor', () => {
  it('resets to the verified baseline without sending anything', async () => {
    const mock = setup();
    const user = userEvent.setup();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    expect(hasDirty('srv-a')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(inquireness('Medium')).toBeChecked();
    expect(hasDirty('srv-a')).toBe(false);
    expect(mock.api.saveWorkspaceDefaultsTarget).not.toHaveBeenCalled();
  });

  it('restores edits after the pane is left and reopened', async () => {
    setup();
    const user = userEvent.setup();
    const first = render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    first.unmount();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    expect(inquireness('High')).toBeChecked();
    expect(saveStatus()).toHaveTextContent('Unsaved changes');
  });

  it('keeps drafts per server and reminds quietly about the other one', async () => {
    setup();
    markDirty(
      { serverKey: 'srv-b', editor: 'workspace-defaults' },
      {
        baseline: target().defaults,
        draft: target({ inquireness: 'high' }).defaults,
        identity: 'workspace',
      },
      { label: 'Workspace defaults on Local' },
    );
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    expect(
      screen.getByText(/You also have unsaved changes in Workspace defaults on Local/),
    ).toBeVisible();
    expect(inquireness('Medium')).toBeChecked();
    expect(listDrafts('srv-b')).toHaveLength(1);
  });

  it('keeps the draft visible but paused while the server reconnects', async () => {
    const mock = setup();
    const user = userEvent.setup();
    const view = render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    view.rerender(<WorkspaceDefaultsEditor owner={{ ...OWNER, status: 'connecting' }} />);
    expect(saveStatus()).toHaveTextContent(/Paused while Remote · Lab reconnects/);
    expect(inquireness('High')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    view.rerender(<WorkspaceDefaultsEditor owner={{ ...OWNER, generation: 2 }} />);
    await waitFor(() => expect(mock.api.readWorkspaceDefaultsTarget).toHaveBeenCalledTimes(2));
    expect(inquireness('High')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('asks for consent before selecting skip permissions and needs a separate Save', async () => {
    const mock = setup();
    const user = userEvent.setup();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(autoMode('Dangerously Skip Permissions'));
    const dialog = screen.getByRole('dialog', { name: 'Dangerously Skip Permissions?' });
    expect(
      within(dialog).getByText(/Every feature on Remote · Lab set to Workspace default/),
    ).toBeVisible();
    expect(within(dialog).getByText('New features created on Remote · Lab')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(autoMode('Disabled')).toBeChecked();

    await user.click(autoMode('Dangerously Skip Permissions'));
    await user.click(screen.getByRole('button', { name: 'Confirm skip permissions' }));
    expect(autoMode('Dangerously Skip Permissions')).toBeChecked();
    expect(mock.api.saveWorkspaceDefaultsTarget).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mock.api.saveWorkspaceDefaultsTarget).toHaveBeenCalledTimes(1));
    const request = mock.api.saveWorkspaceDefaultsTarget.mock
      .calls[0]![0] as WorkspaceDefaultsSaveRequest;
    expect(request.defaults).toEqual(
      expect.objectContaining({ automaticReviewEnabled: false, dangerouslySkipPermissions: true }),
    );
    expect(request.expected.dangerouslySkipPermissions).toBe(false);
    await waitFor(() => expect(saveStatus()).toHaveTextContent(/^Saved\. New features copy/));
  });

  it('merges a save from another window and asks only about real conflicts', async () => {
    let current = target();
    const mock = setup(() => current);
    const user = userEvent.setup();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    current = target({ inquireness: 'none', muteFeatureInput: true });
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated' }));
    const review = await screen.findByRole('region', {
      name: 'Changed elsewhere while you were editing',
    });
    expect(within(review).getAllByRole('group')).toHaveLength(1);
    expect(screen.getByLabelText('Input alerts')).toHaveValue('muted');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await user.click(within(review).getByRole('radio', { name: 'Keep saved value' }));
    await user.click(within(review).getByRole('button', { name: 'Apply choices' }));
    expect(inquireness('None')).toBeChecked();
    expect(mock.api.saveWorkspaceDefaultsTarget).not.toHaveBeenCalled();
  });

  it('keeps unresolved conflicts through revalidation and pane navigation', async () => {
    let current = target();
    const mock = setup(() => current);
    const user = userEvent.setup();
    const first = render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    current = target({ inquireness: 'none' });
    for (const kind of ['config.updated', 'resync']) {
      await act(async () => mock.emitAppEvent({ type: 'invalidated', kind }));
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    }
    first.unmount();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    expect(
      screen.getByRole('region', { name: 'Changed elsewhere while you were editing' }),
    ).toBeVisible();
    expect(mock.api.saveWorkspaceDefaultsTarget).not.toHaveBeenCalled();
  });

  it('waits for a switching workspace to become ready before reading', async () => {
    const mock = setup();
    const view = render(<WorkspaceDefaultsEditor owner={{ ...OWNER, status: 'connecting' }} />);
    expect(mock.api.readWorkspaceDefaultsTarget).not.toHaveBeenCalled();
    view.rerender(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
  });

  it('checks the binding again after a stopped save without resubmitting', async () => {
    const mock = setup();
    mock.api.saveWorkspaceDefaultsTarget.mockResolvedValue({ outcome: 'target-changed' });
    const user = userEvent.setup();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mock.api.readWorkspaceDefaultsTarget).toHaveBeenCalledTimes(2));
    expect(mock.api.saveWorkspaceDefaultsTarget).toHaveBeenCalledTimes(1);
    expect(inquireness('High')).toBeChecked();
  });

  it('does not resurrect edits reset during an uncertain save', async () => {
    const mock = setup();
    mock.api.saveWorkspaceDefaultsTarget.mockRejectedValue(new Error('connection lost'));
    const user = userEvent.setup();
    const view = render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    await user.click(inquireness('High'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByRole('button', { name: 'Check saved values' });
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    view.unmount();
    render(<WorkspaceDefaultsEditor owner={OWNER} />);
    await ready();
    expect(inquireness('Medium')).toBeChecked();
  });
});
