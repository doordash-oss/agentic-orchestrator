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

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeatureSummaryView } from '../../../shared/ipc';
import {
  creationDefaults,
  installAgenticoMock,
  ipcError,
  readySnapshot,
} from '../test/agenticoMock';
import { CreateFeatureForm } from './CreateFeatureForm';

afterEach(cleanup);

async function renderForm(mock = installAgenticoMock()) {
  const onCreated = vi.fn();
  const onClose = vi.fn();
  const onOpenExisting = vi.fn();
  render(
    <CreateFeatureForm onCreated={onCreated} onClose={onClose} onOpenExisting={onOpenExisting} />,
  );
  await screen.findByRole('button', { name: 'Next: Describe' });
  return { mock, onCreated, onClose, onOpenExisting, user: userEvent.setup() };
}

async function reachConfirm(user: ReturnType<typeof userEvent.setup>, name = 'Search revamp') {
  await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
  await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
  await user.type(screen.getByRole('textbox', { name: /^Name/ }), name);
  await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
  await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
  await screen.findByRole('heading', { name: 'Review the run contract' });
}

function recentSummary(overrides: Partial<FeatureSummaryView> = {}): FeatureSummaryView {
  return {
    id: 'feature0123456789ab',
    name: 'Search revamp',
    status: 'pending',
    currentPhase: '',
    repos: ['repo-a'],
    createdAt: new Date().toISOString(),
    activeRun: 0,
    runCount: 0,
    warnings: [],
    errors: [],
    ...overrides,
  };
}

describe('moving through the wizard from the keyboard', () => {
  it('advances on Enter in Name without creating, and ignores a held-down Enter', async () => {
    const { mock, user } = await renderForm();
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    const name = screen.getByRole('textbox', { name: /^Name/ });
    await user.type(name, 'Search revamp{Enter}');

    expect(await screen.findByRole('heading', { name: 'Set the depth' })).toHaveFocus();
    expect(mock.api.createFeature).not.toHaveBeenCalled();

    // Returning to Name with Enter held down must not skip the step.
    await user.click(screen.getByRole('button', { name: 'Back' }));
    const restored = await screen.findByRole('textbox', { name: /^Name/ });
    fireEvent.keyDown(restored, { key: 'Enter', repeat: true });
    expect(screen.getByRole('heading', { name: 'Describe the work' })).toBeVisible();
    expect(mock.api.createFeature).not.toHaveBeenCalled();
  });

  it('keeps Describe and focuses the first invalid field when Enter is pressed too early', async () => {
    const { mock, user } = await renderForm();
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), '{Enter}');
    const name = screen.getByRole('textbox', { name: /^Name/ });
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription('Enter a feature name.');
    expect(mock.api.createFeature).not.toHaveBeenCalled();
  });

  it('accepts a 200-character name and stops typing at the limit', async () => {
    const { mock, onCreated, user } = await renderForm();
    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    const name = screen.getByRole('textbox', { name: /^Name/ });
    await user.click(name);
    await user.paste('n'.repeat(201));
    expect(name).toHaveValue('n'.repeat(200));
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    await user.click(await screen.findByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(mock.api.createFeature).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'n'.repeat(200) }),
    );
  });

  it('sends 4,000 characters of exit criteria and refuses 4,001 at the field', async () => {
    const { mock, onCreated, user } = await renderForm();
    await reachConfirm(user);
    const criteria = screen.getByRole('textbox', { name: /Exit criteria/ });

    // A restored draft can hold more than the field accepts by typing.
    fireEvent.change(criteria, { target: { value: 'x'.repeat(4001) } });
    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    expect(
      await screen.findByText('Shorten the exit criteria to 4,000 characters or fewer.'),
    ).toBeVisible();
    expect(screen.getByRole('textbox', { name: /Exit criteria/ })).toHaveFocus();
    expect(mock.api.createFeature).not.toHaveBeenCalled();

    fireEvent.change(criteria, { target: { value: 'x'.repeat(4000) } });
    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(mock.api.createFeature).toHaveBeenCalledWith(
      expect.objectContaining({ exitCriteria: 'x'.repeat(4000) }),
    );
  });
});

describe('the defaults recheck before sending', () => {
  it('stops for review when inherited defaults changed, then creates on a fresh activation', async () => {
    const mock = installAgenticoMock();
    const { onCreated, user } = await renderForm(mock);
    await reachConfirm(user);
    mock.api.getCreationDefaults.mockResolvedValue(
      creationDefaults({
        defaults: {
          pipeline: 'large',
          inquireness: 'medium',
          models: [{ phase: 'Planning', model: 'model-plan' }],
          effort: [],
          useCurrentBranch: false,
        },
      }),
    );

    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    const changes = await screen.findByRole('group', { name: 'Workspace defaults changed' });
    expect(changes).toHaveFocus();
    expect(within(changes).getByText('Depth:')).toBeVisible();
    expect(mock.api.createFeature).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(mock.api.createFeature).toHaveBeenCalledWith(
      expect.objectContaining({ pipeline: 'large' }),
    );
  });

  it('shows defaults saved elsewhere while Confirm is open, before any activation', async () => {
    const mock = installAgenticoMock();
    const { onCreated, user } = await renderForm(mock);
    await reachConfirm(user);
    mock.api.getCreationDefaults.mockResolvedValue(
      creationDefaults({
        defaults: {
          pipeline: 'large',
          inquireness: 'medium',
          models: [{ phase: 'Planning', model: 'model-plan' }],
          effort: [],
          useCurrentBranch: false,
        },
      }),
    );
    // Discovery re-reads on config events too; keep the catalog unchanged.
    mock.api.getReadiness.mockResolvedValue(
      readySnapshot({ repositories: creationDefaults().repositories }),
    );
    // A save for one feature leaves the inherited defaults alone.
    act(() =>
      mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated', featureId: 'feat-9' }),
    );
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated' }));

    const changes = await screen.findByRole('group', { name: 'Workspace defaults changed' });
    expect(within(changes).getByText('Depth:')).toBeVisible();
    expect(mock.api.createFeature).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(mock.api.createFeature).toHaveBeenCalledWith(
      expect.objectContaining({ pipeline: 'large' }),
    );
  });
});

describe('a lost creation reply', () => {
  it('offers a direct identical retry when the server connection never dropped', async () => {
    const mock = installAgenticoMock();
    mock.api.createFeature.mockRejectedValueOnce(
      ipcError('E_REQUEST_TIMEOUT', 'The server did not answer in time.'),
    );
    const { onCreated, user } = await renderForm(mock);
    await reachConfirm(user);
    await user.click(screen.getByRole('button', { name: 'Create and start' }));

    expect(await screen.findByRole('heading', { name: 'Creation result unknown' })).toBeVisible();
    expect(screen.getByText(/never dropped, so it still remembers the request/)).toBeVisible();
    expect(screen.queryByRole('checkbox', { name: /None of these/ })).toBeNull();
    expect(mock.api.listFeatures).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Retry creation' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(mock.api.createFeature).toHaveBeenCalledTimes(2);
    expect(mock.api.createFeature.mock.calls[1]?.[0]).toEqual(
      mock.api.createFeature.mock.calls[0]?.[0],
    );
  });

  it('treats a key conflict after a lost reply as unknown and opens a recognised match without creating', async () => {
    const mock = installAgenticoMock();
    mock.api.createFeature
      .mockRejectedValueOnce(ipcError('E_REQUEST_TIMEOUT', 'The server did not answer in time.'))
      .mockRejectedValueOnce(
        ipcError('conflict', 'This creation key was already used for a different request.'),
      );
    mock.api.listFeatures.mockResolvedValue({ features: [recentSummary()], warnings: [] });
    const { onCreated, onOpenExisting, user } = await renderForm(mock);
    await reachConfirm(user);
    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    await user.click(await screen.findByRole('button', { name: 'Retry creation' }));

    const matches = await screen.findByRole('list', { name: 'Possible matches' });
    expect(within(matches).getByText('feature0123456789ab')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry creation' })).toBeDisabled();

    await user.click(
      within(matches).getByRole('button', { name: 'Open Search revamp (feature0123456789ab)' }),
    );
    expect(onOpenExisting).toHaveBeenCalledWith('feature0123456789ab');
    expect(onCreated).not.toHaveBeenCalled();
    expect(mock.api.createFeature).toHaveBeenCalledTimes(2);
  });

  it('reports an incomplete feature list instead of claiming there is no match', async () => {
    const mock = installAgenticoMock();
    mock.api.createFeature
      .mockRejectedValueOnce(ipcError('E_REQUEST_TIMEOUT', 'The server did not answer in time.'))
      .mockRejectedValueOnce(ipcError('conflict', 'This creation key was already used.'));
    mock.api.listFeatures.mockResolvedValue({
      features: [],
      warnings: [
        {
          code: 'feature_file_unreadable',
          class: 'warning',
          title: 'Feature file unreadable',
          summary: 'One feature file could not be read.',
        },
      ],
    });
    const { user } = await renderForm(mock);
    await reachConfirm(user);
    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    await user.click(await screen.findByRole('button', { name: 'Retry creation' }));

    expect(await screen.findByText('The feature list could not be read completely')).toBeVisible();
    expect(screen.queryByText(/No feature on this server created since the request/)).toBeNull();
  });
});

describe('the narrow sheet', () => {
  it('keeps the repository list open while choosing, then folds it into a summary', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 400, height: 480 } as DOMRect);
    try {
      const { user } = await renderForm();
      expect(screen.getByRole('dialog')).toHaveAttribute('data-layout', 'narrow');

      await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
      // Choosing never collapses the list under the pointer.
      expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();

      await user.click(screen.getByRole('button', { name: 'Done choosing' }));
      expect(screen.queryByRole('checkbox', { name: /repo-a/ })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Edit repositories' }));
      expect(screen.getByRole('checkbox', { name: /repo-a/ })).toBeChecked();
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
