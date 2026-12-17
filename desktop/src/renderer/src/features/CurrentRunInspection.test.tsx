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
import type { SessionSummary } from '../../../shared/ipc';
import { installAgenticoMock, ipcError } from '../test/agenticoMock';
import { CurrentRunInspection } from './CurrentRunInspection';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function validator(
  overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id' | 'label'>,
): SessionSummary {
  return {
    featureId: 'abcd1234ef567890',
    runNumber: 8,
    phase: 'Review',
    kind: 'validator',
    status: 'running',
    startedAt: '2026-07-22T00:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
    ...overrides,
  };
}

const REVIEW_GATE = {
  reviewingGate: false,
  reviewFixing: false,
  validatingPlan: false,
  validatorStatuses: {},
};

function renderCohort(onSessionSettled?: () => void) {
  const mock = installAgenticoMock();
  mock.api.getLivePreview.mockResolvedValue({
    featureId: 'abcd1234ef567890',
    activity: 'Running implementation',
    contextPercentage: 42,
    totalSeconds: 73,
    totalUsd: 0.12,
    transcript: [],
  });
  mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
  mock.api.listRunSessions.mockResolvedValue({
    runNumber: 8,
    sessions: [
      validator({ id: 'craft', label: 'Craft' }),
      validator({ id: 'sec', label: 'Security' }),
    ],
  });
  mock.api.getSessionTranscript.mockImplementation(({ sessionId }: { sessionId: string }) =>
    Promise.resolve({
      sessionId,
      cursor: { total: 1, start: 0, end: 1 },
      messages: [
        {
          index: 0,
          role: 'assistant',
          type: 'text',
          text: sessionId === 'sec' ? 'Security review underway.' : 'Craft looks solid.',
        },
      ],
    }),
  );
  render(
    <CurrentRunInspection
      featureId="abcd1234ef567890"
      runNumber={8}
      currentPhase="Implement"
      reviewGate={REVIEW_GATE}
      onSessionSettled={onSessionSettled}
    />,
  );
  return mock;
}

describe('CurrentRunInspection', () => {
  it('shows the run-record loading status while the archive loads', () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockReturnValue(new Promise(() => undefined));
    mock.api.listRunArtifacts.mockReturnValue(new Promise(() => undefined));
    mock.api.listRunLogs.mockReturnValue(new Promise(() => undefined));

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Publish"
        reviewGate={REVIEW_GATE}
        presentation="record"
        shouldStream={false}
      />,
    );

    expect(screen.getByRole('status', { name: 'Loading run record' })).toHaveTextContent(
      'Loading run record…',
    );
  });

  it('shows authoritative live activity and loads bounded artifacts and logs', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running implementation',
      contextPercentage: 42,
      totalSeconds: 73,
      totalUsd: 0.12,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({
      artifacts: [
        {
          id: 'phase-10-plan',
          runNumber: 2,
          phase: 'Plan',
          contentAvailable: true,
        },
        {
          id: 'design',
          runNumber: 2,
          phase: 'Design',
          contentAvailable: true,
        },
        {
          id: 'phase-plan',
          runNumber: 2,
          phase: 'Implement',
          contentAvailable: true,
        },
        {
          id: 'inquire',
          runNumber: 2,
          phase: 'Inquire',
          contentAvailable: true,
        },
        {
          id: 'phase-2-plan',
          runNumber: 2,
          phase: 'Plan',
          contentAvailable: true,
        },
        {
          id: 'research',
          runNumber: 2,
          phase: 'Research',
          contentAvailable: true,
        },
      ],
    });
    mock.api.listRunLogs.mockResolvedValue({
      logs: [
        {
          id: 'log-research',
          path: 'research/output.txt',
          size: 128 * 1024,
          modifiedAt: '2026-07-22T12:00:00Z',
        },
      ],
    });
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 2,
      sessions: [
        validator({ id: 'craft', label: 'Craft', iteration: 2, status: 'completed' }),
        validator({
          id: 'functionality',
          label: 'Functionality/Evidence',
          iteration: 2,
          status: 'running',
        }),
        validator({
          id: 'cleanliness',
          label: 'Cleanliness',
          iteration: 2,
          status: 'failed',
        }),
        validator({ id: 'design', label: 'Design', iteration: 2, status: 'running' }),
      ],
    });
    // The doubles echo the requested file and window, so the rendered content
    // proves which file was opened and which bounded window was read.
    mock.api.getRunArtifactContent.mockImplementation(
      ({ artifactId, limit }: { artifactId: string; limit: number }) =>
        Promise.resolve({
          id: artifactId,
          offset: 0,
          limit,
          size: 18,
          text: `# Artifact ${artifactId}\n\nFirst ${limit} bytes`,
          truncated: false,
        }),
    );
    mock.api.getRunLogContent.mockImplementation(
      ({ logId, offset, limit }: { logId: string; offset: number; limit: number }) =>
        Promise.resolve({
          id: logId,
          offset,
          limit,
          size: 16,
          text: `\u001b[31m${logId} bytes ${offset}+${limit}\u001b[0m`,
          truncated: false,
        }),
    );

    const { rerender } = render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={2}
        currentPhase="Implement"
        currentIteration={2}
        reviewGate={{
          reviewingGate: true,
          reviewFixing: true,
          validatingPlan: false,
          validatorStatuses: {
            Design: 'running',
            Cleanliness: 'CHANGES_REQUESTED',
            'Functionality/Evidence': 'running',
            Craft: 'APPROVED',
          },
        }}
      />,
    );

    expect(await screen.findByText('Running implementation')).toBeVisible();
    expect(await screen.findByRole('tablist', { name: 'Live agents' })).toBeVisible();
    expect(screen.queryByLabelText('Review gate')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Review axes')).not.toBeInTheDocument();

    // Files is a separate top-level cockpit segment now, rendered by a
    // second instance in 'files' mode.
    rerender(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={2}
        currentPhase="Implement"
        currentIteration={2}
        reviewGate={REVIEW_GATE}
        mode="files"
      />,
    );

    expect(
      screen
        .getAllByRole('button', { name: /^Open artifact / })
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      'Open artifact inquire',
      'Open artifact research',
      'Open artifact design',
      'Open artifact phase-plan',
      'Open artifact phase-2-plan',
      'Open artifact phase-10-plan',
    ]);
    // Opening an artifact floats it in a modal so it stays visible regardless of scroll.
    await user.click(screen.getByRole('button', { name: 'Open artifact phase-plan' }));
    const artifactDialog = await screen.findByRole('dialog', { name: 'Run artifact phase-plan' });
    const artifactViewer = within(artifactDialog).getByRole('region', {
      name: 'Artifact viewer: phase-plan',
    });
    // Markdown stays inert text in the named, paged viewer.
    expect(await within(artifactViewer).findByText(/# Artifact phase-plan/)).toBeVisible();
    expect(artifactViewer).toHaveTextContent(`First ${64 * 1024} bytes`);
    expect(within(artifactViewer).queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    await user.click(within(artifactDialog).getByRole('button', { name: 'Close' }));
    expect(
      screen.queryByRole('dialog', { name: 'Run artifact phase-plan' }),
    ).not.toBeInTheDocument();

    // The lone log channel opens by default; its file opens in the same modal at its tail.
    await user.click(screen.getByRole('button', { name: 'Open log research/output.txt' }));
    const logDialog = await screen.findByRole('dialog', { name: 'Run log research/output.txt' });
    // The 128 KB log is read as its last 64 KB window, with ANSI escapes stripped.
    await waitFor(() =>
      expect(logDialog).toHaveTextContent(`log-research bytes ${64 * 1024}+${64 * 1024}`),
    );
    expect(logDialog).not.toHaveTextContent('\u001b');

    rerender(
      <CurrentRunInspection
        featureId="fedcba0987654321"
        runNumber={2}
        currentPhase="Implement"
        reviewGate={REVIEW_GATE}
        mode="files"
      />,
    );
    // Switching runs clears the opened file so the prior run's content can't leak.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Run files' })).toBeInTheDocument();
  });

  it('groups bounded logs into channels and drills into a channel on demand', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running implementation',
      contextPercentage: 42,
      totalSeconds: 73,
      totalUsd: 0.12,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });
    mock.api.listRunLogs.mockResolvedValue({
      logs: [
        {
          id: 'v1',
          path: 'phase-06/verification-events/iter-1.jsonl',
          size: 2048,
          modifiedAt: 'x',
        },
        {
          id: 'v2',
          path: 'phase-06/verification-events/iter-2.jsonl',
          size: 2048,
          modifiedAt: 'x',
        },
        {
          id: 'v3',
          path: 'phase-06/verification-events/iter-3.jsonl',
          size: 2048,
          modifiedAt: 'x',
        },
        { id: 'p1', path: 'phase-06/plan/attempt-1.md', size: 4096, modifiedAt: 'x' },
      ],
    });

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Implement"
        reviewGate={REVIEW_GATE}
        mode="files"
      />,
    );

    await screen.findByRole('region', { name: 'Run files' });
    // The dominant channel sorts first; individual files stay collapsed while
    // more than one channel exists, so nothing is directly openable yet.
    const channelToggle = screen.getByRole('button', {
      name: 'phase-06/verification-events channel — 3 files',
    });
    expect(channelToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /^Open log / })).not.toBeInTheDocument();

    await user.click(channelToggle);
    expect(channelToggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen
        .getAllByRole('button', { name: /^Open log / })
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      'Open log phase-06/verification-events/iter-1.jsonl',
      'Open log phase-06/verification-events/iter-2.jsonl',
      'Open log phase-06/verification-events/iter-3.jsonl',
    ]);
  });

  // Phase/roadmap chrome (the old roadmap gauge) and the per-phase telemetry
  // block (model, phase elapsed/cost) are now owned by the PhaseRail row
  // above the cockpit, not by this component — see PhaseRailRow.test.tsx and
  // phaseRail.test.ts. What remains here is the run-totals lift the rail
  // consumes via `onRunMetrics`.

  it('reports run totals, including the live context percentage, up via onRunMetrics', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running implementation',
      contextPercentage: 21,
      totalSeconds: 3844,
      totalUsd: 21.62,
      transcript: [],
    });
    mock.api.getRun.mockResolvedValue({
      runNumber: 8,
      artifactCount: 0,
      timing: { totalSeconds: 3844, byPhase: { 'phase-5-impl': 760 } },
      cost: { totalUsd: 21.62, byPhase: { 'phase-5-impl': 12.4 } },
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    const onRunMetrics = vi.fn();
    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Implement"
        currentRoadmapPhase={5}
        reviewGate={REVIEW_GATE}
        onRunMetrics={onRunMetrics}
      />,
    );

    // Run totals (3844s / $21.62), not the per-phase breakdown — that
    // breakdown no longer surfaces anywhere on the live cockpit.
    await waitFor(() =>
      expect(onRunMetrics).toHaveBeenCalledWith({
        totalSeconds: 3844,
        totalUsd: 21.62,
        contextPercentage: 21,
      }),
    );
  });

  it('omits the context percentage when neither the preview nor its session reports one', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running research',
      contextPercentage: -1,
      totalSeconds: 600,
      totalUsd: 9.04,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    const onRunMetrics = vi.fn();
    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Research"
        reviewGate={REVIEW_GATE}
        onRunMetrics={onRunMetrics}
      />,
    );

    await waitFor(() =>
      expect(onRunMetrics).toHaveBeenCalledWith({
        totalSeconds: 600,
        totalUsd: 9.04,
        contextPercentage: undefined,
      }),
    );
  });

  it('refetches run totals when the active phase changes', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running pipeline',
      contextPercentage: 12,
      totalSeconds: 615,
      totalUsd: 9.54,
      transcript: [],
    });
    mock.api.getRun
      .mockResolvedValueOnce({
        runNumber: 8,
        artifactCount: 0,
        timing: { totalSeconds: 600, byPhase: { Research: 15 } },
        cost: { totalUsd: 9.04, byPhase: { Research: 0.5 } },
      })
      .mockResolvedValueOnce({
        runNumber: 8,
        artifactCount: 0,
        timing: { totalSeconds: 615, byPhase: { Research: 15, Design: 15 } },
        cost: { totalUsd: 9.54, byPhase: { Research: 0.5, Design: 0.5 } },
      });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    // No metrics poll, so only the phase change can fetch the second totals.
    const onRunMetrics = vi.fn();
    const view = render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Research"
        reviewGate={REVIEW_GATE}
        shouldStream={false}
        onRunMetrics={onRunMetrics}
      />,
    );
    await waitFor(() =>
      expect(onRunMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ totalSeconds: 600, totalUsd: 9.04 }),
      ),
    );

    view.rerender(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Design"
        reviewGate={REVIEW_GATE}
        shouldStream={false}
        onRunMetrics={onRunMetrics}
      />,
    );

    await waitFor(() =>
      expect(onRunMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ totalSeconds: 615, totalUsd: 9.54 }),
      ),
    );
  });

  it('polls run totals while the session is streaming', async () => {
    vi.useFakeTimers();
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running research',
      contextPercentage: 12,
      totalSeconds: 600,
      totalUsd: 9.04,
      transcript: [],
    });
    mock.api.getRun
      .mockResolvedValueOnce({
        runNumber: 8,
        artifactCount: 0,
        timing: { totalSeconds: 600, byPhase: { Research: 60 } },
        cost: { totalUsd: 9.04, byPhase: { Research: 0.5 } },
      })
      .mockResolvedValueOnce({
        runNumber: 8,
        artifactCount: 0,
        timing: { totalSeconds: 601, byPhase: { Research: 61 } },
        cost: { totalUsd: 9.14, byPhase: { Research: 0.6 } },
      });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    const onRunMetrics = vi.fn();
    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Research"
        reviewGate={REVIEW_GATE}
        onRunMetrics={onRunMetrics}
      />,
    );
    await act(async () => Promise.resolve());
    expect(onRunMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ totalSeconds: 600, totalUsd: 9.04 }),
    );

    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(mock.api.getRun).toHaveBeenCalledTimes(2);
    expect(onRunMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ totalSeconds: 601, totalUsd: 9.14 }),
    );
  });

  it('pauses hidden live work and refreshes and resubscribes when activated', async () => {
    vi.useFakeTimers();
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running research',
      contextPercentage: 12,
      totalSeconds: 600,
      totalUsd: 9.04,
      transcript: [],
    });
    mock.api.getRun.mockResolvedValue({
      runNumber: 8,
      artifactCount: 0,
      timing: { totalSeconds: 600, byPhase: { Research: 60 } },
      cost: { totalUsd: 9.04, byPhase: { Research: 0.5 } },
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 8,
      sessions: [validator({ id: 'researcher', label: 'Researcher', phase: 'Research' })],
    });
    mock.api.getSessionTranscript.mockResolvedValue({
      sessionId: 'researcher',
      cursor: { total: 0, start: 0, end: 0 },
      messages: [],
    });

    const inspection = (active: boolean) => (
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Research"
        reviewGate={REVIEW_GATE}
        shouldStream
        active={active}
      />
    );
    const view = render(inspection(true));

    await vi.waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(1));
    view.rerender(inspection(false));
    await vi.waitFor(() => expect(mock.api.cancelSessionOutput).toHaveBeenCalledTimes(1));
    expect(mock.sessionOutputListenerCount()).toBe(0);

    const pausedCalls = {
      run: mock.api.getRun.mock.calls.length,
      preview: mock.api.getLivePreview.mock.calls.length,
      sessions: mock.api.listRunSessions.mock.calls.length,
      transcript: mock.api.getSessionTranscript.mock.calls.length,
      output: mock.api.openSessionOutput.mock.calls.length,
    };
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'session.updated' }));
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(mock.api.getRun).toHaveBeenCalledTimes(pausedCalls.run);
    expect(mock.api.getLivePreview).toHaveBeenCalledTimes(pausedCalls.preview);
    expect(mock.api.listRunSessions).toHaveBeenCalledTimes(pausedCalls.sessions);
    expect(mock.api.getSessionTranscript).toHaveBeenCalledTimes(pausedCalls.transcript);
    expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(pausedCalls.output);

    view.rerender(inspection(true));
    await vi.waitFor(() =>
      expect(mock.api.getLivePreview).toHaveBeenCalledTimes(pausedCalls.preview + 1),
    );
    await vi.waitFor(() =>
      expect(mock.api.listRunSessions).toHaveBeenCalledTimes(pausedCalls.sessions + 1),
    );
    await vi.waitFor(() =>
      expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(pausedCalls.output + 1),
    );
  });

  it('clears the reported run totals when the live surface goes away', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running research',
      contextPercentage: 12,
      totalSeconds: 600,
      totalUsd: 9.04,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    const onRunMetrics = vi.fn();
    const view = render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Research"
        reviewGate={REVIEW_GATE}
        onRunMetrics={onRunMetrics}
      />,
    );
    await waitFor(() =>
      expect(onRunMetrics).toHaveBeenCalledWith(expect.objectContaining({ totalSeconds: 600 })),
    );

    view.unmount();
    expect(onRunMetrics).toHaveBeenLastCalledWith(null);
  });

  it('renders one tab per cohort agent and switches transcripts in isolation', async () => {
    const user = userEvent.setup();
    renderCohort();

    expect(await screen.findByRole('tablist', { name: 'Live agents' })).toBeVisible();
    // Security orders before Craft and is the first active tab, so it selects first.
    expect(await screen.findByText('Security review underway.')).toBeVisible();
    expect(screen.queryByText('Craft looks solid.')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Craft/ }));
    expect(await screen.findByText('Craft looks solid.')).toBeVisible();
    expect(screen.queryByText('Security review underway.')).not.toBeInTheDocument();
  });

  it('restores only the current review batch after initial hydration', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Reviewing implementation',
      contextPercentage: 37,
      totalSeconds: 100,
      totalUsd: 1.5,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 8,
      sessions: [
        validator({ id: 'old-craft', label: 'Craft', iteration: 1, status: 'completed' }),
        validator({ id: 'craft', label: 'Craft', iteration: 2, status: 'completed' }),
        validator({
          id: 'functionality',
          label: 'Functionality/Evidence',
          iteration: 2,
          status: 'failed',
        }),
        validator({
          id: 'cleanliness',
          label: 'Cleanliness',
          iteration: 2,
          status: 'running',
        }),
      ],
    });
    mock.api.getSessionTranscript.mockImplementation(({ sessionId }: { sessionId: string }) =>
      Promise.resolve({
        sessionId,
        cursor: { total: 1, start: 0, end: 1 },
        messages: [
          {
            index: 0,
            role: 'assistant',
            type: 'text',
            text: `${sessionId} transcript`,
          },
        ],
      }),
    );

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Implement"
        currentIteration={2}
        reviewGate={{
          reviewingGate: true,
          reviewFixing: false,
          validatingPlan: false,
          validatorStatuses: {
            Craft: 'APPROVED',
            'Functionality/Evidence': 'CHANGES_REQUESTED',
            Cleanliness: 'running',
          },
        }}
      />,
    );

    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Craft — completed',
      'Functionality/Evidence — failed',
      'Cleanliness — running',
    ]);
    expect(screen.queryByText('old-craft transcript')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Craft — completed' }));
    expect(await screen.findByText('craft transcript')).toBeVisible();
  });

  it('groups the roster by role and walks agents with arrow keys', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running implementation',
      contextPercentage: 42,
      totalSeconds: 73,
      totalUsd: 0.12,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 8,
      sessions: [
        validator({ id: 'craft', label: 'Craft' }),
        validator({ id: 'sec', label: 'Security' }),
        validator({ id: 'impl', label: undefined, kind: 'phase', phase: 'Implement' }),
      ],
    });
    const texts: Record<string, string> = {
      impl: 'Implementer transcript.',
      sec: 'Security review underway.',
      craft: 'Craft looks solid.',
    };
    mock.api.getSessionTranscript.mockImplementation(({ sessionId }: { sessionId: string }) =>
      Promise.resolve({
        sessionId,
        cursor: { total: 1, start: 0, end: 1 },
        messages: [{ index: 0, role: 'assistant', type: 'text', text: texts[sessionId] ?? '' }],
      }),
    );
    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Implement"
        reviewGate={REVIEW_GATE}
      />,
    );

    const tablist = await screen.findByRole('tablist', { name: 'Live agents' });
    expect(tablist).toHaveAttribute('aria-orientation', 'horizontal');
    // The section grouping is a non-visual wrapper now — no visible group title.
    expect(screen.queryByText('Implementer')).not.toBeInTheDocument();
    expect(screen.queryByText('Review panel')).not.toBeInTheDocument();

    // Implementer sorts ahead of the review panel and selects first as the
    // first active agent in cohort order.
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'Implement — running',
      'Security — running',
      'Craft — running',
    ]);
    expect(await screen.findByText('Implementer transcript.')).toBeVisible();

    tabs[0]!.focus();
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByText('Security review underway.')).toBeVisible();
    expect(screen.getByRole('tab', { name: /Security/ })).toHaveFocus();
    await user.keyboard('{End}');
    expect(await screen.findByText('Craft looks solid.')).toBeVisible();
  });

  it('shows the working indicator while a running agent is selected', async () => {
    renderCohort();
    expect(await screen.findByText('Security review underway.')).toBeVisible();
    expect(screen.getByText('Thinking through the next step')).toBeVisible();
  });

  it('renders created and updated files as readable inline diffs', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running implementation',
      contextPercentage: 42,
      totalSeconds: 73,
      totalUsd: 0.12,
      transcript: [
        {
          index: 0,
          role: 'system',
          type: 'tool_progress',
          tool: 'Write',
          redacted: true,
          fileChange: {
            path: 'src/new-panel.tsx',
            operation: 'write',
            detail: '+export function NewPanel() {\n+  return null;\n+}',
            addedLines: 3,
            removedLines: 0,
            hasDiffPatch: true,
          },
        },
        {
          index: 1,
          role: 'system',
          type: 'tool_progress',
          tool: 'Edit',
          redacted: true,
          fileChange: {
            path: 'src/app.tsx',
            operation: 'update',
            detail: '-return <OldPanel />;\n+return <NewPanel />;',
            addedLines: 1,
            removedLines: 1,
            hasDiffPatch: true,
          },
        },
      ],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Implement"
        reviewGate={REVIEW_GATE}
      />,
    );

    const created = await screen.findByRole('article', { name: 'Created src/new-panel.tsx' });
    expect(created).toHaveTextContent('src/new-panel.tsxcreated+3');
    expect(screen.getByRole('region', { name: 'Diff for src/new-panel.tsx' })).toHaveTextContent(
      'export function NewPanel()',
    );

    const updated = screen.getByRole('article', { name: 'Updated src/app.tsx' });
    expect(updated).toHaveTextContent('src/app.tsxupdated+1−1');
    expect(screen.getByRole('region', { name: 'Diff for src/app.tsx' })).toHaveTextContent(
      'return <OldPanel />;',
    );
  });

  it('shows auto-picked inquiry dialogue in the conversation preview', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Running inquiry',
      contextPercentage: 10,
      totalSeconds: 12,
      totalUsd: 0.01,
      transcript: [
        {
          index: 0,
          role: 'user',
          type: 'text',
          text: 'Redis (Recommended)',
          locallyAppended: true,
          autoPicked: true,
          autoPickQuestion: 'Which cache should this use?',
          autoPickConfidence: 0.85,
        },
      ],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Inquire"
        reviewGate={REVIEW_GATE}
      />,
    );

    const autoPick = await screen.findByRole('article', { name: 'Auto-picked response' });
    expect(autoPick).toHaveTextContent('Option 1: Redis (Recommended)');
    expect(autoPick).not.toHaveTextContent('Which cache should this use?');
    expect(autoPick).not.toHaveTextContent('85% confidence');
  });

  it('merges a streamed record into the correct session without touching the selected view', async () => {
    const user = userEvent.setup();
    const mock = renderCohort();
    await screen.findByText('Security review underway.');
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());

    act(() => {
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'record',
        sessionId: 'craft',
        index: 1,
        message: { index: 1, role: 'assistant', type: 'text', text: 'Craft added tests.' },
      });
    });

    // The selected (Security) transcript is unaffected by Craft's record.
    expect(screen.queryByText('Craft added tests.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /Craft/ }));
    expect(await screen.findByText('Craft added tests.')).toBeVisible();
  });

  it('reports done only for a member of the active cohort', async () => {
    const onSessionSettled = vi.fn();
    const mock = renderCohort(onSessionSettled);

    await screen.findByText('Security review underway.');
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());

    act(() => {
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'record',
        sessionId: 'craft',
        index: 1,
        message: { index: 1, role: 'assistant', type: 'text', text: 'Still working.' },
      });
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'error',
        sessionId: 'craft',
        error: {
          code: 'E_SESSION_STREAM',
          class: 'blocking',
          title: 'The session stream failed',
          summary: 'The session output stream ended unexpectedly.',
        },
      });
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'done',
        sessionId: 'outside-cohort',
        nextIndex: 2,
      });
    });

    expect(onSessionSettled).not.toHaveBeenCalled();

    act(() => {
      mock.emitSessionOutput({
        subscriptionId: 'subscription-1',
        type: 'done',
        sessionId: 'craft',
        nextIndex: 2,
      });
    });

    expect(onSessionSettled).toHaveBeenCalledTimes(1);
  });

  it('cancels every subscription and listener on unmount', async () => {
    const mock = renderCohort();
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalled());
    cleanup();
    await waitFor(() => expect(mock.api.cancelSessionOutput).toHaveBeenCalled());
    expect(mock.sessionOutputListenerCount()).toBe(0);
  });

  it('keeps a chosen agent readable after it leaves the group, with a way to the live group', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    const planner = (id: string, label: string, status: SessionSummary['status']) =>
      validator({ id, label, phase: 'Plan', kind: 'phase', status });
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Planning',
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 8,
      sessions: [
        planner('plan-1', 'Planner one', 'running'),
        planner('plan-2', 'Planner two', 'running'),
      ],
    });
    mock.api.getSessionTranscript.mockImplementation(({ sessionId }: { sessionId: string }) =>
      Promise.resolve({
        sessionId,
        cursor: { total: 1, start: 0, end: 1 },
        messages: [{ index: 0, role: 'assistant', type: 'text', text: `Passage of ${sessionId}.` }],
      }),
    );
    const view = (phase: string) => (
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase={phase}
        reviewGate={REVIEW_GATE}
      />
    );
    const { rerender } = render(view('Plan'));
    await user.click(await screen.findByRole('tab', { name: /Planner two/ }));
    expect(await screen.findByText('Passage of plan-2.')).toBeVisible();

    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 8,
      sessions: [
        planner('plan-1', 'Planner one', 'completed'),
        planner('plan-2', 'Planner two', 'completed'),
        validator({ id: 'impl-1', label: 'Implementer', phase: 'Implement', kind: 'repo-impl' }),
      ],
    });
    rerender(view('Implement'));
    await user.click(screen.getByRole('button', { name: 'Refresh current run inspection' }));

    const follow = await screen.findByRole('button', { name: 'Go to the live group' });
    expect(screen.getByText(/Planner two left the active group/)).toBeVisible();
    expect(screen.getByText('Passage of plan-2.')).toBeVisible();
    // The roster is the new group; the departed session is not placed in it.
    expect(screen.queryByRole('tab', { name: /Planner two/ })).toBeNull();

    await user.click(follow);
    expect(await screen.findByText('Passage of impl-1.')).toBeVisible();
    expect(screen.queryByText(/left the active group/)).toBeNull();
  });

  it('opens the full-screen overlay and closes it on Escape', async () => {
    const user = userEvent.setup();
    renderCohort();
    await screen.findByText('Security review underway.');

    await user.click(screen.getByRole('button', { name: 'Expand live preview to full screen' }));
    expect(await screen.findByRole('dialog', { name: 'Live agent preview' })).toBeVisible();

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Live agent preview' })).not.toBeInTheDocument(),
    );
  });

  it('switches the selected agent to the raw signal-trace view', async () => {
    const user = userEvent.setup();
    renderCohort();
    await screen.findByText('Security review underway.');

    await user.click(screen.getByRole('button', { name: 'Signal trace' }));
    expect(screen.getByRole('generic', { name: 'Semantic timeline' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Inspect raw record 0' }));
    expect(screen.getByRole('complementary', { name: 'Validated source' })).toHaveTextContent(
      'Record0',
    );
  });

  it('keeps the review summary in sealed record presentation', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Run complete',
      contextPercentage: 42,
      totalSeconds: 73,
      totalUsd: 0.12,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Implement"
        reviewGate={{
          reviewingGate: true,
          reviewFixing: false,
          validatingPlan: false,
          validatorStatuses: { Craft: 'APPROVED' },
        }}
        presentation="record"
        shouldStream={false}
      />,
    );

    expect(await screen.findByLabelText('Review gate')).toBeVisible();
    expect(screen.getByLabelText('Review axes')).toHaveTextContent('Craft✓');
  });

  it('shows retrying and failed validators with their last error', async () => {
    const mock = installAgenticoMock();
    mock.api.getLivePreview.mockResolvedValue({
      featureId: 'abcd1234ef567890',
      activity: 'Final Review',
      contextPercentage: -1,
      totalSeconds: 10,
      totalUsd: 0,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });

    render(
      <CurrentRunInspection
        featureId="abcd1234ef567890"
        runNumber={8}
        currentPhase="Final Review"
        reviewGate={{
          reviewingGate: true,
          reviewFixing: false,
          validatingPlan: false,
          validatorStatuses: { QA: 'retrying', Cleanliness: 'error' },
          validatorErrors: {
            QA: 'opencode initialize timeout',
            Cleanliness: 'provider unavailable (non-retryable): Cannot connect to API',
          },
        }}
        presentation="record"
        shouldStream={false}
      />,
    );

    const axes = await screen.findByLabelText('Review axes');
    expect(within(axes).getByTitle('QA: retrying — opencode initialize timeout')).toHaveTextContent(
      'QA⟳',
    );
    expect(
      within(axes).getByTitle(
        'Cleanliness: error — provider unavailable (non-retryable): Cannot connect to API',
      ),
    ).toHaveTextContent('Clean✕');
  });
});

describe('CurrentRunInspection error surfaces', () => {
  const FEATURE_ID = 'abcd1234ef567890';

  /** The healthy base every rejection test overrides exactly one leg of. */
  function resolveBase(mock: ReturnType<typeof installAgenticoMock>) {
    mock.api.getLivePreview.mockResolvedValue({
      featureId: FEATURE_ID,
      activity: 'Running implementation',
      contextPercentage: -1,
      totalSeconds: 0,
      totalUsd: 0,
      transcript: [],
    });
    mock.api.listRunArtifacts.mockResolvedValue({ artifacts: [] });
    mock.api.listRunSessions.mockResolvedValue({ runNumber: 8, sessions: [] });
    mock.api.listRunLogs.mockResolvedValue({ logs: [] });
  }

  function renderInspection(mode: 'live' | 'files' = 'files', shouldStream = true) {
    return render(
      <CurrentRunInspection
        featureId={FEATURE_ID}
        runNumber={8}
        currentPhase="Implement"
        reviewGate={REVIEW_GATE}
        mode={mode}
        shouldStream={shouldStream}
      />,
    );
  }

  it('renders one compact ErrorSurface with Refresh when the files fetch rejects', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    resolveBase(mock);
    mock.api.listRunArtifacts.mockRejectedValueOnce(
      ipcError('E_INTERNAL', 'artifacts unavailable'),
    );
    renderInspection();

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeInTheDocument();
    expect(within(surface).getByText('artifacts unavailable')).toBeInTheDocument();
    await user.click(within(surface).getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('renders one compact ErrorSurface with Refresh when the preview fetch rejects', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    resolveBase(mock);
    mock.api.getLivePreview.mockRejectedValueOnce(ipcError('E_INTERNAL', 'preview unavailable'));
    // shouldStream off so only Refresh, not the metrics poll, can refetch the preview.
    renderInspection('live', false);

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeInTheDocument();
    expect(within(surface).getByText('preview unavailable')).toBeInTheDocument();
    await user.click(within(surface).getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('keeps a failed file read inside its viewer with a Retry of the same range', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    resolveBase(mock);
    mock.api.listRunArtifacts.mockResolvedValue({
      artifacts: [{ id: 'design', runNumber: 8, phase: 'Design', contentAvailable: true }],
    });
    mock.api.getRunArtifactContent
      .mockRejectedValueOnce(ipcError('E_INTERNAL', 'artifact content unavailable'))
      .mockResolvedValue({
        id: 'design',
        offset: 0,
        limit: 64 * 1024,
        size: 12,
        text: 'recovered artifact',
        truncated: false,
      });
    renderInspection();

    await user.click(await screen.findByRole('button', { name: 'Open artifact design' }));
    const dialog = await screen.findByRole('dialog', { name: 'Run artifact design' });
    const surface = await within(dialog).findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeInTheDocument();
    await user.click(within(surface).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByText('recovered artifact')).toBeVisible();
    const offsets = mock.api.getRunArtifactContent.mock.calls.map(
      ([request]) => (request as { offset?: number; limit?: number }).limit,
    );
    expect(offsets).toEqual([64 * 1024, 64 * 1024]);
  });

  it('renders one compact ErrorSurface with Refresh when the log-list refresh rejects', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    resolveBase(mock);
    mock.api.listRunLogs.mockRejectedValueOnce(ipcError('E_INTERNAL', 'logs unavailable'));
    renderInspection();

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_INTERNAL')).toBeInTheDocument();
    expect(within(surface).getByText('logs unavailable')).toBeInTheDocument();
    await user.click(within(surface).getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});
