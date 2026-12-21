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
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem, FeatureSnapshot } from '../../../shared/ipc';
import {
  canonicalWarning,
  featureSnapshot,
  featureConfigSnapshot,
  installAgenticoMock,
  ipcError,
  mockFeatureConfigTarget,
} from '../test/agenticoMock';
import { dispatchMediaChange, matchMediaState } from '../test/setup';
import { ExplainChatProvider } from '../explainChat';
import { emptyAttentionDrafts } from './AttentionInbox';
import { FeatureCockpit } from './FeatureCockpit';
import { recallPassView, rememberPassView, resetPassSessionForTests } from './refactor/passSession';
import {
  registerFeaturePaletteOpener,
  runFeatureCommand,
  toggleActiveInspector,
} from './featureCommands';
import { FEATURE_COMMAND_GATE_REASONS } from '../../../shared/commands';
import {
  AttentionReadContext,
  AttentionReadStore,
  currentResult as current,
} from './attention/attentionRead';

// The Review doc surface instantiates Monaco, which needs no real editor in
// jsdom; the stub keeps the segmented-control tests light.
vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  // Narrow-width tests must never leak their viewport into the next test.
  matchMediaState.narrowCockpit = false;
  resetPassSessionForTests();
});

const FEATURE_ID = 'abcd1234ef567890';

const helpAttention: AttentionItem = {
  kind: 'help',
  id: `${FEATURE_ID}:help-session`,
  featureId: FEATURE_ID,
  sessionId: 'help-session',
  waitingSince: '2026-07-15T10:00:00.000Z',
  prompt: 'Feature waiting for implementation guidance.',
};

function renderCockpit(
  mock = installAgenticoMock(),
  active = true,
  attentionItems: AttentionItem[] = [],
) {
  const onClose = vi.fn();
  const onLoadedName = vi.fn();
  const view = render(
    <FeatureCockpit
      featureId={FEATURE_ID}
      titleHint="Search revamp"
      onClose={onClose}
      onLoadedName={onLoadedName}
      attentionItems={attentionItems}
      refreshAttention={() => Promise.resolve(current(attentionItems))}
      attentionDrafts={emptyAttentionDrafts()}
      setAttentionDrafts={vi.fn()}
      active={active}
    />,
  );
  return {
    mock,
    onClose,
    onLoadedName,
    setActive(next: boolean) {
      view.rerender(
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={onClose}
          onLoadedName={onLoadedName}
          attentionItems={attentionItems}
          refreshAttention={() => Promise.resolve(current(attentionItems))}
          attentionDrafts={emptyAttentionDrafts()}
          setAttentionDrafts={vi.fn()}
          active={next}
        />,
      );
    },
  };
}

/**
 * Wide layout: the inspector's trailing split-view pane starts closed (Task
 * 5). Tests that assert on its content (identity facts, pipeline ladder,
 * durable setup, repository PR link, run totals) open it explicitly via the
 * toggle in the cockpit's own status row.
 */
async function openInspector() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Toggle inspector' }));
}

describe('FeatureCockpit snapshot rendering', () => {
  it('loads the feature from the server and reports its name', async () => {
    const { onLoadedName } = renderCockpit();
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    expect(onLoadedName).toHaveBeenCalledWith('Search revamp');
  });

  it('renders only status and branch in the mono header facts', async () => {
    renderCockpit();
    await openInspector();
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    const header = screen.getByText('Status').closest('dl');
    expect(header).not.toBeNull();
    expect(within(header!).getByLabelText('SettingUpWorktrees')).toBeInTheDocument();
    expect(within(header!).getByText('feature/search-revamp')).toBeInTheDocument();
    expect(within(header!).queryByText('Auto mode')).not.toBeInTheDocument();
    expect(within(header!).queryByText('Repository')).not.toBeInTheDocument();
  });

  it('closes the overflow menu on an outside pointer so it never lingers over drawers', async () => {
    installAgenticoMock({
      feature: featureSnapshot({
        actions: [{ id: 'rewind', enabled: true, disabledReasons: [] }],
      }),
    });
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        onSelectRun={vi.fn()}
      />,
    );

    const user = userEvent.setup();
    const actions = await screen.findByRole('group', { name: 'Feature actions' });
    await user.click(within(actions).getByLabelText('More actions'));
    const rewind = within(actions).getByRole('menuitem', { name: 'Rewind feature' });
    expect(rewind).toBeVisible();

    await user.click(document.body);
    expect(rewind).not.toBeVisible();
  });

  it('opens the Publish review from the delivery summary', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'CodeReady',
        actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-complete',
      canMarkDone: true,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    await user.click(await within(delivery).findByRole('button', { name: 'Publish' }));

    expect(
      await screen.findByRole('dialog', { name: 'Publish reviewed changes' }),
    ).toBeInTheDocument();
  });

  it('opens a read-only Changes snapshot during the run, reading only on entry, with no delivery actions', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Running',
        actions: [
          { id: 'publish', enabled: false, disabledReasons: [{ code: 'run_active', message: '' }] },
          { id: 'merge', enabled: false, disabledReasons: [{ code: 'run_active', message: '' }] },
          {
            id: 'mark-done',
            enabled: false,
            disabledReasons: [{ code: 'run_active', message: '' }],
          },
          { id: 'cleanup', enabled: false, disabledReasons: [{ code: 'run_active', message: '' }] },
        ],
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-run',
      canMarkDone: false,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
    });
    renderCockpit(mock);

    await screen.findByRole('region', { name: 'Feature Search revamp' });
    // First-view routing is unchanged: nothing is read until Changes opens.
    expect(mock.api.preflightCompletion).not.toHaveBeenCalled();
    const changesTab = screen.getByRole('tab', { name: 'Changes' });
    expect(changesTab).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(changesTab);

    expect(await screen.findByText(/The run keeps going while you read/)).toBeInTheDocument();
    await waitFor(() => expect(mock.api.preflightCompletion).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clean up' })).not.toBeInTheDocument();
  });

  it('keeps Changes unavailable during setup, saying why', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({ status: 'SettingUpWorktrees', actions: [] }),
    });
    renderCockpit(mock);
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    const changesTab = screen.getByRole('tab', { name: 'Changes' });
    expect(changesTab).toHaveAttribute('aria-disabled', 'true');
    expect(changesTab).toHaveAccessibleDescription('Changes open once the run starts.');
    expect(mock.api.preflightCompletion).not.toHaveBeenCalled();
  });

  it('shows a rejected completion preflight on the Changes surface and retries it', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Running',
        actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.preflightCompletion
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'preflight unavailable'))
      .mockResolvedValue({
        featureId: FEATURE_ID,
        sourceRevision: 'rev-complete',
        canMarkDone: true,
        repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
      });
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('tab', { name: 'Changes' }));
    const changes = await screen.findByRole('region', { name: 'Changes' });
    const alert = await within(changes).findByRole('alert');
    expect(within(alert).getByText('E_INTERNAL')).toBeInTheDocument();
    expect(within(alert).getByText('preflight unavailable')).toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    const repositories = await within(changes).findByRole('tablist', { name: 'Repositories' });
    expect(within(repositories).getByRole('tab', { name: /repo-a/ })).toBeInTheDocument();
    expect(within(changes).queryByText('preflight unavailable')).not.toBeInTheDocument();
  });

  it('expands the live preview to full screen from the cockpit', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Running',
        actions: [
          { id: 'stop', enabled: true, disabledReasons: [] },
          { id: 'publish', enabled: false, disabledReasons: [{ code: 'run_active', message: '' }] },
          { id: 'merge', enabled: false, disabledReasons: [{ code: 'run_active', message: '' }] },
          {
            id: 'mark-done',
            enabled: false,
            disabledReasons: [{ code: 'run_active', message: '' }],
          },
          { id: 'cleanup', enabled: false, disabledReasons: [{ code: 'run_active', message: '' }] },
        ],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Feature Search revamp' });
    const expandButton = await screen.findByRole('button', {
      name: 'Expand live preview to full screen',
    });
    await user.click(expandButton);
    expect(await screen.findByRole('dialog', { name: 'Live agent preview' })).toBeVisible();
  });

  it('opens configuration from the overflow menu', async () => {
    renderCockpit();
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    await user.click(screen.getByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Edit configuration…' }));
    expect(
      await screen.findByRole('dialog', { name: 'Feature configuration' }),
    ).toBeInTheDocument();
  });

  it('shows the mockups instead of a review document while a look waits to be picked', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'LookNeedsReview',
        currentPhase: 'Design',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    vi.mocked(mock.api.readLook).mockResolvedValue({
      featureId: FEATURE_ID,
      runNumber: 1,
      state: 'ready',
      round: 1,
      screens: [{ id: 'plan', name: 'Plan' }],
      options: [
        { id: 'A', summary: 'Map first.' },
        { id: 'B', summary: 'One clear answer.' },
        { id: 'C', summary: 'A timeline.' },
      ],
    });
    renderCockpit(mock);
    expect(await screen.findByRole('radiogroup', { name: 'Pick a look' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Pick a look' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(mock.api.openReview).not.toHaveBeenCalled();
    expect(mock.api.readReview).not.toHaveBeenCalled();
  });

  it('shows a newer round when the feature worked while its changes were missed', async () => {
    const waiting = (totalSeconds: number) =>
      featureSnapshot({
        status: 'LookNeedsReview',
        currentPhase: 'Design',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
        timing: { totalSeconds },
      });
    const mock = installAgenticoMock({ feature: waiting(60) });
    const look = {
      featureId: FEATURE_ID,
      runNumber: 1,
      state: 'ready' as const,
      round: 1,
      screens: [{ id: 'plan', name: 'Plan' }],
      options: [{ id: 'A' as const, summary: 'Map first.' }],
    };
    vi.mocked(mock.api.readLook).mockResolvedValue(look);
    renderCockpit(mock);
    await screen.findByRole('radiogroup', { name: 'Pick a look' });

    vi.mocked(mock.api.readLook).mockResolvedValue({ ...look, round: 2 });
    mock.api.getFeature.mockResolvedValue(waiting(400));
    mock.emitAppEvent({ type: 'invalidated', kind: 'resync' });
    expect(await screen.findByText('Round 2')).toBeVisible();
    expect(mock.api.readLook).toHaveBeenCalledTimes(2);
  });

  it('offers the fixed Review doc and Live segments during a pending review', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'ResearchNeedsReview',
        currentPhase: 'Research',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    vi.mocked(mock.api.openReview).mockResolvedValue({
      featureId: FEATURE_ID,
      reviewId: 'phase-research',
      reviewMode: 'phase_plan',
      targetPhase: 'Research',
      runNumber: 1,
      artifactId: 'research.md',
      text: '# Research',
      draftRevision: 'r1',
      sourceRevision: 's1',
      canIterate: false,
    });
    vi.mocked(mock.api.validateReview).mockResolvedValue({
      applicable: true,
      valid: true,
      revision: 'r1',
      findings: [],
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const tablist = await screen.findByRole('tablist', { name: 'Stage view' });
    const documentTab = within(tablist).getByRole('tab', { name: 'Review doc' });
    const liveTab = within(tablist).getByRole('tab', { name: 'Live' });
    // The four segments are fixed and never hidden. Changes shares Live's
    // availability as a read-only snapshot of the run's working copy, and
    // Files does too, so both stay enabled even though Live isn't selected.
    expect(within(tablist).getByRole('tab', { name: 'Changes' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(within(tablist).getByRole('tab', { name: 'Files' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(documentTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Review editor' })).toBeInTheDocument();

    await user.click(liveTab);
    expect(liveTab).toHaveAttribute('aria-selected', 'true');
    expect(
      await screen.findByRole('region', { name: 'Current run inspection' }),
    ).toBeInTheDocument();
  });

  it('defaults a resting feature to Aftercare fed by its active run record', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        activeRun: 8,
        actions: [{ id: 'rebase', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.getRun.mockImplementation(({ runNumber }: { runNumber: number }) =>
      runNumber === 8
        ? Promise.resolve({
            runNumber: 8,
            artifactCount: 5,
            timing: { totalSeconds: 14700, byPhase: {} },
            cost: { totalUsd: 95.18, byPhase: {} },
          })
        : Promise.reject(ipcError('not_found', 'run not found')),
    );
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-published',
      canMarkDone: true,
      repos: [
        {
          repo: 'repo-a',
          publishable: true,
          touched: true,
          status: 'already_published',
          prUrl: 'https://github.example/org/repo-a/pull/7',
        },
      ],
    });
    renderCockpit(mock);

    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    expect(aftercare).toBeVisible();
    expect(screen.queryByRole('tablist', { name: 'Stage view' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View run record' })).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'Everything is delivered' })).toBeVisible();
    expect(
      await within(aftercare).findByText(/^Run #8 finished after 4h 05m of work\./),
    ).toBeVisible();
  });

  it('keeps feature-scoped attention actionable from published aftercare', async () => {
    installAgenticoMock({
      feature: featureSnapshot({ status: 'Published', actions: [] }),
    });
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[helpAttention]}
        refreshAttention={() => Promise.resolve(current([helpAttention]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
      />,
    );

    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    expect(aftercare).toBeVisible();
    const request = screen.getByRole('region', { name: 'Agent request' });
    expect(within(request).getByText(helpAttention.prompt)).toBeVisible();
    expect(within(request).getByLabelText('Help reply')).toBeVisible();
  });

  it('lands a routed pass request on the pass even when the parent summary was remembered', async () => {
    const childId = 'rebase1234ef567890';
    const parent = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      actions: [],
      activeChild: {
        id: childId,
        name: 'Rebase pass',
        kind: 'rebase',
        displayToken: `rebase:${childId}`,
        displayState: 'Active — Implementing',
        pipeline: 'medium',
        status: 'Implementing',
        relationshipState: 'active',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'pending',
        warnings: [],
      },
    });
    const child = featureSnapshot({
      id: childId,
      parentId: FEATURE_ID,
      name: 'Rebase pass',
      status: 'Implementing',
      setupComplete: true,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    const mock = installAgenticoMock({ feature: parent });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === childId ? child : parent),
    );
    rememberPassView('local', FEATURE_ID, childId, 'parent');
    const request: AttentionItem = {
      kind: 'help',
      id: `${childId}:help-session`,
      featureId: childId,
      parentFeatureId: FEATURE_ID,
      sessionId: 'help-session',
      waitingSince: '2026-07-15T10:00:00.000Z',
      prompt: 'The pass needs guidance.',
    };
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[request]}
        refreshAttention={() => Promise.resolve(current([request]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        attentionPreviewRequest={{ requestId: 1, attentionId: request.id, attentionKind: 'help' }}
        active
      />,
    );
    expect(await screen.findByRole('region', { name: 'Rebase pass' })).toBeVisible();
    expect(recallPassView('local', FEATURE_ID, childId)).toBe('pass');
  });

  it('launches the rebase child directly from the Aftercare runway with no modal', async () => {
    const childId = 'rebase1234ef567890';
    const baseParent = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      actions: [{ id: 'rebase', enabled: true, disabledReasons: [] }],
    });
    const parentWithChild = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      actions: [],
      activeChild: {
        id: childId,
        name: 'Rebase pass',
        kind: 'rebase',
        displayToken: `rebase:${childId}`,
        displayState: 'Active — Created',
        pipeline: 'medium',
        status: 'Created',
        relationshipState: 'active',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'pending',
        warnings: [],
      },
    });
    const child = featureSnapshot({
      id: childId,
      parentId: FEATURE_ID,
      name: 'Rebase pass',
      status: 'Created',
      setupComplete: true,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
    });
    let currentParent = baseParent;
    const mock = installAgenticoMock({ feature: baseParent });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === childId ? child : currentParent),
    );
    mock.api.launchRebaseChild.mockImplementation(async () => {
      currentParent = parentWithChild;
      return { childId, parentId: FEATURE_ID, result: 'created' };
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    // The card reads the new "Start rebase pass" label and reworded description.
    const card = within(aftercare).getByRole('button', { name: /Start rebase pass/ });
    expect(card).toBeVisible();
    expect(card).toHaveTextContent(/merges each behind repository/);
    await user.click(card);

    // Exactly one zero-input launch call; no dialog is mounted at any point.
    await waitFor(() => expect(mock.api.launchRebaseChild).toHaveBeenCalledOnce());
    expect(mock.api.launchRebaseChild).toHaveBeenCalledWith({ featureId: FEATURE_ID });
    expect(screen.queryByRole('dialog', { name: 'Rebase' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Rebase preflight' })).not.toBeInTheDocument();

    // The returned child arms auto-start; the cockpit flips into the pass workspace.
    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: childId,
        action: 'start',
      }),
    );
    expect(await screen.findByRole('region', { name: 'Rebase pass' })).toBeVisible();
  });

  it('renders an inline typed failure for a target-resolution error and clears it on the next attempt', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        id: FEATURE_ID,
        status: 'Published',
        actions: [{ id: 'rebase', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.launchRebaseChild
      .mockRejectedValueOnce(
        ipcError(
          'rebase_target_resolution_failed',
          'The rebase target branch could not be resolved.',
          {
            title: 'Rebase target unresolved',
            remediation: 'Check that the target branch exists on the remote, then retry.',
          },
        ),
      )
      .mockResolvedValueOnce({
        childId: 'rebase1234ef567890',
        parentId: FEATURE_ID,
        result: 'created',
      });
    renderCockpit(mock);
    const user = userEvent.setup();

    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    await user.click(within(aftercare).getByRole('button', { name: /Start rebase pass/ }));

    const alert = await waitFor(() => {
      const owned = within(aftercare)
        .getAllByRole('alert')
        .find((candidate) => candidate.textContent?.includes('rebase_target_resolution_failed'));
      expect(owned).toBeDefined();
      return owned!;
    });
    expect(alert).toHaveTextContent('rebase_target_resolution_failed');
    expect(alert).toHaveTextContent('Rebase target unresolved');
    expect(alert).toHaveTextContent('The rebase target branch could not be resolved.');

    // A new launch attempt clears the previous error.
    await user.click(within(aftercare).getByRole('button', { name: /Start rebase pass/ }));
    await waitFor(() => expect(mock.api.launchRebaseChild).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Rebase target unresolved')).not.toBeInTheDocument();
  });

  it('routes the pass Restart and Stop through their confirmations, aimed at the pass', async () => {
    const childId = 'child1234ef567890';
    const parent = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      actions: [],
      activeChild: {
        id: childId,
        name: 'Slop removal pass',
        kind: 'refactor',
        displayToken: `refactor:${childId}`,
        displayState: 'Active — Implementing',
        pipeline: 'large',
        status: 'Implementing',
        relationshipState: 'active',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'pending',
        warnings: [],
      },
    });
    const child = featureSnapshot({
      id: childId,
      parentId: FEATURE_ID,
      name: 'Slop removal pass',
      status: 'Implementing',
      currentPhase: 'Implement',
      setupComplete: true,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [
        { id: 'pause-stop', enabled: true, disabledReasons: [] },
        { id: 'restart', enabled: true, disabledReasons: [] },
      ],
    });
    const mock = installAgenticoMock({ feature: parent });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === childId ? child : parent),
    );
    renderCockpit(mock);
    const user = userEvent.setup();

    expect(await screen.findByRole('region', { name: 'Refactor pass' })).toBeVisible();
    const bar = screen.getByRole('group', { name: 'Feature actions' });

    await user.click(await within(bar).findByRole('button', { name: 'Restart' }));
    const restart = await screen.findByRole('dialog', { name: 'Restart Slop removal pass?' });
    expect(within(restart).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(restart).not.toBeInTheDocument());

    await user.click(within(bar).getByRole('button', { name: /^Stop/ }));
    const stop = await screen.findByRole('dialog', { name: 'Stop Slop removal pass?' });
    await user.click(within(stop).getByRole('button', { name: 'Keep running' }));
    await waitFor(() => expect(stop).not.toBeInTheDocument());

    // Neither sheet dispatched: the pass verbs never act without confirmation.
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('hands the stage to the refactor pass while a child is active', async () => {
    const childId = 'child1234ef567890';
    const parent = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      actions: [],
      activeChild: {
        id: childId,
        name: 'Slop removal pass',
        kind: 'refactor',
        displayToken: `refactor:${childId}`,
        displayState: 'Active — Created',
        pipeline: 'large',
        status: 'Created',
        relationshipState: 'active',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'pending',
        warnings: [],
      },
    });
    const child = featureSnapshot({
      id: childId,
      parentId: FEATURE_ID,
      name: 'Slop removal pass',
      status: 'Created',
      setupComplete: true,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [
        { id: 'start', enabled: true, disabledReasons: [] },
        {
          id: 'discard',
          enabled: true,
          disabledReasons: [],
          impactPreview: {
            kind: 'child_discard',
            subject: { id: childId, name: 'Slop removal pass' },
            categories: [
              { key: 'sessions', label: 'Sessions stopped', items: [] },
              { key: 'worktrees', label: 'Disposable worktrees removed', items: [] },
              { key: 'branches', label: 'Temporary branches removed', items: [] },
            ],
            retained: ['Review configuration retained'],
          },
        },
      ],
    });
    const mock = installAgenticoMock({ feature: parent });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === childId ? child : parent),
    );
    mock.api.discardRefactorChild.mockResolvedValue({
      result: 'refactor child discarded',
      status: 'completed',
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    expect(await screen.findByRole('region', { name: 'Refactor pass' })).toBeVisible();
    // The contradictory "choose what comes next" hero never renders next to a live pass.
    expect(screen.queryByRole('region', { name: 'Feature aftercare' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Choose what comes next/)).not.toBeInTheDocument();
    // A pass with no owned errors renders no error chip: the plain status
    // label stays and no button appears.
    const status = screen.getByRole('status', { name: 'Current feature status' });
    expect(status).toHaveTextContent('Published');

    // The pass verbs live in the action bar like any feature tab.
    const bar = screen.getByRole('group', { name: 'Feature actions' });
    await user.click(await within(bar).findByRole('button', { name: 'Start pass' }));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: childId,
      action: 'start',
    });

    // The toolbar's inspector toggle docks/undocks the pass inspector as the
    // trailing split-view pane — the aside never renders inline while closed.
    expect(screen.queryByRole('complementary', { name: 'Pass inspector' })).not.toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: 'Toggle inspector' }));
    expect(screen.getByRole('complementary', { name: 'Pass inspector' })).toBeVisible();
    await user.click(within(bar).getByRole('button', { name: 'Toggle inspector' }));
    expect(screen.queryByRole('complementary', { name: 'Pass inspector' })).not.toBeInTheDocument();

    await user.click(within(bar).getByRole('button', { name: 'Discard pass…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard pass' });
    expect(
      within(dialog).getByRole('heading', { name: 'Discard Slop removal pass?' }),
    ).toBeVisible();
    await user.click(await within(dialog).findByRole('checkbox', { name: /may be lost/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Discard pass' }));
    await waitFor(() => expect(mock.api.discardRefactorChild).toHaveBeenCalledWith({ childId }));

    // The one config entry announces the pairing the server applies.
    mock.api.readFeatureConfigTarget.mockResolvedValue(
      mockFeatureConfigTarget(featureConfigSnapshot({ featureId: FEATURE_ID }), undefined, {
        featureId: FEATURE_ID,
        featureName: parent.name,
        pair: {
          parentId: FEATURE_ID,
          parentName: parent.name,
          childId,
          childName: 'Slop removal pass',
          other: featureConfigSnapshot({ featureId: childId, current: { pipeline: 'large' } }),
        },
      }),
    );
    await user.click(within(bar).getByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Edit configuration…' }));
    const config = await screen.findByRole('dialog', { name: 'Feature configuration' });
    expect(within(config).getByRole('heading', { name: 'Paired configuration' })).toBeVisible();
    expect(await within(config).findByText(/Each keeps its own pipeline/)).toBeVisible();
  });

  it('makes the attention chip a button that focuses the pass attention card, which owns the condition', async () => {
    const childId = 'child1234ef567890';
    const parkedAttention = {
      code: 'integration_merge_conflict',
      class: 'needs_action' as const,
      title: 'Integration merge conflict',
      summary: 'The merge candidate for repository "repo-a" conflicted on 1 file.',
      remediation: {
        hint: 'Resolve the conflict in the pass worktree and retry.',
        actions: ['retry'],
      },
      context: { repositories: [{ name: 'repo-a', branch: 'main', conflict_files: ['query.ts'] }] },
      diagnostics: 'repo-a: merge candidate conflict: [query.ts]',
    };
    const parent = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      actions: [],
      errors: [
        {
          ref: { scope: 'transaction', code: 'integration_merge_conflict', featureId: childId },
          error: parkedAttention,
        },
      ],
      activeChild: {
        id: childId,
        name: 'Slop removal pass',
        kind: 'refactor',
        displayToken: `refactor:${childId}`,
        displayState: 'Active — ReviewPassed',
        pipeline: 'large',
        status: 'ReviewPassed',
        relationshipState: 'active',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'attention',
        attention: parkedAttention,
        warnings: [],
      },
    });
    const child = featureSnapshot({
      id: childId,
      parentId: FEATURE_ID,
      name: 'Slop removal pass',
      status: 'ReviewPassed',
      setupComplete: true,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [
        { id: 'retry', enabled: true, disabledReasons: [] },
        { id: 'discard', enabled: true, disabledReasons: [] },
      ],
      transaction: { phase: 'attention', attention: parkedAttention },
    });
    const mock = installAgenticoMock({ feature: parent });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === childId ? child : parent),
    );
    // jsdom has no scrollIntoView and no layout to scroll; the focus
    // assertion is the observable behavior.
    const original = (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = vi.fn();
    try {
      renderCockpit(mock);
      const user = userEvent.setup();

      expect(await screen.findByRole('region', { name: 'Refactor pass' })).toBeVisible();
      // The chip is a button carrying only the owner verb and class label;
      // the catalog title rides the accessible name and tooltip.
      const chip = screen.getByRole('button', {
        name: 'Refactoring — Needs your action. Integration merge conflict. Focus the error card.',
      });
      expect(chip).toHaveTextContent('Refactoring — Needs your action');
      expect(chip).toHaveAttribute('title', 'Integration merge conflict');

      // The card owns the condition: exactly one element carries the catalog
      // title, and the summary appears only inside the card.
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Needs your action');
      expect(alert).toHaveTextContent('Integration merge conflict');
      expect(screen.getAllByText('Integration merge conflict')).toHaveLength(1);
      expect(
        screen.getAllByText('The merge candidate for repository "repo-a" conflicted on 1 file.'),
      ).toHaveLength(1);

      // Activating the chip focuses the card.
      await user.click(chip);
      expect(alert).toHaveFocus();
    } finally {
      (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = original;
    }
  });

  it('focuses the registered failure card from the chip for a run failure, reflecting the blocking entry', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Failed',
        failure: {
          code: 'iteration_budget_exhausted',
          class: 'blocking' as const,
          title: 'Iteration budget exhausted',
          summary: 'The Implement phase exhausted its iteration budget at iteration 3.',
          remediation: { hint: 'Restart the phase.', actions: ['restart'] },
          context: { phase: { name: 'implement', iteration: 3 } },
        },
        errors: [
          {
            ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: FEATURE_ID },
            error: {
              code: 'iteration_budget_exhausted',
              class: 'blocking' as const,
              title: 'Iteration budget exhausted',
              summary: 'The Implement phase exhausted its iteration budget.',
            },
          },
          {
            ref: {
              scope: 'repository',
              code: 'publish_rebase_conflict',
              featureId: FEATURE_ID,
              repository: 'repo-a',
            },
            error: {
              code: 'publish_rebase_conflict',
              class: 'needs_action' as const,
              title: 'Pull-rebase conflict',
              summary: 'The pull rebase for repository "repo-a" conflicted with its target branch.',
            },
          },
        ],
        actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
      }),
    );
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // Two entries exist; the chip reflects the blocking one.
    const chip = screen.getByRole('button', {
      name: 'Failed. Iteration budget exhausted. Focus the error card.',
    });
    expect(chip).toHaveTextContent('Failed');

    const alert = screen.getByRole('alert');
    await user.click(chip);
    await waitFor(() => expect(alert).toHaveFocus());
  });

  it('focuses the registered setup task card from the chip', async () => {
    const snapshot = featureSnapshot({
      status: 'Failed',
      // The run carries the thin record naming the owning task; the task's
      // own record is what the card (and the projection) render.
      failure: {
        code: 'worktree_setup_failed',
        class: 'blocking' as const,
        title: 'Worktree setup failed',
        summary: 'Setup task "Worktree: repo-a" failed.',
        remediation: {
          hint: 'Resolve the reported problem, then retry setup.',
          actions: ['setup'],
        },
        context: {
          setup_task: { key: 'worktree:repo-a', kind: 'worktree', label: 'Worktree: repo-a' },
        },
      },
      setup: {
        status: 'failed',
        attempt: 1,
        tasks: [
          {
            key: 'worktree:repo-a',
            kind: 'worktree',
            label: 'Worktree: repo-a',
            repo: 'repo-a',
            status: 'failed',
            attempt: 1,
            error: {
              code: 'worktree_setup_failed',
              class: 'blocking' as const,
              title: 'Worktree setup failed',
              summary: 'Setting up the worktree for repository "repo-a" failed.',
              remediation: {
                hint: 'Resolve the reported problem, then retry setup.',
                actions: ['setup'],
              },
              context: { repositories: [{ name: 'repo-a' }] },
            },
          },
        ],
      },
      errors: [
        {
          ref: {
            scope: 'setup',
            code: 'worktree_setup_failed',
            featureId: FEATURE_ID,
            taskKey: 'worktree:repo-a',
          },
          error: {
            code: 'worktree_setup_failed',
            class: 'blocking' as const,
            title: 'Worktree setup failed',
            summary: 'Setting up the worktree for repository "repo-a" failed.',
          },
        },
      ],
      actions: [{ id: 'setup', enabled: true, disabledReasons: [] }],
    });
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(snapshot);
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const chip = screen.getByRole('button', {
      name: 'Setup — Failed. Worktree setup failed. Focus the error card.',
    });
    expect(chip).toHaveTextContent('Setup — Failed');

    const alert = screen.getByRole('alert');
    await user.click(chip);
    await waitFor(() => expect(alert).toHaveFocus());
  });

  it('focuses the repository card on the delivery summary for a repository entry', async () => {
    const repoError = {
      code: 'publish_rebase_conflict',
      class: 'needs_action' as const,
      title: 'Pull-rebase conflict',
      summary: 'The pull rebase for repository "repo-a" conflicted with its target branch.',
    };
    const mock = installAgenticoMock({
      feature: featureSnapshot({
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
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-complete',
      canMarkDone: true,
      repos: [
        { repo: 'repo-a', publishable: true, touched: true, status: 'eligible', error: repoError },
      ],
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const chip = screen.getByRole('button', {
      name: 'Publishing — Needs your action. Pull-rebase conflict. Focus the error card.',
    });
    await user.click(chip);

    // At rest the repository's card lives on the delivery summary, which
    // already leads with it; the route focuses it there, no dialog opens.
    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    const card = await within(aftercare).findByRole('alert');
    expect(card).toHaveTextContent('Pull-rebase conflict');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(card).toHaveFocus());
  });

  it('lets the delivery summary card own a repository failure instead of the banner', async () => {
    const repoError = {
      code: 'publish_push_failed',
      class: 'needs_action' as const,
      title: 'Repository publish failed',
      summary: 'Publishing repository "repo-a" failed.',
    };
    const ref = {
      scope: 'repository' as const,
      code: 'publish_push_failed',
      featureId: FEATURE_ID,
      repository: 'repo-a',
    };
    const bannerItem: AttentionItem = {
      kind: 'error',
      id: `error:${FEATURE_ID}:repository:repo-a:publish_push_failed`,
      featureId: FEATURE_ID,
      waitingSince: '2026-08-05T12:00:00.000Z',
      ref,
      class: 'needs_action',
      code: 'publish_push_failed',
      title: 'Repository publish failed',
    };
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'CodeReady',
        errors: [{ ref, error: repoError }],
        actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-complete',
      canMarkDone: true,
      repos: [
        { repo: 'repo-a', publishable: true, touched: true, status: 'eligible', error: repoError },
      ],
    });
    renderCockpit(mock, true, [bannerItem]);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // The delivery summary leads with the repository's own card, so the
    // stand-in banner withdraws instead of duplicating it.
    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    const card = await within(aftercare).findByRole('alert');
    expect(card).toHaveTextContent('Repository publish failed');
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Agent request' })).not.toBeInTheDocument(),
    );
    expect(within(card).getByRole('button', { name: 'Retry publish' })).toBeEnabled();
  });

  it('opens the completed transcript from Run record', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        activeRun: 8,
        actions: [{ id: 'rebase', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.getRun.mockResolvedValue({
      runNumber: 8,
      artifactCount: 1,
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'View run record' }));

    expect(
      await screen.findByRole('region', { name: 'Current run inspection' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Run record' })).toBeInTheDocument();
  });

  it('opens the same Run record when Current is chosen deliberately on delivery', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({ status: 'Published', activeRun: 8 }),
    });
    mock.api.getRun.mockResolvedValue({ runNumber: 8, artifactCount: 1 });
    mock.api.listRuns.mockResolvedValue({
      runs: [],
      page: 1,
      pageSize: 8,
      total: 1,
      totalPages: 1,
    });
    const onSelectRun = vi.fn();
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        onSelectRun={onSelectRun}
      />,
    );
    const user = userEvent.setup();
    // Ordinary entry keeps the delivery landing.
    expect(screen.queryByRole('dialog', { name: 'Run record' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /^Switch run/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: /^Current · Run 8/ }));
    expect(await screen.findByRole('dialog', { name: 'Run record' })).toBeInTheDocument();
    expect(onSelectRun).not.toHaveBeenCalled();
  });

  it('keeps the aftercare facts behind the inspector toggle, closed by default', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        activeRun: 8,
        repoStatus: [
          {
            name: 'agentic-orchestrator',
            publishable: true,
            prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
          },
        ],
      }),
    });
    mock.api.openExternal.mockResolvedValue({ ok: true });
    renderCockpit(mock);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Feature aftercare' });
    // Closed on every visit: no facts pane until the toolbar toggle opens it.
    expect(screen.queryByRole('region', { name: 'Feature facts' })).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Toggle inspector' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const facts = screen.getByRole('complementary', { name: 'Feature inspector' });
    expect(within(facts).getByRole('region', { name: 'Feature facts' })).toBeVisible();
    // The repository instrument now shares the aftercare inspector pane.
    expect(within(facts).getByRole('region', { name: 'Repository status' })).toBeVisible();

    const featureFacts = within(facts).getByRole('region', { name: 'Feature facts' });
    await user.click(within(featureFacts).getByRole('button', { name: 'Open pull request' }));
    expect(mock.api.openExternal).toHaveBeenCalledWith({
      url: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
    });

    await user.click(toggle);
    expect(screen.queryByRole('region', { name: 'Feature facts' })).not.toBeInTheDocument();
  });

  it('links the repository instrument publish indication into a one-repository retry', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        activeRun: 8,
        actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
        repoStatus: [
          {
            name: 'repo-a',
            publishable: true,
            prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
          },
          {
            name: 'repo-b',
            publishable: true,
            touched: true,
            error: {
              code: 'publish_pull_request_failed',
              class: 'needs_action',
              title: 'Pull-request creation failed',
              summary: 'Creating the pull request for repository "repo-b" failed.',
              remediation: { hint: 'Check GitHub access, then retry.', actions: ['publish'] },
              context: { repositories: [{ name: 'repo-b', branch: 'feature/search-revamp' }] },
            },
          },
        ],
      }),
    });
    mock.api.openExternal.mockResolvedValue({ ok: true });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-publish',
      canMarkDone: false,
      repos: [{ repo: 'repo-b', publishable: true, touched: true, status: 'eligible' }],
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Feature aftercare' });
    await user.click(screen.getByRole('button', { name: 'Toggle inspector' }));
    const facts = screen.getByRole('complementary', { name: 'Feature inspector' });
    const instrument = within(facts).getByRole('region', { name: 'Repository status' });
    expect(within(instrument).getByText('Pull-request creation failed')).toBeVisible();

    await user.click(within(instrument).getByRole('button', { name: 'Open publish' }));
    // The indication opens a fresh review of exactly that repository.
    expect(await screen.findByRole('dialog', { name: 'Retry publish repo-b' })).toBeInTheDocument();
  });

  it('presents the aftercare facts as a drawer at narrow widths', async () => {
    matchMediaState.narrowCockpit = true;
    const mock = installAgenticoMock({
      feature: featureSnapshot({ status: 'Published', activeRun: 8, actions: [] }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Feature aftercare' });
    await user.click(screen.getByRole('button', { name: 'Inspector' }));
    const drawer = screen.getByRole('dialog', { name: 'Feature inspector' });
    expect(within(drawer).getByRole('region', { name: 'Feature facts' })).toBeVisible();

    await user.click(within(drawer).getByRole('button', { name: 'Close inspector' }));
    expect(screen.queryByRole('dialog', { name: 'Feature inspector' })).not.toBeInTheDocument();
  });

  it('keeps wide aftercare delivery on the summary, with Mark done carrying its blocker', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'CodeReady',
        activeRun: 8,
        actions: [
          { id: 'publish', enabled: true, disabledReasons: [] },
          { id: 'merge', enabled: true, disabledReasons: [] },
          { id: 'mark-done', enabled: true, disabledReasons: [] },
          { id: 'cleanup', enabled: true, disabledReasons: [] },
        ],
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-aftercare',
      canMarkDone: false,
      markDoneBlocker: 'repo-a has unpublished commits',
      repos: [{ repo: 'repo-a', publishable: false, touched: true, status: 'eligible' }],
    });
    renderCockpit(mock);

    // Wide aftercare: the summary carries every delivery verb; the toolbar none.
    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    const markDone = await within(delivery).findByRole('button', { name: 'Mark done' });
    expect(markDone).toBeDisabled();
    expect(markDone).toHaveAccessibleDescription(/repo-a has unpublished commits/i);
    const actions = screen.getByRole('group', { name: 'Feature actions' });
    for (const name of ['Publish', 'Merge', 'Mark done', 'Clean up']) {
      expect(within(actions).queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('carries the delivery verbs into the narrow Delivery menu', async () => {
    matchMediaState.narrowCockpit = true;
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        activeRun: 8,
        actions: [
          { id: 'publish', enabled: true, disabledReasons: [] },
          { id: 'merge', enabled: true, disabledReasons: [] },
          { id: 'mark-done', enabled: true, disabledReasons: [] },
          { id: 'cleanup', enabled: true, disabledReasons: [] },
        ],
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-aftercare',
      canMarkDone: true,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'already_published' }],
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const actions = await screen.findByRole('group', { name: 'Feature actions' });
    const trigger = await waitFor(() => {
      const summary = actions.querySelector<HTMLElement>('.delivery-menu__summary');
      expect(summary).not.toBeNull();
      return summary!;
    });
    expect(trigger).toHaveAccessibleName('Delivery');
    await user.click(trigger);
    const menu = within(actions).getByRole('menu', { name: 'Delivery' });
    // The same four verbs, in delivery order, as the summary and the palette.
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.querySelector('.delivery-menu__label')?.textContent),
    ).toEqual(['Publish', 'Merge', 'Mark done', 'Clean up']);
  });

  it('opens the regular inspector pull request through the guarded desktop bridge', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Interrupted',
        repoStatus: [
          {
            name: 'agentic-orchestrator',
            publishable: true,
            prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/109',
          },
        ],
      }),
    });
    mock.api.openExternal.mockResolvedValue({ ok: true });
    renderCockpit(mock);
    await openInspector();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Open pull request' }));

    expect(mock.api.openExternal).toHaveBeenCalledWith({
      url: 'https://github.com/doordash-oss/agentic-orchestrator/pull/109',
    });
  });

  it('moves focus into the inspector drawer and restores it after Escape', async () => {
    matchMediaState.narrowCockpit = true;
    renderCockpit();
    const user = userEvent.setup();
    const toggle = await screen.findByRole('button', { name: 'Inspector' });

    await user.click(toggle);
    expect(screen.getByRole('dialog', { name: 'Feature inspector' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close inspector' })).toHaveFocus();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog', { name: 'Feature inspector' })).not.toBeInTheDocument();
    await waitFor(() => expect(toggle).toHaveFocus());
    dispatchMediaChange('(max-width: 900px)', false);
  });
});

describe('FeatureCockpit wide-layout inspector', () => {
  it('starts closed by default and opens/closes as a trailing split-view pane', async () => {
    renderCockpit();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // Closed on first view: no split-view pane.
    expect(screen.queryByRole('heading', { name: 'Search revamp' })).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Toggle inspector' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    const user = userEvent.setup();
    await user.click(toggle);

    // Toggling on renders the pane.
    expect(await screen.findByRole('heading', { name: 'Search revamp' })).toBeVisible();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    await user.click(toggle);

    // Toggling again closes it.
    expect(screen.queryByRole('heading', { name: 'Search revamp' })).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the toggle in the feature status row, after the ⋯ menu', async () => {
    installAgenticoMock();
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
      />,
    );
    const cockpit = await screen.findByRole('region', { name: 'Feature Search revamp' });
    const row = within(cockpit).getByRole('group', { name: 'Feature actions' });
    const toggle = within(row).getByRole('button', { name: 'Toggle inspector' });
    expect(toggle).toHaveAttribute('data-tip', 'Show inspector');
    const status = within(row).getByRole('status', { name: 'Current feature status' });
    expect(status.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The status row is the cockpit's first line, ahead of the phase rail.
    expect(cockpit.firstElementChild).toBe(row);
  });
});

describe('FeatureCockpit failure and retry', () => {
  function worktreeSetupFailure() {
    return {
      code: 'worktree_setup_failed',
      class: 'blocking' as const,
      title: 'Worktree setup failed',
      summary: 'Setting up the worktree for repository "repo-a" failed.',
      remediation: {
        hint: 'Resolve the reported problem in the repository or branch, then retry setup.',
        actions: ['setup'],
      },
      context: { repositories: [{ name: 'repo-a', branch: 'feature/search-revamp' }] },
      diagnostics: 'clone failed',
    };
  }

  function failedSnapshot() {
    return featureSnapshot({
      status: 'Failed',
      // The run carries the thin record: same code, a setup_task block
      // naming the owning task, and no diagnostics.
      failure: {
        code: 'worktree_setup_failed',
        class: 'blocking' as const,
        title: 'Worktree setup failed',
        summary: 'Setup task "Worktree: repo-a" failed.',
        remediation: {
          hint: 'Resolve the reported problem in the repository or branch, then retry setup.',
          actions: ['setup'],
        },
        context: {
          setup_task: { key: 'worktree:repo-a', kind: 'worktree', label: 'Worktree: repo-a' },
        },
      },
      setup: {
        status: 'failed',
        attempt: 1,
        tasks: [
          {
            key: 'worktree:repo-a',
            kind: 'worktree',
            label: 'Worktree: repo-a',
            repo: 'repo-a',
            status: 'failed',
            attempt: 1,
            error: worktreeSetupFailure(),
          },
        ],
      },
      actions: [
        { id: 'setup', enabled: true, disabledReasons: [] },
        {
          id: 'start',
          enabled: false,
          disabledReasons: [
            { code: 'setup_failed', message: 'setup must succeed first' },
            { code: 'stale_run', message: 'refresh the current run' },
          ],
        },
      ],
    });
  }

  it('renders the owning task once through the full ErrorSurface', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(failedSnapshot());
    renderCockpit(mock);
    await openInspector();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // Exactly one durable failure surface, keyed by the alert role the
    // blocking class assigns: the owning task's canonical object, captioned
    // with the task label.
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Failed')).toBeInTheDocument();
    expect(within(alert).getByText('worktree_setup_failed')).toBeInTheDocument();
    expect(within(alert).getByText('Worktree setup failed')).toBeInTheDocument();
    expect(within(alert).getByText('Worktree: repo-a')).toBeInTheDocument();
    expect(
      within(alert).getByText('Setting up the worktree for repository "repo-a" failed.'),
    ).toBeInTheDocument();
    expect(within(alert).getByText('repo-a')).toBeInTheDocument();

    // The run failure's own summary text appears nowhere.
    expect(screen.queryByText('Setup task "Worktree: repo-a" failed.')).not.toBeInTheDocument();

    // Diagnostics sit behind the second disclosure and stay raw.
    const diagnostics = within(alert)
      .getAllByRole('group')
      .find((group) => within(group).queryByText('Diagnostics') !== null);
    expect(diagnostics).toHaveTextContent('clone failed');
  });

  it('renders a non-setup terminal failure from the run record with Restart', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Failed',
        failure: {
          code: 'iteration_budget_exhausted',
          class: 'blocking' as const,
          title: 'Iteration budget exhausted',
          summary: 'The Implement phase exhausted its iteration budget at iteration 3.',
          remediation: {
            hint: 'Restart the phase with an extended iteration budget, or revise the plan so the work converges.',
            actions: ['restart'],
          },
          context: { phase: { name: 'implement', iteration: 3 } },
          diagnostics: 'no convergence',
        },
        actions: [
          { id: 'restart', enabled: true, disabledReasons: [] },
          { id: 'setup', enabled: false, disabledReasons: [] },
        ],
      }),
    );
    const attention: AttentionItem = {
      kind: 'error',
      id: `error:${FEATURE_ID}:iteration_budget_exhausted`,
      featureId: FEATURE_ID,
      waitingSince: '2026-07-15T10:00:00.000Z',
      ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: FEATURE_ID },
      class: 'blocking',
      code: 'iteration_budget_exhausted',
      title: 'Iteration budget exhausted',
    };
    renderCockpit(mock, true, [attention]);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('iteration_budget_exhausted')).toBeInTheDocument();
    expect(within(alert).getByText('Iteration budget exhausted')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Restart' })).toBeEnabled();
    expect(within(alert).queryByRole('button', { name: 'Retry setup' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Agent request' })).not.toBeInTheDocument();
    });
  });

  it('lands an error jump on its card without forcing the Live preview', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Failed',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        failure: {
          code: 'iteration_budget_exhausted',
          class: 'blocking' as const,
          title: 'Iteration budget exhausted',
          summary: 'The Implement phase exhausted its iteration budget at iteration 3.',
          remediation: { hint: 'Restart the phase.', actions: ['restart'] },
          context: { phase: { name: 'implement', iteration: 3 } },
        },
        actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
      }),
    );
    const attention: AttentionItem = {
      kind: 'error',
      id: `error:${FEATURE_ID}:run::iteration_budget_exhausted`,
      featureId: FEATURE_ID,
      waitingSince: '2026-07-15T10:00:00.000Z',
      ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: FEATURE_ID },
      class: 'blocking',
      code: 'iteration_budget_exhausted',
      title: 'Iteration budget exhausted',
    };
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[attention]}
        refreshAttention={() => Promise.resolve(current([attention]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        attentionPreviewRequest={{
          requestId: 1,
          attentionId: attention.id,
          attentionKind: 'error',
        }}
      />,
    );
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus());
    expect(screen.queryByRole('dialog', { name: 'Live agent preview' })).not.toBeInTheDocument();
  });

  it('retries via the card action on the SAME feature', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValueOnce(failedSnapshot()).mockResolvedValue(
      featureSnapshot({
        status: 'Created',
        setup: { status: 'done', attempt: 2, tasks: [] },
        actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
      }),
    );
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // The card's own Retry setup button drives the setup bridge; the toolbar
    // keeps its primary Retry setup button too, so scope to the alert.
    const alert = screen.getByRole('alert');
    const retry = within(alert).getByRole('button', { name: 'Retry setup' });
    expect(retry).toBeEnabled();
    await user.click(retry);

    expect(mock.api.dispatchFeatureSetup).toHaveBeenCalledWith(FEATURE_ID);
    expect(mock.api.createFeature).not.toHaveBeenCalled();
    // The same feature is refreshed rather than duplicated: its settled
    // setup retires the failure card.
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
  });

  it('renders the disabled reason in the card action slot instead of a button', async () => {
    const snapshot = failedSnapshot();
    snapshot.actions = [
      {
        id: 'setup',
        enabled: false,
        disabledReasons: [{ code: 'setup_in_progress', message: 'setup is already running' }],
      },
    ];
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(snapshot);
    renderCockpit(mock);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('setup is already running')).toBeInTheDocument();
    expect(within(alert).queryByRole('button', { name: 'Retry setup' })).not.toBeInTheDocument();
  });

  it('attributes the server-provided reason to Start when the action is unavailable', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(failedSnapshot());
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    // An unavailable verb lives in the overflow menu, greyed, carrying its reason.
    await user.click(screen.getByLabelText('More actions'));
    expect(screen.getByRole('menuitem', { name: 'Start' })).toBeDisabled();
    // The first reason only — the same one the palette, the Feature menu and
    // the canonical card give.
    expect(screen.getByText('setup must succeed first')).toBeInTheDocument();
    expect(screen.queryByText('refresh the current run')).not.toBeInTheDocument();
  });
});

describe('FeatureCockpit explain-in-chat', () => {
  /** Renders the cockpit inside a mounted provider with a spy requester. */
  function renderCockpitWithChat(mock = installAgenticoMock()) {
    const requestRoute = vi.fn();
    render(
      <ExplainChatProvider requestRoute={requestRoute}>
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={[]}
          refreshAttention={() => Promise.resolve(current([]))}
          attentionDrafts={emptyAttentionDrafts()}
          setAttentionDrafts={vi.fn()}
          active
        />
      </ExplainChatProvider>,
    );
    return { mock, requestRoute };
  }

  function runFailureSnapshot() {
    return featureSnapshot({
      status: 'Failed',
      failure: {
        code: 'iteration_budget_exhausted',
        class: 'blocking' as const,
        title: 'Iteration budget exhausted',
        summary: 'The Implement phase exhausted its iteration budget at iteration 3.',
        remediation: {
          hint: 'Restart the phase with an extended iteration budget, or revise the plan so the work converges.',
          actions: ['restart'],
        },
        context: { phase: { name: 'implement', iteration: 3 } },
      },
      actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
    });
  }

  function setupOwnedFailureSnapshot() {
    const worktreeSetupFailure = {
      code: 'worktree_setup_failed',
      class: 'blocking' as const,
      title: 'Worktree setup failed',
      summary: 'Setting up the worktree for repository "repo-a" failed.',
      remediation: {
        hint: 'Resolve the reported problem in the repository or branch, then retry setup.',
        actions: ['setup'],
      },
      context: { repositories: [{ name: 'repo-a', branch: 'feature/search-revamp' }] },
    };
    return featureSnapshot({
      status: 'Failed',
      failure: {
        code: 'worktree_setup_failed',
        class: 'blocking' as const,
        title: 'Worktree setup failed',
        summary: 'Setup task "Worktree: repo-a" failed.',
        context: {
          setup_task: { key: 'worktree:repo-a', kind: 'worktree', label: 'Worktree: repo-a' },
        },
      },
      setup: {
        status: 'failed',
        attempt: 1,
        tasks: [
          {
            key: 'worktree:repo-a',
            kind: 'worktree',
            label: 'Worktree: repo-a',
            repo: 'repo-a',
            status: 'failed',
            attempt: 1,
            error: worktreeSetupFailure,
          },
        ],
      },
      actions: [{ id: 'setup', enabled: true, disabledReasons: [] }],
    });
  }

  it('routes the run failure card as a run-scoped reference with the feature and code', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(runFailureSnapshot());
    const { requestRoute } = renderCockpitWithChat(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const alert = screen.getByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Explain in chat' }));
    expect(requestRoute).toHaveBeenCalledTimes(1);
    expect(requestRoute).toHaveBeenCalledWith({
      target: 'supervisor',
      draft:
        'Explain the "Iteration budget exhausted" error (iteration_budget_exhausted) on Search revamp and what I should do next.',
      errorReference: {
        scope: 'run',
        code: 'iteration_budget_exhausted',
        featureId: FEATURE_ID,
      },
    });
  });

  it('routes the task-fed setup card as a setup reference with the owning task key', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(setupOwnedFailureSnapshot());
    const { requestRoute } = renderCockpitWithChat(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const alert = screen.getByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Explain in chat' }));
    expect(requestRoute).toHaveBeenCalledWith({
      target: 'supervisor',
      draft:
        'Explain the "Worktree setup failed" error (worktree_setup_failed) on Search revamp and what I should do next.',
      errorReference: {
        scope: 'setup',
        code: 'worktree_setup_failed',
        featureId: FEATURE_ID,
        taskKey: 'worktree:repo-a',
      },
    });
  });

  it('routes the action-rejection card with no chat context reference', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Created',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
      }),
    );
    mock.api.dispatchFeatureAction.mockRejectedValue(
      Object.assign(new Error('conflict: Start is no longer available.'), {
        canonical: {
          code: 'conflict',
          class: 'blocking',
          title: 'Conflict',
          summary: 'The request conflicts with the current state of the feature.',
        },
      }),
    );
    const { requestRoute } = renderCockpitWithChat(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    await user.click(screen.getByRole('button', { name: 'Start' }));
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Explain in chat' }));
    expect(requestRoute).toHaveBeenCalledWith({
      target: 'supervisor',
      draft: 'Explain the "Conflict" error (conflict) on Search revamp and what I should do next.',
    });
  });
});

describe('FeatureCockpit warnings', () => {
  const driftWarning = (model: string) =>
    canonicalWarning({
      summary: `The Implement effort "high" is beyond what ${model} supports.`,
    });

  it('renders an immediate creation warning in the same canonical status area', async () => {
    const warning = canonicalWarning({
      code: 'branch_collision_probe_unavailable',
      title: 'Remote branch check unavailable',
      summary: 'The feature branch could not be checked against its origin.',
    });
    installAgenticoMock({
      feature: featureSnapshot({ status: 'Created', warnings: [] }),
    });
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        creationWarnings={[warning]}
      />,
    );

    await screen.findByRole('region', { name: 'Feature Search revamp' });
    const notice = screen
      .getAllByRole('status')
      .find((status) => within(status).queryByText('Remote branch check unavailable') !== null);
    expect(notice).toBeDefined();
    const surface = notice as HTMLElement;
    expect(within(surface).getByText('Warning')).toBeInTheDocument();
    expect(within(surface).getByText('branch_collision_probe_unavailable')).toBeInTheDocument();
  });

  it('renders one compact status surface per effort-drift warning with no action', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
        warnings: [driftWarning('claude-sonnet-4-5'), driftWarning('claude-opus-4-1')],
      }),
    });
    renderCockpit(mock);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const stage = document.querySelector('.cockpit__stage-status');
    expect(stage).not.toBeNull();
    const surfaces = within(stage as HTMLElement)
      .getAllByRole('status')
      .filter((status) => within(status).queryByText('effort_capability_drift') !== null);
    expect(surfaces).toHaveLength(2);
    surfaces.forEach((surface) => {
      expect(within(surface).getByText('Warning')).toBeInTheDocument();
      expect(within(surface).getByText('effort_capability_drift')).toBeInTheDocument();
      expect(within(surface).queryByRole('button')).not.toBeInTheDocument();
    });
    // No alert-role element renders from the warnings themselves.
    expect(within(stage as HTMLElement).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('lands a rewind directly on the new run with its warnings as compact status surfaces', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        activeRun: 3,
        actions: [
          {
            id: 'rewind',
            enabled: true,
            disabledReasons: [],
            inputs: [{ name: 'target_phase', options: ['implement'] }],
          },
        ],
      }),
    });
    mock.api.getRewindPreview.mockResolvedValue({
      eligible: true,
      sourceRunNumber: 3,
      sourceRevision: 'rev-3',
      targetPhase: 'implement',
      effectivePhase: 'implement',
      validPhases: [{ phase: 'implement' }],
    });
    mock.api.getRun.mockResolvedValue({
      runNumber: 4,
      artifactCount: 0,
      carriedFromRun: 3,
      carriedPhases: ['plan'],
      backupBranchRepos: ['repo-a'],
    });
    mock.api.executeRewind.mockImplementation(() => {
      mock.api.getFeature.mockResolvedValue(featureSnapshot({ activeRun: 4 }));
      return Promise.resolve({
        featureId: FEATURE_ID,
        action: 'rewind',
        result: 'rewound',
        sourceRunNumber: 3,
        newRunNumber: 4,
        warnings: [
          canonicalWarning({
            code: 'rewind_backup_branch_failed',
            title: 'Backup branch could not be created',
            summary: 'The backup branch for repository "repo-a" could not be created.',
            context: { repositories: [{ name: 'repo-a', branch: 'feature/search-revamp' }] },
          }),
          canonicalWarning({
            code: 'rewind_worktree_reset_failed',
            title: 'Worktree could not be reset',
            summary: 'The worktree for repository "repo-b" could not be reset.',
            context: { repositories: [{ name: 'repo-b' }] },
          }),
        ],
      });
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const actions = await screen.findByRole('group', { name: 'Feature actions' });
    await user.click(within(actions).getByLabelText('More actions'));
    await user.click(within(actions).getByRole('menuitem', { name: 'Rewind feature' }));
    const dialog = await screen.findByRole('dialog', { name: /Rewind/ });
    // Nothing is preselected.
    const implement = await within(dialog).findByRole('radio', { name: 'Implement' });
    expect(implement).not.toBeChecked();
    await user.click(implement);
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeEnabled(),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await user.type(within(dialog).getByLabelText(/Type REWIND to confirm/), 'REWIND');
    await user.click(within(dialog).getByRole('button', { name: 'Rewind' }));

    // No second success dialog: the outcome opens on the new run, focused.
    const heading = await screen.findByRole('heading', {
      name: 'Rewind complete: Run 4 is current',
    });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.queryByRole('dialog', { name: /Rewind/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open new run' })).not.toBeInTheDocument();
    expect(mock.api.executeRewind).toHaveBeenCalledTimes(1);

    const landing = screen.getByRole('region', { name: 'Rewind complete: Run 4 is current' });
    expect(within(landing).getByText(/Carried forward from Run 3: Plan/)).toBeVisible();
    expect(within(landing).getByText(/Backup branches recorded for repo-a/)).toBeVisible();
    expect(within(landing).getByRole('button', { name: 'Open sealed Run 3' })).toBeVisible();
    const warningCode = /rewind_backup_branch_failed|rewind_worktree_reset_failed/;
    const landingSurfaces = within(landing)
      .getAllByRole('status')
      .filter((status) => within(status).queryAllByText(warningCode).length === 1);
    expect(landingSurfaces).toHaveLength(2);
    landingSurfaces.forEach((surface) => {
      expect(within(surface).queryByRole('button')).not.toBeInTheDocument();
    });
    expect(within(landing).queryByRole('alert')).not.toBeInTheDocument();

    await user.click(within(landing).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: /Rewind complete/ })).not.toBeInTheDocument();
  });
});

describe('FeatureCockpit ready-to-start', () => {
  function readySnapshotDetail() {
    return featureSnapshot({
      status: 'Created',
      setup: {
        status: 'done',
        attempt: 1,
        tasks: [
          {
            key: 'worktree:repo-a',
            kind: 'worktree',
            label: 'Create worktree',
            repo: 'repo-a',
            status: 'done',
            branch: 'feature/search-revamp',
            attempt: 1,
          },
        ],
      },
      actions: [
        {
          id: 'setup',
          enabled: false,
          disabledReasons: [{ code: 'no_pending_setup', message: 'nothing to retry' }],
        },
        { id: 'start', enabled: true, disabledReasons: [] },
        { id: 'cleanup', enabled: true, disabledReasons: [] },
      ],
    });
  }

  it('offers Start only from the authoritative action catalogue', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValue(readySnapshotDetail());
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'ready-revision',
      canMarkDone: false,
      repos: [{ repo: 'repo-a', publishable: false, touched: false, status: 'eligible' }],
    });
    (
      mock.api as unknown as { dispatchFeatureAction: ReturnType<typeof vi.fn> }
    ).dispatchFeatureAction = vi.fn(() => new Promise(() => {}));
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    await waitFor(() => expect(screen.getByText('Ready to start')).toBeInTheDocument());
    const start = screen.getByRole('button', { name: 'Start' });
    await user.click(start);
    await user.click(start);
    expect(
      (mock.api as unknown as { dispatchFeatureAction: ReturnType<typeof vi.fn> })
        .dispatchFeatureAction,
    ).toHaveBeenCalledTimes(1);
    expect(
      (mock.api as unknown as { dispatchFeatureAction: ReturnType<typeof vi.fn> })
        .dispatchFeatureAction,
    ).toHaveBeenCalledWith({ featureId: FEATURE_ID, action: 'start' });
    expect(start).toBeDisabled();
  });

  it('refreshes after a structured Start rejection and exposes safe recovery detail', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature
      .mockResolvedValueOnce(readySnapshotDetail())
      .mockResolvedValue(featureSnapshot({ name: 'Refreshed after rejection', actions: [] }));
    (
      mock.api as unknown as { dispatchFeatureAction: ReturnType<typeof vi.fn> }
    ).dispatchFeatureAction = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error('conflict: Start is no longer available. Refresh and try again.'), {
          canonical: {
            code: 'conflict',
            class: 'blocking',
            title: 'Conflict',
            summary: 'The request conflicts with the current state of the feature.',
          },
        }),
      ),
    );
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    await user.click(screen.getByRole('button', { name: 'Start' }));

    // Exactly one canonical error surface: caption, catalog title, summary,
    // and the code tag — the rejection renders through the catalog.
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Start was rejected')).toBeVisible();
    expect(within(alert).getByText('Conflict')).toBeVisible();
    expect(
      within(alert).getByText('The request conflicts with the current state of the feature.'),
    ).toBeVisible();
    expect(within(alert).getByText('conflict')).toBeVisible();
    expect(
      await screen.findByRole('region', { name: 'Feature Refreshed after rejection' }),
    ).toBeVisible();
  });

  it('observes successful Start through a refreshed snapshot instead of optimistic status', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockResolvedValueOnce(readySnapshotDetail()).mockResolvedValue(
      featureSnapshot({
        status: 'Planning',
        currentPhase: 'Plan',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    );
    (
      mock.api as unknown as { dispatchFeatureAction: ReturnType<typeof vi.fn> }
    ).dispatchFeatureAction = vi.fn(() => Promise.resolve({ result: 'started' }));
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Start' });

    await user.click(screen.getByRole('button', { name: 'Start' }));

    const statusBadge = screen.getByRole('status', { name: 'Current feature status' });
    expect(await within(statusBadge).findByText('Planning')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument();
  });
});

describe('FeatureCockpit convergence', () => {
  it('moves an open live surface to Aftercare when the feature comes to rest', async () => {
    const active = featureSnapshot({
      status: 'Implementing',
      currentPhase: 'Implement',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [
        { id: 'pause-stop', enabled: true, disabledReasons: [] },
        { id: 'cleanup', enabled: true, disabledReasons: [] },
      ],
    });
    const published = featureSnapshot({
      status: 'Published',
      currentPhase: 'Publish',
      activeRun: 8,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [
        { id: 'rebase', enabled: true, disabledReasons: [] },
        { id: 'cleanup', enabled: true, disabledReasons: [] },
      ],
    });
    const mock = installAgenticoMock({ feature: active });
    mock.api.getFeature.mockResolvedValueOnce(active).mockResolvedValue(published);
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-transition',
      canMarkDone: true,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
    });
    mock.api.getRun.mockResolvedValue({
      runNumber: 8,
      artifactCount: 3,
      timing: { totalSeconds: 120, byPhase: {} },
      cost: { totalUsd: 1.2, byPhase: {} },
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const liveTab = await screen.findByRole('tab', { name: 'Live' });
    await user.click(liveTab);
    expect(liveTab).toHaveAttribute('aria-selected', 'true');

    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });

    expect(await screen.findByRole('region', { name: 'Feature aftercare' })).toBeVisible();
    expect(screen.queryByRole('tablist', { name: 'Stage view' })).not.toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'The work is ready to go out' }),
    ).toBeVisible();
  });

  it('refetches on invalidations for this feature and on resync, ignoring others', async () => {
    const { mock } = renderCockpit();
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    const base = mock.api.getFeature.mock.calls.length;

    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: 'other-id' });
    expect(mock.api.getFeature.mock.calls.length).toBe(base);

    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    await waitFor(() => expect(mock.api.getFeature.mock.calls.length).toBe(base + 1));

    mock.emitAppEvent({ type: 'invalidated', kind: 'resync' });
    await waitFor(() => expect(mock.api.getFeature.mock.calls.length).toBe(base + 2));
  });

  it('refreshes pending delivery when a rebase relationship settles', async () => {
    const published = featureSnapshot({
      status: 'Published',
      actions: [
        { id: 'rebase', enabled: true, disabledReasons: [] },
        { id: 'cleanup', enabled: true, disabledReasons: [] },
      ],
    });
    const mock = installAgenticoMock({ feature: published });
    mock.api.preflightCompletion
      .mockResolvedValueOnce({
        featureId: FEATURE_ID,
        sourceRevision: 'before-rebase',
        canMarkDone: true,
        repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'completed' }],
      })
      .mockResolvedValue({
        featureId: FEATURE_ID,
        sourceRevision: 'after-rebase',
        canMarkDone: true,
        repos: [
          {
            repo: 'repo-a',
            publishable: true,
            touched: true,
            status: 'unpublished_changes',
            pendingCommits: 1,
            pushMode: 'fast_forward',
          },
        ],
      });
    renderCockpit(mock);

    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    await waitFor(() => expect(mock.api.preflightCompletion).toHaveBeenCalledTimes(1));
    expect(within(aftercare).queryByRole('button', { name: 'Publish updates' })).toBeNull();

    mock.emitAppEvent({
      type: 'invalidated',
      kind: 'lifecycle.updated',
      resourceType: 'relationship',
      resourceId: `${FEATURE_ID}:rebase1234ef567890`,
      parentId: FEATURE_ID,
      childId: 'rebase1234ef567890',
    });

    expect(await within(aftercare).findByRole('button', { name: 'Publish updates' })).toBeVisible();
    expect(mock.api.preflightCompletion).toHaveBeenCalledTimes(2);
  });

  it('delays and coalesces invalidations while inactive, then flushes on activation', async () => {
    const mock = installAgenticoMock();
    const view = renderCockpit(mock, false);
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    vi.useFakeTimers();
    const base = mock.api.getFeature.mock.calls.length;
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    expect(mock.api.getFeature).toHaveBeenCalledTimes(base);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mock.api.getFeature).toHaveBeenCalledTimes(base);
    await act(async () => view.setActive(true));
    expect(mock.api.getFeature).toHaveBeenCalledTimes(base + 1);
  });

  it('coalesces focused session completion into one delayed silent refresh', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
      }),
      sessions: [
        {
          id: 'session-craft',
          featureId: FEATURE_ID,
          runNumber: 1,
          phase: 'Implement',
          kind: 'implementer',
          status: 'running',
          startedAt: '2026-08-08T10:00:00.000Z',
          taskActivities: [],
          runningTaskCount: 0,
          usage: {},
        },
      ],
    });
    renderCockpit(mock);
    await userEvent.click(await screen.findByRole('tab', { name: 'Live' }));
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());
    const initialRequests = mock.api.getFeature.mock.calls.length;
    vi.useFakeTimers();

    act(() => {
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'done',
        sessionId: 'session-craft',
        nextIndex: 1,
      });
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'done',
        sessionId: 'session-craft',
        nextIndex: 1,
      });
    });

    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(mock.api.getFeature).toHaveBeenCalledTimes(initialRequests);

    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(mock.api.getFeature).toHaveBeenCalledTimes(initialRequests + 1);
  });

  it('cancels a completion refresh when the retained view becomes inactive', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
      }),
      sessions: [
        {
          id: 'session-craft',
          featureId: FEATURE_ID,
          runNumber: 1,
          phase: 'Implement',
          kind: 'implementer',
          status: 'running',
          startedAt: '2026-08-08T10:00:00.000Z',
          taskActivities: [],
          runningTaskCount: 0,
          usage: {},
        },
      ],
    });
    const view = renderCockpit(mock);
    await userEvent.click(await screen.findByRole('tab', { name: 'Live' }));
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());
    const initialRequests = mock.api.getFeature.mock.calls.length;
    vi.useFakeTimers();

    act(() => {
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'done',
        sessionId: 'session-craft',
        nextIndex: 1,
      });
      view.setActive(false);
    });

    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(mock.api.getFeature).toHaveBeenCalledTimes(initialRequests);
  });

  it('cancels a completion refresh when the document becomes hidden', async () => {
    let visible = true;
    const visibilitySpy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => (visible ? 'visible' : 'hidden'));
    try {
      const mock = installAgenticoMock({
        feature: featureSnapshot({
          status: 'Implementing',
          currentPhase: 'Implement',
          setup: { status: 'done', attempt: 1, tasks: [] },
          actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
        }),
        sessions: [
          {
            id: 'session-craft',
            featureId: FEATURE_ID,
            runNumber: 1,
            phase: 'Implement',
            kind: 'implementer',
            status: 'running',
            startedAt: '2026-08-08T10:00:00.000Z',
            taskActivities: [],
            runningTaskCount: 0,
            usage: {},
          },
        ],
      });
      renderCockpit(mock);
      await userEvent.click(await screen.findByRole('tab', { name: 'Live' }));
      await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());
      const initialRequests = mock.api.getFeature.mock.calls.length;
      vi.useFakeTimers();

      act(() => {
        mock.emitSessionOutput({
          subscriptionId: 'subscription-1',
          type: 'done',
          sessionId: 'session-craft',
          nextIndex: 1,
        });
        visible = false;
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(mock.api.getFeature).toHaveBeenCalledTimes(initialRequests);
    } finally {
      visibilitySpy.mockRestore();
    }
  });

  it('cancels a completion refresh when the focused cockpit unmounts', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
      }),
      sessions: [
        {
          id: 'session-craft',
          featureId: FEATURE_ID,
          runNumber: 1,
          phase: 'Implement',
          kind: 'implementer',
          status: 'running',
          startedAt: '2026-08-08T10:00:00.000Z',
          taskActivities: [],
          runningTaskCount: 0,
          usage: {},
        },
      ],
    });
    renderCockpit(mock);
    await userEvent.click(await screen.findByRole('tab', { name: 'Live' }));
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());
    const initialRequests = mock.api.getFeature.mock.calls.length;
    vi.useFakeTimers();

    act(() => {
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'done',
        sessionId: 'session-craft',
        nextIndex: 1,
      });
    });
    expect(vi.getTimerCount()).toBe(1);

    cleanup();
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(mock.api.getFeature).toHaveBeenCalledTimes(initialRequests);
  });

  it('propagates document visibility to pause and restore live child work', async () => {
    vi.useFakeTimers();
    let visible = true;
    const visibilitySpy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => (visible ? 'visible' : 'hidden'));
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => !visible);
    try {
      const activeSnapshot = featureSnapshot({
        status: 'Researching',
        currentPhase: 'Research',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
      });
      const mock = installAgenticoMock({
        feature: activeSnapshot,
        sessions: [
          {
            id: 'research-session',
            featureId: FEATURE_ID,
            runNumber: 1,
            phase: 'Research',
            kind: 'phase',
            status: 'running',
            startedAt: '2026-08-04T10:00:00.000Z',
            taskActivities: [],
            runningTaskCount: 0,
            usage: {},
          },
        ],
      });
      mock.api.getRun.mockResolvedValue({ runNumber: 1, artifactCount: 0 });
      renderCockpit(mock);
      await vi.waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(1));

      visible = false;
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      await vi.waitFor(() => expect(mock.api.cancelSessionOutput).toHaveBeenCalledTimes(1));
      expect(mock.sessionOutputListenerCount()).toBe(0);
      const hiddenCalls = {
        run: mock.api.getRun.mock.calls.length,
        preview: mock.api.getLivePreview.mock.calls.length,
        sessions: mock.api.listRunSessions.mock.calls.length,
        output: mock.api.openSessionOutput.mock.calls.length,
      };

      act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'session.updated' }));
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(mock.api.getRun).toHaveBeenCalledTimes(hiddenCalls.run);
      expect(mock.api.getLivePreview).toHaveBeenCalledTimes(hiddenCalls.preview);
      expect(mock.api.listRunSessions).toHaveBeenCalledTimes(hiddenCalls.sessions);
      expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(hiddenCalls.output);

      visible = true;
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      await vi.waitFor(() =>
        expect(mock.api.getLivePreview).toHaveBeenCalledTimes(hiddenCalls.preview + 1),
      );
      await vi.waitFor(() =>
        expect(mock.api.listRunSessions).toHaveBeenCalledTimes(hiddenCalls.sessions + 1),
      );
      await vi.waitFor(() =>
        expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(hiddenCalls.output + 1),
      );
    } finally {
      visibilitySpy.mockRestore();
      hiddenSpy.mockRestore();
    }
  });

  it('keeps the loaded snapshot visible when a silent refresh fails', async () => {
    const mock = installAgenticoMock();
    renderCockpit(mock, true);
    expect(await screen.findByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
    await openInspector();
    mock.api.getFeature.mockRejectedValueOnce(ipcError('E_INTERNAL', 'runtime busy'));
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    expect(await screen.findByText('Refreshing from the runtime…')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
    expect(screen.queryByText(/Loading Search revamp from the runtime/)).not.toBeInTheDocument();
  });

  it('shows the missing state when a silent refresh reports not_found', async () => {
    const mock = installAgenticoMock();
    renderCockpit(mock, true);
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    mock.api.getFeature.mockRejectedValueOnce(
      ipcError('not_found', 'feature not found', { title: 'Feature not found' }),
    );
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    // The server's own not_found canonical renders through the compact surface.
    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('not_found')).toBeVisible();
    expect(within(surface).getByText('Feature not found')).toBeVisible();
  });

  it('does not compete with an unresolved initial load after an invalidation', async () => {
    const mock = installAgenticoMock();
    let resolveInitial!: (snapshot: ReturnType<typeof featureSnapshot>) => void;
    mock.api.getFeature
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveInitial = resolve as typeof resolveInitial)),
      )
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'runtime busy'));
    renderCockpit(mock);
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(1));

    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    expect(mock.api.getFeature).toHaveBeenCalledTimes(1);

    await act(async () => resolveInitial(featureSnapshot()));
    await openInspector();
    expect(await screen.findByText('Refreshing from the runtime…')).toBeVisible();
    expect(await screen.findByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
    expect(screen.queryByText(/Loading Search revamp from the runtime/)).not.toBeInTheDocument();
  });

  it('runs a trailing refresh when invalidated during a current refresh', async () => {
    const mock = installAgenticoMock();
    let resolveFirstRefresh!: (snapshot: ReturnType<typeof featureSnapshot>) => void;
    let resolveTrailingRefresh!: (snapshot: ReturnType<typeof featureSnapshot>) => void;
    mock.api.getFeature
      .mockResolvedValueOnce(featureSnapshot())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => (resolveFirstRefresh = resolve as typeof resolveFirstRefresh)),
      )
      .mockImplementationOnce(
        () =>
          new Promise(
            (resolve) => (resolveTrailingRefresh = resolve as typeof resolveTrailingRefresh),
          ),
      );
    renderCockpit(mock);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(2));
    await act(async () => resolveFirstRefresh(featureSnapshot({ name: 'First refresh' })));
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(3));
    await act(async () => resolveTrailingRefresh(featureSnapshot({ name: 'Newest snapshot' })));
    expect(
      await screen.findByRole('region', { name: 'Feature Newest snapshot' }),
    ).toBeInTheDocument();
  });

  it('serializes an action refresh with invalidations and converges through one trailing refresh', async () => {
    const ready = featureSnapshot({
      status: 'Created',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
    });
    const converged = featureSnapshot({
      name: 'Converged snapshot',
      status: 'Planning',
      currentPhase: 'Plan',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    });
    let resolveActionRefresh!: (snapshot: FeatureSnapshot) => void;
    let resolveTrailingRefresh!: (snapshot: FeatureSnapshot) => void;
    const mock = installAgenticoMock({ feature: ready });
    mock.api.getFeature
      .mockResolvedValueOnce(ready)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => (resolveActionRefresh = resolve as typeof resolveActionRefresh)),
      )
      .mockImplementationOnce(
        () =>
          new Promise(
            (resolve) => (resolveTrailingRefresh = resolve as typeof resolveTrailingRefresh),
          ),
      );
    mock.api.dispatchFeatureAction.mockResolvedValue({
      featureId: FEATURE_ID,
      action: 'start',
      result: 'started',
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(2));

    act(() => {
      mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
      mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    });
    expect(mock.api.getFeature).toHaveBeenCalledTimes(2);

    await act(async () => resolveActionRefresh(ready));
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(3));
    await act(async () => resolveTrailingRefresh(converged));
    expect(
      await screen.findByRole('region', { name: 'Feature Converged snapshot' }),
    ).toBeInTheDocument();
    expect(mock.api.getFeature).toHaveBeenCalledTimes(3);
  });

  it('keeps a failed run transcript available for inspection', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Failed',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
      sessions: [
        {
          id: 'failed-session',
          featureId: FEATURE_ID,
          runNumber: 1,
          phase: 'Plan',
          kind: 'planner',
          status: 'failed',
          startedAt: '2026-07-15T10:00:00Z',
          taskActivities: [],
          runningTaskCount: 0,
          usage: {},
        },
      ],
      transcript: {
        sessionId: 'failed-session',
        cursor: { total: 1, start: 0, end: 1 },
        messages: [{ index: 0, role: 'system', type: 'error', text: 'Agent failed safely' }],
      },
    });
    renderCockpit(mock);

    // The failed run's raw transcript stays inspectable via the signal-trace view.
    await userEvent.click(await screen.findByRole('button', { name: 'Signal trace' }));
    expect(await screen.findByText('Agent failed safely')).toBeInTheDocument();
  });

  it('shows a refreshing indicator while the event stream is stale', async () => {
    const { mock } = renderCockpit();
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    await openInspector();

    mock.emitAppEvent({ type: 'status', stream: 'stale' });
    expect(await screen.findByText('Refreshing from the runtime…')).toBeInTheDocument();

    mock.emitAppEvent({ type: 'status', stream: 'live' });
    await waitFor(() =>
      expect(screen.queryByText('Refreshing from the runtime…')).not.toBeInTheDocument(),
    );
  });

  it('renders a close affordance instead of crashing when the feature vanished', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature.mockRejectedValue(
      ipcError('not_found', 'feature not found', { title: 'Feature not found' }),
    );
    const { onClose } = renderCockpit(mock);
    const user = userEvent.setup();

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('not_found')).toBeVisible();
    expect(within(surface).getByText('Feature not found')).toBeVisible();
    await user.click(within(surface).getByRole('button', { name: 'Close tab' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders one compact ErrorSurface with Retry when the initial feature load rejects', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeature
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'runtime busy'))
      .mockResolvedValue(featureSnapshot());
    renderCockpit(mock);
    const user = userEvent.setup();

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeVisible();
    expect(within(surface).getByText('runtime busy')).toBeVisible();
    await user.click(within(surface).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
  });

  it('routes a failed setup retry through the action-rejection surface, never the announcement region', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        setup: { status: 'failed', attempt: 1, tasks: [] },
        actions: [{ id: 'setup', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.dispatchFeatureSetup.mockRejectedValueOnce(ipcError('conflict', 'setup rejected'));
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // Setup failed once, so the primary verb the state invites is Retry setup.
    await user.click(screen.getByRole('button', { name: 'Retry setup' }));

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('Retry was rejected')).toBeVisible();
    expect(within(surface).getByText('conflict')).toBeVisible();
    expect(mock.api.dispatchFeatureSetup).toHaveBeenCalledWith(FEATURE_ID);
    // Nothing is written to the announcement region for the failure: the
    // rejection's text appears only inside its surface.
    expect(screen.getAllByText(/setup rejected/)).toEqual([
      within(surface).getByText(/setup rejected/),
    ]);
    expect(screen.queryByText(/Retry failed/)).not.toBeInTheDocument();
  });

  it('sends a help reply from the expanded conversation footer', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    let latest: AttentionItem[] = [helpAttention];
    mock.api.sendHelp.mockImplementation((request: unknown) => {
      latest = [];
      return Promise.resolve({ result: 'sent', request });
    });
    function Harness() {
      const [items, setItems] = useState<AttentionItem[]>([helpAttention]);
      const [drafts, setDrafts] = useState(emptyAttentionDrafts);
      return (
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={items}
          refreshAttention={() => {
            setItems(latest);
            return Promise.resolve(current(latest));
          }}
          attentionDrafts={drafts}
          setAttentionDrafts={setDrafts}
          attentionPreviewRequest={{ requestId: 1, attentionId: helpAttention.id }}
        />
      );
    }
    render(<Harness />);
    const user = userEvent.setup();

    const preview = await screen.findByRole('dialog', { name: 'Live agent preview' });
    const request = within(preview).getByRole('region', { name: 'Agent request' });
    await user.type(
      within(request).getByLabelText('Help reply'),
      'Continue with the cockpit evidence path.',
    );
    await user.click(within(request).getByRole('button', { name: 'Send reply' }));

    expect(mock.api.sendHelp).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      sessionId: 'help-session',
      message: 'Continue with the cockpit evidence path.',
    });
    // The answered form gives way to one focused result on the same owner.
    await waitFor(() => expect(within(preview).queryByLabelText('Help reply')).toBeNull());
    const result = within(preview).getByText(/Nothing else is waiting here/);
    expect(result).toHaveAttribute('role', 'status');
    await waitFor(() => expect(result).toHaveFocus());
  });

  it('opens Live once for a jump and lets a deliberate tab choice leave it', async () => {
    installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[helpAttention]}
        refreshAttention={() => Promise.resolve(current([helpAttention]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        attentionPreviewRequest={{ requestId: 7, attentionId: helpAttention.id }}
      />,
    );
    const user = userEvent.setup();
    const live = await screen.findByRole('tab', { name: /^Live/ });
    expect(live).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Files' })).toBeInTheDocument();
  });

  it('answers a pending feature request from the embedded live preview', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    let latest: AttentionItem[] = [helpAttention];
    mock.api.sendHelp.mockImplementation((request: unknown) => {
      latest = [];
      return Promise.resolve({ result: 'sent', request });
    });

    function Harness() {
      const [items, setItems] = useState<AttentionItem[]>([helpAttention]);
      const [drafts, setDrafts] = useState(emptyAttentionDrafts);
      return (
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={items}
          refreshAttention={() => {
            setItems(latest);
            return Promise.resolve(current(latest));
          }}
          attentionDrafts={drafts}
          setAttentionDrafts={setDrafts}
        />
      );
    }

    render(<Harness />);
    const user = userEvent.setup();

    const inspection = await screen.findByRole('region', { name: 'Current run inspection' });
    const request = within(inspection).getByRole('region', { name: 'Agent request' });
    expect(screen.queryByRole('dialog', { name: 'Live agent preview' })).not.toBeInTheDocument();

    await user.type(
      within(request).getByLabelText('Help reply'),
      'Continue with the embedded evidence path.',
    );
    await user.click(within(request).getByRole('button', { name: 'Send reply' }));

    expect(mock.api.sendHelp).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      sessionId: 'help-session',
      message: 'Continue with the embedded evidence path.',
    });
    // The answered form gives way to one focused result on the same owner.
    await waitFor(() => expect(within(inspection).queryByLabelText('Help reply')).toBeNull());
    const result = within(inspection).getByText(/Nothing else is waiting here/);
    expect(result).toHaveAttribute('role', 'status');
    await waitFor(() => expect(result).toHaveFocus());
  });

  it('skips review items when selecting an embedded feature response', async () => {
    installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    const reviewAttention: AttentionItem = {
      kind: 'review',
      id: `review:${FEATURE_ID}:4:plan:PhasePlanNeedsReview`,
      featureId: FEATURE_ID,
      waitingSince: '2026-07-15T10:00:00.000Z',
      reviewKind: 'Phase plan',
      phase: 'plan',
    };

    function Harness() {
      const [drafts, setDrafts] = useState(emptyAttentionDrafts);
      return (
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={[reviewAttention, helpAttention]}
          refreshAttention={() => Promise.resolve(current([reviewAttention, helpAttention]))}
          attentionDrafts={drafts}
          setAttentionDrafts={setDrafts}
        />
      );
    }

    render(<Harness />);

    const inspection = await screen.findByRole('region', { name: 'Current run inspection' });
    const request = within(inspection).getByRole('region', { name: 'Agent request' });
    expect(within(request).getByLabelText('Help reply')).toBeVisible();
    expect(within(request).queryByRole('button', { name: 'Open review' })).not.toBeInTheDocument();
  });
});

describe('FeatureCockpit review return and decision', () => {
  const reviewAttention: AttentionItem = {
    kind: 'review',
    id: `review:${FEATURE_ID}:1:Research:ResearchNeedsReview`,
    featureId: FEATURE_ID,
    waitingSince: '2026-07-15T10:00:00.000Z',
    reviewKind: 'Phase plan',
    phase: 'Research',
  };
  const session = {
    featureId: FEATURE_ID,
    reviewId: 'phase-research',
    reviewMode: 'phase_plan',
    targetPhase: 'Research',
    runNumber: 1,
    artifactId: 'research.md',
    text: '# Research\n\nThe plan.',
    draftRevision: 'r1',
    sourceRevision: 's1',
    canIterate: false,
  } as const;

  function reviewMock() {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'ResearchNeedsReview',
        currentPhase: 'Research',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [],
      }),
    });
    vi.mocked(mock.api.openReview).mockResolvedValue({ ...session });
    vi.mocked(mock.api.readReview).mockResolvedValue({ ...session });
    vi.mocked(mock.api.validateReview).mockResolvedValue({
      applicable: true,
      valid: true,
      revision: 'r1',
      findings: [],
    });
    return mock;
  }

  it('offers Return to review after answering a request that left the document', async () => {
    const mock = reviewMock();
    let latest: AttentionItem[] = [reviewAttention, helpAttention];
    mock.api.sendHelp.mockImplementation((request: unknown) => {
      latest = [reviewAttention];
      return Promise.resolve({ result: 'sent', request });
    });
    let jump: (() => void) | undefined;
    function Harness() {
      const [items, setItems] = useState<AttentionItem[]>(latest);
      const [drafts, setDrafts] = useState(emptyAttentionDrafts);
      const [request, setRequest] = useState<{ requestId: number; attentionId: string } | null>(
        null,
      );
      jump = () => setRequest({ requestId: 1, attentionId: helpAttention.id });
      return (
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={items}
          refreshAttention={() => {
            setItems(latest);
            return Promise.resolve(current(latest));
          }}
          attentionDrafts={drafts}
          setAttentionDrafts={setDrafts}
          attentionPreviewRequest={request}
        />
      );
    }
    render(<Harness />);
    const user = userEvent.setup();

    expect(await screen.findByRole('region', { name: 'Review editor' })).toBeInTheDocument();
    act(() => jump?.());
    const preview = await screen.findByRole('dialog', { name: 'Live agent preview' });
    const request = within(preview).getByRole('region', { name: 'Agent request' });
    await user.type(within(request).getByLabelText('Help reply'), 'Go ahead.');
    await user.click(within(request).getByRole('button', { name: 'Send reply' }));

    const back = await screen.findByRole('button', { name: 'Return to review' });
    await user.click(back);
    expect(mock.api.readReview).toHaveBeenCalledWith({ featureId: FEATURE_ID });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Review doc' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    await waitFor(() => expect(screen.getByLabelText('Sanitized Markdown preview')).toHaveFocus());
  });

  it('names a review that stopped waiting instead of returning to it', async () => {
    const mock = reviewMock();
    let latest: AttentionItem[] = [reviewAttention, helpAttention];
    mock.api.sendHelp.mockImplementation((request: unknown) => {
      latest = [reviewAttention];
      return Promise.resolve({ result: 'sent', request });
    });
    vi.mocked(mock.api.readReview).mockRejectedValue(ipcError('conflict', 'Review closed'));
    let jump: (() => void) | undefined;
    function Harness() {
      const [items, setItems] = useState<AttentionItem[]>(latest);
      const [drafts, setDrafts] = useState(emptyAttentionDrafts);
      const [request, setRequest] = useState<{ requestId: number; attentionId: string } | null>(
        null,
      );
      jump = () => setRequest({ requestId: 1, attentionId: helpAttention.id });
      return (
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={items}
          refreshAttention={() => {
            setItems(latest);
            return Promise.resolve(current(latest));
          }}
          attentionDrafts={drafts}
          setAttentionDrafts={setDrafts}
          attentionPreviewRequest={request}
        />
      );
    }
    render(<Harness />);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Review editor' });
    act(() => jump?.());
    const preview = await screen.findByRole('dialog', { name: 'Live agent preview' });
    const request = within(preview).getByRole('region', { name: 'Agent request' });
    await user.type(within(request).getByLabelText('Help reply'), 'Go ahead.');
    await user.click(within(request).getByRole('button', { name: 'Send reply' }));
    await user.click(await screen.findByRole('button', { name: 'Return to review' }));

    expect(
      await screen.findByText('The review you were reading is no longer waiting.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Return to review' })).toBeNull();
  });

  it('focuses the decision outcome on the owner page after Approve refreshes it', async () => {
    const mock = reviewMock();
    vi.mocked(mock.api.decideReview).mockImplementation(() => {
      vi.mocked(mock.api.getFeature).mockResolvedValue(
        featureSnapshot({
          status: 'Implementing',
          currentPhase: 'Implement',
          setup: { status: 'done', attempt: 1, tasks: [] },
          actions: [],
        }),
      );
      return Promise.resolve({ type: 'saved', result: 'Approved.' } as never);
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    await user.click(approve);

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Review editor' })).toBeNull());
    const outcome = await screen.findByText(/Approved/, { selector: '.cockpit__decision-outcome' });
    expect(outcome).toHaveAttribute('role', 'status');
    await waitFor(() => expect(outcome).toHaveFocus());
  });
});

describe('FeatureCockpit Restart', () => {
  function iterationBudgetFailure() {
    return {
      code: 'iteration_budget_exhausted',
      class: 'blocking' as const,
      title: 'Iteration budget exhausted',
      summary: 'The Implement phase exhausted its iteration budget at iteration 3.',
      remediation: {
        hint: 'Restart the phase with an extended iteration budget, or revise the plan so the work converges.',
        actions: ['restart'],
      },
      context: { phase: { name: 'implement', iteration: 3 } },
      diagnostics: 'reached maximum iteration count',
    };
  }

  it('extends the budget when restarting an iteration-budget failure', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Failed',
        currentPhase: 'Implement',
        failure: iterationBudgetFailure(),
        actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Restart' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restart Search revamp?' });
    // The dialog states the actual increase; planning iterations only during Plan.
    expect(dialog).toHaveTextContent('Adds 10 more iterations.');
    expect(dialog).not.toHaveTextContent('planning');
    // Restart reruns in place; only Rewind seals.
    expect(dialog).toHaveTextContent('The run stays the same');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: 'Restart with more iterations' }));

    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'restart',
        body: {
          max_iterations_delta: 10,
          max_plan_iterations_delta: 2,
        },
      }),
    );
  });

  it('retries an iteration-budget failure from the card', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Failed',
        currentPhase: 'Implement',
        failure: {
          ...iterationBudgetFailure(),
          remediation: { hint: 'Retry the failed phase.', actions: ['retry', 'restart'] },
        },
        actions: [
          { id: 'retry', enabled: true, disabledReasons: [] },
          { id: 'restart', enabled: true, disabledReasons: [] },
        ],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    // The card follows the catalog's primary retry action, named by its
    // effect and stating the actual increase beside the error.
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Adds 10 more iterations.')).toBeInTheDocument();
    await user.click(within(alert).getByRole('button', { name: 'Retry with more iterations' }));

    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'retry',
      }),
    );
  });

  it('restarts a session crash from the card with no request body', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Failed',
        currentPhase: 'Implement',
        failure: {
          code: 'session_crashed',
          class: 'blocking' as const,
          title: 'Session crashed',
          summary: 'The Implement phase lost its agent session.',
          remediation: {
            hint: 'Restart the phase; the session log has the crash details.',
            actions: ['restart'],
          },
          context: { phase: { name: 'implement' } },
          diagnostics: 'agent exited with status 1',
        },
        actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    const alert = screen.getByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Restart' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restart Search revamp?' });
    expect(dialog).not.toHaveTextContent('maximum-iteration restart');
    expect(dialog).toHaveTextContent('No budget change');
    await user.click(within(dialog).getByRole('button', { name: 'Restart phase' }));

    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'restart',
      }),
    );
  });

  it('renders no durable failure surface without a failure record', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Interrupted',
        currentPhase: 'Implement',
        actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
      }),
    });
    renderCockpit(mock);
    await screen.findByRole('region', { name: 'Feature Search revamp' });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps ordinary restarts bodyless and does not claim a budget extension', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Interrupted',
        currentPhase: 'Implement',
        actions: [{ id: 'restart', enabled: true, disabledReasons: [] }],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Restart' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restart Search revamp?' });
    expect(dialog).not.toHaveTextContent('maximum-iteration restart');
    expect(dialog).toHaveTextContent('No budget change');
    await user.click(within(dialog).getByRole('button', { name: 'Restart phase' }));

    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'restart',
      }),
    );
  });
});

describe('FeatureCockpit Stop', () => {
  function activeSnapshot() {
    return featureSnapshot({
      status: 'Implementing',
      currentPhase: 'Implement',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
    });
  }

  it('names the feature, phase, and live sessions; Escape cancels without mutation', async () => {
    const mock = installAgenticoMock({
      feature: activeSnapshot(),
      sessions: [
        {
          id: 'session-1',
          featureId: FEATURE_ID,
          runNumber: 1,
          phase: 'Implement',
          kind: 'implementer',
          status: 'running',
          startedAt: '2026-07-15T10:00:00Z',
          taskActivities: [],
          runningTaskCount: 0,
          usage: {},
        },
        {
          id: 'sealed-session',
          featureId: FEATURE_ID,
          runNumber: 0,
          phase: 'Implement',
          kind: 'implementer',
          status: 'running',
          startedAt: '2026-07-15T11:00:00Z',
          taskActivities: [],
          runningTaskCount: 0,
          usage: {},
        },
      ],
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    const stop = await screen.findByRole('button', { name: 'Stop' });
    await user.click(stop);

    const dialog = screen.getByRole('dialog', { name: 'Stop Search revamp?' });
    expect(dialog).toHaveTextContent('Implement');
    const confirm = await within(dialog).findByRole('button', { name: 'Stop feature' });
    expect(dialog).toHaveTextContent('Interrupts 1 live session');
    const cancel = within(dialog).getByRole('button', { name: 'Keep running' });
    expect(cancel).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(stop).toHaveFocus();

    await user.click(stop);
    expect(await screen.findByRole('dialog', { name: 'Stop Search revamp?' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(stop).toHaveFocus();
  });

  it('confirms exactly once and waits for authoritative terminal state', async () => {
    const mock = installAgenticoMock({ feature: activeSnapshot() });
    // The page read, the sheet's opening read and its pre-dispatch recheck.
    mock.api.getFeature
      .mockResolvedValueOnce(activeSnapshot())
      .mockResolvedValueOnce(activeSnapshot())
      .mockResolvedValueOnce(activeSnapshot())
      .mockResolvedValue(featureSnapshot({ status: 'Interrupted', actions: [] }));
    let resolveStop!: () => void;
    mock.api.dispatchFeatureAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStop = () =>
            resolve({
              featureId: FEATURE_ID,
              action: 'pause-stop',
              result: 'stopped',
            });
        }),
    );
    renderCockpit(mock);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    const confirm = await screen.findByRole('button', { name: 'Stop feature' });
    await user.click(confirm);
    await user.click(confirm);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      action: 'pause-stop',
    });
    expect(confirm).toBeDisabled();
    resolveStop();
    const statusBadge = screen.getByRole('status', { name: 'Current feature status' });
    expect(await within(statusBadge).findByText('Interrupted')).toBeInTheDocument();
  });

  it('dispatches each status-row command once, and none while it is unavailable or sealed', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        currentPhase: 'Implement',
        setup: { status: 'done', attempt: 1, tasks: [] },
        actions: [
          { id: 'pause-stop', enabled: true, disabledReasons: [] },
          {
            id: 'delete',
            enabled: false,
            disabledReasons: [
              { code: 'running', message: 'delete is disabled while work is running' },
            ],
          },
        ],
      }),
    });
    mock.api.dispatchFeatureAction.mockResolvedValue({
      featureId: FEATURE_ID,
      action: 'pause-stop',
      result: 'stopped',
    });
    const view = render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        selectedRunNumber={null}
        onSelectRun={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    const row = await screen.findByRole('group', { name: 'Feature actions' });

    // The unavailable verb keeps its reason and never dispatches.
    await user.click(within(row).getByLabelText('More actions'));
    const remove = within(row).getByRole('menuitem', { name: 'Delete feature' });
    expect(remove).toBeDisabled();
    await user.click(remove);
    expect(within(row).getByText('delete is disabled while work is running')).toBeVisible();
    expect(mock.api.deleteFeatureCascade).not.toHaveBeenCalled();

    // The consequential verb keeps its confirmation and dispatches once.
    await user.click(within(row).getByRole('button', { name: 'Stop' }));
    const confirm = await screen.findByRole('button', { name: 'Stop feature' });
    await user.click(confirm);
    await user.click(confirm);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // A sealed run is read-only: no status row, so nothing to dispatch.
    mock.api.getRun.mockResolvedValue({
      runNumber: 7,
      startedAt: '2026-08-03T10:00:00.000Z',
      sealedAt: '2026-08-03T11:00:00.000Z',
      sealReason: 'Completed',
      currentPhase: 'Implement',
      artifactCount: 0,
    });
    view.rerender(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        selectedRunNumber={7}
        onSelectRun={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Feature actions' })).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('refreshes a rejected Stop and presents the structured safe error', async () => {
    const mock = installAgenticoMock({ feature: activeSnapshot() });
    mock.api.getFeature
      .mockResolvedValueOnce(activeSnapshot())
      .mockResolvedValueOnce(activeSnapshot())
      .mockResolvedValueOnce(activeSnapshot())
      .mockResolvedValue(featureSnapshot({ name: 'Refreshed after rejection', actions: [] }));
    mock.api.dispatchFeatureAction.mockRejectedValue(
      Object.assign(new Error('conflict: The Stop action is stale. Refresh and try again.'), {
        canonical: {
          code: 'conflict',
          class: 'blocking',
          title: 'Conflict',
          summary: 'The request conflicts with the current state of the feature.',
        },
      }),
    );
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    await user.click(await screen.findByRole('button', { name: 'Stop feature' }));

    // The refusal is explained inside the open confirmation, which keeps its
    // original target while the page behind refreshes.
    const dialog = screen.getByRole('dialog', { name: 'Stop Search revamp?' });
    const alert = await within(dialog).findByRole('alert');
    expect(within(alert).getByText('Stop was not accepted')).toBeVisible();
    expect(within(alert).getByText('Conflict')).toBeVisible();
    expect(
      within(alert).getByText('The request conflicts with the current state of the feature.'),
    ).toBeVisible();
    expect(within(alert).getByText('conflict')).toBeVisible();
    expect(
      await screen.findByRole('region', {
        name: 'Feature Refreshed after rejection',
        hidden: true,
      }),
    ).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('FeatureCockpit delete', () => {
  it('allows ordinary feature deletion when no relationship projection applies', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Done',
        actions: [{ id: 'delete', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.deleteFeatureCascade.mockResolvedValue({
      featureId: FEATURE_ID,
      operationId: 'delete-ordinary',
      status: 'completed',
      diagnostics: [],
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete feature' }));
    const dialog = await screen.findByRole('dialog', { name: /Delete Search revamp/ });
    // A child-free feature is summarised from fresh reads, never "no impact".
    expect(await within(dialog).findByText(/^Deletes Search revamp:/)).toBeVisible();
    expect(within(dialog).getByRole('region', { name: 'Feature record (1)' })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Keep feature' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: 'Delete feature' }));

    await waitFor(() =>
      expect(mock.api.deleteFeatureCascade).toHaveBeenCalledWith({ featureId: FEATURE_ID }),
    );
  });

  it('fails closed when a relationship delete projection is missing', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Done',
        parentId: 'parent-feature',
        actions: [{ id: 'delete', enabled: true, disabledReasons: [] }],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete feature' }));
    const dialog = await screen.findByRole('dialog', { name: /Delete Search revamp/ });
    // The missing projection renders a warning-class surface from the
    // desktop-local catalog code, and the specific reason beside Refresh.
    expect(await within(dialog).findByText('E_IMPACT_PROJECTION_STALE')).toBeVisible();
    expect(within(dialog).getByText('Impact projection is missing or stale')).toBeVisible();
    expect(dialog.querySelector('.operation-sheet__notice')).toHaveTextContent(/This is a pass/);
    expect(within(dialog).getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: 'Delete feature' })).toBeDisabled();
  });

  it('deletes the feature after confirmation and closes the tab', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Done',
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
      }),
    });
    mock.api.deleteFeatureCascade.mockResolvedValue({
      featureId: FEATURE_ID,
      operationId: 'delete-1',
      status: 'completed',
      diagnostics: [],
    });
    const { onClose } = renderCockpit(mock);
    const user = userEvent.setup();

    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete feature' }));
    const dialog = await screen.findByRole('dialog', { name: /Delete Search revamp/ });
    await user.click(within(dialog).getByRole('button', { name: 'Delete feature' }));

    await waitFor(() =>
      expect(mock.api.deleteFeatureCascade).toHaveBeenCalledWith({ featureId: FEATURE_ID }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('keeps the feature when delete is disabled while work is running', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        actions: [
          {
            id: 'delete',
            enabled: false,
            disabledReasons: [
              { code: 'running', message: 'delete is disabled while work is running' },
            ],
          },
        ],
      }),
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('More actions'));
    expect(screen.getByRole('menuitem', { name: 'Delete feature' })).toBeDisabled();
  });
});

describe('FeatureCockpit review-feedback aftercare', () => {
  it('offers Address review feedback on the aftercare runway when the catalog enables it', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        actions: [{ id: 'review-feedback', enabled: true, disabledReasons: [] }],
      }),
    });
    renderCockpit(mock);
    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    expect(
      within(aftercare).getByRole('button', { name: /Address review feedback/ }),
    ).toBeVisible();
    // An enabled action lives on the runway, not duplicated in the aftercare overflow.
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('More actions'));
    expect(screen.queryByRole('menuitem', { name: 'Address review feedback' })).toBeNull();
  });

  it('keeps a blocked review-feedback action on the runway with its reason and out of the overflow', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Published',
        actions: [
          {
            id: 'review-feedback',
            enabled: false,
            disabledReasons: [
              { code: 'no_pull_request', message: 'review feedback requires a pull request' },
            ],
          },
        ],
      }),
    });
    renderCockpit(mock);
    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    const card = within(aftercare).getByRole('button', { name: /Address review feedback/ });
    expect(card).toBeDisabled();
    expect(card).toHaveTextContent('review feedback requires a pull request');
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('More actions'));
    expect(screen.queryByRole('menuitem', { name: 'Address review feedback' })).toBeNull();
  });

  it('opens the review-feedback workspace from the regular cockpit overflow (second render site)', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        actions: [{ id: 'review-feedback', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
    mock.api.fetchReviewFeedback.mockResolvedValue({
      revision: 4,
      snapshotId: 'snap-1',
      repos: [
        {
          repo: 'repo-a',
          prUrl: 'https://github.com/org/repo-a/pull/1',
          comments: [
            {
              stableRef: 'repo-a:review:1',
              selected: true,
              repo: 'repo-a',
              id: 1,
              type: 'review',
              body: 'fix',
            },
          ],
        },
      ],
    });
    renderCockpit(mock);
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('More actions'));
    await user.click(screen.getByRole('menuitem', { name: 'Address review feedback' }));
    expect(await screen.findByRole('dialog', { name: 'Address review feedback' })).toBeVisible();
    expect(screen.getAllByText('repo-a').length).toBeGreaterThan(0);
  });

  it('loads a preserved diff from the detail route when only the flag arrived', async () => {
    const user = userEvent.setup();
    const closed = {
      id: 'child0000ef567890',
      name: 'Earlier pass',
      kind: 'refactor',
      displayToken: 'refactor:child0000ef567890',
      displayState: 'Closed — Completed',
      pipeline: 'medium',
      status: 'Done',
      relationshipState: 'closed',
      outcome: 'completed' as const,
      startedAt: '2026-07-28T10:00:00Z',
      closedAt: '2026-07-29T10:00:00Z',
      cost: { totalUsd: 1, byPhase: {} },
      integrationState: 'merged',
      warnings: [],
      hasDiffSummary: true,
    };
    const withoutBody = featureSnapshot({
      status: 'Published',
      actions: [],
      childHistory: [closed],
    });
    const mock = installAgenticoMock({ feature: withoutBody });
    renderCockpit(mock);

    await user.click(await screen.findByText('Pass history'));
    await user.click(screen.getByText('Preserved diff (read-only)'));
    mock.api.getFeature.mockResolvedValue({
      ...withoutBody,
      childHistory: [{ ...closed, diffSummary: 'Repository: repo-a\n3 files changed' }],
    });
    await user.click(screen.getByRole('button', { name: 'Load diff' }));
    expect(await screen.findByText(/3 files changed/)).toBeVisible();
  });

  it('arms auto-start with the returned child id after launching review feedback', async () => {
    const childId = 'child1234ef567890';
    const baseParent = featureSnapshot({
      id: FEATURE_ID,
      status: 'Published',
      repos: ['repo-a'],
      actions: [{ id: 'review-feedback', enabled: true, disabledReasons: [] }],
    });
    const parentWithChild: FeatureSnapshot = {
      ...baseParent,
      actions: [],
      activeChild: {
        id: childId,
        name: 'Address feedback',
        kind: 'review-feedback',
        displayToken: `review-feedback:${childId}`,
        displayState: 'Active — Created',
        pipeline: 'medium',
        status: 'Created',
        relationshipState: 'active',
        startedAt: '2026-07-30T10:00:00Z',
        cost: { totalUsd: 0, byPhase: {} },
        integrationState: 'pending',
        warnings: [],
      },
    };
    const child = featureSnapshot({
      id: childId,
      parentId: FEATURE_ID,
      name: 'Address feedback',
      status: 'Created',
      setupComplete: true,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
    });
    let currentParent = baseParent;
    const mock = installAgenticoMock({ feature: baseParent });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === childId ? child : currentParent),
    );
    mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
    mock.api.fetchReviewFeedback.mockResolvedValue({
      revision: 5,
      snapshotId: 'snap-1',
      repos: [
        {
          repo: 'repo-a',
          prUrl: 'https://github.com/org/repo-a/pull/1',
          comments: [
            {
              stableRef: 'repo-a:review:1',
              selected: true,
              repo: 'repo-a',
              id: 1,
              type: 'review',
              body: 'fix the query',
            },
          ],
        },
      ],
    });
    mock.api.launchReviewFeedbackChild.mockImplementation(async () => {
      currentParent = parentWithChild;
      return {
        featureId: childId,
        parentId: FEATURE_ID,
        result: 'created',
        changed: 2,
        omitted: 1,
      };
    });
    renderCockpit(mock);
    const user = userEvent.setup();

    const aftercare = await screen.findByRole('region', { name: 'Feature aftercare' });
    await user.click(within(aftercare).getByRole('button', { name: /Address review feedback/ }));
    expect(await screen.findByRole('dialog', { name: 'Address review feedback' })).toBeVisible();
    await user.click(await screen.findByRole('button', { name: /Address comments \(1\)/ }));
    await waitFor(() => expect(mock.api.launchReviewFeedbackChild).toHaveBeenCalledOnce());
    // Constant-size launch: revision + gate only, never comment payloads.
    expect(mock.api.launchReviewFeedbackChild).toHaveBeenCalledWith({
      parentId: FEATURE_ID,
      expectedRevision: 5,
      gate: true,
    });
    // The returned child arms auto-start: start fires on the child without a manual click.
    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: childId,
        action: 'start',
      }),
    );
    // The cockpit routes the active child to the pass workspace.
    expect(await screen.findByRole('region', { name: 'Review feedback pass' })).toBeVisible();
    // The launch receipt counts surface in the child-pass banner.
    expect(await screen.findByText(/· 2 changed, 1 omitted since review$/)).toBeVisible();
  });
});

describe('FeatureCockpit run switcher popup', () => {
  function runSummary(runNumber: number) {
    return { runNumber, artifactCount: 0, sealedAt: `2026-07-${10 + runNumber}T10:00:00Z` };
  }

  function renderWithSwitcher() {
    render(
      <FeatureCockpit
        featureId={FEATURE_ID}
        titleHint="Search revamp"
        onClose={vi.fn()}
        onLoadedName={vi.fn()}
        attentionItems={[]}
        refreshAttention={() => Promise.resolve(current([]))}
        attentionDrafts={emptyAttentionDrafts()}
        setAttentionDrafts={vi.fn()}
        onSelectRun={vi.fn()}
      />,
    );
  }

  async function openSwitcher() {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Switch run/ }));
    return { user, menu: await screen.findByRole('menu', { name: 'Switch run' }) };
  }

  const choiceNames = (menu: HTMLElement) =>
    within(menu)
      .getAllByRole('menuitemradio')
      .map((item) => item.getAttribute('aria-label'));

  it('pins Current and reveals older sealed runs on Load older until the end', async () => {
    const mock = installAgenticoMock({ feature: featureSnapshot({ activeRun: 10 }) });
    mock.api.listRuns.mockImplementation(({ page }: { page: number }) =>
      Promise.resolve(
        page === 1
          ? {
              runs: [10, 9, 8, 7, 6, 5, 4, 3].map(runSummary),
              page: 1,
              pageSize: 8,
              total: 10,
              totalPages: 2,
            }
          : {
              runs: [2, 1].map(runSummary),
              page: 2,
              pageSize: 8,
              total: 10,
              totalPages: 2,
            },
      ),
    );
    renderWithSwitcher();

    const { user, menu } = await openSwitcher();
    // Current plus eight predecessors: the first step needed both server pages.
    await waitFor(() => expect(choiceNames(menu)).toHaveLength(9));
    expect(within(menu).getByRole('menuitem', { name: 'Load older' })).toBeVisible();
    expect(choiceNames(menu)[0]).toMatch(/^Current · Run \d+ · Plan/);
    expect(choiceNames(menu)[1]).toMatch(/^Run 9 · sealed · /);
    expect(choiceNames(menu)[8]).toMatch(/^Run 2 · sealed/);

    await user.click(within(menu).getByRole('menuitem', { name: 'Load older' }));
    await waitFor(() =>
      expect(within(menu).queryByRole('menuitem', { name: 'Load older' })).not.toBeInTheDocument(),
    );
    expect(choiceNames(menu)).toHaveLength(10);
    expect(choiceNames(menu)[9]).toMatch(/^Run 1 · sealed/);
    expect(within(menu).getByText('Oldest run reached.')).toBeVisible();
    expect(mock.api.listRuns).toHaveBeenCalledTimes(2);
  });

  it('keeps loaded choices and retries the failed page inside the menu', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'history unavailable'))
      .mockImplementation(({ page }: { page: number }) =>
        Promise.resolve(
          page === 1
            ? { runs: [runSummary(9)], page: 1, pageSize: 8, total: 1, totalPages: 1 }
            : { runs: [], page: 2, pageSize: 8, total: 1, totalPages: 1 },
        ),
      );
    renderWithSwitcher();

    const { user, menu } = await openSwitcher();
    const surface = await within(menu).findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeVisible();
    // The current run stays reachable while the history read is unusable.
    expect(within(menu).getByRole('menuitemradio', { name: /^Current/ })).toBeVisible();
    await user.click(within(surface).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(choiceNames(menu)).toHaveLength(2));
    expect(within(menu).queryByRole('alert')).not.toBeInTheDocument();
  });
});

/**
 * The funnel's other half: whatever invoked a feature command — the ⌘K
 * palette or the native Feature menu — it lands on the cockpit's own flow.
 * These drive the registered executor directly, which is exactly what the
 * palette entry and the routed menu click do.
 */
describe('FeatureCockpit feature-command funnel', () => {
  /** Mounts the cockpit — and with it the funnel registration — and settles. */
  async function mounted(mock: ReturnType<typeof installAgenticoMock>) {
    renderCockpit(mock);
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    return mock;
  }

  function withFeature(snapshot: FeatureSnapshot) {
    return installAgenticoMock({ feature: snapshot });
  }

  it('runs one Start when the page button and the funnel fire together', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Created',
        actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
      }),
    });
    let accept: () => void = () => {};
    mock.api.dispatchFeatureAction.mockReturnValue(
      new Promise((resolve) => {
        accept = () => resolve({ featureId: FEATURE_ID, action: 'start' } as never);
      }),
    );
    await mounted(mock);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Start' }));
    await act(async () => {
      // Held by the busy gate once rendered, and by the in-flight check before.
      expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID })).not.toBe('executed');
    });
    // The page label stays steady and shows progress while the read settles.
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
    await act(async () => accept());
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledOnce();
  });

  it('refuses a palette or menu Stop that was shown before an auto-resume was scheduled', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'Failed',
          autoResume: {
            provider: 'claude',
            resetAt: '2026-12-14T10:00:00Z',
            resumeAt: '2026-12-14T10:01:00Z',
            scheduledAt: '2026-12-14T09:00:00Z',
          },
          actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
        }),
      ),
    );
    // Under load the cockpit may still be registering its commands; a
    // not-enabled call has no effect, so retry until it is registered.
    let outcome: ReturnType<typeof runFeatureCommand> | undefined;
    await waitFor(() => {
      outcome = runFeatureCommand('feature.pause-stop', {
        featureId: FEATURE_ID,
        effect: 'pause-stop:stop',
      });
      expect(outcome).not.toBe('not-enabled');
    });
    expect(outcome).toBe('changed');
    expect(mock.api.listSessions).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    // The refusal is explained beside the same owner's status, not dropped.
    expect(
      screen.getByText(
        'Cancel auto-resume didn’t run. The feature changed after it was offered. Check its current state, then choose again.',
      ),
    ).toBeInTheDocument();
    await act(async () => {
      expect(
        runFeatureCommand('feature.pause-stop', {
          featureId: FEATURE_ID,
          effect: 'pause-stop:cancel-auto-resume',
        }),
      ).toBe('executed');
    });
    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'pause-stop',
      }),
    );
  });

  it('explains beside the status that a menu Resume did not run and why', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'Running',
          actions: [
            {
              id: 'resume',
              enabled: false,
              disabledReasons: [{ code: 'not_paused', message: 'the feature is not paused' }],
            },
          ],
        }),
      ),
    );
    await act(async () => {
      expect(runFeatureCommand('feature.resume', { featureId: FEATURE_ID })).toBe('not-enabled');
    });
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    const notice = screen.getByText(/^Resume didn’t run\./);
    expect(notice).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/^Resume didn’t run\./)).not.toBeInTheDocument();
  });

  it('keeps a manual Retry secondary while an auto-resume is scheduled, saying it replaces it', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'Failed',
          autoResume: {
            provider: 'claude',
            resetAt: '2026-12-14T10:00:00Z',
            resumeAt: '2026-12-14T10:01:00Z',
            scheduledAt: '2026-12-14T09:00:00Z',
          },
          actions: [
            { id: 'pause-stop', enabled: true, disabledReasons: [] },
            { id: 'retry', enabled: true, disabledReasons: [] },
          ],
        }),
      ),
    );
    const user = userEvent.setup();
    const actions = screen.getByRole('group', { name: 'Feature actions' });
    expect(within(actions).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('More actions'));
    expect(
      screen.getByText('Retries now instead of waiting for the scheduled resume.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Retry' }));
    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'retry',
      }),
    );
  });

  it('holds live verbs while the stream is stale, says why, and links to every reason', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'Created',
          actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
        }),
      ),
    );
    const user = userEvent.setup();
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Why unavailable?' })).not.toBeInTheDocument();

    act(() => mock.emitAppEvent({ type: 'status', stream: 'stale' }));
    expect(await screen.findByText(FEATURE_COMMAND_GATE_REASONS.stale)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    await act(async () => {
      expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID })).toBe('not-enabled');
    });

    const open = vi.fn();
    const release = registerFeaturePaletteOpener(open);
    try {
      await user.click(screen.getByRole('button', { name: 'Why unavailable?' }));
      expect(open).toHaveBeenCalledWith('feature');
    } finally {
      release();
    }

    act(() => mock.emitAppEvent({ type: 'status', stream: 'live' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled());
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('presents the cockpit confirmation for Stop rather than dispatching straight away', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Implementing',
        actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.listSessions.mockResolvedValue([]);
    await mounted(mock);

    await act(async () => {
      expect(runFeatureCommand('feature.pause-stop', { featureId: FEATURE_ID })).toBe('executed');
    });

    expect(await screen.findByRole('dialog', { name: /stop/i })).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('presents the cockpit confirmation for Delete rather than deleting straight away', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'CodeReady',
          actions: [{ id: 'delete', enabled: true, disabledReasons: [] }],
        }),
      ),
    );

    await act(async () => {
      runFeatureCommand('feature.delete', { featureId: FEATURE_ID });
    });

    expect(await screen.findByRole('dialog', { name: /delete/i })).toBeInTheDocument();
    expect(mock.api.deleteFeatureCascade).not.toHaveBeenCalled();
  });

  it('opens the Publish review from the command palette through the shared gate', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'CodeReady',
        actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
      }),
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-complete',
      canMarkDone: true,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
    });
    await mounted(mock);
    // The palette shares the summary's gate: available once the preflight is read.
    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    await waitFor(() =>
      expect(within(delivery).getByRole('button', { name: 'Publish' })).toBeEnabled(),
    );

    await act(async () => {
      expect(runFeatureCommand('feature.publish', { featureId: FEATURE_ID })).toBe('executed');
    });

    expect(
      await screen.findByRole('dialog', { name: 'Publish reviewed changes' }),
    ).toBeInTheDocument();
  });

  it('keeps a timed-out publish locked after close and reopen when refreshes fail', async () => {
    const snapshot = featureSnapshot({
      status: 'CodeReady',
      actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
    });
    const preflight = {
      featureId: FEATURE_ID,
      sourceRevision: 'rev-complete',
      canMarkDone: true,
      repos: [
        {
          repo: 'repo-a',
          publishable: true,
          touched: true,
          status: 'unpublished_changes',
          prUrl: 'https://github.example/org/repo-a/pull/3',
          pendingCommits: 1,
          pushMode: 'fast_forward',
          pendingDirty: false,
        },
      ],
    };
    const mock = installAgenticoMock({ feature: snapshot });
    mock.api.preflightCompletion.mockResolvedValue(preflight);
    mock.api.getFeature.mockResolvedValue(snapshot);
    // The send times out, and every read after it fails: nothing can confirm.
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      mock.api.preflightCompletion.mockRejectedValue(new Error('refresh unavailable'));
      mock.api.getFeature.mockRejectedValue(new Error('refresh unavailable'));
      return Promise.reject(
        ipcError('E_REQUEST_TIMEOUT', 'publish did not answer before the bound', {
          class: 'warning',
        }),
      );
    });
    await mounted(mock);
    const user = userEvent.setup();
    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    await waitFor(() =>
      expect(within(delivery).getByRole('button', { name: /^Publish/ })).toBeEnabled(),
    );

    await act(async () => {
      runFeatureCommand('feature.publish', { featureId: FEATURE_ID });
    });
    const dialog = await screen.findByRole('dialog', { name: 'Publish reviewed changes' });
    const consent = within(dialog).queryByRole('checkbox', { name: 'Commit uncommitted files' });
    if (consent !== null) await user.click(consent);
    const send = await within(dialog).findByRole('button', { name: /^Publish( updates)?$/ });
    await waitFor(() => expect(send).toBeEnabled());
    await user.click(send);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledOnce());

    await user.click(await within(dialog).findByRole('button', { name: /^(Cancel|Close)$/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Publish reviewed changes' }),
      ).not.toBeInTheDocument(),
    );

    // The lock outlives the dialog: every entry point refuses, saying why.
    const locked =
      'Publish may still be running. Quit and reopen Agentico before publishing again.';
    expect((await screen.findAllByText(locked)).length).toBeGreaterThan(0);
    await act(async () => {
      expect(runFeatureCommand('feature.publish', { featureId: FEATURE_ID })).not.toBe('executed');
    });
    expect(screen.queryByRole('dialog', { name: 'Publish reviewed changes' })).toBeNull();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledOnce();
  });

  it('opens the configuration editor for Configuration, with no server action behind it', async () => {
    await mounted(withFeature(featureSnapshot({ actions: [] })));

    await act(async () => {
      expect(runFeatureCommand('feature.configuration', { featureId: FEATURE_ID })).toBe(
        'executed',
      );
    });

    expect(
      await screen.findByRole('dialog', { name: 'Feature configuration' }),
    ).toBeInTheDocument();
  });

  it('protects unsaved configuration edits on Close and offers them again after leaving', async () => {
    const withConfig = () => {
      const mock = withFeature(featureSnapshot({ actions: [] }));
      mock.api.readFeatureConfigTarget.mockResolvedValue(
        mockFeatureConfigTarget(featureConfigSnapshot({ featureId: FEATURE_ID }), undefined, {
          featureId: FEATURE_ID,
        }),
      );
      return mock;
    };
    await mounted(withConfig());
    const user = userEvent.setup();
    await act(async () => {
      runFeatureCommand('feature.configuration', { featureId: FEATURE_ID });
    });
    const config = await screen.findByRole('dialog', { name: 'Feature configuration' });
    const inquireness = await within(config).findByRole('radiogroup', { name: 'Inquireness' });
    await user.click(within(inquireness).getByRole('radio', { name: /^High/ }));
    await user.click(within(config).getByRole('button', { name: 'Close' }));
    const ask = screen.getByRole('dialog', { name: 'Discard unsaved configuration changes?' });
    await user.click(within(ask).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('dialog', { name: 'Feature configuration' })).toBeInTheDocument();

    // A forced departure keeps the draft; the cockpit offers it on return.
    cleanup();
    await mounted(withConfig());
    const notice = await screen.findByRole('group', { name: 'Unsaved configuration changes' });
    await user.click(within(notice).getByRole('button', { name: 'Resume editing' }));
    const reopened = await screen.findByRole('dialog', { name: 'Feature configuration' });
    expect(await within(reopened).findByText(/were restored/)).toBeVisible();
    await user.click(within(reopened).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('dialog', { name: 'Feature configuration' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Unsaved configuration changes' })).toBeNull();
  });

  it('dispatches Start immediately, exactly as the cockpit button does', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'Created',
          setup: { status: 'done', attempt: 1, tasks: [] },
          actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
        }),
      ),
    );

    await act(async () => {
      runFeatureCommand('feature.start', { featureId: FEATURE_ID });
    });

    await waitFor(() =>
      expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
        featureId: FEATURE_ID,
        action: 'start',
      }),
    );
  });

  it('launches the rebase pass for Rebase, with no modal in between', async () => {
    const mock = await mounted(
      withFeature(
        featureSnapshot({
          status: 'Published',
          actions: [{ id: 'rebase', enabled: true, disabledReasons: [] }],
        }),
      ),
    );
    mock.api.launchRebaseChild.mockResolvedValue({ childId: 'child1234abcd5678' });

    await act(async () => {
      runFeatureCommand('feature.rebase', { featureId: FEATURE_ID });
    });

    await waitFor(() =>
      expect(mock.api.launchRebaseChild).toHaveBeenCalledWith({ featureId: FEATURE_ID }),
    );
  });

  it('flips the inspector from the View menu route', async () => {
    await mounted(withFeature(featureSnapshot()));

    await act(async () => {
      expect(toggleActiveInspector()).toBe(true);
    });
    expect(await screen.findByRole('button', { name: 'Toggle inspector' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('stops being a funnel target once it unmounts', async () => {
    await mounted(withFeature(featureSnapshot()));
    cleanup();
    expect(runFeatureCommand('feature.configuration', { featureId: FEATURE_ID })).toBe('no-target');
  });
});

describe('FeatureCockpit routes to newly relevant work', () => {
  const running = (overrides: Partial<FeatureSnapshot> = {}) =>
    featureSnapshot({
      status: 'Implementing',
      currentPhase: 'Implement',
      activeRun: 4,
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
      ...overrides,
    });
  const finished = featureSnapshot({
    status: 'CodeReady',
    currentPhase: 'Final Review',
    activeRun: 4,
    setup: { status: 'done', attempt: 1, tasks: [] },
    actions: [{ id: 'cleanup', enabled: true, disabledReasons: [] }],
  });

  function finishingMock(first: FeatureSnapshot) {
    const mock = installAgenticoMock({ feature: first });
    mock.api.getFeature.mockResolvedValueOnce(first).mockResolvedValue(finished);
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-finish',
      canMarkDone: true,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
    });
    mock.api.getRun.mockResolvedValue({ runNumber: 4, artifactCount: 1 });
    return mock;
  }

  it('keeps the finished run’s passage with a route to delivery that focuses its heading', async () => {
    const mock = finishingMock(running());
    renderCockpit(mock);
    const user = userEvent.setup();
    const liveTab = await screen.findByRole('tab', { name: 'Live' });
    await user.click(liveTab);

    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });

    const route = await screen.findByRole('button', { name: 'Open delivery summary' });
    expect(
      screen.getByText('Run 4 finished. Its final activity stays here to read.'),
    ).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: 'Feature aftercare' })).not.toBeInTheDocument();

    // Later refreshes of the same finished run never swap the view either.
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    await waitFor(() => expect(mock.api.getFeature.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveAttribute('aria-selected', 'true');

    await user.click(route);
    expect(await screen.findByRole('region', { name: 'Feature aftercare' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: /./ })).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Open delivery summary' })).not.toBeInTheDocument();
  });

  it('still leads a first visit to a finished run with delivery', async () => {
    const mock = finishingMock(finished);
    renderCockpit(mock);
    expect(await screen.findByRole('region', { name: 'Feature aftercare' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Open delivery summary' })).not.toBeInTheDocument();
  });

  it('stays in Files after a successful Resume and offers Live once the run works again', async () => {
    const interrupted = running({
      status: 'Interrupted',
      actions: [{ id: 'resume', enabled: true, disabledReasons: [] }],
    });
    const mock = installAgenticoMock({ feature: interrupted });
    mock.api.getFeature.mockResolvedValueOnce(interrupted).mockResolvedValue(running());
    const dispatch = vi.fn(() => Promise.resolve({ result: 'resumed' }));
    (mock.api as unknown as { dispatchFeatureAction: typeof dispatch }).dispatchFeatureAction =
      dispatch;
    renderCockpit(mock);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Files' }));

    await user.click(screen.getByRole('button', { name: 'Resume' }));

    const openLive = await screen.findByRole('button', { name: 'Open Live' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');

    await user.click(openLive);
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'Open Live' })).not.toBeInTheDocument();
  });

  it('shows verified work with a request-check warning and a local Retry', async () => {
    const read = vi
      .fn<() => Promise<{ items: AttentionItem[] }>>()
      .mockRejectedValueOnce(ipcError('unavailable', 'server unreachable'))
      .mockResolvedValue({ items: [] });
    const store = new AttentionReadStore(read);
    store.setServer('local');
    await store.refresh();
    installAgenticoMock({ feature: running() });
    render(
      <AttentionReadContext.Provider value={store}>
        <FeatureCockpit
          featureId={FEATURE_ID}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={[]}
          refreshAttention={() => store.refresh()}
          attentionDrafts={emptyAttentionDrafts()}
          setAttentionDrafts={vi.fn()}
        />
      </AttentionReadContext.Provider>,
    );
    const user = userEvent.setup();

    expect(
      await screen.findByText(/Couldn’t check whether this feature is waiting for you/),
    ).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveAttribute('aria-selected', 'true');

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(
        screen.queryByText(/Couldn’t check whether this feature is waiting for you/),
      ).not.toBeInTheDocument(),
    );
    expect(read).toHaveBeenCalledTimes(2);
  });
});
