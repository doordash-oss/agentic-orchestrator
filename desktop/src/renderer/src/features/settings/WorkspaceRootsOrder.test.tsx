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
 * Settings › Workspace roots: reviewing, ordering and removing folders,
 * the remote server-path lookup, and freshness across disconnects and
 * switches. Interleavings are driven with deferred replies so each test
 * controls exactly when the server answers.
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
} as const satisfies ConnectionState;

const REMOTE = {
  ...LOCAL,
  kind: 'remote',
  serverKey: 'b'.repeat(32),
  serverName: 'far',
} as const satisfies ConnectionState;

const LOST = {
  status: 'crashed',
  stage: 'connect',
  detail: 'The server stopped.',
  ownership: 'none',
  error: { code: 'E_CRASHED', message: 'The server stopped.' },
} as unknown as ConnectionState;

const repo = (path: string): RepositoryState => ({
  name: path.split('/').pop() ?? path,
  path,
  valid: true,
  featureReady: true,
});

function snapshot(roots: string[], repositories: RepositoryState[] = []): ReadinessSnapshot {
  return readySnapshot({
    workspaceRoots: roots.map((path) => ({ path, valid: true, cloneEligible: true })),
    repositories,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(initial: ReadinessSnapshot, connection: ConnectionState = LOCAL) {
  const mock = installAgenticoMock({ connection, readiness: initial });
  render(<SettingsPaneHost pane="workspace-roots" />);
  return mock;
}

async function rootList() {
  const pane = await screen.findByRole('region', { name: 'Workspace roots' });
  return within(pane).findByRole('list', { name: 'Workspace folders in order' });
}

async function row(path: string) {
  const list = await rootList();
  return waitFor(() => {
    const item = within(list)
      .getAllByRole('listitem')
      .find((candidate) => candidate.getAttribute('data-root-path') === path);
    expect(item).toBeDefined();
    return item as HTMLElement;
  });
}

describe('Settings roots: counts and discovery effects', () => {
  it('counts repositories by directory boundary, not by string prefix', async () => {
    setup(snapshot(['/a/b', '/a/bc'], [repo('/a/b/x'), repo('/a/b/y/z'), repo('/a/bc/w')]));
    expect(await row('/a/b')).toHaveTextContent('2 repositories');
    expect(await row('/a/bc')).toHaveTextContent('1 repository');
  });

  it('marks the first usable folder as the default destination', async () => {
    setup(
      readySnapshot({
        workspaceRoots: [
          { path: '/r/ro', valid: true, cloneEligible: false },
          { path: '/r/rw', valid: true, cloneEligible: true },
        ],
        repositories: [],
      }),
    );
    expect(await row('/r/rw')).toHaveTextContent('Default destination');
    expect(await row('/r/ro')).toHaveTextContent(/Discovery only/);
  });
});

describe('Settings roots: Move up and Move down', () => {
  it('names each action, respects boundaries and keeps focus on the moved folder', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/one', '/two', '/three']));
    const first = await row('/one');
    expect(within(first).getByRole('button', { name: 'Move up /one' })).toBeDisabled();
    const down = within(first).getByRole('button', { name: 'Move down /one' });
    expect(down).toHaveTextContent('Move down');

    mock.api.reorderWorkspaceRoots.mockResolvedValue(snapshot(['/two', '/one', '/three']));
    down.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Moved /one to position 2 of 3.')).toBeInTheDocument();
    expect(mock.api.reorderWorkspaceRoots).toHaveBeenCalledTimes(1);
    expect(mock.api.reorderWorkspaceRoots).toHaveBeenCalledWith(['/two', '/one', '/three']);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Move down /one' })).toHaveFocus(),
    );
    const items = within(await rootList()).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('data-root-path'))).toEqual([
      '/two',
      '/one',
      '/three',
    ]);
  });

  it('moves focus to the other action when the folder reaches a boundary', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/one', '/two']));
    mock.api.reorderWorkspaceRoots.mockResolvedValue(snapshot(['/two', '/one']));
    await user.click(within(await row('/one')).getByRole('button', { name: 'Move down /one' }));
    expect(await screen.findByText('Moved /one to position 2 of 2.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move up /one' })).toHaveFocus());
  });

  it('allows one mutation at a time', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/one', '/two', '/three']));
    const reply = deferred<ReadinessSnapshot>();
    mock.api.reorderWorkspaceRoots.mockReturnValue(reply.promise);
    await user.click(within(await row('/one')).getByRole('button', { name: 'Move down /one' }));
    await waitFor(() => expect(mock.api.reorderWorkspaceRoots).toHaveBeenCalledTimes(1));

    const other = within(await row('/three')).getByRole('button', { name: 'Move up /three' });
    expect(other).toHaveAttribute('aria-disabled', 'true');
    await user.click(other);
    await user.click(within(await row('/two')).getByRole('button', { name: 'Remove /two' }));
    expect(screen.queryByRole('region', { name: /^Remove \/two/ })).toBeNull();
    expect(mock.api.reorderWorkspaceRoots).toHaveBeenCalledTimes(1);

    await act(async () => reply.resolve(snapshot(['/two', '/one', '/three'])));
    expect(await screen.findByText('Moved /one to position 2 of 3.')).toBeInTheDocument();
    expect(
      within(await row('/three')).getByRole('button', { name: 'Move up /three' }),
    ).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('rechecks the folder list first and moves nothing when it changed', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/one', '/two']));
    await row('/one');
    mock.api.getReadiness.mockResolvedValue(snapshot(['/one', '/two', '/new']));
    await user.click(within(await row('/one')).getByRole('button', { name: 'Move down /one' }));
    expect(await screen.findByText(/folder list on Laptop changed/)).toBeVisible();
    expect(mock.api.reorderWorkspaceRoots).not.toHaveBeenCalled();
    // The fresh list replaces the one the move was planned against.
    expect(await row('/new')).toBeInTheDocument();
  });

  it('reconciles an uncertain move by reading back before offering another attempt', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/one', '/two']));
    await row('/one');
    mock.api.reorderWorkspaceRoots.mockRejectedValue(
      ipcError('E_REQUEST_TIMEOUT', 'The server did not answer in time.'),
    );
    // Recheck before the move succeeds; the read-back after the timeout fails.
    mock.api.getReadiness
      .mockResolvedValueOnce(snapshot(['/one', '/two']))
      .mockRejectedValueOnce(ipcError('E_NOT_CONNECTED', 'Not connected.'));
    await user.click(within(await row('/one')).getByRole('button', { name: 'Move down /one' }));
    expect(await screen.findByText(/couldn’t confirm whether \/one moved/)).toBeVisible();
    // No second attempt is offered until the outcome is known.
    expect(screen.getByRole('button', { name: 'Move up /two' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    mock.api.getReadiness.mockResolvedValue(snapshot(['/two', '/one']));
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Moved /one to position 2 of 2.')).toBeInTheDocument();
    expect(mock.api.reorderWorkspaceRoots).toHaveBeenCalledTimes(1);
  });

  it('reports a refused move once a read-back proves the order is unchanged', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/one', '/two']));
    await row('/one');
    mock.api.reorderWorkspaceRoots.mockRejectedValue(
      ipcError('E_INVALID_REORDER', 'The folder list changed.'),
    );
    await user.click(within(await row('/one')).getByRole('button', { name: 'Move down /one' }));
    expect(await screen.findByText(/\/one was not moved/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Move down /one' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('Settings roots: inline removal review', () => {
  it('names the path, workspace and repository count, and cancels in place', async () => {
    const user = userEvent.setup();
    const mock = setup(
      snapshot(['/work/a', '/work/ab'], [repo('/work/a/x'), repo('/work/a/y'), repo('/work/ab/z')]),
    );
    const remove = within(await row('/work/a')).getByRole('button', { name: 'Remove /work/a' });
    await user.click(remove);
    const review = await screen.findByRole('region', { name: 'Remove /work/a from Laptop?' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(review).toHaveTextContent('2 repositories under it leave the workspace list');
    expect(review).toHaveTextContent(/files stay on disk/);
    expect(review).toHaveTextContent(/existing features keep working/);
    await user.click(within(review).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Remove /work/a from Laptop?' })).toBeNull();
    expect(remove).toHaveFocus();
    expect(mock.api.removeWorkspaceRoot).not.toHaveBeenCalled();
  });

  it('removes on Confirm, verifies the read-back and says what survived', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/work/a', '/work/b'], [repo('/work/a/x')]));
    mock.api.removeWorkspaceRoot.mockResolvedValue(snapshot(['/work/b']));
    await user.click(within(await row('/work/a')).getByRole('button', { name: 'Remove /work/a' }));
    const review = await screen.findByRole('region', { name: 'Remove /work/a from Laptop?' });
    await user.click(within(review).getByRole('button', { name: 'Remove folder' }));
    expect(
      await screen.findByText(
        'Removed /work/a from Laptop. Its 1 repository left the workspace list; files and existing features are unchanged.',
      ),
    ).toBeInTheDocument();
    expect(mock.api.removeWorkspaceRoot).toHaveBeenCalledTimes(1);
    expect(mock.api.removeWorkspaceRoot).toHaveBeenCalledWith('/work/a');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove /work/b' })).toHaveFocus(),
    );
  });
});

describe('Settings roots: the remote server-path lookup', () => {
  const catalogue = snapshot(
    ['/srv'],
    [repo('/srv/work/api'), repo('/srv/work/web'), repo('/srv/workshop/tool')],
  );

  it('narrows the catalogue by directory boundary and never mutates roots', async () => {
    const user = userEvent.setup();
    const mock = setup(catalogue, REMOTE);
    const field = await screen.findByLabelText('Folder path on the server');
    await user.type(field, '/srv/work/');
    await user.click(screen.getByRole('button', { name: 'Show repositories' }));
    const results = await screen.findByRole('list', { name: 'Repositories at or below /srv/work' });
    expect(within(results).getAllByRole('listitem')).toHaveLength(2);
    expect(results).not.toHaveTextContent('/srv/workshop/tool');
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
    expect(mock.api.removeWorkspaceRoot).not.toHaveBeenCalled();
    expect(mock.api.reorderWorkspaceRoots).not.toHaveBeenCalled();
    expect(mock.api.pickWorkspaceDirectory).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByLabelText('Folder path on the server')).toHaveValue('');
    expect(screen.queryByRole('list', { name: /Repositories at or below/ })).toBeNull();
  });

  it('rejects relative paths and traversal without reading anything', async () => {
    const user = userEvent.setup();
    const mock = setup(catalogue, REMOTE);
    const field = await screen.findByLabelText('Folder path on the server');
    await waitFor(() => expect(mock.api.getReadiness).toHaveBeenCalled());
    const reads = mock.api.getReadiness.mock.calls.length;
    await user.type(field, 'srv/work');
    await user.click(screen.getByRole('button', { name: 'Show repositories' }));
    expect(
      await screen.findByText('Enter the path exactly as the server sees it, starting with /.'),
    ).toBeVisible();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await user.clear(field);
    await user.type(field, '/srv/../etc');
    await user.click(screen.getByRole('button', { name: 'Show repositories' }));
    expect(await screen.findByText(/Remove “\.” and “\.\.” segments/)).toBeVisible();
    expect(mock.api.getReadiness.mock.calls.length).toBe(reads);
  });

  it('tells no matches apart from an inspection failure and refreshes', async () => {
    const user = userEvent.setup();
    const mock = setup(catalogue, REMOTE);
    const field = await screen.findByLabelText('Folder path on the server');
    await user.type(field, '/srv/empty');
    await user.click(screen.getByRole('button', { name: 'Show repositories' }));
    expect(
      await screen.findByText('No repository in the catalogue is at or below /srv/empty.'),
    ).toBeVisible();

    mock.api.getReadiness.mockRejectedValueOnce(ipcError('E_GATEWAY', 'The server failed.'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(
      await screen.findByText(/Couldn’t inspect the catalogue on far \(bbbbbb\)/),
    ).toBeVisible();
    expect(screen.queryByText(/No repository in the catalogue/)).toBeNull();

    mock.api.getReadiness.mockResolvedValue(snapshot(['/srv'], [repo('/srv/empty/new')]));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(
      await screen.findByRole('list', { name: 'Repositories at or below /srv/empty' }),
    ).toBeVisible();
  });
});

describe('Settings roots: freshness through disconnects and switches', () => {
  it('pauses root changes on a lost local server and labels the last list', async () => {
    const mock = setup(snapshot(['/one', '/two']));
    await row('/one');
    act(() => mock.emitConnection(LOST));
    expect(await screen.findByText(/Last read from Laptop/)).toBeVisible();
    expect(within(await row('/two')).getByRole('button', { name: 'Move up /two' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Add workspace root' })).toBeDisabled();
  });

  it('never shows the previous server’s rows under the next one', async () => {
    const mock = installAgenticoMock({ connection: LOCAL, readiness: snapshot(['/local/a']) });
    const localRead = deferred<ReadinessSnapshot>();
    mock.api.getReadiness.mockReturnValueOnce(localRead.promise);
    render(<SettingsPaneHost pane="workspace-roots" />);
    await waitFor(() => expect(mock.api.getReadiness).toHaveBeenCalledTimes(1));

    mock.api.getReadiness.mockResolvedValue(snapshot(['/srv/remote']));
    act(() => mock.emitConnection(REMOTE));
    expect(await row('/srv/remote')).toBeInTheDocument();
    await act(async () => localRead.resolve(snapshot(['/local/a'])));
    expect(screen.queryByText('/local/a')).toBeNull();
    const pane = screen.getByRole('region', { name: 'Workspace roots' });
    expect(within(pane).getByText('Remote · far · bbbbbb')).toBeVisible();
  });

  it('drops a section’s late catalogue reply and confirmation after a switch', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ connection: LOCAL, readiness: snapshot(['/local/a']) });
    let server: 'local' | 'remote' = 'local';
    let hold = false;
    const held: Array<ReturnType<typeof deferred<ReadinessSnapshot>>> = [];
    mock.api.getReadiness.mockImplementation(() => {
      if (server === 'remote') return Promise.resolve(snapshot(['/srv/remote']));
      if (!hold) return Promise.resolve(snapshot(['/local/a']));
      const reply = deferred<ReadinessSnapshot>();
      held.push(reply);
      return reply.promise;
    });
    mock.api.createRepository.mockResolvedValue({
      repoKey: 'made',
      path: '/local/a/made',
      hasHead: true,
      root: '/local/a',
    });
    render(<SettingsPaneHost pane="workspace-roots" />);
    await row('/local/a');
    await user.type(screen.getByLabelText('Repository folder name'), 'made');
    await user.click(screen.getByRole('checkbox', { name: /initial empty commit/i }));
    hold = true;
    await user.click(screen.getByRole('button', { name: 'Create repository' }));
    expect(await screen.findByText(/Created made at \/local\/a\/made/)).toBeInTheDocument();
    await waitFor(() => expect(held).toHaveLength(1));

    server = 'remote';
    act(() => mock.emitConnection(REMOTE));
    expect(await row('/srv/remote')).toBeInTheDocument();
    await act(async () => held[0]?.resolve(snapshot(['/local/a'], [repo('/local/a/made')])));
    expect(screen.queryByText('/local/a')).toBeNull();
    expect(screen.queryByText(/Created made/)).toBeNull();
  });

  it('drops an open removal review when the server switches', async () => {
    const user = userEvent.setup();
    const mock = setup(snapshot(['/local/a']));
    await user.click(
      within(await row('/local/a')).getByRole('button', { name: 'Remove /local/a' }),
    );
    expect(await screen.findByRole('region', { name: /^Remove \/local\/a/ })).toBeVisible();
    mock.api.getReadiness.mockResolvedValue(snapshot(['/local/a']));
    act(() => mock.emitConnection({ ...LOCAL, serverKey: 'c'.repeat(32), serverName: 'Other' }));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: /^Remove \/local\/a/ })).toBeNull(),
    );
  });
});
