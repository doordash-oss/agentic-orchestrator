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

/**
 * Settings › Workspace roots: picking a folder is reviewed before it is
 * saved, an empty saved folder offers the shared initialization decision,
 * and a temporary parent whose removal cannot be verified stays flagged.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsPaneHost } from './SettingsPaneHost';
import { installAgenticoMock, ipcError, readySnapshot } from '../../test/agenticoMock';
import type { ConnectionState, ReadinessSnapshot, RepositoryState } from '../../../../shared/ipc';

afterEach(cleanup);

const LOCAL = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'external',
  kind: 'local',
  serverKey: 'a'.repeat(32),
  serverName: 'Laptop',
} as const;

const root = (path: string) => ({ path, valid: true, cloneEligible: true });
const repo = (name: string, path: string): RepositoryState => ({
  name,
  path,
  valid: true,
  featureReady: true,
});

function snapshot(roots: string[], repositories: RepositoryState[] = []): ReadinessSnapshot {
  return readySnapshot({ workspaceRoots: roots.map(root), repositories });
}

function setup(initial: ReadinessSnapshot) {
  const mock = installAgenticoMock({ connection: LOCAL, readiness: initial });
  render(<SettingsPaneHost pane="workspace-roots" />);
  return mock;
}

async function rootsSection() {
  return screen.findByRole('region', { name: 'Workspace roots' });
}

describe('Settings: adding a workspace root', () => {
  it('reviews the picked folder and saves only on Add this folder', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/work/a']));
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/b' });
    mock.api.addWorkspaceRoot.mockResolvedValue(
      snapshot(['/work/a', '/work/b'], [repo('lib', '/work/b/lib')]),
    );
    const section = await rootsSection();
    await user.click(await within(section).findByRole('button', { name: 'Add workspace root' }));
    const review = await screen.findByRole('region', {
      name: 'Add this folder to the workspace?',
    });
    expect(review).toHaveTextContent('this computer (Laptop)');
    expect(review).toHaveTextContent('/work/b');
    expect(review).toHaveTextContent(/after every relaunch/);
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
    await user.click(within(review).getByRole('button', { name: 'Add this folder' }));
    await waitFor(() => expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Discovery found 1 repository in it/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();
  });

  it('cancelling the picker or the review keeps roots and returns focus to Add', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/work/a']));
    const section = await rootsSection();
    const add = await within(section).findByRole('button', { name: 'Add workspace root' });
    await user.click(add);
    await waitFor(() => expect(mock.api.pickWorkspaceDirectory).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();

    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/b' });
    await user.click(add);
    const review = await screen.findByRole('region', {
      name: 'Add this folder to the workspace?',
    });
    await user.click(within(review).getByRole('button', { name: 'Cancel' }));
    expect(add).toHaveFocus();
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
  });

  it('keeps the last list with a stale note when a refresh fails', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/work/a']));
    await screen.findAllByText('/work/a');
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/b' });
    mock.api.addWorkspaceRoot.mockRejectedValue(ipcError('E_NOT_CONNECTED', 'Not connected.'));
    mock.api.getReadiness.mockRejectedValue(ipcError('E_NOT_CONNECTED', 'Not connected.'));
    const section = await rootsSection();
    await user.click(await within(section).findByRole('button', { name: 'Add workspace root' }));
    await user.click(await screen.findByRole('button', { name: 'Add this folder' }));
    // The outcome is unknown: a recheck is offered, not a second save.
    expect(await screen.findByText(/couldn’t confirm whether \/work\/b was added/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add this folder' })).toBeNull();
    expect(screen.getAllByText('/work/a').length).toBeGreaterThan(0);
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
  });
});

describe('Settings: a failed refresh', () => {
  it('keeps the known roots with a stale note and Retry', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/work/a']));
    await screen.findAllByText('/work/a');
    mock.api.getReadiness.mockRejectedValueOnce(ipcError('E_NOT_CONNECTED', 'Not connected.'));
    mock.emitAppEvent({ type: 'invalidated', kind: 'config.changed' });
    expect(await screen.findByText(/Showing the last list Agentico read/)).toBeVisible();
    expect(screen.getAllByText('/work/a').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Showing the last list/)).toBeNull());
  });
});

describe('Settings: an empty saved folder', () => {
  async function addEmpty(
    user: ReturnType<typeof userEvent.setup>,
    mock: ReturnType<typeof setup>,
  ) {
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/new' });
    mock.api.addWorkspaceRoot.mockResolvedValue(snapshot(['/work/new']));
    const section = await rootsSection();
    await user.click(await within(section).findByRole('button', { name: 'Add workspace root' }));
    await user.click(await screen.findByRole('button', { name: 'Add this folder' }));
    return screen.findByRole('region', { name: 'No repository in this folder' });
  }

  it('offers initialization with the temporary parent named and runs it once', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot([]));
    const panel = await addEmpty(user, mock);
    expect(panel).toHaveTextContent('/work/new');

    mock.api.getReadiness.mockResolvedValue(snapshot(['/work/new']));
    mock.api.addWorkspaceRoot.mockResolvedValue(snapshot(['/work/new', '/work']));
    mock.api.initRepository.mockResolvedValue(
      snapshot(['/work/new', '/work'], [repo('new', '/work/new')]),
    );
    mock.api.removeWorkspaceRoot.mockResolvedValue(
      snapshot(['/work/new'], [repo('new', '/work/new')]),
    );
    await user.click(within(panel).getByRole('button', { name: 'Initialize it as a repository…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Initialize a new repository?' });
    expect(dialog).toHaveTextContent('this computer (Laptop)');
    expect(dialog).toHaveTextContent('/work/new');
    // The parent is not configured, so it is named in the same confirmation.
    expect(dialog).toHaveTextContent(/adds its parent as a workspace root/);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    mock.api.getReadiness.mockResolvedValueOnce(snapshot(['/work/new']));
    mock.api.getReadiness.mockResolvedValue(snapshot(['/work/new'], [repo('new', '/work/new')]));
    const confirm = within(dialog).getByRole('button', { name: 'Initialize repository' });
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mock.api.initRepository).toHaveBeenCalledTimes(1);
    expect(mock.api.initRepository).toHaveBeenCalledWith({ path: '/work/new', consent: true });
    expect(mock.api.removeWorkspaceRoot).toHaveBeenCalledWith('/work');
    expect(await screen.findByText(/Initialized \/work\/new on this computer/)).toBeVisible();
  });

  it('declining leaves the root and creates nothing', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot([]));
    const panel = await addEmpty(user, mock);
    await user.click(within(panel).getByRole('button', { name: 'Initialize it as a repository…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Initialize a new repository?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.api.initRepository).not.toHaveBeenCalled();
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: 'No repository in this folder' })).toBeVisible();
  });

  it('flags a temporary parent whose removal cannot be verified and never reruns initialization', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot([]));
    const panel = await addEmpty(user, mock);
    mock.api.getReadiness.mockResolvedValue(snapshot(['/work/new']));
    mock.api.addWorkspaceRoot.mockResolvedValue(snapshot(['/work/new', '/work']));
    mock.api.initRepository.mockResolvedValue(
      snapshot(['/work/new', '/work'], [repo('new', '/work/new')]),
    );
    mock.api.removeWorkspaceRoot.mockRejectedValue(ipcError('E_NOT_CONNECTED', 'Not connected.'));
    await user.click(within(panel).getByRole('button', { name: 'Initialize it as a repository…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Initialize a new repository?' });
    mock.api.getReadiness.mockResolvedValueOnce(snapshot(['/work/new']));
    mock.api.getReadiness.mockResolvedValue(
      snapshot(['/work/new', '/work'], [repo('new', '/work/new')]),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));
    const warning = await screen.findByRole('region', {
      name: 'Temporary workspace root may still be configured',
    });
    expect(warning).toHaveTextContent('/work');
    // The verified result stays usable.
    expect(await screen.findByText(/Initialized \/work\/new/)).toBeVisible();

    mock.api.removeWorkspaceRoot.mockResolvedValue(
      snapshot(['/work/new'], [repo('new', '/work/new')]),
    );
    await user.click(within(warning).getByRole('button', { name: 'Remove /work' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('region', { name: 'Temporary workspace root may still be configured' }),
      ).toBeNull(),
    );
    expect(mock.api.initRepository).toHaveBeenCalledTimes(1);
  });

  it('shows a refusal at the panel and keeps the folder editable', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/work']));
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/full' });
    mock.api.addWorkspaceRoot.mockResolvedValue(snapshot(['/work', '/work/full']));
    const section = await rootsSection();
    await user.click(await within(section).findByRole('button', { name: 'Add workspace root' }));
    await user.click(await screen.findByRole('button', { name: 'Add this folder' }));
    const panel = await screen.findByRole('region', { name: 'No repository in this folder' });
    mock.api.getReadiness.mockResolvedValue(snapshot(['/work', '/work/full']));
    mock.api.initRepository.mockRejectedValue(
      ipcError('init_target_not_empty', 'The folder is not empty.'),
    );
    await user.click(within(panel).getByRole('button', { name: 'Initialize it as a repository…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Initialize a new repository?' });
    // A configured ancestor authorizes it: no temporary parent is named.
    expect(dialog).not.toHaveTextContent(/adds its parent/);
    await user.click(within(dialog).getByRole('button', { name: 'Initialize repository' }));
    expect(await within(panel).findByText('The folder is not empty.')).toBeVisible();
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(mock.api.removeWorkspaceRoot).not.toHaveBeenCalled();
  });
});

describe('Settings: workspace roots follow the target, not the connection', () => {
  it('never offers local folder controls for a remote that lost its connection', async () => {
    const mock = installAgenticoMock({
      connection: { ...LOCAL, kind: 'remote', serverKey: 'b'.repeat(32), serverName: 'far' },
      readiness: snapshot(['/srv/work']),
    });
    render(<SettingsPaneHost pane="workspace-roots" />);
    const section = await rootsSection();
    expect(await within(section).findByText(/managed by the server administrator/)).toBeVisible();
    expect(within(section).getByText('Remote · far · bbbbbb')).toBeVisible();

    act(() =>
      mock.emitConnection({
        status: 'crashed',
        stage: 'connect',
        detail: 'The server stopped.',
        ownership: 'none',
        error: { code: 'E_CRASHED', message: 'The server stopped.' },
      } as unknown as ConnectionState),
    );

    expect(screen.queryByRole('button', { name: 'Add workspace root' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
    // The scope still names the remote that owns these roots.
    expect(within(await rootsSection()).getByText('Remote · far · bbbbbb')).toBeVisible();
  });
});
