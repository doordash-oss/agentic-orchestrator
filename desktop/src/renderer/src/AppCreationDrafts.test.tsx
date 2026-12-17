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
import App from './App';
import type {
  ConnectionState,
  RepositoryOriginStatusRequest,
  SessionHandoff,
} from '../../shared/ipc';
import {
  cloneOperation,
  creationDefaults,
  installAgenticoMock,
  mockRepoIdentity,
  readySnapshot,
  type AgenticoMock,
} from './test/agenticoMock';
import {
  freshCreationDraft,
  retainableDraft,
  CreationDraftsStore,
  type CreationDraftState,
} from './features/creationDrafts';

afterEach(cleanup);

function readyConnection(serverKey: string): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Runtime ready.',
    ownership: 'external',
    kind: 'local',
    serverKey,
    serverName: serverKey,
  };
}

function offlineConnection(): ConnectionState {
  return {
    status: 'crashed',
    stage: 'connect',
    detail: 'The runtime exited unexpectedly.',
    ownership: 'app-owned',
    error: {
      code: 'E_SERVER_CRASHED',
      class: 'blocking',
      title: 'The app-managed runtime crashed',
      summary: 'The app-managed Agentico runtime exited unexpectedly.',
    },
  };
}

function installReady(
  serverKey: string,
  overrides: Parameters<typeof installAgenticoMock>[0] = {},
): AgenticoMock {
  return installAgenticoMock({
    connection: readyConnection(serverKey),
    readiness: readySnapshot(),
    defaults: creationDefaults(),
    ...overrides,
  });
}

/**
 * Emits a connection change and keeps the initial-status IPC in sync: a
 * remounted ready tree re-reads the connection from the main process, so a
 * stale initial reply would resurrect the previous server's shell.
 */
function emitConnection(mock: AgenticoMock, state: ConnectionState): void {
  mock.api.getConnectionStatus.mockResolvedValue(state);
  act(() => mock.emitConnection(state));
}

async function openSheet(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'New feature' }));
  return screen.findByRole('form', { name: /create a feature/i });
}

async function fillDraftBasics(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
  await user.click(screen.getByRole('radio', { name: 'Current branches' }));
  await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
  await user.type(screen.getByLabelText('Name'), name);
}

describe('creation drafts across readiness flips (App-level)', () => {
  it('retains and restores a draft through an actual readiness-gate unmount', async () => {
    const mock = installReady('server-a');
    render(<App />);
    const user = userEvent.setup();
    await openSheet(user);

    await fillDraftBasics(user, 'Alpha draft');

    // The ready tree unmounts: the sheet is gone, not merely hidden.
    emitConnection(mock, offlineConnection());
    expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument();

    // Reconnecting to the same server restores its draft: values, branch
    // mode, wizard position, and the sheet itself come back together.
    emitConnection(mock, readyConnection('server-a'));
    const sheet = await screen.findByRole('form', { name: /create a feature/i });
    expect(within(sheet).getByLabelText('Name')).toHaveValue('Alpha draft');
    await user.click(within(sheet).getByRole('button', { name: 'Back' }));
    expect(within(sheet).getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    expect(within(sheet).getByRole('radio', { name: 'Current branches' })).toBeChecked();
  });

  it('keeps two servers’ drafts independent across an A→B→A switch', async () => {
    const mock = installReady('server-a');
    render(<App />);
    const user = userEvent.setup();
    await openSheet(user);
    await fillDraftBasics(user, 'Alpha draft');

    // Switch to server B: the switch passes through a non-ready state, so
    // the whole ready tree — and with it the sheet — unmounts.
    emitConnection(mock, offlineConnection());
    emitConnection(mock, readyConnection('server-b'));
    await screen.findByRole('option', { name: 'Supervisor' });
    // Server B has no draft: nothing steals focus or reopens the sheet.
    expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument();

    await openSheet(user);
    await fillDraftBasics(user, 'Beta draft');
    emitConnection(mock, offlineConnection());
    emitConnection(mock, readyConnection('server-a'));

    const restored = await screen.findByRole('form', { name: /create a feature/i });
    expect(within(restored).getByLabelText('Name')).toHaveValue('Alpha draft');

    emitConnection(mock, offlineConnection());
    emitConnection(mock, readyConnection('server-b'));
    const beta = await screen.findByRole('form', { name: /create a feature/i });
    expect(within(beta).getByLabelText('Name')).toHaveValue('Beta draft');
  });

  it('retires the draft on explicit discard and starts a fresh one afterwards', async () => {
    installReady('server-a');
    render(<App />);
    const user = userEvent.setup();
    await openSheet(user);
    await fillDraftBasics(user, 'Alpha draft');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'Discard draft' }));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument(),
    );

    // The next draft on the same server starts completely fresh.
    await openSheet(user);
    const sheet = screen.getByRole('form', { name: /create a feature/i });
    expect(within(sheet).getByRole('heading', { name: 'Choose repositories' })).toBeVisible();
    expect(within(sheet).queryByRole('checkbox', { name: /repo-a/ })).not.toBeChecked();
  });

  it('reuses the creation idempotency key after a lost creation response', async () => {
    const mock = installReady('server-a');
    render(<App />);
    const user = userEvent.setup();
    await openSheet(user);
    await fillDraftBasics(user, 'Alpha draft');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    const sheet = screen.getByRole('form', { name: /create a feature/i });

    // The creation reply is lost: the request reaches the server, the
    // connection drops mid-flight, and no response ever arrives.
    mock.api.createFeature.mockImplementationOnce(
      () => new Promise<{ featureId: string }>(() => {}),
    );
    // Scoped to the sheet, so no other control matching /Create/ can win.
    await user.click(within(sheet).getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(mock.api.createFeature).toHaveBeenCalled());
    emitConnection(mock, offlineConnection());
    emitConnection(mock, readyConnection('server-a'));

    // The restored draft keeps the sent request read-only and never resends
    // it by itself. Server continuity is unknown after the drop, so the
    // user rules out recent matches before an explicit identical retry
    // with the same idempotency key.
    mock.api.createFeature.mockResolvedValue({ featureId: 'feature0123456789ab' });
    const restored = await screen.findByRole('form', { name: /create a feature/i });
    expect(
      within(restored).getByRole('heading', { name: 'Creation result unknown' }),
    ).toBeVisible();
    expect(within(restored).queryByRole('button', { name: /^Create/ })).toBeNull();
    const retry = within(restored).getByRole('button', { name: 'Retry creation' });
    expect(retry).toBeDisabled();
    await user.click(
      await within(restored).findByRole('checkbox', {
        name: 'None of these is the feature I submitted',
      }),
    );
    expect(mock.api.createFeature).toHaveBeenCalledTimes(1);
    await user.click(retry);
    await waitFor(() => expect(mock.api.createFeature).toHaveBeenCalledTimes(2));
    expect(mock.api.createFeature.mock.calls[1]?.[0]).toEqual(
      mock.api.createFeature.mock.calls[0]?.[0],
    );
    const first = mock.api.createFeature.mock.calls[0]?.[0] as { idempotencyKey: string };
    const second = mock.api.createFeature.mock.calls[1]?.[0] as { idempotencyKey: string };
    expect(second.idempotencyKey).toBe(first.idempotencyKey);

    // The created feature retires the draft: the sheet closes for good.
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument(),
    );
  });

  it('never restores drafts across a fresh app mount (nothing is persisted)', async () => {
    const mock = installReady('server-a');
    const { unmount } = render(<App />);
    const user = userEvent.setup();
    await openSheet(user);
    await fillDraftBasics(user, 'Alpha draft');
    emitConnection(mock, offlineConnection());
    unmount();
    cleanup();

    // A relaunch is a brand-new app session: no draft anywhere.
    installReady('server-a');
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });
    expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New feature' }));
    const sheet = await screen.findByRole('form', { name: /create a feature/i });
    expect(within(sheet).getByRole('heading', { name: 'Choose repositories' })).toBeVisible();
  });
});

describe('creation drafts across a window reload (App-level)', () => {
  function lastHandoff(mock: AgenticoMock): SessionHandoff | undefined {
    const calls = mock.api.replaceSessionHandoff.mock.calls;
    return calls[calls.length - 1]?.[0] as SessionHandoff | undefined;
  }

  async function draftThenReload(reloadOn: string): Promise<AgenticoMock> {
    const mock = installReady('server-a');
    render(<App />);
    const user = userEvent.setup();
    await openSheet(user);
    await fillDraftBasics(user, 'Alpha draft');
    // The live form reaches main without the sheet ever unmounting.
    await waitFor(() =>
      expect(lastHandoff(mock)?.drafts?.creation[0]?.state.name).toBe('Alpha draft'),
    );
    const handoff = lastHandoff(mock)!;
    expect(handoff.drafts?.creation[0]?.serverKey).toBe('server-a');
    // References and choices travel, never the catalog.
    expect(JSON.stringify(handoff)).not.toContain('"repositories"');

    // The reload: a new page reads back exactly what was handed off.
    cleanup();
    const reloaded = installReady(reloadOn);
    reloaded.api.getSessionHandoff.mockResolvedValue({ handoff });
    render(<App />);
    return reloaded;
  }

  it('restores the open form with its choices after a reload, without creating anything', async () => {
    const reloaded = await draftThenReload('server-a');
    const sheet = await screen.findByRole('form', { name: /create a feature/i });
    expect(within(sheet).getByLabelText('Name')).toHaveValue('Alpha draft');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Back' }));
    expect(await within(sheet).findByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    expect(within(sheet).getByRole('radio', { name: 'Current branches' })).toBeChecked();
    // The catalog is re-read, not trusted from the handoff; nothing replays.
    expect(reloaded.api.getReadiness).toHaveBeenCalled();
    expect(reloaded.api.createFeature).not.toHaveBeenCalled();
  });

  it('restores nothing into another server', async () => {
    await draftThenReload('server-b');
    await screen.findByRole('button', { name: 'New feature' });
    expect(screen.queryByRole('form', { name: /create a feature/i })).toBeNull();
  });
});

describe('CreationDraftsStore', () => {
  it('keeps one entry per server and never copies fields between them', () => {
    const store = new CreationDraftsStore();
    store.openDraft('a');
    store.persist('a', { ...freshCreationDraft(), name: 'Alpha' });
    store.openDraft('b');
    store.persist('b', { ...freshCreationDraft(), name: 'Beta' });
    expect(store.entry('a')?.state.name).toBe('Alpha');
    expect(store.entry('b')?.state.name).toBe('Beta');
    store.retire('a');
    expect(store.entry('a')).toBeUndefined();
    expect(store.entry('b')?.state.name).toBe('Beta');
  });

  it('marks in-flight uploads as failed and retryable when a sheet detaches', () => {
    const draft: CreationDraftState = {
      ...freshCreationDraft(),
      imageUploads: [
        {
          id: 'upload-1',
          kind: 'image',
          name: 'shot.png',
          sourcePath: '/tmp/shot.png',
          state: 'uploading',
        },
      ],
    };
    const retained = retainableDraft(draft);
    expect(retained.imageUploads[0]?.state).toBe('failed');
    expect(retained.imageUploads[0]?.message).toMatch(/interrupted/i);
    expect(retained.restored).toBe(true);
  });

  it('hands off the live form without its catalog, never an in-flight operation', () => {
    const store = new CreationDraftsStore();
    store.openDraft('a');
    const live: CreationDraftState = {
      ...freshCreationDraft(),
      name: 'Live name',
      defaultsState: { phase: 'loaded', defaults: creationDefaults() },
      imageUploads: [
        {
          id: 'u1',
          kind: 'image',
          name: 'shot.png',
          sourcePath: '/tmp/shot.png',
          state: 'uploading',
        },
      ],
      cloneAssociation: {
        idempotencyKey: 'clone-1',
        operationId: null,
        adopted: false,
        startInFlight: true,
      },
      pendingCreate: { idempotencyKey: 'create-1', identity: null },
    };
    const changed: string[] = [];
    store.subscribeHandoff(() => changed.push('handoff'));
    const rendered: string[] = [];
    store.subscribe(() => rendered.push('render'));
    store.noteLive('a', live);
    // A live snapshot schedules a handoff without re-rendering the sheet.
    expect(changed).toEqual(['handoff']);
    expect(rendered).toEqual([]);

    const [handed] = store.exportHandoff();
    expect(handed?.serverKey).toBe('a');
    expect(handed?.state.name).toBe('Live name');
    expect(handed?.state.restored).toBe(true);
    expect(handed?.state.imageUploads[0]).toMatchObject({ state: 'failed' });
    expect(handed?.state.cloneAssociation?.startInFlight).toBe(false);
    expect(handed?.state.pendingCreate).toBeNull();
    expect(JSON.stringify(handed)).not.toContain('"repositories"');

    const restored = new CreationDraftsStore();
    restored.importHandoff(store.exportHandoff());
    const entry = restored.entry('a');
    expect(entry?.open).toBe(true);
    expect(entry?.state.name).toBe('Live name');
    expect(entry?.state.defaultsState).toMatchObject({
      phase: 'loaded',
      defaults: { repositories: [], workspaceRoots: [] },
    });
    expect(restored.entry('b')).toBeUndefined();
  });

  it('hands off nothing once a draft is retired', () => {
    const store = new CreationDraftsStore();
    store.openDraft('a');
    store.noteLive('a', { ...freshCreationDraft(), name: 'Gone' });
    store.retire('a');
    expect(store.exportHandoff()).toEqual([]);
  });
});

describe('clone completion reconciles into only the owning server\u2019s draft', () => {
  it(
    'adopts each server\u2019s own result and never crosses drafts',
    { timeout: 30_000 },
    async () => {
      const mock = installReady('server-a');
      render(<App />);
      const user = userEvent.setup();
      await openSheet(user);
      await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));

      // Server A starts a picker clone and closes the nested view. The
      // started operation echoes the request's idempotency key, like the
      // server, so the tracked snapshot is the draft's own attempt.
      await user.click(screen.getByRole('button', { name: /clone a repository/i }));
      await screen.findByRole('dialog', { name: 'Clone a repository' });
      mock.api.startClone.mockImplementation((input: { idempotencyKey: string }) =>
        Promise.resolve(
          cloneOperation({
            id: 'clone-a',
            state: 'running',
            destination: 'widget-a',
            idempotencyKey: input.idempotencyKey,
          }),
        ),
      );
      mock.api.getCloneOperation.mockImplementation(() => {
        const calls = mock.api.startClone.mock.calls as Array<
          [{ idempotencyKey: string }, ...unknown[]]
        >;
        return Promise.resolve(
          cloneOperation({
            id: 'clone-a',
            state: 'running',
            destination: 'widget-a',
            idempotencyKey: calls[calls.length - 1]?.[0]?.idempotencyKey,
          }),
        );
      });
      await user.type(
        screen.getByLabelText('Repository URL'),
        'https://example.com/acme/widget-a.git',
      );
      await user.click(screen.getByRole('button', { name: 'Clone repository' }));
      await screen.findByText('Cloning');
      const keyA = (mock.api.startClone.mock.calls[0]?.[0] as { idempotencyKey: string })
        .idempotencyKey;
      await user.click(screen.getByRole('button', { name: 'Close' }));

      // Server B opens its own draft and starts its own clone.
      emitConnection(mock, offlineConnection());
      emitConnection(mock, readyConnection('server-b'));
      await screen.findByRole('option', { name: 'Supervisor' });
      await openSheet(user);
      await user.click(screen.getByRole('button', { name: /clone a repository/i }));
      await screen.findByRole('dialog', { name: 'Clone a repository' });
      mock.api.startClone.mockImplementation((input: { idempotencyKey: string }) =>
        Promise.resolve(
          cloneOperation({
            id: 'clone-b',
            state: 'running',
            destination: 'widget-b',
            idempotencyKey: input.idempotencyKey,
          }),
        ),
      );
      mock.api.getCloneOperation.mockImplementation(() => {
        const calls = mock.api.startClone.mock.calls as Array<
          [{ idempotencyKey: string }, ...unknown[]]
        >;
        return Promise.resolve(
          cloneOperation({
            id: 'clone-b',
            state: 'running',
            destination: 'widget-b',
            idempotencyKey: calls[calls.length - 1]?.[0]?.idempotencyKey,
          }),
        );
      });
      await user.type(
        screen.getByLabelText('Repository URL'),
        'https://example.com/acme/widget-b.git',
      );
      await user.click(screen.getByRole('button', { name: 'Clone repository' }));
      await screen.findByText('Cloning');
      const keyB = (mock.api.startClone.mock.calls[1]?.[0] as { idempotencyKey: string })
        .idempotencyKey;
      await user.click(screen.getByRole('button', { name: 'Close' }));

      // Back on server A: its draft (and its own clone) is restored.
      emitConnection(mock, offlineConnection());
      emitConnection(mock, readyConnection('server-a'));
      const sheetA = await screen.findByRole('form', { name: /create a feature/i });
      expect(within(sheetA).getByRole('checkbox', { name: /repo-a/ })).toBeChecked();

      // A's clone completes: the result adopts into A's draft only.
      const identityA = mockRepoIdentity('/work/space/widget-a');
      mock.api.getCloneOperation.mockResolvedValue(
        cloneOperation({
          id: 'clone-a',
          state: 'succeeded',
          destination: 'widget-a',
          idempotencyKey: keyA,
          published: {
            repoKey: 'widget-a',
            path: '/work/space/widget-a',
            hasHead: true,
            publishedAt: '2026-09-04T12:00:05Z',
            identity: identityA,
          },
        }),
      );
      mock.api.getReadiness.mockResolvedValue(
        readySnapshot({
          repositories: [
            {
              name: 'repo-a',
              path: '/work/space/repo-a',
              valid: true,
              featureReady: true,
              identity: mockRepoIdentity('/work/space/repo-a'),
            },
            {
              name: 'widget-a',
              path: '/work/space/widget-a',
              valid: true,
              featureReady: true,
              identity: identityA,
            },
          ],
          workspaceRoots: [{ path: '/work/space', valid: true, cloneEligible: true }],
        }),
      );
      mock.emitAppEvent({ type: 'invalidated', kind: 'clone.updated' });
      mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated' });
      await waitFor(
        () => expect(within(sheetA).getByRole('checkbox', { name: /widget-a/ })).toBeChecked(),
        { timeout: 5000 },
      );

      // Server B's draft is untouched by A's result: its own completion
      // adopts its own repository when B is active again.
      emitConnection(mock, offlineConnection());
      emitConnection(mock, readyConnection('server-b'));
      const sheetB = await screen.findByRole('form', { name: /create a feature/i });
      // B's draft is untouched by A's result: A's repository may appear in
      // the (shared) catalog, but it is never selected for B's draft, and
      // B's own repository has not completed yet.
      const widgetAOnB = within(sheetB).queryByRole('checkbox', { name: /widget-a/ });
      if (widgetAOnB !== null) expect(widgetAOnB).not.toBeChecked();
      expect(within(sheetB).queryByRole('checkbox', { name: /widget-b/ })).toBeNull();

      const identityB = mockRepoIdentity('/work/space/widget-b');
      mock.api.getCloneOperation.mockResolvedValue(
        cloneOperation({
          id: 'clone-b',
          state: 'succeeded',
          destination: 'widget-b',
          idempotencyKey: keyB,
          published: {
            repoKey: 'widget-b',
            path: '/work/space/widget-b',
            hasHead: true,
            publishedAt: '2026-09-04T12:00:06Z',
            identity: identityB,
          },
        }),
      );
      mock.api.getReadiness.mockResolvedValue(
        readySnapshot({
          repositories: [
            {
              name: 'repo-a',
              path: '/work/space/repo-a',
              valid: true,
              featureReady: true,
              identity: mockRepoIdentity('/work/space/repo-a'),
            },
            {
              name: 'widget-b',
              path: '/work/space/widget-b',
              valid: true,
              featureReady: true,
              identity: identityB,
            },
          ],
          workspaceRoots: [{ path: '/work/space', valid: true, cloneEligible: true }],
        }),
      );
      mock.emitAppEvent({ type: 'invalidated', kind: 'clone.updated' });
      mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated' });
      await waitFor(
        () => expect(within(sheetB).getByRole('checkbox', { name: /widget-b/ })).toBeChecked(),
        { timeout: 5000 },
      );

      // Returning to A keeps its own adoption exactly as it was. The shared
      // catalog now knows both published repositories; only A's own
      // selection restores — beta's adoption never leaks into alpha's draft.
      mock.api.getReadiness.mockResolvedValue(
        readySnapshot({
          repositories: [
            {
              name: 'repo-a',
              path: '/work/space/repo-a',
              valid: true,
              featureReady: true,
              identity: mockRepoIdentity('/work/space/repo-a'),
            },
            {
              name: 'widget-a',
              path: '/work/space/widget-a',
              valid: true,
              featureReady: true,
              identity: identityA,
            },
            {
              name: 'widget-b',
              path: '/work/space/widget-b',
              valid: true,
              featureReady: true,
              identity: identityB,
            },
          ],
          workspaceRoots: [{ path: '/work/space', valid: true, cloneEligible: true }],
        }),
      );
      emitConnection(mock, offlineConnection());
      emitConnection(mock, readyConnection('server-a'));
      const restoredA = await screen.findByRole('form', { name: /create a feature/i });
      await waitFor(
        () => expect(within(restoredA).getByRole('checkbox', { name: /widget-a/ })).toBeChecked(),
        { timeout: 5000 },
      );
      expect(within(restoredA).getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
      // widget-b reaches A's catalog only through the restore's async refresh.
      expect(
        await within(restoredA).findByRole('checkbox', { name: /widget-b/ }),
      ).not.toBeChecked();
    },
  );

  it(
    'never recreates a discarded draft from a late clone result',
    { timeout: 30_000 },
    async () => {
      const mock = installReady('server-a');
      render(<App />);
      const user = userEvent.setup();
      await openSheet(user);
      await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
      await user.click(screen.getByRole('button', { name: /clone a repository/i }));
      await screen.findByRole('dialog', { name: 'Clone a repository' });
      const running = cloneOperation({ id: 'clone-late', state: 'running' });
      mock.api.startClone.mockResolvedValue(running);
      mock.api.getCloneOperation.mockResolvedValue(running);
      await user.type(
        screen.getByLabelText('Repository URL'),
        'https://example.com/acme/widget.git',
      );
      await user.click(screen.getByRole('button', { name: 'Clone repository' }));
      await screen.findByText('Cloning');
      await user.click(screen.getByRole('button', { name: 'Close' }));

      // The draft is explicitly discarded: its association retires with it.
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(await screen.findByRole('button', { name: 'Discard draft' }));
      await waitFor(() =>
        expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument(),
      );

      // A late success for the discarded draft's operation cannot recreate it.
      const identity = mockRepoIdentity('/work/space/widget');
      mock.api.getCloneOperation.mockResolvedValue(
        cloneOperation({
          id: 'clone-late',
          state: 'succeeded',
          published: {
            repoKey: 'widget',
            path: '/work/space/widget',
            hasHead: true,
            publishedAt: '2026-09-04T12:00:05Z',
            identity,
          },
        }),
      );
      mock.api.getReadiness.mockResolvedValue(
        readySnapshot({
          repositories: [
            {
              name: 'repo-a',
              path: '/work/space/repo-a',
              valid: true,
              featureReady: true,
              identity: mockRepoIdentity('/work/space/repo-a'),
            },
            {
              name: 'widget',
              path: '/work/space/widget',
              valid: true,
              featureReady: true,
              identity,
            },
          ],
          workspaceRoots: [{ path: '/work/space', valid: true, cloneEligible: true }],
        }),
      );
      // Flush the invalidations and every reply they trigger before looking.
      await act(async () => {
        mock.emitAppEvent({ type: 'invalidated', kind: 'clone.updated' });
        mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated' });
        await Promise.resolve();
      });
      expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument();

      // The next draft starts fresh: the published repository is available
      // but never auto-selected for a draft that did not initiate it.
      mock.api.getCreationDefaults.mockResolvedValue(
        creationDefaults({
          repositories: [
            {
              name: 'repo-a',
              path: '/work/space/repo-a',
              valid: true,
              featureReady: true,
              identity: mockRepoIdentity('/work/space/repo-a'),
            },
            {
              name: 'widget',
              path: '/work/space/widget',
              valid: true,
              featureReady: true,
              identity,
            },
          ],
        }),
      );
      await user.click(screen.getByRole('button', { name: 'New feature' }));
      const fresh = await screen.findByRole('form', { name: /create a feature/i });
      expect(within(fresh).getByRole('checkbox', { name: /widget/ })).not.toBeChecked();
    },
  );
});

describe('source-update uncertainty across server switches (App-level)', () => {
  function behindRowMock(mock: AgenticoMock): void {
    mock.api.checkRepositoryOriginStatus.mockImplementation(
      (request: RepositoryOriginStatusRequest) =>
        Promise.resolve({
          repositories: request.repositories.map((repository) => ({
            repoKey: repository.repoKey,
            identity: repository.identity,
            mode: 'default' as const,
            kind: 'branch' as const,
            branch: 'main',
            localSha: 'a'.repeat(40),
            originBranch: 'main',
            fetchedSha: 'c'.repeat(40),
            status: 'behind' as const,
            behindCount: 2,
            updateEligible: true,
            checkoutHeadRef: 'refs/heads/work',
            checkoutHeadSha: 'b'.repeat(40),
          })),
        }),
    );
  }

  it('retains an in-flight update as uncertainty through a real switch flip and reconciles on return', async () => {
    const mock = installReady('server-a');
    // The update never resolves from server-a: its outcome is unknown there.
    mock.api.updateRepositorySource.mockImplementation(() => new Promise<never>(() => undefined));
    behindRowMock(mock);
    render(<App />);
    const user = userEvent.setup();
    await openSheet(user);
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await screen.findByText('Origin: 2 commits behind origin/main');
    const row = () => {
      const item = screen.getByText('repo-a').closest('li');
      if (!(item instanceof HTMLElement)) throw new Error('repo-a row not found');
      return item;
    };
    await user.click(within(row()).getByRole('button', { name: 'Update from origin' }));
    await within(row()).findByText(/Updating…/);

    // The workspace switches to server-b mid-attempt: the ready tree (and
    // the sheet) unmount and remount on the new server's shell.
    emitConnection(mock, readyConnection('server-b'));
    await expect(screen.queryByRole('form', { name: /create a feature/i })).toBeNull();

    // Server-b's own sheet never shows server-a's uncertainty.
    await openSheet(user);
    expect(screen.queryByText(/result of updating main/)).toBeNull();
    expect(mock.api.reconcileSourceUpdate).not.toHaveBeenCalled();

    // Returning to server-a restores the retained draft with the record and
    // reconciles it there.
    emitConnection(mock, readyConnection('server-a'));
    await screen.findByRole('form', { name: /create a feature/i });
    await within(row()).findByText(/The result of updating main on server-a is unknown/);
    await waitFor(() => expect(mock.api.reconcileSourceUpdate).toHaveBeenCalledTimes(1));
    expect(mock.api.reconcileSourceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ repoKey: 'repo-a', branch: 'main' }),
    );
    await within(row()).findByText(/Reconciled main on server-a: the update did not complete/);
  });
});
