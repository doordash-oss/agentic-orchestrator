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

const READY_REMOTE: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Runtime ready.',
  ownership: 'external',
  kind: 'remote',
  serverName: 'build-box',
  serverKey: 'remote-1',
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
  await screen.findByRole('button', { name: 'Next: Describe' });
  return { mock, user: userEvent.setup() };
}

describe('Repositories: reviewing a local folder before saving it', () => {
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
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Keep me');
    await user.click(screen.getByRole('button', { name: 'Back' }));

    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Keep me');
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
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledWith('/work/solo');
    expect(mock.api.initRepository).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Choose repositories' })).toBeVisible();
    expect(screen.getByText('Added solo and selected it.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show all repositories' }));
    expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
  });
});

describe('Repositories: discovery states and save recovery', () => {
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

  it('distinguishes loading repositories from an empty workspace', async () => {
    const mock = installAgenticoMock({ connection: READY_LOCAL });
    let resolveDefaults: (value: ReturnType<typeof creationDefaults>) => void = () => undefined;
    mock.api.getCreationDefaults.mockReturnValue(
      new Promise((resolve) => {
        resolveDefaults = resolve;
      }),
    );
    render(<CreateFeatureForm onCreated={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/Loading creation defaults/)).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Add your first repository' })).toBeNull();

    act(() => resolveDefaults(creationDefaults({ repositories: [] })));
    expect(await screen.findByRole('heading', { name: 'Add your first repository' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Browse for folder' })).toBeVisible();
    expect(screen.queryByLabelText('Search repositories')).toBeNull();
    expect(screen.queryByText(/No repositories match/)).toBeNull();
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

describe('Repositories: remote folder lookup', () => {
  const catalog = [
    repo('api', '/srv/work/api'),
    repo('workshop', '/srv/workshop'),
    repo('deep', '/srv/work/group/deep'),
  ];

  it('rejects relative and traversal paths in place', async () => {
    const mock = installAgenticoMock({
      connection: READY_REMOTE,
      defaults: creationDefaults({ repositories: catalog }),
    });
    const { user } = await renderForm(mock);
    const input = screen.getByLabelText('Folder path on the server');
    await user.type(input, 'srv/work');
    await user.click(screen.getByRole('button', { name: 'Find repositories' }));
    expect(input).toHaveAccessibleDescription(/starting with \//);
    await user.clear(input);
    await user.type(input, '/srv/work/../etc');
    await user.click(screen.getByRole('button', { name: 'Find repositories' }));
    expect(input).toHaveAccessibleDescription(/Remove “.” and “..” segments/);
    expect(mock.api.getReadiness).not.toHaveBeenCalled();
  });

  it('matches the folder and descendants at directory boundaries without changing roots', async () => {
    const mock = installAgenticoMock({
      connection: READY_REMOTE,
      defaults: creationDefaults({ repositories: catalog }),
    });
    mock.api.getReadiness.mockResolvedValue(readySnapshot({ repositories: catalog }));
    const { user } = await renderForm(mock);
    await user.type(screen.getByLabelText('Folder path on the server'), '/srv/work/');
    await user.click(screen.getByRole('button', { name: 'Find repositories' }));

    expect(
      await screen.findByRole('heading', { name: /2 repositories in \/srv\/work$/ }),
    ).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /^api/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^deep/ })).not.toBeChecked();
    expect(screen.queryByRole('checkbox', { name: /workshop/ })).toBeNull();
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
    expect(mock.api.pickWorkspaceDirectory).not.toHaveBeenCalled();
    expect(mock.api.initRepository).not.toHaveBeenCalled();
  });

  it('selects a sole ready match and explains an empty result with next actions', async () => {
    const mock = installAgenticoMock({
      connection: READY_REMOTE,
      defaults: creationDefaults({ repositories: catalog }),
    });
    mock.api.getReadiness.mockResolvedValue(readySnapshot({ repositories: catalog }));
    const { user } = await renderForm(mock);
    const input = screen.getByLabelText('Folder path on the server');
    await user.type(input, '/srv/workshop{Enter}');
    expect(await screen.findByRole('checkbox', { name: /^workshop/ })).toBeChecked();
    expect(screen.getByText('Found workshop and selected it.')).toBeVisible();

    await user.clear(input);
    await user.type(input, '/srv/nothing{Enter}');
    expect(await screen.findByRole('heading', { name: 'No repository found' })).toBeVisible();
    expect(screen.getByText(/ask the administrator to add a root/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit path' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Initialize it as a repository/ })).toBeNull();
    // The earlier selection survives a miss, and the full list is back.
    expect(screen.getByRole('checkbox', { name: /^workshop/ })).toBeChecked();
  });

  it('never treats a failed read as an empty folder', async () => {
    const mock = installAgenticoMock({
      connection: READY_REMOTE,
      defaults: creationDefaults({ repositories: catalog }),
    });
    mock.api.getReadiness.mockRejectedValue(ipcError('E_TIMEOUT', 'The request timed out.'));
    const { user } = await renderForm(mock);
    await user.type(screen.getByLabelText('Folder path on the server'), '/srv/nothing{Enter}');
    expect(await screen.findByText('The request timed out.')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'No repository found' })).toBeNull();
  });
});

describe('Repositories: initializing an empty local folder', () => {
  function emptyFolderMock(roots: string[] = []) {
    const mock = installAgenticoMock({
      connection: READY_LOCAL,
      defaults: creationDefaults({ repositories: [] }),
    });
    const folderRoots = [...roots, '/work/space/fresh'].map((path) => ({
      path,
      valid: true,
      cloneEligible: true,
    }));
    const folderOnly = readySnapshot({ workspaceRoots: folderRoots });
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/space/fresh' });
    mock.api.addWorkspaceRoot.mockResolvedValueOnce(folderOnly).mockResolvedValueOnce(
      readySnapshot({
        workspaceRoots: [...folderRoots, { path: '/work/space', valid: true, cloneEligible: true }],
        repositories: [repo('sibling', '/work/space/sibling')],
      }),
    );
    return { mock, folderOnly, folderRoots };
  }

  async function openConsent(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: 'Browse for folder' }));
    await user.click(screen.getByRole('button', { name: 'Use this folder' }));
    await user.click(await screen.findByRole('button', { name: /Initialize it as a repository/ }));
    return screen.getByRole('dialog', { name: 'Initialize a new repository?' });
  }

  it('names the temporary parent in one confirmation and declining changes nothing', async () => {
    const { mock, folderOnly } = emptyFolderMock();
    mock.api.getReadiness.mockResolvedValue(folderOnly);
    const { user } = await renderForm(mock);
    const dialog = await openConsent(user);

    expect(dialog).toHaveTextContent('this computer');
    expect(dialog).toHaveTextContent('/work/space/fresh');
    expect(dialog).toHaveTextContent(/must be empty/);
    expect(dialog).toHaveTextContent(/Git’s initial branch/);
    expect(dialog).toHaveTextContent(/One empty commit is made with Agentico’s identity/);
    expect(within(dialog).getByText('/work/space')).toBeVisible();
    expect(dialog).toHaveTextContent(/Other repositories in that parent may appear/);
    expect(dialog).toHaveTextContent(/removes the parent again/);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(mock.api.initRepository).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Initialize it as a repository/ })).toBeVisible();
  });

  it('initializes only after consent and removes the temporary parent on success', async () => {
    const { mock, folderOnly, folderRoots } = emptyFolderMock();
    const initialized = readySnapshot({
      workspaceRoots: folderRoots,
      repositories: [repo('fresh', '/work/space/fresh')],
    });
    mock.api.getReadiness.mockResolvedValueOnce(folderOnly).mockResolvedValue(initialized);
    mock.api.initRepository.mockResolvedValue(initialized);
    mock.api.removeWorkspaceRoot.mockResolvedValue(initialized);

    const { user } = await renderForm(mock);
    const dialog = await openConsent(user);
    expect(mock.api.initRepository).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));

    expect(await screen.findByRole('checkbox', { name: /^fresh/ })).toBeChecked();
    expect(mock.api.removeWorkspaceRoot).toHaveBeenCalledWith('/work/space');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('runs once, selects only the verified target and flags an unverified cleanup', async () => {
    const { mock, folderOnly, folderRoots } = emptyFolderMock();
    const target = repo('fresh', '/work/space/fresh');
    const withParent = readySnapshot({
      workspaceRoots: [...folderRoots, { path: '/work/space', valid: true, cloneEligible: true }],
      repositories: [target, repo('sibling', '/work/space/sibling')],
    });
    mock.api.getReadiness.mockResolvedValueOnce(folderOnly).mockResolvedValue(withParent);
    let finishInit: () => void = () => undefined;
    mock.api.initRepository.mockReturnValue(
      new Promise((resolve) => {
        finishInit = () => resolve(withParent);
      }),
    );
    mock.api.removeWorkspaceRoot.mockRejectedValue(ipcError('E_TIMEOUT', 'The request timed out.'));
    const { user } = await renderForm(mock);
    const dialog = await openConsent(user);
    await user.dblClick(within(dialog).getByRole('button', { name: 'Initialize repository' }));
    await waitFor(() => expect(mock.api.initRepository).toHaveBeenCalledTimes(1));
    act(() => finishInit());

    expect(await screen.findByRole('checkbox', { name: /^fresh/ })).toBeChecked();
    expect(mock.api.initRepository).toHaveBeenCalledWith({
      path: '/work/space/fresh',
      consent: true,
    });
    expect(mock.api.addWorkspaceRoot).toHaveBeenLastCalledWith('/work/space');
    const title = 'A temporary workspace root may still be configured';
    const warning = screen.getByRole('heading', { name: title }).parentElement as HTMLElement;
    expect(within(warning).getByText('/work/space')).toBeVisible();
    expect(within(warning).getByRole('button', { name: 'Check again' })).toBeVisible();
    // A sibling the temporary parent exposed is never selected.
    await user.click(screen.getByRole('button', { name: 'Show all repositories' }));
    expect(screen.getByRole('checkbox', { name: /^sibling/ })).not.toBeChecked();

    mock.api.removeWorkspaceRoot.mockResolvedValue(
      readySnapshot({ workspaceRoots: folderRoots, repositories: [target] }),
    );
    await user.click(within(warning).getByRole('button', { name: 'Remove /work/space' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: title })).toBeNull());
    expect(mock.api.initRepository).toHaveBeenCalledTimes(1);
  });

  it('reuses a configured ancestor instead of adding a temporary parent', async () => {
    const { mock, folderRoots } = emptyFolderMock(['/work']);
    const covered = readySnapshot({ workspaceRoots: folderRoots });
    mock.api.getReadiness.mockResolvedValueOnce(covered).mockResolvedValue(
      readySnapshot({
        workspaceRoots: folderRoots,
        repositories: [repo('fresh', '/work/space/fresh')],
      }),
    );
    mock.api.initRepository.mockResolvedValue(covered);
    const { user } = await renderForm(mock);
    const dialog = await openConsent(user);
    expect(dialog).not.toHaveTextContent(/Other repositories in that parent/);
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));

    expect(await screen.findByRole('checkbox', { name: /^fresh/ })).toBeChecked();
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(mock.api.removeWorkspaceRoot).not.toHaveBeenCalled();
  });

  it('shows a refusal at the target and keeps the reviewed root for correction', async () => {
    const { mock, folderOnly } = emptyFolderMock();
    mock.api.getReadiness.mockResolvedValue(folderOnly);
    mock.api.removeWorkspaceRoot.mockResolvedValue(folderOnly);
    mock.api.initRepository.mockRejectedValue(
      ipcError('directory_not_empty', 'The directory is not empty and is not a git repository.', {
        title: 'Directory not empty',
        remediation: 'Choose an empty folder or an existing repository.',
      }),
    );
    const { user } = await renderForm(mock);
    const dialog = await openConsent(user);
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('directory_not_empty');
    expect(alert).toHaveTextContent(/choose an empty folder/i);
    expect(screen.getByText('Nothing was changed at /work/space/fresh')).toBeVisible();
    expect(mock.api.removeWorkspaceRoot).toHaveBeenCalledWith('/work/space');
    expect(
      screen.queryByRole('heading', { name: 'A temporary workspace root may still be configured' }),
    ).toBeNull();
    expect(screen.getByRole('button', { name: /Initialize it as a repository/ })).toBeEnabled();
    expect(mock.api.initRepository).toHaveBeenCalledTimes(1);
  });
});
