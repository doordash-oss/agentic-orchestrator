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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState, RepositoryState } from '../../../shared/ipc';
import {
  creationDefaults,
  installAgenticoMock,
  ipcError,
  mockRepoIdentity,
  readySnapshot,
} from '../test/agenticoMock';
import { CreateFeatureForm } from './CreateFeatureForm';

afterEach(cleanup);

const READY_LOCAL: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Runtime ready.',
  ownership: 'app-owned',
  kind: 'local',
  serverKey: 'local-1',
};

function repo(
  name: string,
  path: string,
  overrides: Partial<RepositoryState> = {},
): RepositoryState {
  return {
    name,
    path,
    valid: true,
    featureReady: true,
    identity: mockRepoIdentity(path),
    ...overrides,
  };
}

async function renderForm(mock: ReturnType<typeof installAgenticoMock>) {
  render(<CreateFeatureForm onCreated={vi.fn()} onClose={vi.fn()} />);
  await screen.findByRole('button', { name: 'Next: Confirm' });
  return { mock, user: userEvent.setup() };
}

describe('Describe: reviewing a local folder before saving it', () => {
  it('previews the server and full path and saves nothing until Use this folder', async () => {
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [repo('repo-a', '/work/space/repo-a')] }),
    });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/elsewhere/solo' });
    const { user } = await renderForm(mock);
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));

    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    const review = screen.getByRole('region', { name: 'Add this folder to the workspace?' });
    expect(within(review).getByText('this computer')).toBeVisible();
    expect(within(review).getByText('/work/elsewhere/solo')).toBeVisible();
    expect(review).toHaveTextContent(/saves this folder as a workspace root/);
    expect(review).toHaveTextContent(/after every relaunch/);
    expect(review).toHaveTextContent(/stays saved even if you cancel or a later step fails/);
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();

    await user.click(within(review).getByRole('button', { name: 'Cancel' }));
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Browse for folder' })).toHaveFocus(),
    );
  });

  it('keeps every input when the native picker is cancelled', async () => {
    const mock = installAgenticoMock({ connection: READY_LOCAL, defaults: creationDefaults() });
    const { user } = await renderForm(mock);
    await user.type(screen.getByLabelText('Name'), 'Keep me');
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));

    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();
    expect(screen.getByLabelText('Name')).toHaveValue('Keep me');
    expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
  });

  it('shows several discoveries in place, selects none and returns to the prior search', async () => {
    const existing = repo('repo-a', '/work/space/repo-a');
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [existing] }),
    });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/mono' });
    mock.api.addWorkspaceRoot.mockResolvedValue(
      readySnapshot({
        workspaceRoots: [{ path: '/work/mono', valid: true, cloneEligible: true }],
        repositories: [
          existing,
          repo('api', '/work/mono/api'),
          repo('web', '/work/mono/web', { featureReady: false }),
          repo('monolith', '/work/monolith'),
        ],
      }),
    );
    const { user } = await renderForm(mock);
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.type(screen.getByLabelText('Search repositories'), 'repo');

    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    await user.click(screen.getByRole('button', { name: 'Use this folder' }));

    expect(
      await screen.findByRole('heading', { name: /2 repositories in \/work\/mono$/ }),
    ).toBeVisible();
    // Only one is ready, and still nothing is selected for the author.
    expect(screen.getByText(/1 ready to use\. Also selected: repo-a\./)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /^api/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^web/ })).toBeDisabled();
    // A directory boundary: /work/monolith is not inside /work/mono.
    expect(screen.queryByRole('checkbox', { name: /monolith/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /repo-a/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Show all repositories' }));
    expect(screen.getByLabelText('Search repositories')).toHaveValue('repo');
    expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
  });

  it('selects exactly one ready discovery once and keeps earlier choices', async () => {
    const existing = repo('repo-a', '/work/space/repo-a');
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [existing] }),
    });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/solo' });
    mock.api.addWorkspaceRoot.mockResolvedValue(
      readySnapshot({
        workspaceRoots: [{ path: '/work/solo', valid: true, cloneEligible: true }],
        repositories: [existing, repo('solo', '/work/solo')],
      }),
    );
    const { user } = await renderForm(mock);
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    await user.click(screen.getByRole('button', { name: 'Use this folder' }));

    expect(await screen.findByRole('checkbox', { name: /^solo/ })).toBeChecked();
    expect(screen.getByText('Added solo and selected it.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show all repositories' }));
    expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
  });
});

describe('Describe: discovery states and save recovery', () => {
  it('offers preparation for a sole repository without commits instead of selecting it', async () => {
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [] }),
    });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/unborn' });
    mock.api.addWorkspaceRoot.mockResolvedValue(
      readySnapshot({
        workspaceRoots: [{ path: '/work/unborn', valid: true, cloneEligible: true }],
        repositories: [repo('unborn', '/work/unborn', { featureReady: false })],
      }),
    );
    const { user } = await renderForm(mock);
    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    await user.click(screen.getByRole('button', { name: 'Use this folder' }));

    expect(await screen.findByText(/unborn, but it has no commits yet/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /^unborn/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Create initial commit' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeVisible();
    expect(mock.api.initializeRepository).not.toHaveBeenCalled();
  });

  it('rechecks a failed save before offering it again, so a landed save is not repeated', async () => {
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [] }),
    });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/solo' });
    mock.api.addWorkspaceRoot.mockRejectedValue(ipcError('E_TIMEOUT', 'The request timed out.'));
    mock.api.getReadiness
      .mockRejectedValueOnce(ipcError('E_TIMEOUT', 'The request timed out.'))
      .mockResolvedValue(
        readySnapshot({
          workspaceRoots: [{ path: '/work/solo', valid: true, cloneEligible: true }],
          repositories: [repo('solo', '/work/solo')],
        }),
      );
    const { user } = await renderForm(mock);
    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    await user.click(screen.getByRole('button', { name: 'Use this folder' }));

    expect(
      await screen.findByText(/couldn’t confirm whether \/work\/solo was added/),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Use this folder' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Check again' }));

    expect(await screen.findByRole('checkbox', { name: /^solo/ })).toBeChecked();
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
  });

  it('drops a review when the server changes, so the path is never saved elsewhere', async () => {
    const mock = installAgenticoMock({ connection: READY_LOCAL, defaults: creationDefaults() });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/solo' });
    const { user } = await renderForm(mock);
    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    expect(screen.getByRole('region', { name: 'Add this folder to the workspace?' })).toBeVisible();

    act(() => mock.emitConnection({ ...READY_LOCAL, serverKey: 'local-2' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('region', { name: 'Add this folder to the workspace?' }),
      ).toBeNull(),
    );
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
  });

  it('keeps writing available while defaults load and tells the states apart', async () => {
    const mock = installAgenticoMock({ connection: READY_LOCAL });
    let resolveDefaults: (value: ReturnType<typeof creationDefaults>) => void = () => undefined;
    mock.api.getCreationDefaults.mockReturnValue(
      new Promise((resolve) => {
        resolveDefaults = resolve;
      }),
    );
    render(<CreateFeatureForm onCreated={vi.fn()} onClose={vi.fn()} />);
    const name = await screen.findByLabelText('Name');
    await waitFor(() => expect(name).toHaveFocus());
    const user = userEvent.setup();
    await user.type(name, 'Early');
    expect(screen.getByText(/You can keep writing meanwhile/)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Add your first repository' })).toBeNull();

    act(() => resolveDefaults(creationDefaults({ repositories: [] })));
    expect(await screen.findByRole('heading', { name: 'Add your first repository' })).toBeVisible();
    expect(name).toHaveValue('Early');
  });

  it('never presents a failed refresh as an empty workspace', async () => {
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [] }),
    });
    mock.api.getReadiness.mockRejectedValue(ipcError('E_TIMEOUT', 'The request timed out.'));
    await renderForm(mock);
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'config.changed' }));
    expect(await screen.findByText('Repository list unavailable')).toBeVisible();
    expect(screen.getByText(/this is not an empty workspace/)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Add your first repository' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});
