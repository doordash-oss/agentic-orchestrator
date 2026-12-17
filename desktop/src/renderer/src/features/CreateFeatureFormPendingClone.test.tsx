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
 * Finishing a draft while its clone runs: background completion keeps the
 * author's place, Confirm waits for (or leaves out) a pending clone, and a
 * cancelled or left-out clone is never adopted automatically.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloneOperation, RepositoryState } from '../../../shared/ipc';
import {
  cloneOperation,
  creationDefaults,
  installAgenticoMock,
  mockRepoIdentity,
  readySnapshot,
} from '../test/agenticoMock';
import { CreateFeatureForm } from './CreateFeatureForm';

afterEach(cleanup);

const ROOT = { path: '/work/space', valid: true, cloneEligible: true };
const REPO_A: RepositoryState = {
  name: 'repo-a',
  path: '/work/space/repo-a',
  valid: true,
  featureReady: true,
  identity: mockRepoIdentity('/work/space/repo-a'),
};
const WIDGET_ID = mockRepoIdentity('/work/space/widget');
const WIDGET: RepositoryState = {
  name: 'widget',
  path: '/work/space/widget',
  valid: true,
  featureReady: true,
  identity: WIDGET_ID,
};

type Mock = ReturnType<typeof installAgenticoMock>;

function setup() {
  const mock = installAgenticoMock({
    defaults: creationDefaults({ repositories: [REPO_A], workspaceRoots: [ROOT] }),
  });
  let current: CloneOperation | null = null;
  mock.api.startClone.mockImplementation((input: { idempotencyKey: string }) => {
    current = cloneOperation({
      id: 'clone-1',
      state: 'running',
      idempotencyKey: input.idempotencyKey,
      rootPath: '/work/space',
      destination: 'widget',
    });
    return Promise.resolve(current);
  });
  mock.api.getCloneOperation.mockImplementation(() => Promise.resolve(current));
  const settle = (overrides: Partial<CloneOperation>, withWidget: boolean) => {
    if (current === null) throw new Error('no clone started');
    current = { ...current, ...overrides };
    mock.api.getReadiness.mockResolvedValue(
      readySnapshot({
        workspaceRoots: [ROOT],
        repositories: withWidget ? [REPO_A, WIDGET] : [REPO_A],
      }),
    );
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'clone.updated' }));
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'config.changed' }));
  };
  const succeed = (hasHead = true) =>
    settle(
      {
        state: 'succeeded',
        published: {
          repoKey: 'widget',
          path: WIDGET.path,
          hasHead,
          publishedAt: '2026-12-14T12:00:00Z',
          identity: WIDGET_ID,
        },
      },
      true,
    );
  return { mock, settle, succeed };
}

async function renderAndStartClone(mock: Mock) {
  render(<CreateFeatureForm onCreated={vi.fn()} onClose={vi.fn()} />);
  await screen.findByRole('button', { name: 'Next: Describe' });
  const user = userEvent.setup();
  await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
  await user.click(screen.getByRole('button', { name: 'Clone a repository…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Clone a repository' });
  await user.type(
    within(dialog).getByLabelText('Repository URL'),
    'https://example.com/widget.git',
  );
  await user.click(within(dialog).getByRole('button', { name: 'Clone repository' }));
  await waitFor(() => expect(mock.api.startClone).toHaveBeenCalledTimes(1));
  return { user, dialog };
}

describe('finishing the draft while a clone runs', () => {
  it('announces a background completion without moving the author', async () => {
    const { mock, succeed } = setup();
    const { user, dialog } = await renderAndStartClone(mock);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    const description = document.getElementById('feature-description') as HTMLElement;
    await user.click(description);
    await user.type(description, 'Typing along');

    succeed();
    expect(await screen.findByRole('button', { name: 'Show widget' })).toBeVisible();
    expect(description).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Show widget' }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^widget/ })).toHaveFocus());
    expect(screen.getByRole('checkbox', { name: /^widget/ })).toBeChecked();
  });

  it('waits on Contract by default and can create without the clone', async () => {
    const { mock, succeed } = setup();
    const { user, dialog } = await renderAndStartClone(mock);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'With a clone');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));

    const panel = await screen.findByRole('region', {
      name: 'Waiting for a clone to join this feature',
    });
    expect(panel).toHaveTextContent('/work/space/widget');
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeDisabled();

    await user.click(within(panel).getByRole('button', { name: 'Create without it' }));
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeEnabled();

    // The clone keeps running; its later success cannot join this draft.
    succeed();
    await waitFor(() => expect(mock.api.getReadiness).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Repositories' }));
    expect(await screen.findByText(/It was left out of this feature/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /^widget/ })).not.toBeChecked();
    expect(mock.api.cancelCloneOperation).not.toHaveBeenCalled();
  });

  it('keeps a failed clone decision on Contract until it is left out', async () => {
    const { mock, settle } = setup();
    const { user, dialog } = await renderAndStartClone(mock);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Failed clone');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    settle({ state: 'failed' }, false);

    const panel = await screen.findByRole('region', { name: 'The clone did not finish: Failed' });
    expect(within(panel).getByRole('button', { name: 'Open clone' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeDisabled();
    await user.click(within(panel).getByRole('button', { name: 'Leave it out' }));
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeEnabled();
  });

  it('asks for review when an adoption lands during final review', async () => {
    const { mock, succeed } = setup();
    const { user, dialog } = await renderAndStartClone(mock);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Racing review');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    succeed();

    const review = await screen.findByRole('region', {
      name: 'The repositories changed while you reviewed',
    });
    expect(review).toHaveTextContent('Cloned widget and selected it.');
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeDisabled();
    await user.click(within(review).getByRole('button', { name: 'I’ve reviewed the update' }));
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeEnabled();
    expect(mock.api.createFeature).not.toHaveBeenCalled();
  });

  it('never adopts a clone that published after an explicit cancel', async () => {
    const { mock, succeed } = setup();
    mock.api.cancelCloneOperation.mockImplementation(() =>
      Promise.resolve(
        cloneOperation({ id: 'clone-1', state: 'cancelling', cancelRequested: true }),
      ),
    );
    const { user, dialog } = await renderAndStartClone(mock);
    await user.click(await within(dialog).findByRole('button', { name: 'Cancel clone' }));
    await waitFor(() => expect(mock.api.cancelCloneOperation).toHaveBeenCalledTimes(1));
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    succeed();
    expect(await screen.findByText(/finished cloning before it could be cancelled/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /^widget/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Show widget' })).toBeVisible();
  });
});
