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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  actionableAttentionCount,
  defaultSettings,
  type AttentionItem,
  type ConnectionState,
  type FeatureSnapshot,
  type MainWindowUiState,
  type OwnedError,
  type Settings,
  type UpdateState,
} from '../../../shared/ipc';
import {
  canonicalWarning,
  featureSnapshot,
  installAgenticoMock,
  ipcError,
  orphanSessionError,
} from '../test/agenticoMock';
import { dispatchMediaChange, matchMediaState } from '../test/setup';
import { WorkspaceShell } from './WorkspaceShell';
import { resetRecoveryScansForTests, setRecoveryServer } from './recovery/recoveryScans';
import { DEFAULT_RUNTIME_ID } from '../../../shared/ipc';
import { SupervisorDraftsContext, SupervisorDraftsStore } from './supervisor/supervisorDrafts';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

afterEach(() => {
  cleanup();
  matchMediaState.narrowShell = false;
});

const FEATURE_ID = 'abcd1234ef567890';
const SECOND_FEATURE_ID = '1234abcd5678ef90';

function settingsWithActive(featureId: string | null = FEATURE_ID): Settings {
  return {
    ...defaultSettings(),
    shell: {
      featureByServer: featureId === null ? {} : { 'default-runtime': featureId },
      sidebarCollapsed: false,
    },
  };
}

/** The sidebar's collapsed state, as its one toggle names and reports it. */
function expectSidebarCollapsed(collapsed: boolean): void {
  const toggle = screen.getByRole('button', { name: collapsed ? 'Show sidebar' : 'Hide sidebar' });
  expect(toggle).toHaveAttribute('aria-pressed', String(collapsed));
}

function summaryOf(feature: ReturnType<typeof featureSnapshot>) {
  return {
    id: feature.id,
    name: feature.name,
    status: feature.status,
    currentPhase: feature.currentPhase,
    repos: feature.repos,
    createdAt: feature.createdAt,
    activeRun: feature.activeRun,
    runCount: 1,
    warnings: [],
    errors: feature.errors,
  };
}

/** A blocking run-failure entry as the summary projection carries it. */
function blockingRunError(featureId: string): OwnedError {
  return {
    ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId },
    error: {
      code: 'iteration_budget_exhausted',
      class: 'blocking',
      title: 'Iteration budget exhausted',
      summary: 'The Implement phase exhausted its iteration budget.',
    },
  };
}

/** A needs_action entry (repository publish failure) on the owning feature. */
function needsActionRepositoryError(featureId: string): OwnedError {
  return {
    ref: {
      scope: 'repository',
      code: 'publish_rebase_conflict',
      featureId,
      repository: 'repo-a',
    },
    error: {
      code: 'publish_rebase_conflict',
      class: 'needs_action',
      title: 'Pull-rebase conflict',
      summary: 'The pull rebase for repository "repo-a" conflicted with its target branch.',
    },
  };
}

/** A needs_action transaction entry keyed by the active child. */
function needsActionTransactionError(childId: string): OwnedError {
  return {
    ref: { scope: 'transaction', code: 'integration_parent_dirty', featureId: childId },
    error: {
      code: 'integration_parent_dirty',
      class: 'needs_action',
      title: 'Parent worktree is dirty',
      summary: 'The parent worktree for repository "repo-a" has 1 uncommitted change.',
    },
  };
}

describe('WorkspaceShell sidebar', () => {
  it('opens on the Supervisor page with no persisted feature and enters creation deliberately', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp', status: 'Created' });
    installAgenticoMock({ features: [summaryOf(feature)] });
    render(<WorkspaceShell />);

    expect(await screen.findByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(await screen.findByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    // Overview is gone: no row, no lanes region.
    expect(screen.queryByRole('option', { name: 'Overview' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Existing features' })).toBeNull();
    expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New feature' }));
    expect(await screen.findByRole('form', { name: /create a feature/i })).toBeInTheDocument();
  });

  it('groups features under Needs you, Running and Ready & past with counts, hiding empty groups', async () => {
    const blocked = featureSnapshot({
      id: 'blocked1ef567890ab',
      name: 'Broken feature',
      status: 'Implementing',
      errors: [blockingRunError('blocked1ef567890ab')],
      actions: [],
    });
    const waiting = featureSnapshot({
      id: 'waiting1ef567890a',
      name: 'Needs a decision',
      status: 'Published',
      errors: [needsActionRepositoryError('waiting1ef567890a')],
      actions: [],
    });
    const running = featureSnapshot({
      id: 'running1ef567890a',
      name: 'Mid-flight feature',
      status: 'Implementing',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const published = featureSnapshot({
      id: 'publish1ef567890a',
      name: 'Shipped feature',
      status: 'Published',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const snapshots = [blocked, waiting, running, published];
    const mock = installAgenticoMock({ features: snapshots.map(summaryOf) });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(snapshots.find((snapshot) => snapshot.id === featureId) ?? snapshots[0]!),
    );
    render(<WorkspaceShell />);

    await screen.findByRole('option', { name: 'Supervisor' });
    // Needs you lists the failure before the waiting work.
    const needsYou = await screen.findByRole('group', { name: 'Needs you' });
    expect(
      within(needsYou)
        .getAllByRole('option')
        .map((row) => row.getAttribute('aria-label')),
    ).toStrictEqual(['Broken feature', 'Needs a decision']);
    expect(within(needsYou).getByRole('button', { name: 'Needs you, 2 features' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const runningGroup = screen.getByRole('group', { name: 'Running' });
    expect(within(runningGroup).getByText('Mid-flight feature')).toBeInTheDocument();
    const ready = screen.getByRole('group', { name: 'Ready & past' });
    const shipped = within(ready).getByRole('option', { name: 'Shipped feature' });
    expect(within(shipped).getByText('Published')).toBeVisible();
    expect(
      within(screen.getByRole('listbox', { name: 'Features' })).getAllByRole('group'),
    ).toHaveLength(3);
  });

  it('hides a group with no members', async () => {
    const running = featureSnapshot({
      id: FEATURE_ID,
      name: 'Mid-flight feature',
      status: 'Implementing',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(running)] });
    mock.api.getFeature.mockResolvedValue(running);
    render(<WorkspaceShell />);
    await screen.findByRole('group', { name: 'Running' });
    expect(screen.queryByRole('group', { name: 'Needs you' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Ready & past' })).not.toBeInTheDocument();
  });

  it("shows a running row's phase in the row and its roadmap position and iteration in its details", async () => {
    const running = featureSnapshot({
      id: FEATURE_ID,
      name: 'Mid-flight feature',
      status: 'Implementing',
      currentPhase: 'Implement',
      currentRoadmapPhase: 2,
      totalRoadmapPhases: 5,
      currentIteration: 3,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(running)] });
    mock.api.getFeature.mockResolvedValue(running);
    render(<WorkspaceShell />);

    const row = await screen.findByRole('option', { name: 'Mid-flight feature' });
    expect(within(row).getByText('Implement')).toBeVisible();
    expect(row).toHaveAccessibleDescription('Implement');
    act(() => row.focus());
    const details = await screen.findByRole('tooltip');
    expect(details).toHaveTextContent('Running · Implement · phase 2/5 · iteration 3');
    expect(row.getAttribute('aria-describedby')).toContain(details.id);
  });

  it("renders the blocking error's catalog title as a Failed row's sub-line", async () => {
    const broken = featureSnapshot({
      id: FEATURE_ID,
      name: 'Broken feature',
      status: 'Implementing',
      errors: [blockingRunError(FEATURE_ID)],
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(broken)] });
    mock.api.getFeature.mockResolvedValue(broken);
    render(<WorkspaceShell />);

    const needsYou = await screen.findByRole('group', { name: 'Needs you' });
    const row = within(needsYou).getByRole('option', { name: /Broken feature/ });
    expect(within(row).getByText('Failed')).toBeVisible();
    expect(within(row).getByText('Iteration budget exhausted')).toBeVisible();
    expect(row).toHaveAccessibleDescription('Failed Iteration budget exhausted');
  });

  it('renders a parked child pass under Needs you with the attention record title', async () => {
    const parent = featureSnapshot({
      id: FEATURE_ID,
      name: 'Parent feature',
      status: 'Published',
      activeChild: {
        id: 'child1234ef567890',
        name: 'Rework auth',
        kind: 'refactor',
        displayToken: 'refactor:child1234ef567890',
        displayState: 'Active — Implementing',
        pipeline: 'large',
        status: 'Implementing',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'attention',
        attention: {
          code: 'integration_parent_dirty',
          class: 'needs_action',
          title: 'Parent worktree is dirty',
          summary: 'The parent worktree for repository "repo-a" has 1 uncommitted change.',
        },
        warnings: [],
      },
      errors: [needsActionTransactionError('child1234ef567890')],
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(parent)] });
    mock.api.getFeature.mockResolvedValue(parent);
    render(<WorkspaceShell />);

    const waitingGroup = await screen.findByRole('group', { name: 'Needs you' });
    const row = within(waitingGroup).getByRole('option', { name: /Parent feature/ });
    expect(within(row).getByText('Parent worktree is dirty')).toBeVisible();
  });

  it('prefers the pending-question sub-line over the needs_action error title', async () => {
    const questioned = featureSnapshot({
      id: FEATURE_ID,
      name: 'Questioned feature',
      status: 'Published',
      errors: [needsActionRepositoryError(FEATURE_ID)],
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(questioned)] });
    mock.api.getFeature.mockResolvedValue(questioned);
    const attentionItems: AttentionItem[] = [
      {
        kind: 'questions',
        id: 'q-1',
        featureId: FEATURE_ID,
        waitingSince: '2026-08-05T10:00:00Z',
        questions: [
          { index: 1, question: 'Which?', header: 'Direction', multiSelect: false, options: [] },
        ],
      },
    ];
    render(<WorkspaceShell attentionItems={attentionItems} />);

    const sidebarRow = (await screen.findByRole('option', { name: /Questioned feature/ })).closest(
      '[role="option"]',
    )!;
    expect(sidebarRow.querySelector('.sidebar__row-subline')?.textContent).toBe(
      'Answer 1 question',
    );
  });

  it('selects a feature by pointer click, mounting exactly one cockpit at a time', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      status: 'Implementing',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(feature)] });
    mock.api.getFeature.mockResolvedValue(feature);
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    const row = await screen.findByRole('option', { name: /Search revamp/ });
    await user.click(row);

    expect(row).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByLabelText('Feature Search revamp')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.queryByRole('region', { name: 'Supervisor' })).not.toBeInTheDocument();

    // Selecting Supervisor again unmounts the cockpit.
    await user.click(screen.getByRole('option', { name: 'Supervisor' }));
    expect(screen.queryByLabelText('Feature Search revamp')).not.toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeInTheDocument();
  });

  it('keeps exactly one row selected with a roving tabindex across Supervisor and lane rows', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      status: 'Implementing',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(feature)] });
    mock.api.getFeature.mockResolvedValue(feature);
    render(<WorkspaceShell />);

    const supervisorRow = await screen.findByRole('option', { name: 'Supervisor' });
    const featureRow = await screen.findByRole('option', { name: /Search revamp/ });
    expect(supervisorRow).toHaveAttribute('tabindex', '0');
    expect(featureRow).toHaveAttribute('tabindex', '-1');

    await userEvent.click(featureRow);
    expect(supervisorRow).toHaveAttribute('tabindex', '-1');
    expect(featureRow).toHaveAttribute('tabindex', '0');

    const selected = screen
      .getAllByRole('option')
      .filter((row) => row.getAttribute('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
  });

  it("restores the previously active feature from the shell's per-server map and persists a new selection", async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    render(<WorkspaceShell />);

    expect(
      await screen.findByRole('region', { name: 'Feature Search revamp' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await userEvent.click(screen.getByRole('option', { name: 'Supervisor' }));
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: null } },
      }),
    );
  });

  it('starts a done-only Ready & past closed, keeping its count and the selected hint', async () => {
    const done = featureSnapshot({
      id: FEATURE_ID,
      name: 'Finished feature',
      status: 'Done',
      setup: { status: 'done', attempt: 1, tasks: [] },
    });
    const waiting = featureSnapshot({
      id: SECOND_FEATURE_ID,
      name: 'Blocked feature',
      status: 'Published',
      errors: [needsActionRepositoryError(SECOND_FEATURE_ID)],
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const snapshots = [done, waiting];
    const mock = installAgenticoMock({
      features: snapshots.map(summaryOf),
      settings: settingsWithActive(FEATURE_ID),
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(snapshots.find((snapshot) => snapshot.id === featureId) ?? snapshots[0]!),
    );
    render(<WorkspaceShell />);

    const ready = await screen.findByRole('group', { name: 'Ready & past' });
    const heading = within(ready).getByRole('button', {
      name: 'Ready & past, 1 feature, includes selected Finished feature',
    });
    expect(heading).toHaveAttribute('aria-expanded', 'false');
    expect(within(ready).queryByRole('option')).not.toBeInTheDocument();
    // The destination stays open beneath the closed group.
    expect(await screen.findByRole('region', { name: 'Feature Finished feature' })).toBeVisible();
    const waitingGroup = screen.getByRole('group', { name: 'Needs you' });
    expect(within(waitingGroup).getByRole('option', { name: /Blocked feature/ })).toBeVisible();

    // Opening it exposes the selected row; toggling never navigates or writes.
    mock.api.updateSettings.mockClear();
    await userEvent.click(heading);
    expect(heading).toHaveAttribute('aria-expanded', 'true');
    expect(within(ready).getByRole('option', { name: 'Finished feature' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await userEvent.click(heading);
    expect(heading).toHaveAttribute('aria-expanded', 'false');
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('opens Ready & past for resting or published work', async () => {
    const resting = featureSnapshot({
      id: FEATURE_ID,
      name: 'Resting feature',
      status: 'CodeReady',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(resting)] });
    mock.api.getFeature.mockResolvedValue(resting);
    render(<WorkspaceShell />);
    const ready = await screen.findByRole('group', { name: 'Ready & past' });
    expect(within(ready).getByRole('option', { name: 'Resting feature' })).toBeVisible();
    expect(within(ready).getByText('Code ready')).toBeVisible();
  });

  it('removes a deleted feature from the sidebar and returns to Supervisor', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      status: 'Created',
      actions: [
        {
          id: 'delete',
          enabled: true,
          disabledReasons: [],
          impactPreview: {
            kind: 'parent_cascade_delete',
            subject: { id: FEATURE_ID, name: 'Search revamp' },
            categories: [{ key: 'children', label: 'Children', items: [] }],
            retained: [],
          },
        },
      ],
    });
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
    });
    mock.api.deleteFeatureCascade.mockResolvedValue({
      featureId: FEATURE_ID,
      operationId: 'delete-1',
      status: 'completed',
      diagnostics: [],
    });
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    expect(
      await screen.findByRole('region', { name: 'Feature Search revamp' }),
    ).toBeInTheDocument();
    mock.api.listFeatures.mockResolvedValueOnce({ features: [], warnings: [] });
    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete feature' }));
    const dialog = await screen.findByRole('dialog', { name: /Delete Search revamp/ });
    await user.click(within(dialog).getByRole('button', { name: 'Delete feature' }));

    await waitFor(() =>
      expect(mock.api.deleteFeatureCascade).toHaveBeenCalledWith({ featureId: FEATURE_ID }),
    );
    expect(await screen.findByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(screen.queryByRole('option', { name: /Search revamp/ })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: null } },
      }),
    );
  });

  it('opens a feature after creation started from the Supervisor page', async () => {
    const mock = installAgenticoMock();
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New feature' }));
    await screen.findByRole('form', { name: /create a feature/i });

    await user.click(screen.getByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Search revamp');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    await user.click(screen.getByRole('button', { name: 'Create and start' }));

    expect(
      await screen.findByRole('region', { name: 'Feature Search revamp' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: FEATURE_ID } },
      }),
    );
  });

  it('opens the created feature first, then starts it exactly once from the shell', async () => {
    const mock = installAgenticoMock();
    let finishStart: (value: unknown) => void = () => undefined;
    mock.api.dispatchFeatureAction.mockImplementationOnce(
      () => new Promise((resolve) => (finishStart = resolve)),
    );
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New feature' }));
    await user.click(await screen.findByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Search revamp');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    await user.click(screen.getByRole('button', { name: 'Create and start' }));

    const cockpit = await screen.findByRole('region', { name: 'Feature Search revamp' });
    expect(
      await within(cockpit).findByText('Starting the new feature: setup, then the first phase…'),
    ).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      action: 'start',
    });
    expect(mock.api.dispatchFeatureSetup).not.toHaveBeenCalled();

    await act(async () =>
      finishStart({ featureId: FEATURE_ID, action: 'start', result: 'started' }),
    );
    await waitFor(() =>
      expect(
        within(cockpit).queryByText('Starting the new feature: setup, then the first phase…'),
      ).toBeNull(),
    );
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('keeps a created feature open and explains a failed setup follow-up there', async () => {
    const mock = installAgenticoMock();
    mock.api.dispatchFeatureSetup.mockRejectedValueOnce(
      new Error(
        JSON.stringify({ code: 'E_GATEWAY', message: 'The server could not reach setup.' }),
      ),
    );
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New feature' }));
    await user.click(await screen.findByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Search revamp');
    await user.click(screen.getByRole('button', { name: 'Next: Depth' }));
    await user.click(screen.getByRole('button', { name: 'Next: Contract' }));
    await user.click(screen.getByRole('checkbox', { name: /Start immediately/ }));
    await user.click(screen.getByRole('button', { name: 'Create feature' }));

    const cockpit = await screen.findByRole('region', { name: 'Feature Search revamp' });
    expect(
      await within(cockpit).findByText(/The feature was created, but setup failed to start/),
    ).toBeInTheDocument();
    expect(mock.api.dispatchFeatureSetup).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(screen.queryByRole('form', { name: /create a feature/i })).toBeNull();
  });

  it('offers New feature on the Supervisor page and on every feature page, opening the sheet from both', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(feature)],
      feature,
    });
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    const toolbar = await screen.findByRole('banner', { name: 'Workspace toolbar' });

    await screen.findByRole('region', { name: 'Supervisor' });
    // No in-flow empty-state call-to-action survives Overview.
    expect(screen.queryByRole('button', { name: 'Create a feature' })).toBeNull();
    expect(screen.queryByText('Turn a goal into a supervised run.')).toBeNull();
    await user.click(within(toolbar).getByRole('button', { name: 'New feature' }));
    expect(await screen.findByRole('form', { name: /create a feature/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument(),
    );

    await user.click(await screen.findByRole('option', { name: /Search revamp/ }));
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    await user.click(within(toolbar).getByRole('button', { name: 'New feature' }));
    expect(await screen.findByRole('form', { name: /create a feature/i })).toBeInTheDocument();
  });

  it('closes a discarded creation sheet, restoring focus to New feature', async () => {
    installAgenticoMock();
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'New feature' }));
    await user.click(await screen.findByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Unsaved feature');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'Discard draft' }));
    expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument();
    const newFeature = await screen.findByRole('button', { name: 'New feature' });
    await waitFor(() => expect(newFeature).toHaveFocus());
  });

  it('drops navigation from beneath an open creation sheet, keeping the sheet and its draft', async () => {
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    const { rerender } = render(<WorkspaceShell />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'New feature' }));
    await user.click(await screen.findByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Unsaved feature');

    // The sheet is a blocking modal: a sidebar row, ⌘2 and a routed
    // select-feature all leave the pane beneath alone. No discard prompt, no
    // closed sheet, no lost draft.
    fireEvent.click(await screen.findByRole('option', { name: /Search revamp/, hidden: true }));
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    rerender(
      <WorkspaceShell
        routeRequest={{ id: 9, event: { target: 'select-feature', featureId: FEATURE_ID } }}
      />,
    );
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Feature Search revamp' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Discard feature draft' })).not.toBeInTheDocument();
    expect(screen.getByRole('form', { name: /create a feature/i })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Unsaved feature')).toBeInTheDocument();

    // Dismissing the sheet does not replay any of the dropped moves.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'Discard draft' }));
    await act(async () => {});
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('shows Back as unavailable in the title and the menu while the creation sheet is open', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('option', { name: /Search revamp/ }));
    const history = screen.getByRole('group', { name: 'History' });
    const back = within(history).getByRole('button', { name: 'Back' });
    await waitFor(() => expect(back).toHaveAttribute('title', 'Back to Supervisor'));
    const lastState = () => mock.api.publishUiState.mock.calls.at(-1)?.[0];
    await waitFor(() => expect(lastState()?.canGoBack).toBe(true));

    await user.click(screen.getByRole('button', { name: 'New feature' }));
    await screen.findByRole('form', { name: /create a feature/i });
    await waitFor(() => expect(lastState()?.canGoBack).toBe(false));
    expect(back).toHaveAttribute('aria-disabled', 'true');
    expect(back).toHaveAttribute('title', 'Close the open dialog first');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(lastState()?.canGoBack).toBe(true));
    expect(back).not.toHaveAttribute('aria-disabled');
  });

  it('routes menu navigation beneath an open creation sheet without touching the draft', async () => {
    installAgenticoMock();
    const { rerender } = render(<WorkspaceShell />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'New feature' }));
    await user.click(await screen.findByRole('checkbox', { name: /repo-a/ }));
    await user.click(screen.getByRole('button', { name: 'Next: Describe' }));
    await user.type(screen.getByLabelText('Name'), 'Unsaved feature');

    // A menu route (⌘⇧A here) is dispatched by App.tsx as a routeRequest; it
    // acts on the chrome beneath the scrim and never disturbs the draft.
    rerender(<WorkspaceShell routeRequest={{ id: 7, event: { target: 'attention' } }} />);

    expect(
      await screen.findByRole('complementary', { name: 'Attention inbox' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: /create a feature/i })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Unsaved feature')).toBeInTheDocument();
  });

  it('never mounts the recovery workspace or the bulk preview panel on the Supervisor page', async () => {
    const mock = installAgenticoMock();
    render(<WorkspaceShell />);

    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Orphan sessions' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Bulk resume / retry' })).toBeNull();
    expect(mock.api.scanRecovery).not.toHaveBeenCalled();
  });

  it('opens a feature from the typed global attention jump request', async () => {
    const onAttentionJumpHandled = vi.fn();
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    render(
      <WorkspaceShell
        attentionJump={{ requestId: 1, featureId: FEATURE_ID }}
        onAttentionJumpHandled={onAttentionJumpHandled}
      />,
    );

    expect(await screen.findByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(onAttentionJumpHandled).toHaveBeenCalledTimes(1);
  });

  it('returns to Supervisor when ⌘1 (routed as target "home") fires over a selected feature', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    const { rerender } = render(<WorkspaceShell />);

    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // ⌘1 is dispatched by App.tsx as a routeRequest targeting 'home'.
    rerender(<WorkspaceShell routeRequest={{ id: 2, event: { target: 'home' } }} />);

    expect(await screen.findByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Feature Search revamp' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: null } },
      }),
    );
  });

  it('selects Supervisor and drafts into its composer when an explain routes as target "supervisor"', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    const { rerender } = render(<WorkspaceShell />);

    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const draft = 'Explain the "Run failed" error (run_failed) and what I should do next.';
    rerender(
      <WorkspaceShell
        routeRequest={{
          id: 3,
          event: {
            target: 'supervisor',
            draft,
            errorReference: { scope: 'run', code: 'run_failed', featureId: FEATURE_ID },
          },
        }}
      />,
    );

    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    const composer = await screen.findByRole('textbox', { name: 'Message the supervisor' });
    await waitFor(() => expect(composer).toHaveValue(draft));
    expect(composer).toHaveFocus();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: null } },
      }),
    );
  });

  it('ignores a settings route request entirely: Settings is another window now', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    const { rerender } = render(<WorkspaceShell />);

    await screen.findByRole('region', { name: 'Feature Search revamp' });
    const featureRow = screen.getByRole('option', { name: /Search revamp/ });
    expect(featureRow).toHaveAttribute('aria-selected', 'true');

    rerender(<WorkspaceShell routeRequest={{ id: 1, event: { target: 'settings' } }} />);

    // Nothing in the shell reacts: no settings surface, no selection change,
    // no persisted write. App.tsx raises the Settings window instead.
    expect(
      screen.queryByRole('region', { name: 'Settings and readiness' }),
    ).not.toBeInTheDocument();
    // The only Back is the title's history control, with nowhere to go.
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('aria-disabled', 'true');
    expect(
      await screen.findByRole('region', { name: 'Feature Search revamp' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('unmounts and unsubscribes a cockpit when Supervisor is selected', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      // The list must carry the open feature: a complete list without it is
      // an authoritative deletion.
      features: [summaryOf(feature)],
      feature,
    });
    render(<WorkspaceShell />);
    // Compare like destinations. Supervisor has its own live catalogue subscription.
    await screen.findByRole('region', { name: 'Supervisor' });
    const supervisorListeners = mock.appEventListenerCount();
    await userEvent.click(await screen.findByRole('option', { name: /Search revamp/ }));
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    await screen.findByRole('option', { name: 'Supervisor' });
    await userEvent.click(screen.getByRole('option', { name: 'Supervisor' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('region', { name: 'Feature Search revamp' }),
      ).not.toBeInTheDocument(),
    );
    await screen.findByRole('region', { name: 'Supervisor' });
    expect(mock.appEventListenerCount()).toBe(supervisorListeners);
  });
});

describe('WorkspaceShell Recovery sheet', () => {
  // The app root scopes scans to the ready server; the shell renders alone here.
  beforeEach(() => setRecoveryServer(DEFAULT_RUNTIME_ID));
  afterEach(() => resetRecoveryScansForTests());

  function emptyRecovery(mock: ReturnType<typeof installAgenticoMock>) {
    mock.api.scanRecovery.mockResolvedValue({ snapshotId: 'recovery-1', items: [] });
    mock.api.bulkPreview.mockResolvedValue({ previewId: 'p-1', eligible: [], excluded: [] });
  }

  function recoveryButton(): HTMLElement {
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });
    return within(toolbar).getByRole('button', { name: 'Recovery' });
  }

  it('offers the toolbar Recovery button on the Supervisor and feature pages', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(feature)],
      feature,
    });
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Supervisor' });
    expect(recoveryButton()).toBeVisible();
    await user.click(await screen.findByRole('option', { name: /Search revamp/ }));
    await screen.findByLabelText('Feature Search revamp');
    expect(recoveryButton()).toBeVisible();
  });

  it('opens the sheet from the toolbar, scans once, and restores focus on Escape', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    emptyRecovery(mock);
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    await screen.findByRole('option', { name: 'Supervisor' });
    const button = recoveryButton();
    await user.click(button);
    const sheet = screen.getByRole('dialog', { name: 'Recovery' });
    expect(within(sheet).getByRole('region', { name: 'Orphan sessions' })).toBeVisible();
    expect(within(sheet).getByRole('region', { name: 'Bulk resume / retry' })).toBeVisible();
    // The ordinary route starts on the orphan section.
    expect(within(sheet).getByRole('heading', { name: 'Orphan sessions' })).toHaveFocus();
    await waitFor(() => expect(mock.api.scanRecovery).toHaveBeenCalledTimes(1));
    expect(mock.api.bulkPreview).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Recovery' })).toBeNull();
    await waitFor(() => expect(button).toHaveFocus());

    // Each open is a fresh sheet, so it scans again.
    await user.click(button);
    await waitFor(() => expect(mock.api.scanRecovery).toHaveBeenCalledTimes(2));
  });

  it('auto-previews for a bulk-routed open only, never for a later plain open', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    emptyRecovery(mock);
    const { rerender } = render(<WorkspaceShell />);
    const user = userEvent.setup();
    await screen.findByRole('option', { name: 'Supervisor' });

    rerender(<WorkspaceShell routeRequest={{ id: 42, event: { target: 'bulk' } }} />);
    const sheet = await screen.findByRole('dialog', { name: 'Recovery' });
    expect(
      await within(sheet).findByText(/No features to resume or retry\. Nothing is stalled/),
    ).toBeVisible();
    expect(within(sheet).getByRole('heading', { name: 'Bulk resume / retry' })).toHaveFocus();
    expect(mock.api.bulkPreview).toHaveBeenCalledTimes(1);

    await user.click(within(sheet).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Recovery' })).toBeNull();

    // A plain open — the toolbar, then the recovery route — previews nothing.
    await user.click(recoveryButton());
    expect(await screen.findByRole('dialog', { name: 'Recovery' })).toBeVisible();
    await user.keyboard('{Escape}');
    rerender(<WorkspaceShell routeRequest={{ id: 43, event: { target: 'recovery' } }} />);
    expect(await screen.findByRole('dialog', { name: 'Recovery' })).toBeVisible();
    await waitFor(() => expect(mock.api.scanRecovery).toHaveBeenCalledTimes(3));
    expect(mock.api.bulkPreview).toHaveBeenCalledTimes(1);
  });

  it('opens the sheet from the inbox recovery jump without changing the selection', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
    });
    emptyRecovery(mock);
    const onAttentionJumpHandled = vi.fn();
    render(
      <WorkspaceShell
        attentionJump={{ requestId: 9, featureId: '__recovery__' }}
        onAttentionJumpHandled={onAttentionJumpHandled}
      />,
    );

    expect(await screen.findByRole('dialog', { name: 'Recovery' })).toBeVisible();
    expect(onAttentionJumpHandled).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('closes the sheet and opens the feature a recovery item links to', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(feature)],
      feature,
    });
    mock.api.scanRecovery.mockResolvedValue({
      snapshotId: 'recovery-1',
      items: [
        {
          key: `${FEATURE_ID}:repo-a`,
          featureId: FEATURE_ID,
          featureName: 'Search revamp',
          repoName: 'repo-a',
          processAlive: false,
          error: orphanSessionError(),
          allowedActions: ['resume', 'kill', 'skip'],
          defaultAction: 'resume',
        },
      ],
    });
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Supervisor' });

    await user.click(recoveryButton());
    const queue = await screen.findByRole('list', { name: 'Orphan session rows' });
    await user.click(within(queue).getByRole('button', { name: 'Search revamp' }));
    expect(screen.queryByRole('dialog', { name: 'Recovery' })).toBeNull();
    expect(await screen.findByLabelText('Feature Search revamp')).toBeVisible();
  });

  it('closes the sheet when Explain in chat carries a recovery reference to Supervisor', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    emptyRecovery(mock);
    const { rerender } = render(<WorkspaceShell />);
    const user = userEvent.setup();
    await screen.findByRole('option', { name: 'Supervisor' });
    await user.click(recoveryButton());
    expect(await screen.findByRole('dialog', { name: 'Recovery' })).toBeVisible();
    rerender(
      <WorkspaceShell
        routeRequest={{
          id: 51,
          event: {
            target: 'supervisor',
            draft: 'Explain the orphan session.',
            errorReference: {
              scope: 'recovery',
              code: 'orphan_session_live',
              snapshotId: 'recovery-1',
              key: `${FEATURE_ID}:repo-a`,
            },
          },
        }}
      />,
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Recovery' })).toBeNull());
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('keeps one modal boundary: a recovery or bulk route under another open form is dropped', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    emptyRecovery(mock);
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    const blocker = document.createElement('div');
    blocker.setAttribute('role', 'dialog');
    blocker.setAttribute('aria-modal', 'true');
    document.body.append(blocker);
    try {
      rerender(<WorkspaceShell routeRequest={{ id: 61, event: { target: 'recovery' } }} />);
      rerender(<WorkspaceShell routeRequest={{ id: 62, event: { target: 'bulk' } }} />);
      await act(async () => {});
      expect(screen.queryByRole('dialog', { name: 'Recovery' })).toBeNull();
      expect(mock.api.scanRecovery).not.toHaveBeenCalled();
    } finally {
      blocker.remove();
    }
  });
});

describe('WorkspaceShell feature list loading', () => {
  it('renders a compact ErrorSurface in the sidebar with the parsed code and a Retry that reloads the list', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      status: 'Implementing',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ features: [summaryOf(feature)] });
    mock.api.getFeature.mockResolvedValue(feature);
    mock.api.listFeatures.mockRejectedValueOnce(
      ipcError('E_PAYLOAD_TOO_LARGE', 'payload rejected as too large', {
        title: 'Payload too large',
      }),
    );
    render(<WorkspaceShell />);

    const sidebar = await screen.findByRole('navigation', { name: 'Feature sidebar' });
    const surface = await within(sidebar).findByRole('alert');
    expect(within(surface).getByText('E_PAYLOAD_TOO_LARGE')).toBeVisible();
    expect(within(surface).getByText('Payload too large')).toBeVisible();
    // The Supervisor page stays usable while the list is down.
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await userEvent.click(within(surface).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('option', { name: /Search revamp/ })).toBeInTheDocument();
    expect(within(sidebar).queryByText('E_PAYLOAD_TOO_LARGE')).not.toBeInTheDocument();
  });

  describe('an out-of-date list', () => {
    const rows = () => [
      featureSnapshot({
        id: FEATURE_ID,
        name: 'First feature',
        status: 'Implementing',
        createdAt: '2026-07-02T00:00:00Z',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
      featureSnapshot({
        id: SECOND_FEATURE_ID,
        name: 'Second feature',
        status: 'Implementing',
        createdAt: '2026-07-01T00:00:00Z',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    ];

    async function renderStale() {
      const features = rows();
      const mock = installAgenticoMock({
        settings: settingsWithActive(null),
        features: features.map(summaryOf),
      });
      mock.api.getFeature.mockImplementation((featureId: string) =>
        Promise.resolve(features.find((feature) => feature.id === featureId) ?? features[0]!),
      );
      render(<WorkspaceShell />);
      await screen.findByRole('option', { name: 'First feature' });
      mock.api.listFeatures.mockRejectedValueOnce(
        ipcError('E_RUNTIME_UNAVAILABLE', 'runtime gone', { title: 'Runtime unavailable' }),
      );
      act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'feature' } as never));
      const stale = await screen.findByTestId('feature-list-stale');
      await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(2));
      mock.api.getFeature.mockClear();
      return { mock, stale, features };
    }

    it('keeps the last rows, marked out of date with Retry, and arrows only move focus', async () => {
      const { mock, stale } = await renderStale();
      expect(stale).toHaveTextContent('List out of date');
      expect(stale).toHaveTextContent('Enter to open after a fresh check');
      const supervisor = screen.getByRole('option', { name: 'Supervisor' });
      act(() => supervisor.focus());
      await userEvent.keyboard('{ArrowDown}{ArrowDown}{End}');
      expect(screen.getByRole('option', { name: 'Second feature' })).toHaveFocus();
      expect(supervisor).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('region', { name: 'Supervisor' })).toBeInTheDocument();
      // Scanning made no destination checks.
      expect(mock.api.getFeature).not.toHaveBeenCalled();
    });

    it('opens a row only after a fresh read of that identity', async () => {
      const { mock } = await renderStale();
      const row = screen.getByRole('option', { name: 'Second feature' });
      act(() => row.focus());
      await userEvent.keyboard('{Enter}');
      expect(mock.api.getFeature).toHaveBeenCalledWith(SECOND_FEATURE_ID);
      expect(await screen.findByRole('region', { name: 'Feature Second feature' })).toBeVisible();
      expect(row).toHaveAttribute('aria-selected', 'true');
    });

    it('explains a failed check in place and keeps the work and history', async () => {
      const { mock } = await renderStale();
      mock.api.getFeature.mockRejectedValueOnce(
        ipcError('E_RUNTIME_UNAVAILABLE', 'runtime gone', { title: 'Runtime unavailable' }),
      );
      await userEvent.click(screen.getByRole('option', { name: 'First feature' }));
      expect(await screen.findByText("Couldn't open First feature.")).toBeVisible();
      expect(screen.getByRole('region', { name: 'Supervisor' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('lets only the latest still-intended choice navigate', async () => {
      const { mock, features } = await renderStale();
      let releaseFirst: (value: FeatureSnapshot) => void = () => {};
      mock.api.getFeature.mockImplementationOnce(
        () => new Promise<FeatureSnapshot>((resolve) => (releaseFirst = resolve)),
      );
      await userEvent.click(screen.getByRole('option', { name: 'First feature' }));
      await userEvent.click(screen.getByRole('option', { name: 'Second feature' }));
      expect(await screen.findByRole('region', { name: 'Feature Second feature' })).toBeVisible();
      await act(async () => releaseFirst(features[0]!));
      expect(screen.getByRole('region', { name: 'Feature Second feature' })).toBeVisible();
      expect(screen.getByRole('option', { name: 'First feature' })).toHaveAttribute(
        'aria-selected',
        'false',
      );
    });

    it('returns to normal browsing after a successful Retry without opening anything', async () => {
      const { stale } = await renderStale();
      await userEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
      await waitFor(() =>
        expect(screen.queryByTestId('feature-list-stale')).not.toBeInTheDocument(),
      );
      expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      act(() => screen.getByRole('option', { name: 'Supervisor' }).focus());
      await userEvent.keyboard('{ArrowDown}');
      expect(await screen.findByRole('region', { name: 'Feature First feature' })).toBeVisible();
    });
  });

  it('notes an incomplete read without showing codes', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp', status: 'Created' });
    installAgenticoMock({
      features: [summaryOf(feature)],
      listWarnings: [canonicalWarning({ code: 'feature_load_failed' })],
    });
    render(<WorkspaceShell />);
    expect(
      await screen.findByText('Some features could not be read. The list may be incomplete.'),
    ).toBeVisible();
  });

  it('never renders the list-level load warnings strip', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp', status: 'Created' });
    installAgenticoMock({
      features: [summaryOf(feature)],
      listWarnings: [
        canonicalWarning({
          code: 'feature_load_failed',
          title: 'Feature could not be loaded',
          summary: 'The feature file for "broken-feature" could not be read.',
        }),
      ],
    });
    render(<WorkspaceShell />);

    expect(await screen.findByRole('option', { name: /Search revamp/ })).toBeInTheDocument();
    expect(screen.queryByText('feature_load_failed')).toBeNull();
  });

  it('fetches detail only for the sidebar rows that need it, never one per feature', async () => {
    const running = featureSnapshot({
      id: FEATURE_ID,
      name: 'Mid-flight feature',
      status: 'Implementing',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const resting = ['aaaa1111bbbb2222', 'cccc3333dddd4444', 'eeee5555ffff6666'].map((id, index) =>
      featureSnapshot({
        id,
        name: `Finished feature ${index}`,
        status: 'Done',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    );
    const snapshots = [running, ...resting];
    const mock = installAgenticoMock({ features: snapshots.map(summaryOf) });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(snapshots.find((snapshot) => snapshot.id === featureId) ?? running),
    );
    render(<WorkspaceShell />);

    // Every row renders from its list summary (the done-only group starts closed).
    expect(await screen.findByRole('option', { name: /Mid-flight feature/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ready & past, 3 features' })).toBeInTheDocument();
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledWith(FEATURE_ID));
    expect(mock.api.getFeature).toHaveBeenCalledTimes(1);
  });

  it('does not refetch the list when the window regains focus', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    render(<WorkspaceShell />);
    await screen.findByRole('region', { name: 'Supervisor' });
    await waitFor(() => expect(mock.api.listFeatures).toHaveBeenCalledTimes(1));

    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.api.listFeatures).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceShell toolbar', () => {
  it('toggles and persists shell.sidebarCollapsed from the sidebar-toggle button', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    render(<WorkspaceShell />);

    const user = userEvent.setup();
    const sidebar = await screen.findByRole('navigation', { name: 'Feature sidebar' });
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });

    // The window-chrome cluster lives in the sidebar while it is visible,
    // per Claude Desktop — not in the content toolbar.
    const toggle = await within(sidebar).findByRole('button', { name: 'Hide sidebar' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    await user.click(toggle);
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { sidebarCollapsed: true },
      }),
    );
    // Collapsing hides the sidebar with its header, so the same cluster —
    // toggle and magnifier both — moves into the toolbar and is never
    // rendered twice.
    const reopened = await within(toolbar).findByRole('button', { name: 'Show sidebar' });
    expect(reopened).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('button', { name: /sidebar/ })).toHaveLength(1);
    expect(within(toolbar).getByRole('button', { name: 'Search features' })).toBeVisible();
    expect(within(sidebar).queryByRole('button', { name: 'Search features' })).toBeNull();
  });

  it('opens the command palette from the sidebar header magnifier, exactly as ⌘K does', async () => {
    installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    const onOpenPalette = vi.fn();
    render(<WorkspaceShell onOpenPalette={onOpenPalette} />);

    const sidebar = await screen.findByRole('navigation', { name: 'Feature sidebar' });
    await userEvent
      .setup()
      .click(await within(sidebar).findByRole('button', { name: 'Search features' }));
    expect(onOpenPalette).toHaveBeenCalledTimes(1);
  });

  it('keeps only the runtime identity in the footer', async () => {
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Connected to the app-owned runtime.',
        ownership: 'app-owned',
        kind: 'local',
      },
    });
    render(<WorkspaceShell />);

    expect(
      await screen.findByRole('button', { name: 'Runtime ready — switch server' }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Ask/ })).not.toBeInTheDocument();
  });

  it('shows runtime problems as passive status instead of a server picker', async () => {
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: {
        status: 'error',
        stage: 'connect',
        detail: 'The runtime is unreachable.',
        ownership: 'none',
        error: {
          code: 'E_GATEWAY',
          class: 'blocking',
          title: 'Connection failed',
          summary: 'The runtime is unreachable.',
        },
      },
    });
    render(<WorkspaceShell />);

    expect(await screen.findByText('Runtime needs attention')).toBeVisible();
    expect(screen.queryByRole('button', { name: /switch server/ })).not.toBeInTheDocument();
  });

  it('shows the named server in the footer instead of the generic ready label', async () => {
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Connected to an externally managed Agentico runtime.',
        ownership: 'external',
        kind: 'remote',
        serverName: 'frothy-macchiato',
      },
    });
    render(<WorkspaceShell />);

    // The footer pill is now the server control: the name rides its button.
    expect(
      await screen.findByRole('button', { name: 'frothy-macchiato — switch server' }),
    ).toBeVisible();
    expect(screen.queryByText('Runtime ready')).toBeNull();
  });

  it('falls back to "Runtime ready" for a ready but name-less server', async () => {
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Connected to an externally managed Agentico runtime.',
        ownership: 'external',
        kind: 'remote',
      },
    });
    render(<WorkspaceShell />);

    expect(await screen.findByText('Runtime ready')).toBeVisible();
  });

  it('never shows the server name while connecting or needing attention', async () => {
    installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: {
        status: 'discovering',
        stage: 'discover',
        detail: 'Looking for a running Agentico runtime.',
        ownership: 'none',
        serverName: 'frothy-macchiato',
      },
    });
    render(<WorkspaceShell />);

    expect(await screen.findByText('Connecting')).toBeVisible();
    expect(screen.queryByText('frothy-macchiato')).toBeNull();
  });

  it('titles the toolbar with the feature name and a repo · branch sub-line', async () => {
    installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    render(<WorkspaceShell />);

    const toolbar = await screen.findByRole('banner', { name: 'Workspace toolbar' });
    expect(await within(toolbar).findByText('Search revamp')).toBeVisible();
    expect(within(toolbar).getByText('repo-a · feature/search-revamp')).toBeVisible();
  });

  it('adds a +N suffix to the sub-line when a feature spans more than one repository', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      repos: ['repo-a', 'repo-b', 'repo-c'],
    });
    installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
    });
    render(<WorkspaceShell />);

    expect(await screen.findByText('repo-a · feature/search-revamp +2')).toBeInTheDocument();
  });

  it('opens the ⋯ menu from the feature status row, and it closes when the inbox opens', async () => {
    installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    render(<WorkspaceShell />);

    const cockpit = await screen.findByRole('region', { name: 'Feature Search revamp' });
    const row = within(cockpit).getByRole('group', { name: 'Feature actions' });
    const user = userEvent.setup();
    await user.click(within(row).getByLabelText('More actions'));
    const menu = within(row).getByRole('menu');
    expect(menu).toBeVisible();

    // One transient popover per window: the inbox takes the slot.
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });
    await user.click(within(toolbar).getByRole('button', { name: /^Attention inbox/ }));
    expect(screen.getByRole('complementary', { name: 'Attention inbox' })).toBeVisible();
    expect(menu).not.toBeVisible();
  });

  it('keeps the feature status and run commands in the cockpit, out of the toolbar', async () => {
    installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }))],
      feature: featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
    });
    render(<WorkspaceShell />);

    // The feature's status row is the cockpit's first line; the toolbar
    // keeps only window-wide commands.
    const cockpit = await screen.findByRole('region', { name: 'Feature Search revamp' });
    expect(within(cockpit).getByRole('status', { name: 'Current feature status' })).toBeVisible();
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });
    expect(within(toolbar).queryByRole('group', { name: 'Feature actions' })).toBeNull();
    expect(within(toolbar).queryByRole('status', { name: 'Current feature status' })).toBeNull();
  });

  it('wires the status-row inspector toggle into the wide-layout split-view pane, hides it on Supervisor, and resets it across a feature switch', async () => {
    const secondFeature = featureSnapshot({ id: SECOND_FEATURE_ID, name: 'Second feature' });
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [
        summaryOf(featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' })),
        summaryOf(secondFeature),
      ],
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(
        featureId === SECOND_FEATURE_ID
          ? secondFeature
          : featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' }),
      ),
    );
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    const cockpit = await screen.findByRole('region', { name: 'Feature Search revamp' });
    // The toggle closes the feature's own status row.
    const toggle = within(cockpit).getByRole('button', { name: 'Toggle inspector' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('heading', { name: 'Search revamp' })).not.toBeInTheDocument();

    await user.click(toggle);
    expect(await screen.findByRole('heading', { name: 'Search revamp' })).toBeVisible();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    // Switching the selected feature unmounts and remounts the cockpit
    // (`key={featureId}`), so the session-only inspector state resets to
    // closed with no dedicated reset logic.
    await user.click(await screen.findByRole('option', { name: /Second feature/ }));
    await screen.findByRole('region', { name: 'Feature Second feature' });
    expect(screen.queryByRole('heading', { name: 'Second feature' })).not.toBeInTheDocument();
    const toggleForSecond = screen.getByRole('button', { name: 'Toggle inspector' });
    expect(toggleForSecond).toHaveAttribute('aria-pressed', 'false');

    // Absent entirely on Supervisor, where no feature is selected; New
    // feature stays.
    await user.click(screen.getByRole('option', { name: 'Supervisor' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Toggle inspector' })).not.toBeInTheDocument(),
    );
    expect(screen.queryByLabelText('More actions')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New feature' })).toBeVisible();
  });
});

/** One waiting-lane feature (a lane expanded by default) plus one done-lane
 * feature (collapsed by default) — enough to exercise both "visible rows
 * only" (Arrow/Home/End) and "every row regardless of disclosure" (⌘2-9). */
function waitingAndDoneFixture() {
  const waiting = featureSnapshot({
    id: FEATURE_ID,
    name: 'Needs a decision',
    status: 'PlanNeedsReview',
    actions: [],
  });
  const done = featureSnapshot({
    id: SECOND_FEATURE_ID,
    name: 'Finished feature',
    status: 'Done',
    setup: { status: 'done', attempt: 1, tasks: [] },
  });
  return [waiting, done] as const;
}

function installWaitingAndDoneMock() {
  const [waiting, done] = waitingAndDoneFixture();
  const mock = installAgenticoMock({ features: [waiting, done].map(summaryOf) });
  mock.api.getFeature.mockImplementation((featureId: string) =>
    Promise.resolve([waiting, done].find((feature) => feature.id === featureId) ?? waiting),
  );
  return mock;
}

describe('WorkspaceShell keyboard shortcuts', () => {
  it('moves focus and selection together through visible rows with Arrow/Home/End, skipping a closed group', async () => {
    installWaitingAndDoneMock();
    render(<WorkspaceShell />);

    const supervisorRow = await screen.findByRole('option', { name: 'Supervisor' });
    const waitingRow = await screen.findByRole('option', { name: /Needs a decision/ });
    // A done-only Ready & past starts closed; its rows are not offered
    // (⌘2-9 still reaches them below).
    expect(screen.queryByRole('option', { name: /Finished feature/ })).not.toBeInTheDocument();

    // The pinned Supervisor row is first and takes part in the roving focus
    // like any other row.
    supervisorRow.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(waitingRow).toHaveFocus();
    expect(waitingRow).toHaveAttribute('aria-selected', 'true');
    expect(supervisorRow).toHaveAttribute('aria-selected', 'false');

    // Only two visible rows exist; ArrowDown from the last one wraps to Supervisor.
    await userEvent.keyboard('{ArrowDown}');
    expect(supervisorRow).toHaveFocus();
    expect(supervisorRow).toHaveAttribute('aria-selected', 'true');

    // ArrowUp from the first row wraps to the last visible one.
    await userEvent.keyboard('{ArrowUp}');
    expect(waitingRow).toHaveFocus();

    await userEvent.keyboard('{Home}');
    expect(supervisorRow).toHaveFocus();
    expect(supervisorRow).toHaveAttribute('aria-selected', 'true');

    await userEvent.keyboard('{End}');
    expect(waitingRow).toHaveFocus();
    expect(waitingRow).toHaveAttribute('aria-selected', 'true');
    expect(supervisorRow).toHaveAttribute('aria-selected', 'false');
  });

  it('selects a feature by absolute sidebar position with ⌘2-9, including one inside a closed group', async () => {
    installWaitingAndDoneMock();
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    // ⌘2 → the 1st feature in absolute order (the waiting lane sorts first).
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    expect(await screen.findByRole('option', { name: /Needs a decision/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // ⌘3 → the 2nd feature, inside the still-closed Ready & past: it opens
    // without reopening the group, whose heading names it.
    fireEvent.keyDown(window, { key: '3', metaKey: true });
    expect(
      await screen.findByRole('button', {
        name: 'Ready & past, 1 feature, includes selected Finished feature',
      }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(await screen.findByRole('region', { name: 'Feature Finished feature' })).toBeVisible();
  });

  it('bails on ⌘2-9 and ⌘⌃S when a text input is focused, letting the keystroke through untouched', async () => {
    const mock = installWaitingAndDoneMock();
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    try {
      fireEvent.keyDown(input, { key: '2', metaKey: true });
      expect(screen.getByRole('option', { name: /Needs a decision/ })).toHaveAttribute(
        'aria-selected',
        'false',
      );

      fireEvent.keyDown(input, { key: 'S', ctrlKey: true, shiftKey: true });
      expect(mock.api.updateSettings).not.toHaveBeenCalled();
    } finally {
      input.remove();
    }
  });

  it('toggles and persists shell.sidebarCollapsed from the sidebar shortcut (Ctrl+Shift+S off macOS) through the same path as the toolbar button', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    await screen.findByRole('option', { name: 'Supervisor' });
    expectSidebarCollapsed(false);

    await user.keyboard('{Control>}{Shift>}S{/Shift}{/Control}');
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { sidebarCollapsed: true },
      }),
    );
    expectSidebarCollapsed(true);
  });
});

describe('WorkspaceShell session history', () => {
  function selected(name: RegExp | string) {
    return screen.getByRole('option', { name });
  }

  it('steps Back and Forward from the title without pushing, and a new choice clears Forward', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: /Needs a decision/ });
    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    expect(back).toHaveAttribute('aria-disabled', 'true');
    expect(back).toHaveAttribute('title', 'Nothing to go back to');

    // Supervisor → waiting → done (inside the closed group, by ⌘3).
    await user.click(selected(/Needs a decision/));
    fireEvent.keyDown(window, { key: '3', metaKey: true });
    expect(await screen.findByRole('region', { name: 'Feature Finished feature' })).toBeVisible();
    expect(back).not.toHaveAttribute('aria-disabled');
    expect(back.getAttribute('title')).toMatch(/^Back to Needs a decision/);

    await user.click(back);
    expect(selected(/Needs a decision/)).toHaveAttribute('aria-selected', 'true');
    expect(forward.getAttribute('title')).toMatch(/^Forward to Finished feature/);
    await user.click(back);
    expect(selected('Supervisor')).toHaveAttribute('aria-selected', 'true');
    expect(back).toHaveAttribute('aria-disabled', 'true');

    // Clicking a disabled direction does nothing.
    await user.click(back);
    expect(selected('Supervisor')).toHaveAttribute('aria-selected', 'true');

    await user.click(forward);
    expect(selected(/Needs a decision/)).toHaveAttribute('aria-selected', 'true');
    // Re-selecting the current destination keeps Forward.
    await user.click(selected(/Needs a decision/));
    expect(forward).not.toHaveAttribute('aria-disabled');
    // A new distinct choice clears it.
    await user.click(selected('Supervisor'));
    expect(forward).toHaveAttribute('aria-disabled', 'true');
    expect(back.getAttribute('title')).toMatch(/^Back to Needs a decision/);
  });

  it('moves once per Alt+Left / Alt+Right, even from a text field', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await user.click(await screen.findByRole('option', { name: /Needs a decision/ }));

    const input = document.createElement('textarea');
    document.body.appendChild(input);
    input.focus();
    try {
      fireEvent.keyDown(input, { key: 'ArrowLeft', altKey: true });
      expect(selected('Supervisor')).toHaveAttribute('aria-selected', 'true');
      fireEvent.keyDown(input, { key: 'ArrowRight', altKey: true });
      expect(selected(/Needs a decision/)).toHaveAttribute('aria-selected', 'true');
      // Shifted (selection-extending) and composing keystrokes stay with the field.
      fireEvent.keyDown(input, { key: 'ArrowLeft', altKey: true, shiftKey: true });
      fireEvent.keyDown(input, { key: 'ArrowLeft', altKey: true, isComposing: true });
      expect(selected(/Needs a decision/)).toHaveAttribute('aria-selected', 'true');
    } finally {
      input.remove();
    }
  });

  it('drops a move while a modal dialog owns the window, and never replays it', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await user.click(await screen.findByRole('option', { name: /Needs a decision/ }));

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Back', hidden: true }));
    expect(selected(/Needs a decision/)).toHaveAttribute('aria-selected', 'true');
    dialog.remove();
    // Nothing queued: dismissing the dialog does not move.
    await act(async () => {});
    expect(selected(/Needs a decision/)).toHaveAttribute('aria-selected', 'true');
  });

  it('collapses a keyboard scan to one stop, and a scan back to its start leaves history intact', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    const supervisorRow = await screen.findByRole('option', { name: 'Supervisor' });
    const waitingRow = await screen.findByRole('option', { name: /Needs a decision/ });
    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });

    // Build Supervisor → waiting, step Back so Forward holds waiting.
    await user.click(waitingRow);
    await user.click(back);
    expect(forward).not.toHaveAttribute('aria-disabled');

    // A scan that ends where it started changes nothing.
    supervisorRow.focus();
    await user.keyboard('{ArrowDown}{ArrowUp}');
    expect(supervisorRow).toHaveAttribute('aria-selected', 'true');
    expect(forward).not.toHaveAttribute('aria-disabled');
    expect(back).toHaveAttribute('aria-disabled', 'true');

    // Several previews are one stop: Back returns to the origin.
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(waitingRow).toHaveAttribute('aria-selected', 'true');
    expect(waitingRow).toHaveFocus();
    fireEvent.keyDown(waitingRow, { key: 'ArrowLeft', altKey: true });
    expect(supervisorRow).toHaveAttribute('aria-selected', 'true');
    expect(back).toHaveAttribute('aria-disabled', 'true');
    // Forward returns to the last preview.
    fireEvent.keyDown(window, { key: 'ArrowRight', altKey: true });
    expect(waitingRow).toHaveAttribute('aria-selected', 'true');
  });

  it('publishes Back and Forward availability for the native menu', async () => {
    const [waiting, done] = waitingAndDoneFixture();
    const mock = installAgenticoMock({
      features: [waiting, done].map(summaryOf),
      feature: waiting,
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Runtime ready.',
        ownership: 'app-owned',
        kind: 'local',
      },
    });
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await user.click(await screen.findByRole('option', { name: /Needs a decision/ }));
    const lastPush = () => {
      const calls = mock.api.publishUiState.mock.calls;
      return calls[calls.length - 1]![0] as MainWindowUiState;
    };
    await waitFor(() => expect(lastPush().canGoBack).toBe(true));
    expect(lastPush().canGoForward).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(lastPush().canGoForward).toBe(true));
    expect(lastPush().canGoBack).toBe(false);
  });
});

describe('WorkspaceShell focus return', () => {
  // The app keeps drafts above the shell, so they survive the pane's unmount.
  function renderWithDrafts() {
    return render(
      <SupervisorDraftsContext.Provider value={new SupervisorDraftsStore()}>
        <WorkspaceShell />
      </SupervisorDraftsContext.Provider>,
    );
  }

  async function composerWithRange(user: ReturnType<typeof userEvent.setup>) {
    const composer = await waitFor(() => {
      const element = document.getElementById('supervisor-composer') as HTMLTextAreaElement | null;
      expect(element).not.toBeNull();
      expect(element).toBeEnabled();
      return element!;
    });
    await user.click(composer);
    await user.type(composer, 'first line{Shift>}{Enter}{/Shift}second line');
    composer.setSelectionRange(3, 15, 'backward');
    fireEvent.keyUp(composer, { key: 'Shift' });
    return composer;
  }

  function expectRange(composer: HTMLTextAreaElement) {
    expect([composer.selectionStart, composer.selectionEnd, composer.selectionDirection]).toEqual([
      3,
      15,
      'backward',
    ]);
  }

  it('one Back after a pointer detour resumes editing at the same range', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    renderWithDrafts();
    await composerWithRange(user);

    await user.click(screen.getByRole('option', { name: /Needs a decision/ }));
    await screen.findByRole('region', { name: /Feature Needs a decision/ });
    await user.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => {
      const composer = document.getElementById('supervisor-composer') as HTMLTextAreaElement;
      expect(composer).toHaveFocus();
      expectRange(composer);
    });
    expect((document.getElementById('supervisor-composer') as HTMLTextAreaElement).value).toBe(
      'first line\nsecond line',
    );
  });

  it('resumes the same range when the workspace remounts on a server it already visited', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    // The stores App keeps above the readiness gate: a switch away and back
    // (or a reload that imported the handoff) remounts the shell over them.
    const navigation = new SessionNavigation();
    const drafts = new SupervisorDraftsStore();
    const mount = () =>
      render(
        <SessionNavigationContext.Provider value={navigation}>
          <SupervisorDraftsContext.Provider value={drafts}>
            <WorkspaceShell />
          </SupervisorDraftsContext.Provider>
        </SessionNavigationContext.Provider>,
      );
    const first = mount();
    await composerWithRange(user);
    first.unmount();

    mount();
    await waitFor(() => {
      const composer = document.getElementById('supervisor-composer') as HTMLTextAreaElement;
      expect(composer).toHaveFocus();
      expectRange(composer);
    });
  });

  it('explains a remembered target that is gone and focuses the list row instead', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    const navigation = new SessionNavigation();
    render(
      <SessionNavigationContext.Provider value={navigation}>
        <SupervisorDraftsContext.Provider value={new SupervisorDraftsStore()}>
          <WorkspaceShell />
        </SupervisorDraftsContext.Provider>
      </SessionNavigationContext.Provider>,
    );
    await user.click(await screen.findByRole('option', { name: /Needs a decision/ }));
    await screen.findByRole('region', { name: /Feature Needs a decision/ });
    navigation.rememberView('default-runtime', { kind: 'supervisor' }, 'paneFocus', {
      key: 'a-control-that-no-longer-exists',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    (document.activeElement as HTMLElement | null)?.blur();

    await waitFor(() => expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveFocus(), {
      timeout: 4000,
    });
    expect(
      screen.getByText(
        'What you last had focused here is no longer available. Focus is on Supervisor in the list.',
      ),
    ).toBeInTheDocument();
  });

  it('keeps list focus while scanning, and Back from the scan resumes editing', async () => {
    installWaitingAndDoneMock();
    const user = userEvent.setup();
    renderWithDrafts();
    await composerWithRange(user);

    // Tab out to the list and scan: the list keeps focus through the previews.
    const supervisorRow = screen.getByRole('option', { name: 'Supervisor' });
    supervisorRow.focus();
    await user.keyboard('{ArrowDown}');
    const waitingRow = screen.getByRole('option', { name: /Needs a decision/ });
    expect(waitingRow).toHaveFocus();
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(waitingRow).toHaveFocus();

    fireEvent.keyDown(waitingRow, { key: 'ArrowLeft', altKey: true });
    await waitFor(() => {
      const composer = document.getElementById('supervisor-composer') as HTMLTextAreaElement;
      expect(composer).toHaveFocus();
      expectRange(composer);
    });
  });
});

describe('WorkspaceShell history repair after a deletion', () => {
  const IDS = { a: 'aaaa1111bbbb2222', b: 'bbbb2222cccc3333', c: 'cccc3333dddd4444' };
  const NAMES = { a: 'Alpha work', b: 'Bravo work', c: 'Charlie work' };

  function threeFeatures() {
    const features = (['a', 'b', 'c'] as const).map((key) =>
      featureSnapshot({ id: IDS[key], name: NAMES[key], status: 'Created' }),
    );
    const mock = installAgenticoMock({ features: features.map(summaryOf) });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(features.find((feature) => feature.id === featureId) ?? features[0]!),
    );
    return { mock, features };
  }

  /** Supervisor → A → B → C, then Back to B. */
  async function visitThreeAndStepBack(user: ReturnType<typeof userEvent.setup>) {
    for (const name of [NAMES.a, NAMES.b, NAMES.c]) {
      await user.click(await screen.findByRole('option', { name: new RegExp(name) }));
    }
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('option', { name: new RegExp(NAMES.b) })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  }

  it('replaces the active deleted stop with Supervisor, keeping Back to A and Forward to C', async () => {
    const { mock, features } = threeFeatures();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await visitThreeAndStepBack(user);

    mock.api.listFeatures.mockResolvedValue({
      features: [features[0]!, features[2]!].map(summaryOf),
      warnings: [],
    });
    act(() =>
      mock.emitAppEvent({ type: 'invalidated', kind: 'feature.deleted', featureId: IDS.b }),
    );

    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(screen.getByText('Bravo work was deleted. Back and Forward skip it now.')).toBeVisible();
    const back = screen.getByRole('button', { name: 'Back' });
    const forward = screen.getByRole('button', { name: 'Forward' });
    expect(back.getAttribute('title')).toBe(`Back to ${NAMES.a}`);
    expect(forward.getAttribute('title')).toBe(`Forward to ${NAMES.c}`);

    // The explanation is given once: the next move clears it.
    await user.click(forward);
    expect(screen.getByRole('option', { name: new RegExp(NAMES.c) })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByText(/was deleted/)).toBeNull();
  });

  it('keeps the place when the list is partial, and repairs on a not_found read', async () => {
    const { mock, features } = threeFeatures();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await visitThreeAndStepBack(user);

    // A partial list (warnings) proves nothing.
    mock.api.listFeatures.mockResolvedValue({
      features: [features[0]!, features[2]!].map(summaryOf),
      warnings: [canonicalWarning()],
    });
    act(() =>
      mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: IDS.b }),
    );
    await waitFor(() => expect(mock.api.listFeatures).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByText(/was deleted/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Forward' }).getAttribute('title')).toBe(
      `Forward to ${NAMES.c}`,
    );

    // The feature's own read answering not_found is authoritative.
    mock.api.getFeature.mockRejectedValue(
      ipcError('not_found', 'feature not found', { title: 'Feature not found' }),
    );
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'resync' }));
    expect(
      await screen.findByText('Bravo work was deleted. Back and Forward skip it now.'),
    ).toBeVisible();
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/was deleted/)).toBeNull();
  });

  it('ignores a list read issued before the feature was opened', async () => {
    const { mock, features } = threeFeatures();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: new RegExp(NAMES.a) });

    // A read without C is issued, then C is opened, then the read lands.
    let resolveList: (value: unknown) => void = () => {};
    mock.api.listFeatures.mockImplementationOnce(
      () => new Promise((resolve) => (resolveList = resolve)),
    );
    act(() =>
      mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: IDS.a }),
    );
    await user.click(screen.getByRole('option', { name: new RegExp(NAMES.c) }));
    await act(async () => {
      resolveList({ features: [features[0]!, features[1]!].map(summaryOf), warnings: [] });
    });
    // The stale read drops C's row, but C stays the current stop.
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.getByRole('button', { name: 'Back' }).getAttribute('title')).toBe(
      'Back to Supervisor',
    );
    expect(screen.queryByText(/was deleted/)).toBeNull();
  });
});

describe('WorkspaceShell auto-collapse at narrow viewports', () => {
  it('auto-collapses visually below ~700px without ever calling updateSettings, and re-expands above it', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    expectSidebarCollapsed(false);
    mock.api.updateSettings.mockClear();

    matchMediaState.narrowShell = true;
    dispatchMediaChange('(max-width: 699.98px)', true);
    await waitFor(() => expectSidebarCollapsed(true));
    expect(mock.api.updateSettings).not.toHaveBeenCalled();

    matchMediaState.narrowShell = false;
    dispatchMediaChange('(max-width: 699.98px)', false);
    await waitFor(() => expectSidebarCollapsed(false));
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('stays collapsed at any width once the user has explicitly collapsed the sidebar', async () => {
    installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: { featureByServer: {}, sidebarCollapsed: true },
      },
      features: [],
    });
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    expectSidebarCollapsed(true);

    matchMediaState.narrowShell = false;
    dispatchMediaChange('(max-width: 699.98px)', false);
    expectSidebarCollapsed(true);
  });
});

describe('WorkspaceShell list drawer and dock width', () => {
  const originalWidth = window.innerWidth;

  function setViewport(width: number): void {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
  }

  function narrow(on: boolean): void {
    matchMediaState.narrowShell = on;
    act(() => dispatchMediaChange('(max-width: 699.98px)', on));
  }

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
    matchMediaState.narrowShell = false;
  });

  function drawerFixture(shell: Record<string, unknown> = {}) {
    const features = ['Alpha', 'Bravo', 'Charlie'].map((name, index) =>
      featureSnapshot({ id: `drawer-${index}`, name, status: 'Created' }),
    );
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: { featureByServer: {}, sidebarCollapsed: false, ...shell },
      },
      features: features.map(summaryOf),
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(features.find((feature) => feature.id === featureId) ?? features[0]!),
    );
    return { mock, features };
  }

  it('fits a 350 px preference to a 700 px window as 300 px, then restores it on widening', async () => {
    const { mock } = drawerFixture({ sidebarWidth: 350 });
    setViewport(700);
    const { container } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    const workspace = container.querySelector<HTMLElement>('.workspace')!;
    expect(workspace.style.getPropertyValue('--sidebar-width')).toBe('300px');
    const separator = screen.getByRole('separator', { name: 'Resize sidebar' });
    expect(separator).toHaveAttribute('aria-valuemax', '300');
    expect(separator).toHaveAttribute('aria-valuenow', '300');

    setViewport(1080);
    expect(workspace.style.getPropertyValue('--sidebar-width')).toBe('350px');
    expect(screen.getByRole('separator', { name: 'Resize sidebar' })).toHaveAttribute(
      'aria-valuemax',
      '520',
    );
    // Only deliberate resizes write the preference.
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('opens the drawer from the toggle below 700 px and browses without opening anything', async () => {
    const { mock } = drawerFixture();
    narrow(true);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor', hidden: true });
    const toggle = screen.getByRole('button', { name: 'Show sidebar' });
    mock.api.updateSettings.mockClear();

    await user.click(toggle);
    const drawer = screen.getByRole('dialog', { name: 'Feature list' });
    // Browsing starts at the current destination.
    const supervisor = within(drawer).getByRole('option', { name: 'Supervisor' });
    await waitFor(() => expect(supervisor).toHaveFocus());

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(within(drawer).getByRole('option', { name: 'Bravo' })).toHaveFocus();
    // A provisional highlight: no pane opened, no selection written, no history.
    expect(supervisor).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: /^Feature / })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute(
      'title',
      'Nothing to go back to',
    );

    // Innermost first: the highlighted row's details, then the drawer.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Feature list' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show sidebar' })).toHaveFocus());
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('lands Enter on a feature’s blocking failure heading once it is laid out', async () => {
    const { features } = drawerFixture();
    features[0] = featureSnapshot({
      id: 'drawer-0',
      name: 'Alpha',
      status: 'Failed',
      failure: {
        code: 'provider_failed',
        class: 'blocking',
        title: 'The provider stopped responding',
        summary: 'The run ended before the phase completed.',
      },
    });
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    const supervisor = await screen.findByRole('option', { name: 'Supervisor' });
    act(() => supervisor.focus());

    // An arrow previews the feature; focus stays in the list.
    await user.keyboard('{ArrowDown}');
    const alpha = screen.getByRole('option', { name: /Alpha/ });
    expect(alpha).toHaveFocus();
    await screen.findByText('The provider stopped responding');
    expect(alpha).toHaveFocus();

    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByText('The provider stopped responding')).toHaveFocus());
  });

  it('opens the activated row once and closes the drawer', async () => {
    const { mock } = drawerFixture();
    narrow(true);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await user.click(await screen.findByRole('button', { name: 'Show sidebar' }));
    const drawer = screen.getByRole('dialog', { name: 'Feature list' });
    await waitFor(() =>
      expect(within(drawer).getByRole('option', { name: 'Supervisor' })).toHaveFocus(),
    );
    await user.keyboard('{ArrowDown}{Enter}');

    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();
    expect(await screen.findByRole('region', { name: 'Feature Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute(
      'title',
      'Back to Supervisor',
    );
    // One visit: the selection is written once.
    await waitFor(() =>
      expect(JSON.stringify(mock.api.updateSettings.mock.calls)).toContain('drawer-0'),
    );
  });

  it('keeps the drawer through a widening until dismissed, then docks per the preference', async () => {
    drawerFixture();
    narrow(true);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await user.click(await screen.findByRole('button', { name: 'Show sidebar' }));
    expect(screen.getByRole('dialog', { name: 'Feature list' })).toBeInTheDocument();

    narrow(false);
    expect(screen.getByRole('dialog', { name: 'Feature list' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close feature list' }));
    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();
    expectSidebarCollapsed(false);
  });

  it('hands focus to the toggle when the docked list hides with focus inside it', async () => {
    drawerFixture();
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    const row = await screen.findByRole('option', { name: 'Supervisor' });
    row.focus();
    narrow(true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show sidebar' })).toHaveFocus());
    narrow(false);
    await user.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expectSidebarCollapsed(true);
  });
});

describe('WorkspaceShell ambient notices', () => {
  const readyUpdate: UpdateState = {
    status: 'ready',
    currentVersion: '0.1.0',
    targetVersion: '0.2.0',
    packageFormat: 'macos',
    signatureStatus: 'verified',
    message: 'A verified update is downloaded and ready to install.',
  };

  it('shows the footer dot and the toolbar trigger together, and drops both on dismissal', async () => {
    installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    const view = render(<WorkspaceShell updateState={readyUpdate} />);
    const user = userEvent.setup();

    const trigger = await screen.findByRole('button', { name: 'Show available update' });
    expect(screen.getByRole('img', { name: 'Update available' })).toBeVisible();

    await user.click(trigger);
    const popover = screen.getByRole('region', { name: 'Available update' });
    expect(popover).toHaveTextContent('Agentico 0.2.0 is available');

    view.rerender(<WorkspaceShell updateState={readyUpdate} updateDismissedVersion="0.2.0" />);
    expect(screen.queryByRole('button', { name: 'Show available update' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Update available' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Available update' })).not.toBeInTheDocument();
  });

  it('agrees across the bell badge, the sidebar rows and group count, and the tray count', async () => {
    const questioned = featureSnapshot({
      id: FEATURE_ID,
      name: 'Needs answers',
      status: 'Failed',
      actions: [],
    });
    const gated = featureSnapshot({
      id: SECOND_FEATURE_ID,
      name: 'Needs a gate',
      status: 'Failed',
      actions: [],
    });
    const snapshots = [questioned, gated];
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: snapshots.map(summaryOf),
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(snapshots.find((snapshot) => snapshot.id === featureId) ?? snapshots[0]!),
    );
    const attentionItems: AttentionItem[] = [
      {
        kind: 'questions',
        id: 'q-1',
        featureId: FEATURE_ID,
        waitingSince: '2026-08-05T10:00:00Z',
        questions: [
          { index: 1, question: 'Which?', header: 'Direction', multiSelect: false, options: [] },
        ],
      },
      {
        kind: 'questions',
        id: 'q-2',
        featureId: FEATURE_ID,
        waitingSince: '2026-08-05T10:01:00Z',
        questions: [
          {
            index: 1,
            question: 'Which again?',
            header: 'Direction',
            multiSelect: false,
            options: [],
          },
        ],
      },
      {
        kind: 'permission',
        id: 'perm-1',
        featureId: SECOND_FEATURE_ID,
        waitingSince: '2026-08-05T10:02:00Z',
        toolName: 'Bash',
      },
      {
        kind: 'recovery',
        id: 'recovery-scan',
        waitingSince: '2026-08-05T10:03:00Z',
        liveCount: 1,
        deadCount: 0,
      },
    ];
    const view = render(<WorkspaceShell attentionItems={attentionItems} />);

    // The bell and the tray read the same rule: recovery is excluded.
    expect(await screen.findByRole('button', { name: 'Attention inbox, 3 pending' })).toBeVisible();
    expect(actionableAttentionCount(attentionItems)).toBe(3);

    const sidebar = screen.getByRole('navigation', { name: 'Feature sidebar' });
    // Two owners, three requests: each parent counts once.
    const needsYou = within(sidebar).getByRole('group', { name: 'Needs you' });
    expect(within(needsYou).getAllByRole('option')).toHaveLength(2);
    expect(within(needsYou).getByRole('button', { name: 'Needs you, 2 features' })).toBeVisible();
    expect(within(sidebar).getByText('Answer 2 questions')).toBeVisible();
    expect(within(sidebar).getByText('Approve 1 request')).toBeVisible();

    // Everything clears together once the items resolve.
    view.rerender(<WorkspaceShell attentionItems={[]} />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Attention inbox, 0 pending' })).toBeVisible(),
    );
    expect(actionableAttentionCount([])).toBe(0);
    expect(within(sidebar).queryByText('Answer 2 questions')).not.toBeInTheDocument();
  });
});

/**
 * The coarse renderer→main push behind the native menu bar, plus the routes
 * the new File and View items deliver.
 */
describe('WorkspaceShell native-menu UI state', () => {
  const READY: ConnectionState = {
    status: 'ready',
    stage: 'ready',
    detail: 'Runtime ready.',
    ownership: 'app-owned',
    kind: 'local',
  };

  function lastPush(mock: ReturnType<typeof installAgenticoMock>): MainWindowUiState {
    const calls = mock.api.publishUiState.mock.calls;
    return calls[calls.length - 1]![0] as MainWindowUiState;
  }

  it('pushes an everything-disabled feature map while Supervisor is selected', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: READY,
    });
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    await waitFor(() => expect(mock.api.publishUiState).toHaveBeenCalled());
    const pushed = lastPush(mock);
    expect(pushed.activeFeatureId).toBeNull();
    expect(pushed.runtimeReady).toBe(true);
    expect(pushed.inspectorAvailable).toBe(false);
    expect(Object.values(pushed.featureCommands).every((enabled) => !enabled)).toBe(true);
  });

  it('pushes the selected feature and its live enabled map, and nothing on an unchanged refresh', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      actions: [
        { id: 'start', enabled: true, disabledReasons: [] },
        {
          id: 'pause-stop',
          enabled: false,
          disabledReasons: [{ code: 'not_running', message: 'nothing is running' }],
        },
      ],
    });
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
      connection: READY,
    });
    render(<WorkspaceShell />);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    await waitFor(() => {
      const pushed = lastPush(mock);
      expect(pushed.activeFeatureId).toBe(FEATURE_ID);
      expect(pushed.featureCommands['feature.start']).toBe(true);
    });
    const pushed = lastPush(mock);
    expect(pushed.featureCommands['feature.pause-stop']).toBe(false);
    // Configuration needs no server action, so a selection alone enables it.
    expect(pushed.featureCommands['feature.configuration']).toBe(true);
    expect(pushed.inspectorAvailable).toBe(true);
    expect(pushed.inspectorOpen).toBe(false);

    // An invalidation that re-fetches the same snapshot must not push again.
    const before = mock.api.publishUiState.mock.calls.length;
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.api.publishUiState.mock.calls.length).toBe(before);
  });

  it('pushes the collapsed sidebar state the menu label flips on', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: READY,
    });
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    await waitFor(() => expect(mock.api.publishUiState).toHaveBeenCalled());
    expect(lastPush(mock).sidebarCollapsed).toBe(false);

    // jsdom reports a non-Mac platform, so the Linux/Windows binding applies.
    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(lastPush(mock).sidebarCollapsed).toBe(true));
  });

  it('opens the creation sheet from ⌘N, the File route, and never twice from one press', async () => {
    installAgenticoMock({ settings: settingsWithActive(null), features: [], connection: READY });
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    fireEvent.keyDown(window, { key: 'n', metaKey: true });
    expect(await screen.findByRole('form', { name: /create a feature/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: /create a feature/i })).not.toBeInTheDocument(),
    );

    // The File ▸ New Feature item arrives as a routed request.
    rerender(<WorkspaceShell routeRequest={{ id: 11, event: { target: 'new-feature' } }} />);
    expect(await screen.findByRole('form', { name: /create a feature/i })).toBeInTheDocument();
  });

  it('toggles the sidebar exactly once per View ▸ Show/Hide Sidebar route', async () => {
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: READY,
    });
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    rerender(<WorkspaceShell routeRequest={{ id: 12, event: { target: 'toggle-sidebar' } }} />);
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { sidebarCollapsed: true },
      }),
    );
    expectSidebarCollapsed(true);
    // A re-render with the same request id must not toggle a second time.
    rerender(<WorkspaceShell routeRequest={{ id: 12, event: { target: 'toggle-sidebar' } }} />);
    expectSidebarCollapsed(true);
  });

  it('selects the feature a palette search routed to', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp', status: 'Created' });
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [summaryOf(feature)],
      feature,
      connection: READY,
    });
    mock.api.listSessions.mockResolvedValue([]);
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    rerender(
      <WorkspaceShell
        routeRequest={{ id: 21, event: { target: 'select-feature', featureId: FEATURE_ID } }}
      />,
    );

    expect(
      await screen.findByRole('region', { name: 'Feature Search revamp' }),
    ).toBeInTheDocument();
    expect(mock.api.updateSettings).toHaveBeenCalledWith({
      shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: FEATURE_ID } },
    });
  });

  it('runs a Feature-menu route through the funnel against the live selection', async () => {
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Search revamp',
      status: 'Implementing',
      actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
    });
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
      connection: READY,
    });
    mock.api.listSessions.mockResolvedValue([]);
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    rerender(
      <WorkspaceShell
        routeRequest={{
          id: 13,
          event: { target: 'feature-command', command: 'feature.pause-stop' },
        }}
      />,
    );

    // The cockpit's own confirmation, not a raw dispatch.
    expect(await screen.findByRole('dialog', { name: /stop/i })).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });
});

describe('WorkspaceShell per-server scoping', () => {
  function readyAt(serverKey: string): ConnectionState {
    return {
      status: 'ready',
      stage: 'ready',
      detail: 'Connected.',
      ownership: 'external',
      kind: 'remote',
      serverKey,
      serverName: serverKey,
    };
  }

  it("restores each server's active feature across a switch A→B→A", async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp', status: 'Created' });
    const mock = installAgenticoMock({
      features: [summaryOf(feature)],
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'key-alpha': FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
      connection: readyAt('key-alpha'),
    });
    render(<WorkspaceShell />);

    // alpha's recorded selection is restored.
    expect(await screen.findByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // server B has no recorded selection: the shell lands on Supervisor.
    act(() => mock.emitConnection(readyAt('key-beta')));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(screen.getByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'false',
    );

    // Selecting on B persists under B's key, never A's.
    await userEvent.click(screen.getByRole('option', { name: /Search revamp/ }));
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'key-beta', featureId: FEATURE_ID } },
      }),
    );

    // Back on A the recorded selection is restored exactly.
    act(() => mock.emitConnection(readyAt('key-alpha')));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Search revamp/ })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
  });
});

/**
 * The "Switch Server…" route (menu item and palette command) must always
 * land on a visible switcher: below the ~700px auto-collapse breakpoint the
 * sidebar footer is display:none, so the control moves into the toolbar.
 */
describe('WorkspaceShell routed server switcher', () => {
  const READY: ConnectionState = {
    status: 'ready',
    stage: 'ready',
    detail: 'Runtime ready.',
    ownership: 'app-owned',
    kind: 'local',
    serverName: 'alpha',
  };

  function installReadySwitcherMock() {
    const mock = installAgenticoMock({
      settings: settingsWithActive(null),
      features: [],
      connection: READY,
    });
    const snapshot = {
      rows: [
        {
          kind: 'local' as const,
          serverKey: 'a'.repeat(64),
          name: 'alpha',
          runtimeDir: '/rt/alpha',
          current: true,
          health: 'healthy' as const,
        },
        {
          kind: 'local' as const,
          serverKey: 'b'.repeat(64),
          name: 'beta',
          runtimeDir: '/rt/beta',
          current: false,
          health: 'healthy' as const,
        },
      ],
    };
    mock.api.listServers.mockResolvedValue(snapshot);
    mock.api.probeServers.mockResolvedValue(snapshot);
    return mock;
  }

  it('opens a usable Servers listbox from the route while the shell is narrow', async () => {
    matchMediaState.narrowShell = true;
    const mock = installReadySwitcherMock();
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    expectSidebarCollapsed(true);

    rerender(<WorkspaceShell routeRequest={{ id: 31, event: { target: 'switch-server' } }} />);

    await screen.findByRole('listbox', { name: 'Servers' });
    // Exactly one switcher surface exists, and it lives in the toolbar
    // — not the collapsed sidebar footer.
    expect(screen.getAllByRole('listbox', { name: 'Servers' })).toHaveLength(1);
    const sidebar = screen.getByRole('navigation', { name: 'Feature sidebar' });
    expect(within(sidebar).queryByRole('listbox', { name: 'Servers' })).toBeNull();
    expect(within(sidebar).queryByRole('button', { name: 'alpha — switch server' })).toBeNull();
    // Focus lands on the control the route is meant to focus.
    expect(screen.getByRole('button', { name: 'alpha — switch server' })).toHaveFocus();

    // A listed server row can be picked — the switcher is fully usable here.
    await userEvent.click(await screen.findByRole('option', { name: /beta at .+ — Available/ }));
    expect(mock.api.switchConnectionServer).toHaveBeenCalledWith({
      serverKey: 'b'.repeat(64),
    });
    await waitFor(() =>
      expect(screen.queryByRole('listbox', { name: 'Servers' })).not.toBeInTheDocument(),
    );
  });

  it('keeps the routed switcher in the sidebar footer at wide widths', async () => {
    installReadySwitcherMock();
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });
    expectSidebarCollapsed(false);

    rerender(<WorkspaceShell routeRequest={{ id: 32, event: { target: 'switch-server' } }} />);

    const sidebar = screen.getByRole('navigation', { name: 'Feature sidebar' });
    expect(await within(sidebar).findByRole('listbox', { name: 'Servers' })).toBeVisible();
    expect(screen.getAllByRole('listbox', { name: 'Servers' })).toHaveLength(1);
    expect(within(sidebar).getByRole('button', { name: 'alpha — switch server' })).toHaveFocus();
    // Escape closes it, same as the direct-click open.
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('listbox', { name: 'Servers' })).not.toBeInTheDocument(),
    );
  });

  it('does not reopen the switcher when the breakpoint is crossed after a route', async () => {
    installReadySwitcherMock();
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    rerender(<WorkspaceShell routeRequest={{ id: 33, event: { target: 'switch-server' } }} />);
    await screen.findByRole('listbox', { name: 'Servers' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('listbox', { name: 'Servers' })).not.toBeInTheDocument(),
    );

    // Crossing into the narrow layout remounts the control in the toolbar;
    // the consumed route must not replay there.
    matchMediaState.narrowShell = true;
    dispatchMediaChange('(max-width: 699.98px)', true);
    await waitFor(() => expectSidebarCollapsed(true));
    const sidebar = screen.getByRole('navigation', { name: 'Feature sidebar' });
    expect(within(sidebar).queryByRole('button', { name: 'alpha — switch server' })).toBeNull();
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });
    expect(within(toolbar).getByRole('button', { name: 'alpha — switch server' })).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'alpha — switch server' })).toHaveLength(1);
    expect(screen.queryByRole('listbox', { name: 'Servers' })).not.toBeInTheDocument();
  });
});

describe('WorkspaceShell error-item attention jumps', () => {
  it('focuses the registered failure card for a run failure', async () => {
    const broken = featureSnapshot({
      id: FEATURE_ID,
      name: 'Broken feature',
      status: 'Failed',
      errors: [blockingRunError(FEATURE_ID)],
      failure: {
        code: 'iteration_budget_exhausted',
        class: 'blocking' as const,
        title: 'Iteration budget exhausted',
        summary: 'The Implement phase exhausted its iteration budget.',
        remediation: { hint: 'Restart the phase.', actions: ['restart'] },
        context: { phase: { name: 'implement', iteration: 3 } },
      },
      actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
    });
    const mock = installAgenticoMock({ features: [summaryOf(broken)] });
    mock.api.getFeature.mockResolvedValue(broken);
    const errorItem: AttentionItem = {
      kind: 'error',
      id: `error:${FEATURE_ID}:run::iteration_budget_exhausted`,
      featureId: FEATURE_ID,
      waitingSince: '2026-08-05T12:00:00.000Z',
      ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: FEATURE_ID },
      class: 'blocking',
      code: 'iteration_budget_exhausted',
      title: 'Iteration budget exhausted',
    };
    render(
      <WorkspaceShell
        attentionItems={[errorItem]}
        attentionJump={{
          requestId: 1,
          featureId: FEATURE_ID,
          attentionId: errorItem.id,
        }}
      />,
    );

    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus());
  });

  it('focuses the repository card on the delivery summary for a repository entry', async () => {
    const repoError = {
      code: 'publish_rebase_conflict',
      class: 'needs_action' as const,
      title: 'Pull-rebase conflict',
      summary: 'The pull rebase for repository "repo-a" conflicted with its target branch.',
    };
    const feature = featureSnapshot({
      id: FEATURE_ID,
      name: 'Ready feature',
      status: 'CodeReady',
      errors: [
        {
          ref: {
            scope: 'repository',
            code: 'publish_rebase_conflict',
            featureId: FEATURE_ID,
            repository: 'repo-a',
          },
          error: repoError,
        },
      ],
      actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
    });
    const mock = installAgenticoMock({ features: [summaryOf(feature)] });
    mock.api.getFeature.mockResolvedValue(feature);
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-complete',
      canMarkDone: true,
      repos: [
        { repo: 'repo-a', publishable: true, touched: true, status: 'eligible', error: repoError },
      ],
    });
    const errorItem: AttentionItem = {
      kind: 'error',
      id: `error:${FEATURE_ID}:repository:repo-a:publish_rebase_conflict`,
      featureId: FEATURE_ID,
      waitingSince: '2026-08-05T12:00:00.000Z',
      ref: {
        scope: 'repository',
        code: 'publish_rebase_conflict',
        featureId: FEATURE_ID,
        repository: 'repo-a',
      },
      class: 'needs_action',
      code: 'publish_rebase_conflict',
      title: 'Pull-rebase conflict',
    };
    render(
      <WorkspaceShell
        attentionItems={[errorItem]}
        attentionJump={{
          requestId: 1,
          featureId: FEATURE_ID,
          attentionId: errorItem.id,
        }}
      />,
    );

    // At rest the repository's card leads the delivery summary; the jump
    // focuses it there.
    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    const card = await within(aftercare).findByRole('alert');
    expect(card).toHaveTextContent('Pull-rebase conflict');
    await waitFor(() => expect(card).toHaveFocus());
  });
});

describe('WorkspaceShell Supervisor row', () => {
  it('shows the Supervisor page with its toolbar title and New feature, writing nothing when already home', async () => {
    const mock = installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    render(<WorkspaceShell />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('option', { name: 'Supervisor' }));
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });
    expect(within(toolbar).getByText('Supervisor')).toBeVisible();
    expect(within(toolbar).getByRole('button', { name: 'New feature' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Message the supervisor' })).toBeVisible();
    // Already home with nothing persisted: re-selecting writes nothing.
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
  });

  it('offers New conversation in the toolbar only while the Supervisor is selected', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
    });
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    const toolbar = await screen.findByRole('banner', { name: 'Workspace toolbar' });
    await screen.findByRole('option', { name: /Search revamp/ });
    expect(within(toolbar).queryByRole('button', { name: 'New conversation' })).toBeNull();

    await user.click(screen.getByRole('option', { name: 'Supervisor' }));
    const button = await within(toolbar).findByRole('button', { name: 'New conversation' });
    // Narrow windows collapse it to the icon (app.css); the tooltip carries the name.
    expect(button).toHaveAttribute('title', 'New conversation');
  });

  it('routes a new-conversation request onto the Supervisor page from a feature', async () => {
    const feature = featureSnapshot({ id: FEATURE_ID, name: 'Search revamp' });
    const mock = installAgenticoMock({
      settings: settingsWithActive(FEATURE_ID),
      features: [summaryOf(feature)],
      feature,
    });
    const { rerender } = render(<WorkspaceShell />);
    await screen.findByRole('option', { name: /Search revamp/ });

    rerender(<WorkspaceShell routeRequest={{ id: 41, event: { target: 'new-conversation' } }} />);
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        shell: { setActiveFeature: { serverKey: 'default-runtime', featureId: null } },
      }),
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
  });

  it('keeps ⌘2 on the first feature: the Supervisor row is not numbered', async () => {
    installWaitingAndDoneMock();
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    fireEvent.keyDown(window, { key: '2', metaKey: true });
    expect(await screen.findByRole('option', { name: /Needs a decision/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'false',
    );

    // ⌘4 addresses a third feature that does not exist: nothing changes.
    fireEvent.keyDown(window, { key: '4', metaKey: true });
    expect(screen.getByRole('option', { name: /Needs a decision/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('opens the Supervisor page from the supervisor attention route sentinel', async () => {
    const onAttentionJumpHandled = vi.fn();
    installAgenticoMock({ settings: settingsWithActive(null), features: [] });
    render(
      <WorkspaceShell
        attentionJump={{ requestId: 7, featureId: '__supervisor__', attentionId: 'perm-1' }}
        onAttentionJumpHandled={onAttentionJumpHandled}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(onAttentionJumpHandled).toHaveBeenCalledTimes(1);
  });
});
