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

import type {
  ServerUpdateState,
  AgenticoApi,
  AppEvent,
  AppRouteEvent,
  AttentionActionResult,
  AttentionSnapshot,
  ConnectionState,
  CreateFeatureResult,
  CreationDefaults,
  FeatureActionResult,
  FeatureSnapshot,
  FeatureSummaryView,
  PickedDirectory,
  ReadinessSnapshot,
  RecoveryItemView,
  RewindPreviewView,
  RepositoryUpdateSourceResult,
  RepositorySourceReconcileResult,
  RunArtifactView,
  RunArtifactsListResult,
  RunDetailView,
  RunListResult,
  RunSessionsListResult,
  RunSummaryView,
  RunTextContent,
  SessionDetail,
  SessionOutputEvent,
  SessionOutputOpenResult,
  SessionSummary,
  SessionTranscript,
  Settings,
  SetupDispatchResult,
  ThemeInfo,
  UpdateState,
  DiagnosticsSnapshot,
  ModelCatalogue,
  SessionHandoff,
  SessionSupervisorDraft,
  SettingsPaneId,
  SupervisorRecord,
  SupervisorState,
  SupervisorTranscriptPage,
} from '../../../src/shared/ipc';
import {
  applyServersPatch,
  applyShellPatch,
  defaultSettings,
  defaultSettingsWindowPrefs,
} from '../../../src/shared/ipc';
import { CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../src/shared/errors';

/** A preload-shaped rejection carrying a full canonical error. */
function canonicalRejection(error: {
  code: string;
  class: 'blocking' | 'needs_action' | 'warning';
  title: string;
  summary: string;
  remediation?: { hint: string; actions?: string[] };
  context?: Record<string, unknown>;
  diagnostics?: string;
}): Error {
  return new Error(CANONICAL_ERROR_MESSAGE_PREFIX + JSON.stringify(error));
}

const DEMO_FEATURE_CONFIG = {
  models: { planning: 'demo:planner' },
  effort: { planning: 'high' as const },
  inquireness: 'medium' as const,
  checkpoints: {
    inquiryReview: true,
    researchReview: false,
    designReview: false,
    roadmapReview: true,
    phasePlanReview: true,
    manualPublish: true,
    draftPublish: false,
  },
  pipeline: 'large',
  inputNotifications: 'default' as const,
  automaticReviewMode: 'default' as const,
};

const AUTOMATIC_REVIEW = {
  mode: 'default',
  enabled: true,
  source: 'global',
} as const;

const SEALED_RUNS: RunSummaryView[] = [
  {
    runNumber: 7,
    sealedAt: '2026-07-17T14:22:00Z',
    sealReason: 'rewind',
    currentPhase: 'Implement',
    iteration: 3,
    roadmapPhase: 2,
    roadmapTotal: 4,
    artifactCount: 12,
    isRewind: true,
  },
  {
    runNumber: 6,
    sealedAt: '2026-07-17T11:05:00Z',
    sealReason: 'rewind',
    currentPhase: 'Plan',
    iteration: 2,
    artifactCount: 8,
    isRewind: true,
  },
  {
    runNumber: 5,
    sealedAt: '2026-07-16T18:40:00Z',
    sealReason: 'rewind',
    currentPhase: 'Research',
    artifactCount: 5,
    isRewind: true,
  },
  {
    runNumber: 4,
    sealedAt: '2026-07-16T09:15:00Z',
    sealReason: 'rewind',
    currentPhase: 'Inquire',
    artifactCount: 3,
    isRewind: true,
  },
  {
    runNumber: 3,
    sealedAt: '2026-07-15T22:30:00Z',
    sealReason: 'rewind',
    currentPhase: 'Implement',
    iteration: 5,
    roadmapPhase: 1,
    roadmapTotal: 4,
    artifactCount: 15,
    isRewind: true,
  },
  {
    runNumber: 2,
    sealedAt: '2026-07-15T14:00:00Z',
    sealReason: 'rewind',
    currentPhase: 'Design',
    artifactCount: 6,
    isRewind: true,
  },
  {
    runNumber: 1,
    sealedAt: '2026-07-14T10:00:00Z',
    sealReason: 'rewind',
    currentPhase: 'Inquire',
    artifactCount: 2,
    isRewind: true,
  },
];

const RUN_DETAIL: RunDetailView = {
  runNumber: 7,
  artifactCount: 12,
  sealedAt: '2026-07-17T14:22:00Z',
  sealReason: 'rewind',
  currentPhase: 'Implement',
  iteration: 3,
  roadmapPhase: 2,
  roadmapTotal: 4,
  isRewind: true,
  rewindTarget: 'Implement',
  rewindRoadmapPhase: 2,
  carriedFromRun: 6,
  carriedPhases: ['inquire', 'research', 'design', 'roadmap', 'plan', 'phase-01/plan'],
  backupBranchRepos: ['signal-lab', 'orchestrator-core'],
  timing: {
    totalSeconds: 14400,
    byPhase: {
      Inquire: 1200,
      Research: 3600,
      Design: 2400,
      Plan: 1800,
      Implement: 5400,
    },
  },
  cost: {
    totalUsd: 4.82,
    byPhase: {
      Inquire: 0.12,
      Research: 0.84,
      Design: 0.45,
      Plan: 0.33,
      Implement: 3.08,
    },
  },
};

const RUN_ARTIFACTS: RunArtifactView[] = [
  {
    id: 'inquire/out.md',
    type: 'text/markdown',
    category: 'phase-output',
    runNumber: 7,
    phase: 'Inquire',
    size: 4823,
    modifiedAt: '2026-07-17T12:00:00Z',
    contentAvailable: true,
  },
  {
    id: 'research/research.md',
    type: 'text/markdown',
    category: 'phase-output',
    runNumber: 7,
    phase: 'Research',
    size: 18234,
    modifiedAt: '2026-07-17T12:30:00Z',
    contentAvailable: true,
  },
  {
    id: 'design/design.md',
    type: 'text/markdown',
    category: 'phase-output',
    runNumber: 7,
    phase: 'Design',
    size: 9421,
    modifiedAt: '2026-07-17T13:00:00Z',
    contentAvailable: true,
  },
  {
    id: 'phase-01/plan/phase-plan.md',
    type: 'text/markdown',
    category: 'phase-plan',
    runNumber: 7,
    phase: 'Plan',
    size: 12056,
    modifiedAt: '2026-07-17T13:15:00Z',
    contentAvailable: true,
  },
  {
    id: 'phase-02/implement/iteration-03/progress.md',
    type: 'text/markdown',
    category: 'iteration-progress',
    runNumber: 7,
    phase: 'Implement',
    size: 3478,
    modifiedAt: '2026-07-17T14:20:00Z',
    contentAvailable: true,
  },
];

const ARTIFACT_CONTENT = `# Phase 2 — Implementation Plan

## Iteration 3

### Completed this iteration
- Screenshot capture infrastructure for visual evidence artifacts
- Mock API layer for standalone component rendering
- Playwright spec for automated screenshot capture

### Remaining from the plan
- Integration with packaged e2e journey specs
- Regression tests for screenshot dimensions

### Where I stopped
All visual artifacts captured. Awaiting verification.
`;

const SESSIONS: SessionSummary[] = [
  {
    id: 'sess-impl-03',
    featureId: 'abcd1234ef567890',
    runNumber: 7,
    phase: 'Implement',
    kind: 'implement',
    provider: 'claude',
    status: 'completed',
    startedAt: '2026-07-17T13:30:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: { inputTokens: 45000, outputTokens: 12000, costUsd: 1.2 },
  },
  {
    id: 'sess-impl-02',
    featureId: 'abcd1234ef567890',
    runNumber: 7,
    phase: 'Implement',
    kind: 'implement',
    provider: 'claude',
    status: 'completed',
    startedAt: '2026-07-17T13:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: { inputTokens: 38000, outputTokens: 10000, costUsd: 0.95 },
  },
  {
    id: 'sess-plan-01',
    featureId: 'abcd1234ef567890',
    runNumber: 7,
    phase: 'Plan',
    kind: 'plan',
    provider: 'claude',
    status: 'completed',
    startedAt: '2026-07-17T12:45:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: { inputTokens: 22000, outputTokens: 8000, costUsd: 0.33 },
  },
];

const FEATURE_SUMMARY: FeatureSummaryView[] = [
  {
    id: 'abcd1234ef567890',
    name: 'History and Rewind',
    status: 'implementing',
    currentPhase: 'Implement',
    repos: ['signal-lab', 'orchestrator-core'],
    createdAt: '2026-07-14T10:00:00Z',
    activeRun: 8,
    runCount: 8,
    phaseStatus: 'implementing',
    warnings: [],
    errors: [],
  },
];

const FEATURE_SNAPSHOT: FeatureSnapshot = {
  id: 'abcd1234ef567890',
  name: 'History and Rewind',
  slug: 'history-and-rewind',
  status: 'implementing',
  currentPhase: 'Implement',
  pipeline: 'large',
  description:
    'Expose sealed-run history and deliver rewind as a server-authored seal-and-fork journey.',
  repos: ['signal-lab', 'orchestrator-core'],
  createdAt: '2026-07-14T10:00:00Z',
  activeRun: 8,
  automaticReview: AUTOMATIC_REVIEW,
  warnings: [],
  errors: [],
  reviewGate: {
    reviewingGate: true,
    reviewFixing: false,
    validatingPlan: false,
    validatorStatuses: {
      Craft: 'APPROVED',
      'Functionality/Evidence': 'running',
      Cleanliness: 'CHANGES_REQUESTED',
      Design: 'running',
    },
  },
  actions: [
    {
      id: 'start',
      enabled: false,
      disabledReasons: [{ code: 'already_running', message: 'The feature is already running.' }],
    },
    { id: 'pause-stop', enabled: true, disabledReasons: [] },
    { id: 'rewind', enabled: true, disabledReasons: [] },
  ],
};

/**
 * The first-view header scenes (`?view=budget|autoresume|ready|finished`): a long
 * multi-repository identity, the effect-named Retry and the scheduled
 * auto-resume, all from fixture state.
 */
function firstViewSnapshot(): FeatureSnapshot {
  const view = new URLSearchParams(window.location.search).get('view') ?? 'budget';
  const repos = [
    'orchestrator-core-with-a-rather-long-repository-name',
    'signal-lab',
    'desktop-shell',
  ];
  const setup = {
    status: 'done' as const,
    attempt: 1,
    tasks: [
      {
        key: 'worktree:orchestrator-core',
        kind: 'worktree',
        label: 'Worktree',
        repo: repos[0]!,
        status: 'done' as const,
        branch: 'agentico/history-and-rewind-sealed-run-evidence',
        attempt: 1,
      },
    ],
  };
  const base = {
    ...FEATURE_SNAPSHOT,
    repos,
    setup,
    reviewGate: { ...FEATURE_SNAPSHOT.reviewGate, reviewingGate: false },
  };
  // The run finishing under the reader: running until the spec marks the
  // same run finished, then CodeReady on the refresh it invalidates.
  if (view === 'finished') {
    const finished =
      (window as typeof window & { __firstViewFinished?: boolean }).__firstViewFinished === true;
    return {
      ...base,
      status: finished ? 'CodeReady' : 'Implementing',
      currentPhase: finished ? 'Final Review' : 'Implement',
      actions: finished
        ? [{ id: 'cleanup', enabled: true, disabledReasons: [] }]
        : [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
    };
  }
  if (view === 'ready') {
    return {
      ...base,
      status: 'Created',
      currentPhase: 'Plan',
      actions: [
        { id: 'start', enabled: true, disabledReasons: [] },
        {
          id: 'pause-stop',
          enabled: false,
          disabledReasons: [{ code: 'not_running', message: 'Nothing is running.' }],
        },
      ],
    };
  }
  // A scheduled auto-resume only ever follows a provider usage limit.
  const failure =
    view === 'autoresume'
      ? {
          code: 'provider_usage_limit',
          class: 'blocking' as const,
          title: 'Provider usage limit reached',
          summary: 'Claude reported a usage limit during Implement.',
          remediation: { hint: 'Wait for the reset or retry now.', actions: ['retry'] },
        }
      : {
          code: 'iteration_budget_exhausted',
          class: 'blocking' as const,
          title: 'Iteration budget exhausted',
          summary: 'The Implement phase exhausted its iteration budget without converging.',
          remediation: {
            hint: 'Retry the phase with an extended iteration budget, or revise the plan so the work converges.',
            actions: ['retry', 'restart'],
          },
        };
  return {
    ...base,
    status: 'Failed',
    currentPhase: 'Implement',
    failure,
    errors: [{ ref: { scope: 'run', code: failure.code, featureId: base.id }, error: failure }],
    ...(view === 'autoresume'
      ? {
          autoResume: {
            provider: 'claude' as const,
            resetAt: '2026-12-14T21:00:00Z',
            resumeAt: '2026-12-14T21:01:00Z',
            scheduledAt: '2026-12-14T19:00:00Z',
          },
        }
      : {}),
    actions: [
      {
        id: 'start',
        enabled: false,
        disabledReasons: [{ code: 'failed', message: 'Retry or restart the failed phase first.' }],
      },
      {
        id: 'pause-stop',
        enabled: view === 'autoresume',
        disabledReasons:
          view === 'autoresume' ? [] : [{ code: 'not_running', message: 'Nothing is running.' }],
      },
      { id: 'retry', enabled: true, disabledReasons: [] },
      { id: 'restart', enabled: true, disabledReasons: [] },
    ],
  };
}

/** Fixtures for the Overview lanes capture: three in-flight runs and a
 * shipped ledger, exercising live, needs-you, and published treatments. */
function overviewLaneSnapshot(
  id: string,
  name: string,
  status: string,
  currentPhase: string,
  repos: string[],
  createdAt: string,
  totalSeconds: number,
  pipeline: string = 'medium',
): FeatureSnapshot {
  return {
    id,
    name,
    slug: id,
    status,
    currentPhase,
    pipeline,
    repos,
    createdAt,
    activeRun: 1,
    automaticReview: AUTOMATIC_REVIEW,
    warnings: [],
    errors: [],
    reviewGate: {
      reviewingGate: false,
      reviewFixing: false,
      validatingPlan: false,
      validatorStatuses: {},
    },
    actions: [],
    timing: { totalSeconds },
  };
}

const OVERVIEW_LANE_FEATURES: FeatureSnapshot[] = [
  overviewLaneSnapshot(
    'updater-auto-1',
    'electron App auto-updater',
    'Interrupted',
    'Review',
    ['agentic-orchestrator'],
    '2026-07-23T09:00:00Z',
    2462,
  ),
  {
    ...overviewLaneSnapshot(
      'refactoring-parent-1',
      'Configure per-phase effort level',
      'Published',
      'Publish',
      ['agentic-orchestrator'],
      '2026-07-23T07:45:00Z',
      420_120,
      'large',
    ),
    activeChild: {
      id: 'f73d148b32f070a2',
      name: 'Slop removal pass',
      kind: 'refactor',
      displayToken: 'refactor:f73d148b32f070a2',
      displayState: 'Active — Implementing',
      pipeline: 'large',
      status: 'Implementing',
      relationshipState: 'active',
      startedAt: '2026-07-23T08:10:00Z',
      cost: { totalUsd: 4.2, byPhase: {} },
      integrationState: 'pending',
      warnings: [],
    },
  },
  {
    // Carries both a roadmap phase-of-total and an iteration number so the
    // sidebar's running-row sub-line reads "Implement · phase N/M ·
    // iteration K" beside the pip row.
    ...overviewLaneSnapshot(
      'readme-italian-1',
      'translate README to Italian',
      'Implementing',
      'Implement',
      ['agentic-orchestrator'],
      '2026-07-23T08:30:00Z',
      760,
      'large',
    ),
    currentRoadmapPhase: 3,
    totalRoadmapPhases: 5,
    currentIteration: 2,
  },
  overviewLaneSnapshot(
    'taulu-ttl-1',
    'Taulu TTL compaction',
    'CodeReady',
    'Publish',
    ['taulu'],
    '2026-07-23T08:00:00Z',
    5940,
  ),
  overviewLaneSnapshot(
    'pub-electron-app',
    'electron APP for agentic Orchestrator',
    'Published',
    'Publish',
    ['agentic-orchestrator'],
    '2026-07-22T10:00:00Z',
    5220,
  ),
  overviewLaneSnapshot(
    'pub-taulu-mv',
    'Taulu materialized views',
    'Published',
    'Publish',
    ['taulu'],
    '2026-07-21T10:00:00Z',
    3180,
  ),
  overviewLaneSnapshot(
    'pub-smart-zone',
    'The Smart Zone',
    'Published',
    'Publish',
    ['agentic-orchestrator'],
    '2026-07-20T10:00:00Z',
    1890,
  ),
  overviewLaneSnapshot(
    'pub-prod-fallback',
    'Prod tenant fallback on READ',
    'Published',
    'Publish',
    ['dev-console', 'taulu'],
    '2026-07-19T10:00:00Z',
    4410,
  ),
  overviewLaneSnapshot(
    'pub-static-shard',
    'Taulu Static Sharding',
    'Published',
    'Publish',
    ['taulu'],
    '2026-07-18T10:00:00Z',
    2020,
  ),
  overviewLaneSnapshot(
    'done-signal-lab-onboarding',
    'Signal Lab onboarding checklist',
    'Done',
    'Publish',
    ['signal-lab'],
    '2026-07-15T10:00:00Z',
    9600,
  ),
];

const OVERVIEW_LANE_SUMMARY: FeatureSummaryView[] = OVERVIEW_LANE_FEATURES.map((feature) => ({
  id: feature.id,
  name: feature.name,
  status: feature.status,
  currentPhase: feature.currentPhase,
  repos: feature.repos,
  createdAt: feature.createdAt,
  activeRun: feature.activeRun,
  runCount: 1,
  warnings: [],
  errors: [],
}));

const OVERVIEW_LANE_SNAPSHOTS: Record<string, FeatureSnapshot> = Object.fromEntries(
  OVERVIEW_LANE_FEATURES.map((feature) => [feature.id, feature]),
);

const CYCLES_FEATURE_SNAPSHOT: FeatureSnapshot = {
  id: 'abcd1234ef567890',
  name: 'Signal Lab telemetry',
  slug: 'signal-lab-telemetry',
  status: 'ready',
  currentPhase: 'Implement',
  pipeline: 'large',
  description: 'Complete desktop operational parity for routine lifecycle actions and cycles.',
  repos: ['signal-lab', 'orchestrator-core'],
  createdAt: '2026-07-14T10:00:00Z',
  activeRun: 8,
  automaticReview: AUTOMATIC_REVIEW,
  warnings: [],
  errors: [],
  reviewGate: {
    reviewingGate: false,
    reviewFixing: false,
    validatingPlan: false,
    validatorStatuses: {},
  },
  actions: [
    {
      id: 'start',
      enabled: false,
      disabledReasons: [{ code: 'already_running', message: 'Already running.' }],
    },
    { id: 'pause-stop', enabled: true, disabledReasons: [] },
    {
      id: 'resume',
      enabled: false,
      disabledReasons: [{ code: 'not_paused', message: 'Pause this feature first to resume it.' }],
    },
    {
      id: 'retry',
      enabled: false,
      disabledReasons: [
        { code: 'not_failed', message: 'This feature has not failed, so retry is not available.' },
      ],
    },
    { id: 'restart', enabled: true, disabledReasons: [] },
    { id: 'rewind', enabled: true, disabledReasons: [] },
    { id: 'rebase', enabled: true, disabledReasons: [] },
    {
      id: 'refactor',
      enabled: true,
      disabledReasons: [],
      inputs: [
        { name: 'repo' },
        { name: 'prompt' },
        { name: 'pipeline', options: ['medium', 'large', 'moonshot'] },
      ],
    },
  ],
  repoStatus: [
    {
      name: 'signal-lab',
      publishable: true,
      touched: true,
      prUrl: 'https://github.com/example/signal-lab/pull/42',
      freshness: 'in sync',
    },
    {
      name: 'orchestrator-core',
      publishable: true,
      touched: false,
      prUrl: 'https://github.com/example/orchestrator-core/pull/18',
      freshness: 'local changes',
    },
  ],
};

const AFTERCARE_FEATURE_SNAPSHOT: FeatureSnapshot = {
  ...CYCLES_FEATURE_SNAPSHOT,
  name: 'Configure per-phase effort level',
  slug: 'configure-per-phase-effort-level',
  status: 'Published',
  currentPhase: 'Publish',
  pipeline: 'large',
  description: 'Give each orchestration phase an explicit, durable effort level.',
  repos: ['agentic-orchestrator'],
  activeRun: 8,
  setup: {
    status: 'done',
    attempt: 1,
    tasks: [
      {
        key: 'worktree:agentic-orchestrator',
        kind: 'worktree',
        label: 'Create worktree',
        repo: 'agentic-orchestrator',
        branch: 'feature/configure-per-phase-effort-level',
        status: 'done',
        attempt: 1,
      },
    ],
  },
  reviewGate: {
    reviewingGate: false,
    reviewFixing: false,
    validatingPlan: false,
    validatorStatuses: {},
  },
  actions: [
    { id: 'rebase', enabled: true, disabledReasons: [] },
    {
      id: 'refactor',
      enabled: true,
      disabledReasons: [],
      inputs: [
        { name: 'repo' },
        { name: 'prompt' },
        { name: 'pipeline', options: ['medium', 'large', 'moonshot'] },
      ],
    },
    { id: 'review-feedback', enabled: true, disabledReasons: [] },
    {
      id: 'publish',
      enabled: false,
      disabledReasons: [{ code: 'already_published', message: 'Already published.' }],
    },
    { id: 'cleanup', enabled: true, disabledReasons: [] },
    { id: 'mark-done', enabled: true, disabledReasons: [] },
    { id: 'rewind', enabled: true, disabledReasons: [] },
  ],
  repoStatus: [
    {
      name: 'agentic-orchestrator',
      publishable: true,
      touched: true,
      prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
      freshness: 'in sync',
    },
  ],
};

const RECOVERY_ITEMS: RecoveryItemView[] = [
  {
    key: 'feature-alpha:signal-lab',
    featureId: 'alpha1234ef567890',
    featureName: 'Alpha Feature',
    repoName: 'signal-lab',
    phase: 'implement',
    iteration: 3,
    pid: 12345,
    processAlive: true,
    error: {
      code: 'orphan_session_live',
      class: 'needs_action',
      title: 'Orphaned session running',
      summary:
        'The Implement phase at iteration 3 is still running outside Agentico\'s supervision in repository "signal-lab".',
      remediation: {
        hint: 'Resume the session to bring it back under supervision, or kill it.',
        actions: ['resume'],
      },
      context: { phase: { name: 'implement', iteration: 3 } },
    },
    logAvailable: true,
    allowedActions: ['resume', 'kill'],
    defaultAction: 'resume',
  },
  {
    key: 'feature-beta:orchestrator-core',
    featureId: 'beta1234ef567890',
    featureName: 'Beta Feature',
    repoName: 'orchestrator-core',
    phase: 'implement',
    iteration: 1,
    pid: 0,
    processAlive: false,
    error: {
      code: 'orphan_session_stale',
      class: 'needs_action',
      title: 'Orphaned session state',
      summary:
        'The Implement phase at iteration 1 left recovery state behind with no process running in repository "orchestrator-core".',
      remediation: {
        hint: 'Resume to relaunch the phase where it stopped, or kill to discard the state.',
        actions: ['resume'],
      },
      context: { phase: { name: 'implement', iteration: 1 } },
    },
    logAvailable: true,
    allowedActions: ['resume', 'kill'],
    defaultAction: 'resume',
  },
];

const BULK_PREVIEW_DATA = {
  previewId: 'bulk-preview-001',
  eligible: [
    {
      featureId: 'alpha1234ef567890',
      featureName: 'Alpha Feature',
      action: 'resume' as const,
      enabled: true,
      repos: ['signal-lab'],
    },
    {
      featureId: 'gamma1234ef567890',
      featureName: 'Gamma Feature',
      action: 'retry' as const,
      enabled: true,
      repos: ['orchestrator-core'],
    },
    {
      featureId: 'epsilon1234ef567890',
      featureName: 'Epsilon Feature',
      action: 'resume' as const,
      enabled: true,
      repos: ['data-platform'],
    },
  ],
  excluded: [
    {
      featureId: 'beta1234ef567890',
      featureName: 'Beta Feature',
      action: 'resume' as const,
      enabled: false,
      disabledReason: 'Pause this feature first to resume it.',
    },
    {
      featureId: 'delta1234ef567890',
      featureName: 'Delta Feature',
      action: 'retry' as const,
      enabled: false,
      disabledReason: 'This feature has not failed, so retry is not available.',
    },
  ],
};

const REWIND_PREVIEW = {
  eligible: true,
  sourceRunNumber: 8,
  sourceRevision: 'a1b2c3d4e5f6',
  targetPhase: 'implement',
  effectivePhase: 'Implement',
  roadmapPhase: 2,
  validPhases: [
    { phase: 'inquire' },
    { phase: 'research' },
    { phase: 'design' },
    { phase: 'plan' },
    { phase: 'implement', escalatesTo: 'Implement', overridePhase: 'Implement' },
  ],
  validRoadmapPhases: [1, 2, 3, 4],
  upgradePipelineOptions: ['medium', 'large', 'moonshot'],
  carriedPhases: ['inquire', 'research', 'design', 'roadmap', 'plan', 'phase-01/plan'],
  carriedFromRun: 7,
  prConsequences: [
    { repo: 'signal-lab', prUrl: 'https://github.com/example/signal-lab/pull/42' },
    { repo: 'orchestrator-core', prUrl: 'https://github.com/example/orchestrator-core/pull/18' },
  ],
  worktreeConsequences: [
    { repo: 'signal-lab', resetKind: 'anchor' as const },
    { repo: 'orchestrator-core', resetKind: 'anchor' as const },
  ],
  backupBranchRepos: ['signal-lab', 'orchestrator-core'],
  validationFindings: [],
};

const REWIND_RESULT: FeatureActionResult = {
  featureId: 'abcd1234ef567890',
  action: 'rewind',
  result: 'rewound',
  sourceRunNumber: 8,
  newRunNumber: 9,
  warnings: [
    {
      code: 'rewind_worktree_reset',
      class: 'warning',
      title: 'Worktree reset to anchor',
      summary:
        'Branch feature/history-and-rewind on signal-lab was force-reset to anchor abc123; the previous tip is preserved as backup branch feature/history-and-rewind-v8.',
    },
    {
      code: 'rewind_pr_close',
      class: 'warning',
      title: 'Pull request will close',
      summary: 'PR #42 on signal-lab will be closed automatically by the rewind.',
    },
  ],
};

const READY_SNAPSHOT: ReadinessSnapshot = {
  ready: true,
  probedAt: '2026-07-17T10:00:00Z',
  providers: [{ name: 'claude', installed: true, version: '2.1.0', ready: true }],
  models: { available: true, models: ['claude-sonnet-4-5'] },
  configuration: { valid: true },
  workspaceRoots: [{ path: '/work/space', valid: true, cloneEligible: true }],
  repositories: [
    { name: 'signal-lab', path: '/work/space/signal-lab', valid: true, featureReady: true },
    {
      name: 'orchestrator-core',
      path: '/work/space/orchestrator-core',
      valid: true,
      featureReady: true,
    },
  ],
  issues: [],
};

/*
 * Repository-preparation scenes (`?prep=`): `folders` picks a folder that
 * holds several repositories, one without commits; `empty` picks an empty
 * folder whose initialization leaves an unverified temporary parent; `clone`
 * starts a clone that keeps running so Confirm waits for it.
 */
type PrepScene = 'folders' | 'empty' | 'clone' | 'unset';

function prepScene(): PrepScene {
  const value = new URLSearchParams(window.location.search).get('prep');
  return value === 'folders' || value === 'empty' || value === 'clone' ? value : 'unset';
}

function prepRepository(name: string, path: string, index: number, featureReady = true) {
  return {
    name,
    path,
    valid: true,
    featureReady,
    identity: { path, commonDir: `${path}/.git`, device: '16777234', inode: String(5200 + index) },
  };
}

const PREP_BASE = (READY_SNAPSHOT.repositories ?? []).map((repo, index) =>
  prepRepository(repo.name, repo.path, index),
);
const PREP_FOLDER = '/Users/sam/code/platform-services-with-a-rather-long-folder-name';
const PREP_EMPTY = '/Users/sam/code/new-idea';

function prepSnapshot(roots: string[], extra: ReturnType<typeof prepRepository>[]) {
  return {
    ...READY_SNAPSHOT,
    workspaceRoots: [
      ...(READY_SNAPSHOT.workspaceRoots ?? []),
      ...roots.map((path) => ({ path, valid: true, cloneEligible: true })),
    ],
    repositories: [...PREP_BASE, ...extra],
  };
}

const PREP_FOLDER_SNAPSHOT = prepSnapshot(
  [PREP_FOLDER],
  [
    prepRepository('billing-api', `${PREP_FOLDER}/billing-api`, 10),
    prepRepository('billing-web', `${PREP_FOLDER}/clients/billing-web`, 11),
    prepRepository('ledger-tools', `${PREP_FOLDER}/ledger-tools`, 12, false),
    prepRepository('notifications', `${PREP_FOLDER}/notifications`, 13),
  ],
);
const PREP_EMPTY_SNAPSHOT = prepSnapshot([PREP_EMPTY], []);
const PREP_INITIALIZED_SNAPSHOT = prepSnapshot(
  [PREP_EMPTY, '/Users/sam/code'],
  [
    prepRepository('new-idea', PREP_EMPTY, 20),
    prepRepository('old-sketch', '/Users/sam/code/old-sketch', 21),
  ],
);

function prepClone(idempotencyKey: string) {
  return {
    id: 'clone-prep-1',
    state: 'running' as const,
    stage: 'transferring' as const,
    progress: 'Receiving objects: 64% (1203/1880)',
    remoteUrl: 'https://git.example.com/acme/search-indexer.git',
    rootPath: '/work/space',
    destination: 'search-indexer',
    destinationPath: '/work/space/search-indexer',
    idempotencyKey,
    cancelRequested: false,
    createdAt: '2026-12-14T10:00:00Z',
    updatedAt: '2026-12-14T10:00:05Z',
  };
}

/** Overrides the preparation calls for a `?prep=` scene; empty otherwise. */
function prepOverrides(): Partial<AgenticoApi> {
  const scene = prepScene();
  if (scene === 'unset') return {};
  let initialized = false;
  let clone: ReturnType<typeof prepClone> | null = null;
  return {
    getReadiness: () =>
      Promise.resolve(
        scene === 'folders'
          ? PREP_FOLDER_SNAPSHOT
          : scene === 'empty'
            ? initialized
              ? PREP_INITIALIZED_SNAPSHOT
              : PREP_EMPTY_SNAPSHOT
            : prepSnapshot([], []),
      ),
    pickWorkspaceDirectory: () =>
      Promise.resolve({ path: scene === 'folders' ? PREP_FOLDER : PREP_EMPTY } as PickedDirectory),
    addWorkspaceRoot: (path: string) =>
      Promise.resolve(
        scene === 'folders'
          ? PREP_FOLDER_SNAPSHOT
          : path === '/Users/sam/code' || initialized
            ? PREP_INITIALIZED_SNAPSHOT
            : PREP_EMPTY_SNAPSHOT,
      ),
    initRepository: () => {
      initialized = true;
      return Promise.resolve(PREP_INITIALIZED_SNAPSHOT);
    },
    removeWorkspaceRoot: () => Promise.reject(new Error('The request timed out.')),
    startClone: (input) => {
      clone = prepClone(input.idempotencyKey);
      return Promise.resolve(clone);
    },
    getCloneOperation: () =>
      clone === null ? Promise.reject(new Error('unknown')) : Promise.resolve(clone),
    listCloneOperations: () => Promise.resolve({ operations: clone === null ? [] : [clone] }),
  } as Partial<AgenticoApi>;
}

/** The mock server's identity key; per-server shell prefs are keyed on it. */
const SERVER_KEY = 'a'.repeat(64);

const CONNECTION_STATE: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected to runtime.',
  ownership: 'app-owned',
  kind: 'local',
  serverKey: SERVER_KEY,
  serverBuild: { version: '0.1.0', revision: '51e2a666cc81176e2fb24d9d8c54c840c2369936' },
};

/** Live run transcript with tool activity and bounded file-change diffs. */
const RUN_SESSION_TRANSCRIPT: SessionTranscript['messages'] = [
  {
    index: 0,
    role: 'assistant',
    type: 'text',
    text: 'Wiring the streamed preview into the cockpit so file changes surface as diffs.',
  },
  {
    index: 1,
    role: 'assistant',
    type: 'tool_use',
    tool: 'Edit',
    redacted: true,
    fileChange: {
      path: 'src/renderer/app.tsx',
      operation: 'update',
      detail:
        '- const preview = usePolledPreview(featureId);\n+ const preview = useStreamedPreview(featureId);\n+ const transcript = preview?.transcript ?? [];',
    },
  },
  { index: 2, role: 'system', type: 'tool_progress', tool: 'Write', redacted: true },
  {
    index: 3,
    role: 'assistant',
    type: 'tool_use',
    tool: 'Write',
    redacted: true,
    fileChange: {
      path: 'src/renderer/preview/stream.ts',
      operation: 'write',
      detail:
        '+ export function useStreamedPreview(featureId: string) {\n+   const [preview, setPreview] = useState<LivePreviewView | null>(null);\n+   useEffect(() => subscribePreview(featureId, setPreview), [featureId]);\n+   return preview;\n+ }',
    },
  },
  {
    index: 4,
    role: 'assistant',
    type: 'text',
    text: 'The live preview now streams each file change with a capped diff view.',
  },
];

export const FEATURE_QUESTION_ITEM = {
  kind: 'questions',
  id: 'ask-feature-direction',
  featureId: 'abcd1234ef567890',
  sessionId: 'sess-impl-03',
  phase: 'Design',
  waitingSince: '2026-07-29T16:00:00Z',
  questions: [
    {
      index: 1,
      question:
        'For the agentic-orchestrator project, which overall direction should guide the next major investment while preserving the reliability of the existing orchestration engine, keeping the desktop experience understandable during long-running agent work, and giving maintainers enough evidence to distinguish a genuinely useful workflow improvement from a visually attractive change that adds operational complexity without improving completion quality? The answer should also account for teams adopting the tool gradually, repositories with different verification costs, and operators who need to recover interrupted work without reconstructing hidden runtime context.',
      header: 'Project direction',
      multiSelect: false,
      options: [
        {
          label: 'Harden the review pipeline (Recommended)',
          description:
            'Double down on the recently added multi-axis review workflow by making evidence collection more consistent, tightening the handoff between implementation and review, and ensuring that a partially successful verification run leaves enough structured context for the next agent to resume without repeating expensive work. This direction would also clarify which findings block progression, which can be acknowledged with evidence, and how a resumed reviewer distinguishes newly introduced regressions from findings that were already evaluated in an earlier iteration.',
          confidence: 0.86,
        },
        {
          label: 'Build user-facing features',
          description:
            'Shift focus toward capabilities that operators can see and control directly in the desktop application, including clearer intervention points, stronger progress communication, and focused workflows that turn complex runtime state into decisions a person can make quickly without learning the internal protocol.',
          confidence: 0.68,
        },
        {
          label: 'Invest in runtime resilience',
          description:
            'Prioritize process supervision, recovery, and deterministic state convergence so interrupted work can be diagnosed and resumed safely across app restarts, provider failures, and repository-level conflicts while preserving the exact evidence needed for a trustworthy audit trail.',
          confidence: 0.73,
        },
        {
          label: 'Simplify the platform surface',
          description:
            'Consolidate overlapping controls and retire low-value presentation layers so the product exposes fewer concepts, keeps the strongest workflows prominent, and reduces the amount of renderer and orchestration code maintainers must reason about during future changes.',
          confidence: 0.59,
        },
      ],
    },
  ],
} satisfies AttentionSnapshot['items'][number];
const FEATURE_QUESTION = FEATURE_QUESTION_ITEM.questions[0]!;

/** A never-launched supervisor conversation; capture scenes do not stream it. */
const SUPERVISOR_STATE: SupervisorState = {
  contextUsage: null,
  conversationId: 'supervisor-conversation-1',
  generation: 0,
  sessionId: '',
  lifecycle: 'stopped',
  lastTurnOutcome: 'none',
  interruptedBy: 'none',
  settings: { harness: '', model: '', effort: '' },
  effectiveModel: '',
  permissionMode: { requested: 'default', effective: '', restrictedByPolicy: false },
  pendingRequests: [],
  headSeq: 0,
  streamEpoch: 'supervisor-epoch-1',
};

/**
 * `?supervisor=` picks the Supervisor scene: `unset` (the default) names the
 * setup step; `chosen` asks the welcome's question; `returning` is a
 * finished conversation with the margin's paired strokes; `waiting` holds a
 * permission request; `sending` never settles a send, so the first-send
 * handoff can be captured in motion; `reject` keeps a send open until the
 * spec calls `window.__rejectSupervisorSend()`; `running` is the returning
 * conversation with a turn still working, so follow-ups queue.
 *
 * Directing-a-turn scenes (queue rows are seeded through the session
 * handoff, see `captureSessionHandoff`): `holds` is a running turn whose
 * queue carries a stop-failed, a task-review, a provider-held and a failed
 * delivery row; `held-stopped` and `held-paused` are an idle conversation
 * whose queue waits behind a stopped or restart-cut turn; `stress` is a
 * running turn with twelve long queued rows; `pending-model` and
 * `pending-harness` are running turns with a change waiting for the turn to
 * end; `switch-failed` is a rolled-back harness switch; `background` is a
 * running turn with background work; `context-high` is an idle conversation
 * at 82 % context with a compaction notice.
 */
type CaptureSupervisorScene =
  | 'unset'
  | 'chosen'
  | 'returning'
  | 'running'
  | 'waiting'
  | 'sending'
  | 'reject'
  | 'holds'
  | 'held-stopped'
  | 'held-paused'
  | 'stress'
  | 'pending-model'
  | 'pending-harness'
  | 'switch-failed'
  | 'background'
  | 'context-high';

const CAPTURE_SUPERVISOR_SCENES: readonly CaptureSupervisorScene[] = [
  'chosen',
  'returning',
  'running',
  'waiting',
  'sending',
  'reject',
  'holds',
  'held-stopped',
  'held-paused',
  'stress',
  'pending-model',
  'pending-harness',
  'switch-failed',
  'background',
  'context-high',
];

function captureSupervisorScene(): CaptureSupervisorScene {
  const value = new URLSearchParams(window.location.search).get('supervisor');
  return CAPTURE_SUPERVISOR_SCENES.find((scene) => scene === value) ?? 'unset';
}

/** `?catalogue=multi` adds a second and third harness so the chip offers "Switch to …". */
function captureCatalogueVariant(): 'single' | 'multi' | 'long' {
  const value = new URLSearchParams(window.location.search).get('catalogue');
  return value === 'multi' || value === 'long' ? value : 'single';
}

const CAPTURE_SESSION_ID = '__supervisor__.supervisor-conversation-1.1';

const CAPTURE_PERMISSION = {
  kind: 'permission',
  id: 'perm-capture-1',
  sessionId: CAPTURE_SESSION_ID,
  target: 'supervisor',
  toolName: 'Bash',
  summary: 'make test-fast',
  input: { command: 'make test-fast' },
  phase: 'research',
  waitingSince: '2026-10-08T13:58:00.000Z',
} satisfies SupervisorState['pendingRequests'][number];

function captureRecord(
  seq: number,
  role: 'user' | 'assistant',
  text: string,
  extra: Partial<SupervisorRecord> = {},
): SupervisorRecord {
  return {
    seq,
    id: `capture-record-${String(seq)}`,
    conversationId: SUPERVISOR_STATE.conversationId,
    generation: 1,
    turnId: `capture-turn-${String(Math.ceil(seq / 2))}`,
    kind: role,
    visibility: 'content',
    createdAt: '2026-10-08T13:50:00Z',
    messages: [{ index: seq, role, type: 'text', text }],
    ...extra,
  };
}

const RETURNING_RECORDS: SupervisorRecord[] = [
  captureRecord(1, 'user', 'Which features are blocked on review right now?'),
  captureRecord(
    2,
    'assistant',
    'Two features are waiting on you:\n\n- **Sidebar density** — review feedback has 3 unresolved comments.\n- **Release notes** — the delivery plan needs your approval.\n\nEverything else is running or done.',
  ),
  captureRecord(3, 'user', 'Show me the failing check on Sidebar density.'),
  captureRecord(
    4,
    'assistant',
    'The lint step fails on one rule:\n\n```\ndesktop/src/renderer/src/features/WorkspaceShell.tsx:1173:15  error  Unsafe member access .featureByServer on an `any` value  @typescript-eslint/no-unsafe-member-access\n```\n\nI can open a fix as a follow-up once you approve.',
  ),
];

function captureSupervisorState(): SupervisorState {
  const scene = captureSupervisorScene();
  if (scene === 'unset') return SUPERVISOR_STATE;
  const chosen: SupervisorState = {
    ...SUPERVISOR_STATE,
    settings: { harness: 'demo', model: 'demo:builder', effort: 'medium' },
  };
  if (scene === 'returning') {
    return {
      ...chosen,
      generation: 1,
      sessionId: CAPTURE_SESSION_ID,
      lifecycle: 'idle',
      lastTurnOutcome: 'completed',
      headSeq: RETURNING_RECORDS.length,
    };
  }
  if (scene === 'running') {
    return {
      ...chosen,
      generation: 1,
      sessionId: CAPTURE_SESSION_ID,
      lifecycle: 'running',
      lastTurnOutcome: 'completed',
      headSeq: RETURNING_RECORDS.length,
    };
  }
  if (scene === 'waiting') {
    return {
      ...chosen,
      generation: 1,
      sessionId: CAPTURE_SESSION_ID,
      lifecycle: 'waiting_permission',
      pendingRequests: [CAPTURE_PERMISSION],
      headSeq: 2,
    };
  }
  const active: SupervisorState = {
    ...chosen,
    generation: 1,
    sessionId: CAPTURE_SESSION_ID,
    lifecycle: 'running',
    lastTurnOutcome: 'completed',
    headSeq: RETURNING_RECORDS.length,
  };
  if (scene === 'holds' || scene === 'stress') return active;
  if (scene === 'held-stopped' || scene === 'held-paused') {
    return {
      ...active,
      lifecycle: 'idle',
      lastTurnOutcome: 'interrupted',
      interruptedBy: scene === 'held-paused' ? 'shutdown' : 'user',
    };
  }
  if (scene === 'pending-model') {
    return {
      ...active,
      pendingChange: {
        requestId: 'capture-change-1',
        kind: 'model',
        target: { harness: 'demo', model: 'demo:planner', effort: 'medium' },
        requestedAt: '2026-10-08T13:59:00Z',
      },
    };
  }
  if (scene === 'pending-harness') {
    return {
      ...active,
      pendingChange: {
        requestId: 'capture-change-2',
        kind: 'harness',
        target: { harness: 'codex', model: 'gpt-5-codex', effort: '' },
        requestedAt: '2026-10-08T13:59:00Z',
      },
    };
  }
  if (scene === 'switch-failed') {
    return {
      ...active,
      lifecycle: 'failed',
      lastTurnOutcome: 'failed',
      effectiveModel: '',
      failure: {
        ...CAPTURE_SEND_REJECTION,
        attemptedSettings: { harness: 'codex', model: 'gpt-5-codex', effort: '' },
      },
    };
  }
  if (scene === 'background') {
    return {
      ...active,
      backgroundTasks: [
        captureBackgroundTask('task-1', 'Watch CI on Sidebar density', 'running', 'task'),
        captureBackgroundTask('task-2', 'Nightly release-notes digest', 'watching', 'scheduled'),
      ],
    };
  }
  if (scene === 'context-high') {
    return {
      ...active,
      lifecycle: 'idle',
      contextUsage: { percent: 82, usedTokens: 164_000, windowTokens: 200_000 },
      headSeq: RETURNING_RECORDS.length + 1,
    };
  }
  return chosen;
}

function captureBackgroundTask(
  id: string,
  title: string,
  state: 'running' | 'watching',
  kind: 'task' | 'scheduled',
): NonNullable<SupervisorState['backgroundTasks']>[number] {
  return {
    id,
    providerId: `provider-${id}`,
    generation: 1,
    kind,
    title,
    state,
    schedule: kind === 'scheduled' ? 'Every day at 02:00' : '',
    detail: state === 'running' ? 'Polling the lint job' : 'Next run tonight',
    startedAt: '2026-10-08T13:40:00Z',
    updatedAt: '2026-10-08T13:59:00Z',
    expiresAt: '',
  };
}

const EMPTY_CAPTURE_ITEMS = {
  images: [],
  attachments: [],
  imageUploads: [],
  attachmentUploads: [],
};

function captureQueued(
  id: string,
  text: string,
  extra: Partial<SessionSupervisorDraft['queue'][number]> = {},
): SessionSupervisorDraft['queue'][number] {
  return { id, text, items: EMPTY_CAPTURE_ITEMS, errorReference: null, ...extra };
}

const CAPTURE_DELIVERY_FAILURE = {
  code: 'supervisor_send_failed',
  class: 'blocking',
  title: 'Message not delivered',
  summary: 'The supervisor refused this message. Edit it or send it again.',
} as const;

function captureQueue(scene: CaptureSupervisorScene): SessionSupervisorDraft['queue'] {
  if (scene === 'holds') {
    return [
      captureQueued('q-stop', 'Stop and summarize what you have so far', {
        hold: {
          reason: 'stop-failed',
          detail: 'The supervisor did not answer the stop request in time.',
        },
      }),
      captureQueued('q-task', 'Ask to stop: Watch CI on Sidebar density', {
        hold: { reason: 'task-review' },
      }),
      captureQueued('q-provider', 'Re-run the release notes draft with the new tone', {
        destination: 'claude',
      }),
      captureQueued('q-failed', 'Open a follow-up for the lint fix', {
        failure: CAPTURE_DELIVERY_FAILURE,
      }),
    ];
  }
  if (scene === 'held-stopped' || scene === 'held-paused') {
    return [
      captureQueued('q-1', 'Then rerun the lint step on Sidebar density'),
      captureQueued('q-2', 'Summarize what changed for the release notes'),
    ];
  }
  if (scene === 'stress') {
    return Array.from({ length: 12 }, (_unused, index) =>
      captureQueued(
        `q-${String(index + 1)}`,
        index % 3 === 0
          ? `Follow-up ${String(index + 1)}: compare the release-notes-delivery-plan-for-the-sidebar-density-and-supervisor-direct-redesign-branches and list every unresolved reviewer comment with its file\nSecond line of the message`
          : `Follow-up ${String(index + 1)}: rerun the lint step and report back`,
      ),
    );
  }
  return [];
}

/**
 * The session handoff a reload would restore: the Supervisor queue the
 * directing-a-turn scenes start with. Null for every other scene.
 */
export function captureSessionHandoff(): SessionHandoff | null {
  const queue = captureQueue(captureSupervisorScene());
  // `?draft=images` restores a five-line draft with four images;
  // `?draft=long` a long multi-line draft.
  const draft = new URLSearchParams(window.location.search).get('draft');
  const text =
    draft === 'images'
      ? 'Before the next turn:\n- rerun lint on Sidebar density\n- attach the failing screenshots\n- compare with the release notes plan\n- then summarize in three bullets'
      : draft === 'long'
        ? Array.from(
            { length: 9 },
            (_unused, index) =>
              `Line ${String(index + 1)}: compare the release-notes-delivery-plan-for-the-sidebar-density-and-supervisor-direct-redesign-branches before answering`,
          ).join('\n')
        : '';
  const items =
    draft === 'images'
      ? {
          ...EMPTY_CAPTURE_ITEMS,
          images: [1, 2, 3, 4].map((n) => `/tmp/capture/lint-failure-${String(n)}.png`),
        }
      : EMPTY_CAPTURE_ITEMS;
  if (queue.length === 0 && text === '') return null;
  return {
    generation: 1,
    servers: [],
    drafts: {
      supervisor: [
        {
          serverKey: SERVER_KEY,
          conversationId: SUPERVISOR_STATE.conversationId,
          text,
          errorReference: null,
          items,
          queue,
          inFlight: null,
          orphaned: [],
          failure: null,
          alternate: null,
          handoffConversation: SUPERVISOR_STATE.conversationId,
        },
      ],
      attention: [],
      creation: [],
    },
  };
}

function captureSupervisorTranscript(): SupervisorTranscriptPage {
  const scene = captureSupervisorScene();
  const items =
    scene === 'context-high'
      ? [
          ...RETURNING_RECORDS,
          captureRecord(RETURNING_RECORDS.length + 1, 'assistant', '', {
            kind: 'marker',
            visibility: 'display_only',
            messages: [],
            marker: {
              marker: 'compacted',
              text: '',
              summary:
                'Earlier turns covered the review queue and the Sidebar density lint failure.',
            },
          }),
        ]
      : !['unset', 'chosen', 'waiting', 'sending', 'reject'].includes(scene)
        ? RETURNING_RECORDS
        : scene === 'waiting'
          ? [
              captureRecord(1, 'user', 'Run the fast suite before I hand this off.'),
              captureRecord(2, 'assistant', '', {
                kind: 'permission',
                visibility: 'display_only',
                messages: [
                  {
                    index: 2,
                    role: 'system',
                    type: 'control_request',
                    tool: 'Bash',
                    status: 'pending',
                    redacted: true,
                  },
                ],
                request: {
                  requestId: CAPTURE_PERMISSION.id,
                  toolName: 'Bash',
                  stage: 'requested',
                  outcome: 'pending',
                  summary: 'make test-fast',
                },
              }),
            ]
          : [];
  const lastSeq = items.at(-1)?.seq ?? 0;
  return {
    conversationId: SUPERVISOR_STATE.conversationId,
    items,
    firstSeq: items[0]?.seq ?? 0,
    lastSeq,
    hasMoreBefore: false,
    hasMoreAfter: false,
    headSeq: lastSeq,
  };
}

const CAPTURE_SEND_REJECTION = {
  code: 'supervisor_launch_failed',
  class: 'blocking',
  title: 'Supervisor launch failed',
  summary:
    'The supervisor process could not start. Check the harness installation, then send again.',
} as const;

function captureSendSupervisorMessage(): Promise<never> {
  const scene = captureSupervisorScene();
  if (scene === 'sending') return new Promise<never>(() => undefined);
  if (scene === 'reject') {
    return new Promise<never>((_resolve, reject) => {
      (window as unknown as { __rejectSupervisorSend?: () => void }).__rejectSupervisorSend = () =>
        reject(new Error(CANONICAL_ERROR_MESSAGE_PREFIX + JSON.stringify(CAPTURE_SEND_REJECTION)));
    });
  }
  return Promise.reject(new Error('unavailable in screenshot capture'));
}

/** `?pane=` opens the Settings scene on that pane. */
function captureSettingsPane(): { pane?: SettingsPaneId } {
  const pane = new URLSearchParams(window.location.search).get('pane');
  return pane === null ? {} : { pane: pane as SettingsPaneId };
}

/**
 * The model catalogue: the demo harness alone, or (`?catalogue=multi`) with
 * Claude and Codex beside it, or (`?catalogue=long`) with long display names.
 */
function captureModelCatalogue(): ModelCatalogue {
  const variant = captureCatalogueVariant();
  const long = variant === 'long';
  const demo = [
    {
      id: 'demo:planner',
      displayName: long ? 'Demo Planner Extended Context Preview 2026-10' : 'Demo Planner',
      effortCapabilities: ['low', 'medium', 'high'] as const,
    },
    {
      id: 'demo:builder',
      displayName: long
        ? 'Demo Builder Extended Context Experimental Preview 2026-10'
        : 'Demo Builder',
      effortCapabilities: ['low', 'medium', 'high', 'max'] as const,
    },
  ];
  if (variant === 'single' || variant === 'long') {
    return {
      providerOrder: ['demo'],
      providerModels: {
        demo: demo.map((model) => ({
          ...model,
          effortCapabilities: [...model.effortCapabilities],
        })),
      },
      phaseDefaults: { planning: 'demo:planner' },
      phaseProviderModels: { chat: { demo: ['demo:planner', 'demo:builder'] } },
    };
  }
  return {
    providerOrder: ['demo', 'claude', 'codex'],
    providerModels: {
      demo: demo.map((model) => ({ ...model, effortCapabilities: [...model.effortCapabilities] })),
      claude: [{ id: 'claude-sonnet', displayName: 'Claude Sonnet' }],
      codex: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }],
    },
    phaseDefaults: { planning: 'demo:planner' },
    phaseProviderModels: {
      chat: {
        demo: ['demo:planner', 'demo:builder'],
        claude: ['claude-sonnet'],
        codex: ['gpt-5-codex'],
      },
    },
  };
}

function makeMockApi(
  scene: string,
  listeners: Set<(event: AppEvent) => void>,
  sessionOutputListeners: Set<(event: SessionOutputEvent) => void>,
): AgenticoApi {
  const requestedTheme = requestedCaptureTheme();
  let theme: ThemeInfo = { preference: requestedTheme, resolved: requestedTheme };
  const appEventListeners = listeners;
  const routeListeners = new Set<(event: AppRouteEvent) => void>();
  const connectionListeners = new Set<(state: ConnectionState) => void>();
  let currentSettings: Settings = {
    ...defaultSettings(),
    theme: requestedTheme,
    settingsWindow: { ...defaultSettingsWindowPrefs(), ...captureSettingsPane() },
    shell: {
      // Overview lanes open on Overview; every other scene restores the demo
      // feature, as the app does for the last-selected feature.
      featureByServer: scene === 'overview-lanes' ? {} : { [SERVER_KEY]: 'abcd1234ef567890' },
      sidebarCollapsed: false,
    },
  };

  const api: AgenticoApi = {
    platform: 'darwin',
    windowPurpose: 'main',
    getConnectionStatus: () => Promise.resolve(CONNECTION_STATE),
    retryConnection: () => Promise.resolve(CONNECTION_STATE),
    restartConnection: () => Promise.resolve(CONNECTION_STATE),
    chooseConnectionServer: () => Promise.resolve(CONNECTION_STATE),
    switchConnectionServer: () => Promise.resolve(CONNECTION_STATE),
    startLocalRuntime: () => Promise.resolve(CONNECTION_STATE),
    listServers: () => Promise.resolve({ rows: [] }),
    probeServers: () => Promise.resolve({ rows: [] }),
    addRemoteServer: () => Promise.reject(new Error('addRemoteServer not available in capture')),
    removeServer: () => Promise.reject(new Error('removeServer not available in capture')),
    getServerTokenStatus: () =>
      Promise.reject(new Error('getServerTokenStatus not available in capture')),
    renewRemoteServer: () =>
      Promise.reject(new Error('renewRemoteServer not available in capture')),
    getRuntimeFolderStatus: () =>
      Promise.reject(new Error('getRuntimeFolderStatus not available in capture')),
    setRuntimeFolder: () => Promise.reject(new Error('setRuntimeFolder not available in capture')),
    checkRuntimeRestart: () =>
      Promise.reject(new Error('checkRuntimeRestart not available in capture')),
    applyRuntimeRestart: () =>
      Promise.reject(new Error('applyRuntimeRestart not available in capture')),
    onServersChanged: () => () => {},
    onConnectionChanged: (listener) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    onRouteRequest: (listener) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
    getSettings: () => Promise.resolve(currentSettings),
    updateSettings: (patch) => {
      const { servers, shell, ...rest } = patch;
      currentSettings = { ...currentSettings, ...rest };
      if (servers !== undefined) {
        currentSettings = {
          ...currentSettings,
          servers: applyServersPatch(currentSettings.servers, servers),
        };
      }
      if (shell !== undefined) {
        currentSettings = {
          ...currentSettings,
          shell: applyShellPatch(currentSettings.shell, shell),
        };
      }
      return Promise.resolve(currentSettings);
    },
    openSettingsWindow: () => Promise.resolve({ opened: true }),
    getThemePreference: () => Promise.resolve(theme),
    setThemePreference: (preference) => {
      theme = { preference, resolved: preference === 'system' ? theme.resolved : preference };
      return Promise.resolve(theme);
    },
    getRuntimeReadiness: () => Promise.resolve(READY_SNAPSHOT),
    refreshRuntimeReadiness: () => Promise.resolve(READY_SNAPSHOT),
    getReadiness: () => Promise.resolve(READY_SNAPSHOT),
    refreshReadiness: () => Promise.resolve(READY_SNAPSHOT),
    pickWorkspaceDirectory: () => Promise.resolve({ path: null } as PickedDirectory),
    addWorkspaceRoot: () => Promise.resolve(READY_SNAPSHOT),
    removeWorkspaceRoot: () => Promise.resolve(READY_SNAPSHOT),
    reorderWorkspaceRoots: () => Promise.resolve(READY_SNAPSHOT),
    initRepository: () => Promise.resolve(READY_SNAPSHOT),
    startClone: () => Promise.reject(new Error('unused')),
    getCloneOperation: () => Promise.reject(new Error('unused')),
    listCloneOperations: () => Promise.resolve({ operations: [] }),
    cancelCloneOperation: () => Promise.reject(new Error('unused')),
    retryCloneCleanup: () => Promise.reject(new Error('unused')),
    retryCloneOperation: () => Promise.reject(new Error('unused')),
    createRepository: () => Promise.reject(new Error('unused')),
    initializeRepository: () => Promise.reject(new Error('unused')),
    listRepositories: () => Promise.resolve(READY_SNAPSHOT.repositories),
    listFeatures: () =>
      Promise.resolve({
        features: scene === 'overview-lanes' ? OVERVIEW_LANE_SUMMARY : FEATURE_SUMMARY,
        warnings: [],
      }),
    getFeature: (featureId: string) => {
      if (scene === 'overview-lanes') {
        const snapshot = OVERVIEW_LANE_SNAPSHOTS[featureId];
        if (snapshot !== undefined) {
          return Promise.resolve(snapshot);
        }
      }
      if (scene.startsWith('aftercare')) {
        return Promise.resolve(AFTERCARE_FEATURE_SNAPSHOT);
      }
      if (scene === 'cockpit-first-view') {
        return Promise.resolve(firstViewSnapshot());
      }
      return Promise.resolve(FEATURE_SNAPSHOT);
    },
    createFeature: () => Promise.resolve({ featureId: 'abcd1234ef567890' } as CreateFeatureResult),
    dispatchFeatureSetup: () => Promise.resolve({ result: 'setup_started' } as SetupDispatchResult),
    dispatchFeatureAction: ({ action, featureId }) =>
      Promise.resolve({ featureId, action, result: 'started' }),
    getAttention: () => Promise.resolve({ items: [] } as AttentionSnapshot),
    answerPermission: () => Promise.resolve({ result: 'submitted' } as AttentionActionResult),
    answerQuestions: () => Promise.resolve({ result: 'submitted' } as AttentionActionResult),
    sendHelp: () => Promise.resolve({ result: 'submitted' } as AttentionActionResult),
    listSessions: () => Promise.resolve(SESSIONS),
    getSession: (sessionId) => {
      const summary = SESSIONS.find((s) => s.id === sessionId);
      if (!summary) return Promise.reject(new Error('not_found: session not found'));
      return Promise.resolve({
        ...summary,
        transcriptCursor: { total: 0, start: 0, end: 0 },
        pendingControlCount: 0,
        canAttach: false,
        logAvailable: false,
      } as SessionDetail);
    },
    getSessionTranscript: ({ sessionId }) =>
      Promise.resolve(
        scene === 'feature-question'
          ? ({
              sessionId,
              cursor: {
                total: RUN_SESSION_TRANSCRIPT.length + 1,
                start: 0,
                end: RUN_SESSION_TRANSCRIPT.length + 1,
              },
              messages: [
                ...RUN_SESSION_TRANSCRIPT,
                {
                  index: RUN_SESSION_TRANSCRIPT.length,
                  role: 'assistant',
                  type: 'text',
                  text: [
                    FEATURE_QUESTION.question,
                    '',
                    ...FEATURE_QUESTION.options.map(
                      (option, index) =>
                        `${index + 1}. ${option.label}${index === 0 && !/\(Recommended\)$/i.test(option.label) ? ' (Recommended)' : ''} [confidence: ${option.confidence?.toFixed(2)}]`,
                    ),
                  ].join('\n'),
                },
              ],
            } as SessionTranscript)
          : ({
              sessionId,
              cursor: {
                total: RUN_SESSION_TRANSCRIPT.length,
                start: 0,
                end: RUN_SESSION_TRANSCRIPT.length,
              },
              messages: RUN_SESSION_TRANSCRIPT,
            } as SessionTranscript),
      ),
    openSessionOutput: () =>
      Promise.resolve({ subscriptionId: 'subscription-1' } as SessionOutputOpenResult),
    cancelSessionOutput: () => Promise.resolve(true),
    onSessionOutput: (listener) => {
      sessionOutputListeners.add(listener);
      return () => sessionOutputListeners.delete(listener);
    },
    getSupervisorState: () => Promise.resolve(captureSupervisorState()),
    updateSupervisorSettings: (request) =>
      Promise.resolve({
        ...SUPERVISOR_STATE,
        settings: {
          harness: request.harness,
          model: request.model ?? SUPERVISOR_STATE.settings.model,
          effort: request.effort ?? '',
        },
      }),
    cancelSupervisorPendingChange: () => Promise.resolve(SUPERVISOR_STATE),
    dismissSupervisorPersistFailure: () => Promise.resolve(SUPERVISOR_STATE),
    getSupervisorTranscript: () => Promise.resolve(captureSupervisorTranscript()),
    sendSupervisorMessage: captureSendSupervisorMessage,
    interruptSupervisor: () => Promise.resolve({ result: 'not_active', state: SUPERVISOR_STATE }),
    endSupervisor: () => Promise.resolve({ result: 'not_active', state: SUPERVISOR_STATE }),
    resetSupervisor: () =>
      Promise.resolve({
        result: 'noop',
        previousConversationId: SUPERVISOR_STATE.conversationId,
        state: SUPERVISOR_STATE,
      }),
    onSupervisorEvent: () => () => undefined,
    onWindowFocusChanged: () => () => undefined,
    getCreationDefaults: () =>
      Promise.resolve({
        repositories: READY_SNAPSHOT.repositories!.map((r, index) => ({
          ...r,
          valid: true,
          identity: {
            path: r.path,
            commonDir: `${r.path}/.git`,
            device: '16777234',
            inode: String(4242 + index),
          },
        })),
        workspaceRoots: READY_SNAPSHOT.workspaceRoots ?? [],
        defaults: {
          pipeline: 'large',
          inquireness: 'medium',
          models: [],
          effort: [],
          useCurrentBranch: false,
          checkpoints: {
            inquiryReview: true,
            researchReview: false,
            designReview: true,
            roadmapReview: true,
            phasePlanReview: true,
            manualPublish: true,
            draftPublish: true,
          },
        },
      } as CreationDefaults),
    inspectRepositorySources: (request) =>
      Promise.resolve({
        repositories: request.repositories.map((repository) => ({
          ...repository,
          mode: request.mode,
          kind: 'branch' as const,
          branch: 'main',
          observedSha: 'a'.repeat(40),
        })),
      }),
    checkRepositoryOriginStatus: (request) =>
      Promise.resolve({
        repositories: request.repositories.map((repository) => ({
          ...repository,
          mode: request.mode,
          kind: 'branch' as const,
          branch: 'main',
          localSha: 'a'.repeat(40),
          originBranch: 'main',
          status: 'up_to_date' as const,
          checkedAt: '2026-09-09T10:00:00.000Z',
        })),
      }),
    updateRepositorySource: (request) =>
      Promise.resolve({
        result: 'already_up_to_date' as const,
        repoKey: request.repoKey,
        identity: request.identity,
        mode: request.mode,
        branch: request.branch,
        originBranch: request.originBranch,
        localSha: request.expectedLocalSha,
      } as RepositoryUpdateSourceResult),
    reconcileSourceUpdate: (request) =>
      Promise.resolve({
        outcome: 'original_tip_remains' as const,
        repoKey: request.repoKey,
        identity: request.identity,
        mode: request.mode,
        branch: request.branch,
        originBranch: request.originBranch,
        localSha: request.expectedLocalSha,
      } as RepositorySourceReconcileResult),
    // Screenshot scenes never attach files; keep the picker inert.
    pickCreationFiles: () => Promise.resolve({ paths: [] }),
    readClipboardImage: () => Promise.resolve({ paths: [] }),
    importDroppedCreationFiles: () => ({ paths: [] }),
    // Screenshot scenes never exercise the remote upload path; keep it inert.
    uploadCreationFiles: () => Promise.resolve({ results: [] }),
    searchCreationFiles: (request) =>
      Promise.resolve({
        requestId: request.requestId,
        files: [],
        truncated: false,
        cancelled: false,
      }),
    cancelCreationFileSearch: () => Promise.resolve(false),
    loadLocalReviewDraft: () => Promise.resolve(null),
    saveLocalReviewDraft: () => Promise.reject(new Error('unused')),
    discardLocalReviewDraft: () => Promise.resolve(false),
    listOperationChecks: () => Promise.resolve([]),
    recordOperationCheck: (request) =>
      Promise.resolve({ ...request, recordedAt: new Date(0).toISOString(), status: 'pending' }),
    updateOperationCheck: () => Promise.resolve(null),
    clearOperationCheck: () => Promise.resolve(true),
    listPublishLocks: () => Promise.resolve([]),
    lockPublish: () => Promise.resolve(true),
    readReview: () => Promise.reject(new Error('unused')),
    openReview: () => Promise.reject(new Error('unused')),
    saveReview: () => Promise.reject(new Error('unused')),
    validateReview: () => Promise.reject(new Error('unused')),
    decideReview: () => Promise.reject(new Error('unused')),
    getFeatureConfig: () =>
      Promise.resolve({
        featureId: 'feat-demo',
        current: DEMO_FEATURE_CONFIG,
        defaults: DEMO_FEATURE_CONFIG,
        manualPublishAvailable: true,
      }),
    updateFeatureConfig: () => Promise.reject(new Error('unused')),
    getWorkspaceDefaults: () =>
      Promise.resolve({
        models: { planning: 'demo:planner' },
        effort: { planning: 'high' },
        inquireness: 'medium' as const,
        checkpoints: DEMO_FEATURE_CONFIG.checkpoints,
        pipeline: 'large',
        muteFeatureInput: false,
        automaticReviewEnabled: true,
      }),
    updateWorkspaceDefaults: () => Promise.reject(new Error('unused')),
    readFeatureConfigTarget: async ({ featureId }) => ({
      binding: { serverKey: 'local', generation: 1 },
      featureId,
      featureName: 'Demo feature',
      activeRun: 1,
      snapshot: { ...(await api.getFeatureConfig(featureId)), featureId },
      workspace: await api.getWorkspaceDefaults(),
      readAt: 0,
    }),
    saveFeatureConfigTarget: () => Promise.reject(new Error('unused')),
    readWorkspaceDefaultsTarget: async () => ({
      binding: { serverKey: 'local', generation: 1 },
      defaults: await api.getWorkspaceDefaults(),
      readAt: 0,
    }),
    saveWorkspaceDefaultsTarget: () => Promise.reject(new Error('unused')),
    getModelCatalogue: () => Promise.resolve(captureModelCatalogue()),
    refreshProviderModels: () =>
      Promise.resolve({
        readiness: READY_SNAPSHOT,
        catalogue: {
          providerOrder: ['demo'],
          providerModels: {
            demo: [{ id: 'demo:planner', displayName: 'Demo Planner' }],
          },
          phaseDefaults: { planning: 'demo:planner' },
          phaseProviderModels: {},
        },
      }),
    listRuns: ({ page, pageSize }) => {
      const ps = pageSize ?? 20;
      const p = page ?? 1;
      const total = SEALED_RUNS.length;
      const totalPages = Math.ceil(total / ps);
      const start = (p - 1) * ps;
      const runs = SEALED_RUNS.slice(start, start + ps);
      return Promise.resolve({
        runs,
        page: p,
        pageSize: ps,
        total,
        totalPages,
      } as RunListResult);
    },
    getRun: ({ runNumber }) => {
      if (scene.startsWith('aftercare')) {
        return Promise.resolve({
          ...RUN_DETAIL,
          runNumber,
          artifactCount: 5,
          timing: { totalSeconds: 14700, byPhase: RUN_DETAIL.timing?.byPhase ?? {} },
          cost: { totalUsd: 95.18, byPhase: RUN_DETAIL.cost?.byPhase ?? {} },
        } as RunDetailView);
      }
      const summary = SEALED_RUNS.find((r) => r.runNumber === runNumber);
      // The active (non-sealed) run still carries per-phase timing/cost detail.
      if (summary === undefined) {
        return Promise.resolve({ ...RUN_DETAIL, runNumber } as RunDetailView);
      }
      return Promise.resolve({
        ...RUN_DETAIL,
        ...summary,
        rewindTarget: summary.currentPhase,
        ...(summary.roadmapPhase !== undefined ? { rewindRoadmapPhase: summary.roadmapPhase } : {}),
      } as RunDetailView);
    },
    listRunSessions: ({ runNumber }) =>
      Promise.resolve({
        runNumber,
        sessions: SESSIONS,
      } as RunSessionsListResult),
    getLivePreview: (featureId) =>
      Promise.resolve({
        featureId,
        activity: 'Inspecting the current implementation run',
        contextPercentage: 42,
        totalSeconds: 73,
        totalUsd: 0.12,
        session: {
          id: 'sess-impl-live',
          featureId,
          runNumber: 8,
          phase: 'Implement',
          kind: 'implement',
          status: 'running',
          startedAt: '2026-07-19T14:20:00Z',
          model: 'claude-sonnet-5',
          taskActivities: [
            {
              taskId: 'task-live-review',
              description: 'Inspect renderer state',
              state: 'running',
              lastToolName: 'Read',
              lastPath: 'src/renderer/app.tsx',
              startedAt: '2026-07-19T14:20:05Z',
              updatedAt: '2026-07-19T14:20:30Z',
            },
          ],
          runningTaskCount: 1,
          usage: {},
        },
        transcript: [
          {
            index: 0,
            role: 'assistant',
            type: 'tool_use',
            tool: 'Read',
            text: 'src/renderer/app.tsx',
          },
          {
            index: 1,
            role: 'assistant',
            type: 'tool_use',
            tool: 'Edit',
            redacted: true,
            fileChange: {
              path: 'src/renderer/app.tsx',
              operation: 'update',
              detail:
                '- const preview = usePolledPreview(featureId);\n+ const preview = useStreamedPreview(featureId);\n+ const transcript = preview?.transcript ?? [];',
            },
          },
          {
            index: 2,
            role: 'assistant',
            type: 'tool_use',
            tool: 'Write',
            redacted: true,
            fileChange: {
              path: 'src/renderer/preview/stream.ts',
              operation: 'write',
              detail:
                '+ export function useStreamedPreview(featureId: string) {\n+   const [preview, setPreview] = useState<LivePreviewView | null>(null);\n+   useEffect(() => subscribePreview(featureId, setPreview), [featureId]);\n+   return preview;\n+ }',
            },
          },
          {
            index: 3,
            role: 'assistant',
            type: 'text',
            text: 'I updated the live preview to stream the agent transcript directly into the cockpit.',
          },
        ],
      }),
    listRunArtifacts: ({ runNumber }) =>
      Promise.resolve({
        artifacts: RUN_ARTIFACTS.map((a) => ({ ...a, runNumber })),
      } as RunArtifactsListResult),
    listRunLogs: () =>
      Promise.resolve({
        logs: [
          {
            id: 'log-research',
            path: 'research/output.txt',
            size: ARTIFACT_CONTENT.length,
            modifiedAt: '2026-07-20T12:00:00Z',
          },
        ],
      }),
    getRunArtifactContent: ({ artifactId }) =>
      Promise.resolve({
        id: artifactId,
        offset: 0,
        limit: 65536,
        size: ARTIFACT_CONTENT.length,
        text: ARTIFACT_CONTENT,
        truncated: false,
      } as RunTextContent),
    getRunLogContent: ({ logId }) =>
      Promise.resolve({
        id: logId,
        offset: 0,
        limit: 65536,
        size: ARTIFACT_CONTENT.length,
        text: ARTIFACT_CONTENT,
        truncated: false,
      } as RunTextContent),
    getRewindPreview: (request) =>
      Promise.resolve({
        ...REWIND_PREVIEW,
        // Echo the exact choices: only a matching preview authorizes Continue.
        targetPhase: request.targetPhase,
        effectivePhase: request.targetPhase,
        roadmapPhase: request.roadmapPhase,
        upgradePipeline: request.upgradePipeline,
      } as RewindPreviewView),
    executeRewind: () =>
      new Promise((resolve) => {
        setTimeout(() => resolve(REWIND_RESULT), 500);
      }),
    launchRebaseChild: () => {
      if (scene === 'aftercare-rebase-up-to-date') {
        return Promise.reject(
          canonicalRejection({
            code: 'rebase_already_up_to_date',
            class: 'warning',
            title: 'Already up to date',
            summary: 'The feature is already up to date with its rebase targets.',
          }),
        );
      }
      return Promise.resolve({
        childId: 'child1234ef567890',
        parentId: 'abcd1234ef567890',
        result: 'created',
      });
    },
    launchRefactorChild: () =>
      Promise.resolve({
        childId: 'child1234ef567890',
        parentId: 'abcd1234ef567890',
        result: 'created',
      }),
    discardRefactorChild: () =>
      Promise.resolve({
        childId: 'child1234ef567890',
        result: 'discarded',
        status: 'completed' as const,
      }),
    deleteFeatureCascade: () =>
      Promise.resolve({
        featureId: 'abcd1234ef567890',
        operationId: 'delete-1',
        status: 'completed' as const,
        diagnostics: [],
      }),
    fetchReviewFeedback: () =>
      Promise.resolve({
        featureId: 'abcd1234ef567890',
        revision: 1,
        snapshotId: 'snapshot-001',
        repos: scene.startsWith('aftercare')
          ? [
              {
                repo: 'agentic-orchestrator',
                prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
                comments: [
                  {
                    stableRef: 'agentic-orchestrator:review:1',
                    selected: true,
                    repo: 'agentic-orchestrator',
                    id: 1,
                    type: 'review' as const,
                  },
                  {
                    stableRef: 'agentic-orchestrator:issue:2',
                    selected: true,
                    repo: 'agentic-orchestrator',
                    id: 2,
                    type: 'issue' as const,
                  },
                ],
              },
            ]
          : [],
      }),
    updateReviewFeedbackSelection: (request) =>
      Promise.resolve({
        featureId: request.featureId,
        revision: request.expectedRevision + 1,
        repos: [],
      }),
    launchReviewFeedbackChild: () =>
      Promise.resolve({
        childId: 'child1234ef567890',
        parentId: 'abcd1234ef567890',
        result: 'created',
      }),
    scanRecovery: () =>
      Promise.resolve({
        snapshotId: 'recovery-snapshot-001',
        items: RECOVERY_ITEMS,
      }),
    executeRecovery: () => Promise.resolve({ result: 'Action processed.' }),
    readRecoveryLog: () =>
      Promise.resolve({
        id: 'abcd1234ef567890:signal-lab',
        offset: 0,
        limit: 65536,
        size: 220,
        text: '[implement] iteration 3 started\n[model] requesting rebase cycle\n[verification] capability gate requires a decision\n[cycle] rebase paused on gate\n[recovery] orphan process detected (pid 412)\n[recovery] log excerpt available — Resume or Kill.',
        truncated: false,
      }),
    bulkPreview: () => Promise.resolve(BULK_PREVIEW_DATA),
    getUpdates: () => Promise.resolve(readyUpdateState()),
    checkForUpdates: () => Promise.resolve(readyUpdateState()),
    installUpdateWhenIdle: () =>
      Promise.resolve({
        ...readyUpdateState(),
        status: 'scheduled' as const,
        message: 'Update installation is scheduled for the next idle window.',
      }),
    installUpdateNow: () =>
      Promise.resolve({
        ...readyUpdateState(),
        status: 'installing' as const,
        message: 'Restarting to apply the verified update.',
      }),
    restartToUpdate: () =>
      Promise.resolve({
        ...readyUpdateState(),
        status: 'installing' as const,
        message: 'Restarting to apply the verified update.',
      }),
    cancelScheduledUpdate: () => Promise.resolve(readyUpdateState()),
    reportDraftHolds: () => Promise.resolve({ accepted: true }),
    resolveUpdateDraftHold: () =>
      Promise.resolve({ outcome: 'gone' as const, state: readyUpdateState() }),
    completeDraftCapture: () => Promise.resolve({ accepted: true }),
    getServerUpdate: () => Promise.resolve(disabledServerUpdateState()),
    checkServerUpdate: () => Promise.resolve(disabledServerUpdateState()),
    installServerUpdate: () => Promise.resolve(disabledServerUpdateState()),
    cancelServerUpdate: () => Promise.resolve(disabledServerUpdateState()),
    getDiagnostics: () => Promise.resolve(diagnosticsSnapshot()),
    revealDiagnostics: () => Promise.resolve({ ok: true }),
    clearDiagnostics: () =>
      Promise.resolve({
        ...diagnosticsSnapshot(),
        entries: [],
        crashes: [],
        retention: {
          ...diagnosticsSnapshot().retention,
          entryCount: 0,
          crashCount: 0,
          currentBytes: 0,
        },
      }),
    publishUiState: () => Promise.resolve({ accepted: true }),
    getSessionHandoff: () => Promise.resolve({ handoff: captureSessionHandoff() }),
    replaceSessionHandoff: () => Promise.resolve({ accepted: true }),
    setAttentionClickReadiness: () => Promise.resolve({ accepted: true }),
    acknowledgeAttentionClick: () => Promise.resolve({ accepted: true }),
    checkAttentionClick: () => Promise.resolve({ status: 'live' as const }),
    publishSettingsBlocking: () => Promise.resolve({ accepted: true }),
    takeSettingsWindowRequest: () => Promise.resolve({ request: null }),
    onAttentionClick: () => () => {},
    onSettingsCloseRequested: () => () => {},
    onDraftCaptureRequested: () => () => {},
    preflightCompletion: () => {
      if (scene === 'aftercare-unpublished') {
        return Promise.resolve({
          featureId: 'abcd1234ef567890',
          sourceRevision: 'rev-aftercare-mock',
          canMarkDone: true,
          repos: [
            {
              repo: 'agentic-orchestrator',
              publishable: true,
              touched: true,
              status: 'unpublished_changes',
              prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
              baseBranch: 'main',
              branch: 'feature/configure-per-phase-effort-level',
              freshness: 'up_to_date',
              pendingCommits: 3,
              pendingDirty: false,
              pushMode: 'fast_forward',
            },
          ],
        });
      }
      if (scene === 'aftercare' || scene === 'aftercare-rebase-up-to-date') {
        return Promise.resolve({
          featureId: 'abcd1234ef567890',
          sourceRevision: 'rev-aftercare-mock',
          canMarkDone: true,
          repos: [
            {
              repo: 'agentic-orchestrator',
              publishable: true,
              touched: true,
              status: 'already_published',
              prUrl: 'https://github.com/doordash-oss/agentic-orchestrator/pull/107',
              baseBranch: 'main',
              branch: 'feature/configure-per-phase-effort-level',
              freshness: 'up_to_date',
            },
          ],
        });
      }
      return Promise.resolve({
        featureId: 'feat-electron-app',
        sourceRevision: 'rev-completion-mock',
        canMarkDone: true,
        repos: [
          {
            repo: 'agentic-orchestrator',
            publishable: true,
            touched: true,
            status: 'eligible',
            baseBranch: 'main',
            branch: 'feature/electron-app',
            freshness: 'up_to_date',
          },
          {
            repo: 'publish-web',
            publishable: true,
            touched: true,
            status: 'already_published',
            prUrl: 'https://github.example/agentico/publish-web/pull/17',
            baseBranch: 'main',
            branch: 'feature/electron-app',
            freshness: 'up_to_date',
          },
          {
            repo: 'local-core',
            publishable: false,
            touched: true,
            status: 'eligible',
            baseBranch: 'main',
            branch: 'feature/electron-app',
            freshness: 'behind',
            blocker: 'worktree not available',
          },
        ],
      });
    },
    getRepositoryDiff: (_req: { featureId: string; repo: string; filePath?: string }) => {
      const repo = _req.repo;
      const filePath = _req.filePath;
      const sampleDiff = `diff --git a/README.md b/README.md
index 5c32b6a..8a9b3c1 100644
--- a/README.md
+++ b/README.md
@@ -1,4 +1,5 @@
 # Agentic Orchestrator

-Old description here.
+New description with completion workspace support.
+The diff-to-merge journey is now guided.

 ## Features`;
      if (filePath !== undefined) {
        return Promise.resolve({
          featureId: 'feat-electron-app',
          repo,
          sourceRevision: 'rev-completion-mock',
          files: [],
          fileDiff: sampleDiff,
        });
      }
      return Promise.resolve({
        featureId: 'feat-electron-app',
        repo,
        sourceRevision: 'rev-completion-mock',
        files: [
          {
            path: 'README.md',
            operation: 'modify',
            addedLines: 3,
            removedLines: 1,
          },
          {
            path: 'desktop/src/renderer/src/features/completion/PublishModal.tsx',
            operation: 'add',
            addedLines: 722,
          },
          {
            path: 'internal/orchestrator/completion.go',
            operation: 'modify',
            addedLines: 280,
            removedLines: 15,
          },
        ],
      });
    },
    generatePublishDescription: () =>
      Promise.resolve({
        featureId: 'feat-electron-app',
        title: 'Complete repository-aware Electron workflow',
        body: 'Adds the completion workspace, bounded diffs, explicit merge and mark-done controls, cleanup, and protected deletion.',
      }),
    openExternal: () => Promise.resolve({ ok: true }),
    revealPath: () => Promise.resolve({ ok: true }),
    writeClipboardText: () => Promise.resolve({ ok: true }),
    onAppEvent: (listener) => {
      appEventListeners.add(listener);
      return () => appEventListeners.delete(listener);
    },
  };
  return { ...api, ...prepOverrides() };
}

function readyUpdateState(): UpdateState {
  return {
    status: 'ready',
    currentVersion: '0.1.0',
    targetVersion: '0.2.0',
    packageFormat: 'macos',
    signatureStatus: 'verified',
    checkedAt: '2026-07-20T10:00:00.000Z',
    nextCheckAt: '2026-07-20T16:00:00.000Z',
    releaseNotesUrl: 'https://github.com/doordash-oss/agentic-orchestrator/releases/tag/v0.2.0',
    message: 'A verified update is downloaded and ready to install.',
  };
}

function disabledServerUpdateState(): ServerUpdateState {
  return {
    status: 'disabled',
    policy: 'off',
    currentVersion: '0.1.0',
    installation: 'app_bundle',
    signature: 'unverified',
  };
}

function diagnosticsSnapshot(): DiagnosticsSnapshot {
  return {
    retention: {
      maxBytes: 25 * 1024 * 1024,
      maxAgeDays: 7,
      maxCrashRecords: 10,
      currentBytes: 4096,
      entryCount: 4,
      crashCount: 1,
    },
    entries: [
      {
        id: 'evt-update',
        time: '2026-07-20T10:06:00.000Z',
        source: 'update',
        level: 'info',
        message: 'Verified update metadata staged.',
        detail: 'v0.2.0 Agentico-mac-universal.dmg',
      },
      {
        id: 'evt-server',
        time: '2026-07-20T10:04:00.000Z',
        source: 'server',
        level: 'warn',
        message: 'Gateway retry scheduled with token redacted.',
      },
      {
        id: 'evt-electron',
        time: '2026-07-20T10:00:00.000Z',
        source: 'electron',
        level: 'info',
        message: 'Agentico desktop process started.',
      },
    ],
    crashes: [
      {
        id: 'crash-1',
        time: '2026-07-20T09:55:00.000Z',
        version: '0.1.0',
        platform: 'darwin',
        architecture: 'arm64',
        processRole: 'renderer',
        category: 'crashed',
        context: 'exitCode=9',
      },
    ],
  };
}

export function installMockApi(scene: string): {
  emitAppEvent: (event: AppEvent) => void;
  emitSessionOutput: (event: SessionOutputEvent) => void;
  sessionOutputListenerCount: () => number;
  setTheme: (theme: 'light' | 'dark') => void;
} {
  const appEventListeners = new Set<(event: AppEvent) => void>();
  const sessionOutputListeners = new Set<(event: SessionOutputEvent) => void>();
  const api = makeMockApi(scene, appEventListeners, sessionOutputListeners);
  Object.defineProperty(window, 'agentico', {
    value: api,
    writable: true,
    configurable: true,
  });

  return {
    emitAppEvent: (event) => {
      appEventListeners.forEach((l) => l(event));
    },
    emitSessionOutput: (event) => {
      sessionOutputListeners.forEach((listener) => listener(event));
    },
    sessionOutputListenerCount: () => sessionOutputListeners.size,
    setTheme: (themeMode) => {
      document.documentElement.dataset['theme'] = themeMode;
    },
  };
}

function requestedCaptureTheme(): 'light' | 'dark' {
  const param = new URLSearchParams(window.location.search).get('theme');
  return param === 'light' ? 'light' : 'dark';
}

export { CYCLES_FEATURE_SNAPSHOT };
