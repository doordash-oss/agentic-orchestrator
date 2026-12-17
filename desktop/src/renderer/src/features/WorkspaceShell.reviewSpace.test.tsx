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
 * Review space: a document review tucks the feature list when docking it at
 * its preferred width would leave under 960 px of work; everything the
 * reviewer changes about the list meanwhile is temporary.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSettings,
  type FeatureSummaryView,
  type MainWindowUiState,
} from '../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { WorkspaceShell } from './WorkspaceShell';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

const originalWidth = window.innerWidth;

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: originalWidth,
  });
});

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

const REVIEW_A = 'aaaa1234ef567890';
const REVIEW_B = 'bbbb1234ef567890';

function summaryOf(feature: ReturnType<typeof featureSnapshot>): FeatureSummaryView {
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

function reviewFixture(shell: Record<string, unknown> = {}, active: string | null = REVIEW_A) {
  const features = [
    featureSnapshot({
      id: REVIEW_A,
      name: 'Review alpha',
      status: 'ResearchNeedsReview',
      currentPhase: 'Research',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    }),
    featureSnapshot({
      id: REVIEW_B,
      name: 'Review bravo',
      status: 'ResearchNeedsReview',
      currentPhase: 'Research',
      setup: { status: 'done', attempt: 1, tasks: [] },
      actions: [],
    }),
  ];
  const mock = installAgenticoMock({
    settings: {
      ...defaultSettings(),
      shell: {
        featureByServer: active === null ? {} : { 'default-runtime': active },
        sidebarCollapsed: false,
        ...shell,
      },
    },
    features: features.map(summaryOf),
  });
  mock.api.getFeature.mockImplementation((featureId: string) =>
    Promise.resolve(features.find((feature) => feature.id === featureId) ?? features[0]!),
  );
  vi.mocked(mock.api.openReview).mockImplementation((request) =>
    Promise.resolve({
      featureId: request.featureId,
      reviewId: 'phase-research',
      reviewMode: 'phase_plan',
      targetPhase: 'Research',
      runNumber: 1,
      artifactId: 'research.md',
      text: '# Research',
      draftRevision: 'r1',
      sourceRevision: 's1',
      canIterate: false,
    }),
  );
  vi.mocked(mock.api.validateReview).mockResolvedValue({
    applicable: true,
    valid: true,
    revision: 'r1',
    findings: [],
  });
  return mock;
}

/** The list's visible state, as its one toggle names and reports it. */
function expectListHidden(hidden: boolean): void {
  const toggle = screen.getByRole('button', { name: hidden ? 'Show sidebar' : 'Hide sidebar' });
  expect(toggle).toHaveAttribute('aria-pressed', String(hidden));
}

function lastPush(mock: ReturnType<typeof installAgenticoMock>): MainWindowUiState {
  const calls = mock.api.publishUiState.mock.calls;
  return calls[calls.length - 1]![0] as MainWindowUiState;
}

/** Every shell preference written, flattened. */
function persisted(mock: ReturnType<typeof installAgenticoMock>): string {
  return JSON.stringify(mock.api.updateSettings.mock.calls);
}

async function openReview(name: string): Promise<void> {
  await screen.findByRole('region', { name: `Feature ${name}` });
  await screen.findByRole('tab', { name: 'Review doc', selected: true });
}

describe('WorkspaceShell review space', () => {
  it.each([
    [1219, true],
    [1220, false],
    [1221, false],
  ])('at %i px with a 260 px preference the list hidden is %s', async (width, hidden) => {
    const mock = reviewFixture();
    setViewport(width);
    render(<WorkspaceShell />);
    await openReview('Review alpha');
    await waitFor(() => expectListHidden(hidden));
    await waitFor(() => expect(lastPush(mock).sidebarCollapsed).toBe(hidden));
    expect(persisted(mock)).not.toContain('sidebarCollapsed');
  });

  it('tucks at 1080 px, reopens as the temporary drawer and restores the dock on leaving', async () => {
    const mock = reviewFixture();
    setViewport(1080);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await openReview('Review alpha');
    await waitFor(() => expectListHidden(true));

    const toggle = screen.getByRole('button', { name: 'Show sidebar' });
    await user.click(toggle);
    const drawer = screen.getByRole('dialog', { name: 'Feature list' });
    // The document stays where it was: the drawer overlays it.
    expect(screen.getByRole('region', { name: 'Feature Review alpha' })).toBeInTheDocument();

    // Escape returns to the invoker (the highlighted row's details close
    // first); the list stays tucked.
    await waitFor(() =>
      expect(within(drawer).getByRole('option', { name: /Review alpha/ })).toHaveFocus(),
    );
    await user.keyboard('{Escape}{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show sidebar' })).toHaveFocus());
    expect(drawer).not.toHaveAttribute('role', 'dialog');

    // The drawer stays open through a resize until a choice commits.
    await user.click(screen.getByRole('button', { name: 'Show sidebar' }));
    setViewport(1440);
    const reopened = screen.getByRole('dialog', { name: 'Feature list' });
    await user.click(within(reopened).getByRole('option', { name: 'Supervisor' }));
    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();
    await waitFor(() => expectListHidden(false));
    setViewport(1080);
    expectListHidden(false);
    expect(persisted(mock)).not.toContain('sidebarCollapsed');
  });

  it('never opens the list over another dialog', async () => {
    reviewFixture();
    setViewport(1080);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await openReview('Review alpha');
    await waitFor(() => expectListHidden(true));
    await user.click(screen.getByRole('button', { name: 'New feature' }));
    await screen.findByRole('dialog', { name: /feature/i });

    fireEvent.keyDown(window, { key: 's', metaKey: true, ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();
  });

  it('keeps a prior collapse and makes a wide reopen temporary', async () => {
    const mock = reviewFixture({ sidebarCollapsed: true });
    setViewport(1440);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await openReview('Review alpha');
    expectListHidden(true);

    await user.click(screen.getByRole('button', { name: 'Show sidebar' }));
    expectListHidden(false);
    expect(screen.queryByRole('dialog', { name: 'Feature list' })).toBeNull();

    await user.click(screen.getByRole('option', { name: 'Supervisor' }));
    await waitFor(() => expectListHidden(true));
    expect(persisted(mock)).not.toContain('sidebarCollapsed');
  });

  it('makes a wide resize temporary and restores the preferred width on leaving', async () => {
    const mock = reviewFixture();
    setViewport(1440);
    const user = userEvent.setup();
    const { container } = render(<WorkspaceShell />);
    await openReview('Review alpha');
    const workspace = container.querySelector<HTMLElement>('.workspace')!;
    expect(workspace.style.getPropertyValue('--sidebar-width')).toBe('260px');

    const separator = screen.getByRole('separator', { name: 'Resize sidebar' });
    act(() => separator.focus());
    fireEvent.keyDown(separator, { key: 'End' });
    await waitFor(() => expect(workspace.style.getPropertyValue('--sidebar-width')).toBe('520px'));
    // Normal bounds still apply.
    expect(screen.getByRole('separator', { name: 'Resize sidebar' })).toHaveAttribute(
      'aria-valuemax',
      '520',
    );

    await user.click(screen.getByRole('option', { name: 'Supervisor' }));
    await waitFor(() => expect(workspace.style.getPropertyValue('--sidebar-width')).toBe('260px'));
    expect(persisted(mock)).not.toContain('sidebarWidth');
  });

  it('drops a temporary choice when the owner changes', async () => {
    reviewFixture({}, null);
    setViewport(1440);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    await user.click(await screen.findByRole('option', { name: /Review bravo/ }));
    await openReview('Review bravo');
    await user.click(screen.getByRole('option', { name: /Review alpha/ }));
    await openReview('Review alpha');

    await user.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expectListHidden(true);

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await openReview('Review bravo');
    await waitFor(() => expectListHidden(false));
  });

  it('keeps the docked list and its focus through an arrow scan until entry', async () => {
    reviewFixture({}, null);
    setViewport(1080);
    const user = userEvent.setup();
    render(<WorkspaceShell />);
    const supervisor = await screen.findByRole('option', { name: 'Supervisor' });
    act(() => supervisor.focus());

    await user.keyboard('{ArrowDown}');
    const row = document.activeElement as HTMLElement;
    expect(row).toHaveAttribute('role', 'option');
    await screen.findByRole('tab', { name: 'Review doc', selected: true });
    expectListHidden(false);
    expect(row).toHaveFocus();

    await user.keyboard('{Enter}');
    await waitFor(() => expectListHidden(true));
  });
});
