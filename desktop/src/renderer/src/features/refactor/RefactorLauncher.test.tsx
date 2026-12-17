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

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeatureSnapshot } from '../../../../shared/ipc';
import {
  featureConfigSnapshot,
  featureSnapshot,
  installAgenticoMock,
} from '../../test/agenticoMock';
import { resetOperationLedgerForTests } from '../operations/operationLedger';
import { RefactorLauncher } from './RefactorLauncher';
import { resetRefactorDraftsForTests } from './refactorDraft';

afterEach(() => {
  cleanup();
  resetRefactorDraftsForTests();
  resetOperationLedgerForTests();
});

const PARENT_ID = 'abcd1234ef567890';
const CHILD_ID = 'child1234ef567890';

function parentSnapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    id: PARENT_ID,
    repos: ['repo-a', 'repo-b'],
    actions: [{ id: 'refactor', enabled: true, disabledReasons: [] }],
    ...overrides,
  });
}

async function renderLauncher({
  mock = installAgenticoMock(),
  snapshot = parentSnapshot(),
  onCancel = vi.fn(),
  onDispatched = vi.fn(),
} = {}) {
  // Launch rereads the parent and validates the created child against it.
  mock.api.getFeature.mockImplementation((id: string) =>
    Promise.resolve(
      id === CHILD_ID
        ? featureSnapshot({ id: CHILD_ID, name: 'Refactor Search revamp', parentId: PARENT_ID })
        : snapshot,
    ),
  );
  mock.api.getFeatureConfig.mockResolvedValue(
    featureConfigSnapshot({
      current: {
        pipeline: 'large',
        inquireness: 'high',
        models: { planning: 'model-plan-parent' },
        effort: { planning: 'high' },
        checkpoints: {
          inquiryReview: true,
          researchReview: false,
          designReview: false,
          roadmapReview: true,
          phasePlanReview: true,
          manualPublish: true,
          draftPublish: false,
        },
      },
      defaults: { models: { planning: 'model-plan' }, effort: { planning: 'medium' } },
    }),
  );
  render(
    <RefactorLauncher
      featureId={PARENT_ID}
      snapshot={snapshot}
      onCancel={onCancel}
      onDispatched={onDispatched}
    />,
  );
  await screen.findByLabelText('Child name');
  return { mock, onCancel, onDispatched, user: userEvent.setup() };
}

describe('RefactorLauncher', () => {
  it('seeds every review axis from the parent and submits the full run contract', async () => {
    const { mock, onDispatched, onCancel, user } = await renderLauncher({
      snapshot: parentSnapshot({
        riskLevel: 'high',
        exitCriteria: 'No behavior change.',
      }),
    });
    mock.api.launchRefactorChild.mockResolvedValue({
      childId: CHILD_ID,
      parentId: PARENT_ID,
      result: 'created',
    });

    // Where is inherited, not chosen.
    expect(screen.getByText(/Inherited from Search revamp/)).toBeVisible();
    expect(screen.getByLabelText('Child name')).toHaveValue('Refactor Search revamp');
    await user.type(screen.getByLabelText('Brief'), 'Extract the query engine');

    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    // The child's pipeline starts at the parent's, as its own choice.
    expect(screen.getByRole('radio', { name: /Large/ })).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Next: Review' }));
    expect(screen.getByLabelText('Inquireness')).toHaveValue('high');
    expect(screen.getByLabelText('Risk')).toHaveValue('high');
    expect(screen.getByDisplayValue('No behavior change.')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /Inquiry review/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Manual publish/ })).toBeChecked();
    expect(screen.getByLabelText('Planning model')).toBeVisible();

    expect(screen.getByRole('checkbox', { name: /Start immediately/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Launch and start' }));
    await waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());
    expect(onDispatched).toHaveBeenCalledWith({ childId: CHILD_ID, autoStart: true });
    expect(mock.api.launchRefactorChild).toHaveBeenCalledWith({
      parentId: PARENT_ID,
      name: 'Refactor Search revamp',
      description: 'Extract the query engine',
      pipeline: 'large',
      riskLevel: 'high',
      inquireness: 'high',
      exitCriteria: 'No behavior change.',
      models: { planning: 'model-plan-parent' },
      effort: { planning: 'high' },
      checkpoints: {
        inquiryReview: true,
        researchReview: false,
        designReview: false,
        roadmapReview: true,
        phasePlanReview: true,
        manualPublish: true,
        draftPublish: false,
      },
    });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('keeps the parent-seeded checkpoints when the child picks another pipeline', async () => {
    const { user } = await renderLauncher();

    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    await user.click(screen.getByRole('radio', { name: /Moonshot/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Review' }));

    // The moonshot profile would enable research review; the parent seed wins.
    expect(screen.getByRole('checkbox', { name: /Research review/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Manual publish/ })).toBeChecked();
  });

  it('imports pasted images into the brief composer', async () => {
    const { mock } = await renderLauncher();
    mock.api.importDroppedCreationFiles.mockImplementation((kind: string) => ({
      paths: kind === 'image' ? ['/safe/pasted.png'] : [],
    }));

    fireEvent.paste(screen.getByLabelText('Brief'), {
      clipboardData: {
        files: [new File(['i'], 'pasted.png', { type: 'image/png' })],
        items: [{ type: 'image/png' }],
      },
    });

    expect(await screen.findByText(/pasted\.png/)).toBeVisible();
  });

  it('offers @ file mentions scoped to the inherited repositories', async () => {
    const { mock, user } = await renderLauncher();
    // The double answers from every repository the search was scoped to.
    mock.api.searchCreationFiles.mockImplementation(
      (request: { requestId: string; repositories: { key: string }[] }) =>
        Promise.resolve({
          requestId: request.requestId,
          files: request.repositories.map(({ key }) => ({ repoKey: key, path: 'src/query.ts' })),
          truncated: false,
          cancelled: false,
        }),
    );

    await user.type(screen.getByLabelText('Brief'), 'Refactor @que');
    expect(await screen.findByRole('option', { name: /repo-b.*src\/query\.ts/ })).toBeVisible();
    await user.click(screen.getByRole('option', { name: /repo-a.*src\/query\.ts/ }));

    expect(screen.getByLabelText('Brief')).toHaveValue('Refactor @repo-a/src/query.ts ');
  });

  it('preserves the full draft after a dirty-parent launch rejection and retries it unchanged', async () => {
    const { mock, onDispatched, user } = await renderLauncher();
    mock.api.launchRefactorChild
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            "parent_worktrees_dirty: The parent feature's worktrees have uncommitted changes.",
          ),
          {
            canonical: {
              code: 'parent_worktrees_dirty',
              class: 'needs_action',
              title: 'Parent worktrees are dirty',
              summary: "The parent feature's worktrees have uncommitted changes.",
              remediation: {
                hint: 'Commit or stash the listed changes in each repository, then retry.',
              },
              context: {
                repositories: [{ name: 'repo-a', dirty_files: ['src/one.ts', 'src/two.ts'] }],
              },
            },
          },
        ),
      )
      .mockResolvedValueOnce({
        childId: CHILD_ID,
        parentId: PARENT_ID,
        result: 'created',
      });

    await user.type(screen.getByLabelText('Brief'), 'Extract the query engine');
    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    await user.click(screen.getByRole('button', { name: 'Next: Review' }));
    await user.selectOptions(screen.getByLabelText('Risk'), 'high');
    // Risk is shared: launching changes the parent, so consent comes first.
    expect(screen.getByRole('button', { name: 'Launch and start' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /stays on Search revamp/ }));
    await user.click(screen.getByRole('button', { name: 'Launch and start' }));

    // The canonical needs-action surface carries the class label and hint, and
    // the dirty repository list rides the compact disclosure (presence, not
    // visibility — it is folded by default).
    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('Needs your action')).toBeVisible();
    expect(
      within(surface).getByText(
        'Commit or stash the listed changes in each repository, then retry.',
      ),
    ).toBeVisible();
    expect(within(surface).getByText('repo-a')).toBeInTheDocument();
    expect(within(surface).getByText('src/one.ts')).toBeInTheDocument();
    expect(within(surface).getByText('src/two.ts')).toBeInTheDocument();
    expect(within(surface).getByText('parent_worktrees_dirty')).toBeVisible();
    // The rejection banner still takes focus through the forwarded root ref.
    expect(surface).toHaveFocus();
    expect(screen.getByText(/repo-a, repo-b \(inherited\)/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Launch and start' }));
    await waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());
    expect(mock.api.launchRefactorChild).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ description: 'Extract the query engine', riskLevel: 'high' }),
    );
  });

  it('launches without auto-start when Start immediately is unchecked', async () => {
    const { mock, onDispatched, user } = await renderLauncher();
    mock.api.launchRefactorChild.mockResolvedValue({
      childId: CHILD_ID,
      parentId: PARENT_ID,
      result: 'created',
    });

    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    await user.click(screen.getByRole('button', { name: 'Next: Review' }));
    await user.click(screen.getByRole('checkbox', { name: /Start immediately/ }));

    await user.click(screen.getByRole('button', { name: 'Launch child' }));
    await waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());
    expect(onDispatched).toHaveBeenCalledWith({ childId: CHILD_ID, autoStart: false });
  });

  it('restores an unfinished form for this parent and run, and Discard draft retires it', async () => {
    const first = await renderLauncher();
    await first.user.clear(screen.getByLabelText('Child name'));
    await first.user.type(screen.getByLabelText('Child name'), 'Split the engine');
    await first.user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    await first.user.click(screen.getByRole('radio', { name: /Medium/ }));
    cleanup();

    render(
      <RefactorLauncher
        featureId={PARENT_ID}
        snapshot={parentSnapshot()}
        onCancel={vi.fn()}
        onDispatched={vi.fn()}
      />,
    );
    expect(await screen.findByText(/unfinished refactor is restored/)).toBeVisible();
    expect(screen.getByRole('radio', { name: /Medium/ })).toBeChecked();
    await first.user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('Child name')).toHaveValue('Split the engine');
    await first.user.click(screen.getByRole('button', { name: 'Discard draft' }));
    cleanup();

    // After Discard draft the next form starts fresh.
    await renderLauncher();
    expect(screen.getByLabelText('Child name')).toHaveValue('Refactor Search revamp');
    expect(screen.queryByText(/unfinished refactor is restored/)).not.toBeInTheDocument();
  });

  it('blocks launch while another pass is active and keeps the entries', async () => {
    const onOpenPass = vi.fn();
    const mock = installAgenticoMock();
    const busy = parentSnapshot({
      activeChild: {
        id: 'other1234ef567890',
        name: 'Rebase onto main',
        kind: 'rebase',
        displayToken: 'rebase:x',
        displayState: 'Active',
        pipeline: 'medium',
        status: 'Implementing',
        startedAt: '2026-12-15T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'pending',
        warnings: [],
      },
    });
    mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot());
    render(
      <RefactorLauncher
        featureId={PARENT_ID}
        snapshot={busy}
        onCancel={vi.fn()}
        onDispatched={vi.fn()}
        onOpenPass={onOpenPass}
      />,
    );
    const user = userEvent.setup();
    expect(await screen.findByText(/is now active on Search revamp/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    await user.click(screen.getByRole('button', { name: 'Next: Review' }));
    expect(screen.getByRole('button', { name: 'Launch and start' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Open pass' }));
    expect(onOpenPass).toHaveBeenCalledOnce();
    expect(mock.api.launchRefactorChild).not.toHaveBeenCalled();
  });

  it('rechecks the parent before sending and asks about differing overlaps', async () => {
    const { mock, user } = await renderLauncher();
    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    await user.click(screen.getByRole('button', { name: 'Next: Review' }));
    await user.selectOptions(screen.getByLabelText('Inquireness'), 'none');
    await user.click(screen.getByRole('checkbox', { name: /stays on Search revamp/ }));

    // Someone else changed the same setting differently in the meantime.
    mock.api.getFeatureConfig.mockResolvedValue(
      featureConfigSnapshot({
        current: {
          pipeline: 'large',
          inquireness: 'medium',
          models: { planning: 'model-plan-parent' },
          effort: { planning: 'high' },
          checkpoints: {
            inquiryReview: true,
            researchReview: false,
            designReview: false,
            roadmapReview: true,
            phasePlanReview: true,
            manualPublish: true,
            draftPublish: false,
          },
        },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Launch and start' }));
    expect(await screen.findByText(/settings changed since you reviewed them/)).toBeVisible();
    expect(mock.api.launchRefactorChild).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Launch and start' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    // Consent was invalidated by the recheck and must be given again.
    expect(screen.getByRole('checkbox', { name: /stays on Search revamp/ })).not.toBeChecked();
  });

  it('requires a child name before leaving the What step', async () => {
    const { user } = await renderLauncher();
    await user.clear(screen.getByLabelText('Child name'));
    await user.click(screen.getByRole('button', { name: 'Next: Pipeline' }));
    expect(screen.getByText('Enter a child name.')).toBeVisible();
    // Client-side validation is a per-field message exposed as the input's
    // description — no form-level error surface.
    // The label wraps the message, so match the name by its prefix.
    const input = screen.getByLabelText(/^Child name/);
    expect(input).toHaveAccessibleDescription('Enter a child name.');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
  });
});
