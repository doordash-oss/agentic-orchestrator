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
 * Deterministic Phase 15 scenes: the delivery summary (outstanding routing
 * slips with a delivered count and a step record, and the all-delivered
 * rest state), the Publish, Merge, Mark done and Clean up sheets with their
 * consent and partial-failure results, and the narrow Delivery menu.
 * `variant` picks the fixture; the window.agentico overrides make every
 * state reproducible without timers. The scene builds its own fixtures
 * because the unit-test ones pull in vitest.
 */
import React from 'react';
import { featureCommandViews } from '../../../src/shared/commands';
import { CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../src/shared/errors';
import type {
  CanonicalError,
  CompletionPreflightRepo,
  CompletionPreflightResult,
  FeatureActionView,
  FeatureSnapshot,
  RunDetailView,
} from '../../../src/shared/ipc';
import {
  featureCommandContextOf,
  featureCommandOwnerOf,
} from '../../../src/renderer/src/features/featureCommands';
import { CleanupSheet } from '../../../src/renderer/src/features/delivery/CleanupSheet';
import { DeliveryMenu } from '../../../src/renderer/src/features/delivery/DeliveryMenu';
import { DeliverySummary } from '../../../src/renderer/src/features/delivery/DeliverySummary';
import { deliveryVerbModels } from '../../../src/renderer/src/features/delivery/deliveryGate';
import { classifyRepos } from '../../../src/renderer/src/features/delivery/deliveryRepos';
import type { ConfirmedStep } from '../../../src/renderer/src/features/delivery/deliverySession';
import { attentionRepoOf } from '../../../src/renderer/src/features/delivery/deliverySummaryModel';
import { MarkDoneSheet } from '../../../src/renderer/src/features/delivery/MarkDoneSheet';
import { MergeSheet } from '../../../src/renderer/src/features/delivery/MergeSheet';
import { PublishSheet } from '../../../src/renderer/src/features/delivery/PublishSheet';
import { DRAWER_MEDIA_QUERY } from '../../../src/renderer/src/features/sidebar/sidebarWidth';

const SERVER = 'default-runtime';
const FEATURE_ID = 'abcd1234ef567890';
const BRANCH = 'feature/search-revamp';

export function deliveryVariant(): string {
  return new URLSearchParams(window.location.search).get('variant') ?? 'summary';
}

function action(id: string, enabled = true, message?: string): FeatureActionView {
  return {
    id,
    enabled,
    disabledReasons: enabled || message === undefined ? [] : [{ code: 'held', message }],
  };
}

function snapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return {
    id: FEATURE_ID,
    name: 'Search revamp',
    slug: 'search-revamp',
    status: 'CodeReady',
    currentPhase: 'Done',
    pipeline: 'medium',
    description: 'Rank search results by recency and relevance.',
    repos: ['search-api', 'web-console', 'ranker', 'docs-site', 'infra', 'tools'],
    createdAt: '2026-12-10T10:00:00Z',
    activeRun: 3,
    warnings: [],
    errors: [],
    reviewGate: {
      reviewingGate: false,
      reviewFixing: false,
      validatingPlan: false,
      validatorStatuses: {},
    },
    automaticReview: { mode: 'default', enabled: true, source: 'global' },
    actions: [
      action('publish'),
      action('merge'),
      action('mark-done'),
      action('cleanup'),
      action('rebase'),
      action('refactor'),
      action('review-feedback', false, 'No pull request has review comments yet.'),
      action('delete'),
      action('rewind'),
    ],
    ...overrides,
  } as FeatureSnapshot;
}

function repo(
  name: string,
  overrides: Partial<CompletionPreflightRepo> = {},
): CompletionPreflightRepo {
  return {
    repo: name,
    publishable: true,
    touched: true,
    status: 'eligible',
    branch: BRANCH,
    baseBranch: 'main',
    pendingCommits: 2,
    pendingDirty: false,
    ...overrides,
  };
}

function preflight(
  repos: CompletionPreflightRepo[],
  overrides: Partial<CompletionPreflightResult> = {},
): CompletionPreflightResult {
  return {
    featureId: FEATURE_ID,
    sourceRevision: 'rev-1',
    canMarkDone: true,
    repos,
    ...overrides,
  };
}

const pr = (name: string, number: number) => `https://github.example/acme/${name}/pull/${number}`;

const PR_FAILED: CanonicalError = {
  code: 'publish_pull_request_failed',
  class: 'needs_action',
  title: 'Pull-request creation failed',
  summary: 'The branch was pushed but the pull request was not created.',
  diagnostics: 'HTTP 502 from the forge',
};

function rejectWith(error: CanonicalError): Promise<never> {
  return Promise.reject(new Error(`${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(error)}`));
}

// --- Fixtures per variant --------------------------------------------------------

/** Outstanding failed, blocked, ready and later work; one delivered; one never in scope. */
function summaryRepos(): CompletionPreflightRepo[] {
  return [
    repo('search-api', { error: PR_FAILED, pendingCommits: 4 }),
    repo('web-console', {
      status: 'blocked',
      blocker: 'Rebase in progress: resolve the conflict in src/routes.ts first',
    }),
    repo('ranker', { branch: 'feature/search-revamp-ranking-signals-and-recency-decay' }),
    repo('docs-site', {
      status: 'unpublished_changes',
      prUrl: pr('docs-site', 41),
      pendingCommits: 3,
    }),
    repo('infra', { status: 'already_published', prUrl: pr('infra', 12), pendingCommits: 0 }),
    repo('tools', { publishable: false, touched: false, status: 'ineligible', pendingCommits: 0 }),
  ];
}

function deliveredRepos(): CompletionPreflightRepo[] {
  return [
    repo('search-api', {
      status: 'already_published',
      prUrl: pr('search-api', 88),
      pendingCommits: 0,
    }),
    repo('web-console', {
      status: 'already_published',
      prUrl: pr('web-console', 90),
      pendingCommits: 0,
    }),
    repo('ranker', { publishable: false, status: 'completed', pendingCommits: 0 }),
    repo('tools', { publishable: false, touched: false, status: 'ineligible', pendingCommits: 0 }),
  ];
}

function publishRepos(): CompletionPreflightRepo[] {
  return [
    repo('search-api', {
      pendingDirty: true,
      pendingDirtyFiles: ['src/search/index.ts', 'src/search/ranker.ts', 'test/ranker.test.ts'],
      pendingDirtyFileTotal: 7,
    }),
    repo('ranker', { pendingCommits: 1 }),
    repo('web-console', {
      status: 'unpublished_changes',
      prUrl: pr('web-console', 41),
      pendingCommits: 3,
      pushMode: 'rewrite',
    }),
    repo('docs-site', {
      status: 'already_published',
      prUrl: pr('docs-site', 7),
      pendingCommits: 0,
    }),
    repo('tools', { publishable: false, touched: false, status: 'ineligible', pendingCommits: 0 }),
  ];
}

function publishedAfterPartial(): CompletionPreflightRepo[] {
  return [
    repo('search-api', {
      status: 'already_published',
      prUrl: pr('search-api', 9),
      pendingCommits: 0,
    }),
    repo('ranker', { error: PR_FAILED, pendingCommits: 1 }),
    repo('web-console', {
      status: 'already_published',
      prUrl: pr('web-console', 41),
      pendingCommits: 0,
    }),
    repo('docs-site', {
      status: 'already_published',
      prUrl: pr('docs-site', 7),
      pendingCommits: 0,
    }),
    repo('tools', { publishable: false, touched: false, status: 'ineligible', pendingCommits: 0 }),
  ];
}

function mergeRepos(variant: string): CompletionPreflightRepo[] {
  const repos = [
    repo('core', {
      publishable: false,
      pendingCommits: 2,
      pendingDirty: true,
      pendingDirtyFiles: ['internal/merge/merge.go', 'internal/merge/merge_test.go'],
      pendingDirtyFileTotal: 5,
    }),
    repo('lib', { publishable: false, pendingCommits: 4, freshness: 'behind' }),
    repo('web-console', {
      status: 'already_published',
      prUrl: pr('web-console', 7),
      pendingCommits: 0,
    }),
    repo('docs-site', {
      publishable: false,
      touched: false,
      status: 'untouched',
      pendingCommits: 0,
    }),
  ];
  if (variant.includes('blocked')) {
    repos[3] = { ...repos[3]!, status: 'blocked', blocker: 'worktree not available' };
  }
  return repos;
}

function markDoneRepos(): CompletionPreflightRepo[] {
  return [
    repo('search-api'),
    repo('web-console', {
      status: 'unpublished_changes',
      prUrl: pr('web-console', 41),
      pendingCommits: 3,
    }),
    repo('tools', { publishable: false, touched: false, status: 'ineligible', pendingCommits: 0 }),
  ];
}

function cleanupRepos(): CompletionPreflightRepo[] {
  return [
    repo('search-api', {
      status: 'completed',
      prUrl: pr('search-api', 9),
      pendingCommits: 0,
      pendingDirty: true,
      pendingDirtyFiles: ['scratch/notes.md', 'src/search/debug.ts'],
      pendingDirtyFileTotal: 2,
    }),
    repo('web-console', {
      status: 'completed',
      prUrl: pr('web-console', 41),
      pendingCommits: 0,
      pendingDirty: undefined,
    }),
    repo('tools', { publishable: false, touched: false, status: 'ineligible', pendingCommits: 0 }),
  ];
}

const RUN = {
  runNumber: 3,
  artifactCount: 5,
  timing: { totalSeconds: 14_700, byPhase: {} },
  cost: { totalUsd: 41.2, byPhase: {} },
} as unknown as RunDetailView;

const SUMMARY_STEP: ConfirmedStep = {
  verb: 'publish',
  label: 'Publish',
  confirmedAt: '2026-12-15T09:42:00Z',
  accepted: false,
  repos: [
    { repo: 'infra', outcome: 'published', kind: 'new', prUrl: pr('infra', 12) },
    {
      repo: 'search-api',
      outcome: 'failed',
      code: PR_FAILED.code,
      title: PR_FAILED.title,
    },
  ],
  summary: 'Opened a pull request for infra; search-api failed.',
};

const DELIVERED_STEPS: ConfirmedStep[] = [
  {
    verb: 'publish',
    label: 'Publish',
    confirmedAt: '2026-12-15T09:42:00Z',
    accepted: true,
    repos: [
      { repo: 'search-api', outcome: 'published', kind: 'new', prUrl: pr('search-api', 88) },
      { repo: 'web-console', outcome: 'published', kind: 'new', prUrl: pr('web-console', 90) },
    ],
    summary: 'Opened pull requests for search-api and web-console.',
  },
  {
    verb: 'merge',
    label: 'Merge',
    confirmedAt: '2026-12-15T09:55:00Z',
    accepted: true,
    repos: [{ repo: 'ranker', outcome: 'merged' }],
    summary: 'Merged ranker into main.',
  },
];

interface Fixture {
  snapshot: FeatureSnapshot;
  repos: CompletionPreflightRepo[];
}

function fixtureFor(variant: string): Fixture {
  if (variant.startsWith('summary-delivered')) {
    return {
      snapshot: snapshot({
        status: 'Published',
        repos: ['search-api', 'web-console', 'ranker', 'tools'],
      }),
      repos: deliveredRepos(),
    };
  }
  if (variant.startsWith('publish')) return { snapshot: snapshot(), repos: publishRepos() };
  if (variant.startsWith('merge')) return { snapshot: snapshot(), repos: mergeRepos(variant) };
  if (variant.startsWith('mark-done')) return { snapshot: snapshot(), repos: markDoneRepos() };
  if (variant.startsWith('cleanup')) {
    return { snapshot: snapshot({ status: 'Done' }), repos: cleanupRepos() };
  }
  return { snapshot: snapshot(), repos: summaryRepos() };
}

/** Installs the window.agentico overrides each variant needs. */
export function installDeliveryFixture(): void {
  const variant = deliveryVariant();
  const api = window.agentico as unknown as Record<string, unknown>;
  const fixture = fixtureFor(variant);
  const server = {
    snapshot: fixture.snapshot,
    preflight: preflight(fixture.repos),
  };
  api['getFeature'] = () => Promise.resolve(server.snapshot);
  api['preflightCompletion'] = () => Promise.resolve(server.preflight);
  api['listOperationChecks'] = () => Promise.resolve([]);
  api['recordOperationCheck'] = (request: object) =>
    Promise.resolve({ ...request, recordedAt: '2026-12-15T10:00:00.000Z', status: 'pending' });
  api['updateOperationCheck'] = () => Promise.resolve(null);
  api['clearOperationCheck'] = () => Promise.resolve(true);
  api['listPublishLocks'] = () => Promise.resolve([]);
  api['lockPublish'] = () => Promise.resolve(true);
  api['dispatchFeatureAction'] = (request: { action: string }) => {
    if (variant.startsWith('publish-re')) {
      // Publish results and the per-repository retry: search-api and
      // web-console go out, ranker's pull request is refused.
      server.preflight = preflight(publishedAfterPartial(), { sourceRevision: 'rev-2' });
      return rejectWith({
        code: 'publish_failed',
        class: 'needs_action',
        title: 'Publish failed',
        summary: 'One repository could not be published.',
      });
    }
    if (variant.startsWith('merge-results')) {
      // core merged before lib stopped on a conflict.
      const [core, ...rest] = server.preflight.repos;
      server.preflight = preflight(
        [{ ...core!, status: 'completed', pendingCommits: 0, pendingDirty: false }, ...rest],
        { sourceRevision: 'rev-2' },
      );
      return rejectWith({
        code: 'bad_request',
        class: 'blocking',
        title: 'Bad request',
        summary: 'The merge could not finish.',
        diagnostics: 'lib: merge conflict in internal/api/routes.go',
      });
    }
    // Every other send waits, so a capture never races a settled outcome.
    void request;
    return new Promise(() => {});
  };
}

function verbsFor(shown: FeatureSnapshot, read: CompletionPreflightResult) {
  return deliveryVerbModels({
    commands: featureCommandViews(shown.actions, featureCommandOwnerOf(shown), {
      hasSelection: true,
    }),
    preflight: read,
    repos: classifyRepos(read),
    preflightState: 'ready',
    publishLocked: false,
  });
}

function Summary({
  shown,
  read,
}: {
  shown: FeatureSnapshot;
  read: CompletionPreflightResult;
}): React.ReactElement {
  const variant = deliveryVariant();
  const delivered = variant.startsWith('summary-delivered');
  return (
    <DeliverySummary
      lock={
        variant === 'summary-pass-lock'
          ? {
              passName: 'Rebase onto main',
              passKind: 'Rebase pass',
              passStatus: 'Implementing',
              onReturnToPass: () => undefined,
            }
          : null
      }
      passResult={
        variant === 'summary-pass-result'
          ? {
              childId: 'rebase1234ef5678',
              name: 'Rebase onto main',
              outcome: 'completed',
              warnings: 1,
              onOpenHistory: () => undefined,
              onDismiss: () => undefined,
            }
          : null
      }
      snapshot={shown}
      run={RUN}
      preflight={read}
      preflightState="ready"
      onRetryPreflight={() => undefined}
      verbs={verbsFor(shown, read)}
      steps={delivered ? DELIVERED_STEPS : [SUMMARY_STEP]}
      onVerb={() => undefined}
      onRetryRepo={() => undefined}
      onPassAction={() => undefined}
      onOpenRunRecord={() => undefined}
      onOpenChanges={() => undefined}
      onOpenConfiguration={() => undefined}
      onOpenPullRequest={() => undefined}
    />
  );
}

/** The cockpit frame around the summary: toolbar, status row, content pane. */
function Frame({
  shown,
  controls,
  children,
}: {
  shown: FeatureSnapshot;
  controls?: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  const drawer = window.matchMedia(DRAWER_MEDIA_QUERY).matches;
  return (
    <div className="app-frame" style={{ height: '100vh' }}>
      {/* Below the drawer breakpoint the app's sidebar is a drawer, not a column. */}
      <div className="workspace" data-sidebar-collapsed={drawer ? 'true' : undefined}>
        {drawer ? null : <div className="sidebar" aria-hidden="true" />}
        <div className="content-column">
          <header className="toolbar">
            <div className="toolbar__leading" />
            <div className="toolbar__title">
              <p className="toolbar__title-name">{shown.name}</p>
              <p className="toolbar__title-subline">search-api · {BRANCH}</p>
            </div>
          </header>
          <div className="content-pane content-pane--flush">
            <div className="cockpit" aria-label={`Feature ${shown.name}`}>
              <div className="cockpit__status-row" role="group" aria-label="Feature actions">
                <p
                  className="cockpit__phase-status"
                  role="status"
                  aria-label="Current feature status"
                >
                  <code data-status={shown.status}>Code ready</code>
                </p>
                <div className="cockpit__status-commands">{controls}</div>
              </div>
              <div className="cockpit__content">{children}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function DeliveryScene(): React.ReactElement {
  const variant = deliveryVariant();
  const [shown, setShown] = React.useState<FeatureSnapshot | null>(null);
  const [read, setRead] = React.useState<CompletionPreflightResult | null>(null);
  React.useEffect(() => {
    void window.agentico.getFeature(FEATURE_ID).then(setShown);
    void window.agentico.preflightCompletion({ featureId: FEATURE_ID }).then(setRead);
  }, []);
  if (shown === null || read === null) return <div>Loading…</div>;

  const summary = <Summary shown={shown} read={read} />;
  if (variant.startsWith('summary')) return <Frame shown={shown}>{summary}</Frame>;
  if (variant.startsWith('menu')) {
    return (
      <Frame
        shown={shown}
        controls={
          <DeliveryMenu
            verbs={verbsFor(shown, read)}
            attentionRepo={attentionRepoOf(read)}
            onSelect={() => undefined}
          />
        }
      >
        {summary}
      </Frame>
    );
  }

  const common = {
    serverKey: SERVER,
    snapshot: shown,
    openedContext: featureCommandContextOf(SERVER, shown),
    openedEffect: null,
    onDismiss: () => undefined,
    onDelivered: () => undefined,
    onRefresh: () => Promise.resolve(),
  };
  const sheet = variant.startsWith('publish') ? (
    <PublishSheet {...common} openedEffect="publish:publish" />
  ) : variant.startsWith('merge') ? (
    <MergeSheet {...common} rebaseAvailable onStartRebase={() => undefined} />
  ) : variant.startsWith('mark-done') ? (
    <MarkDoneSheet {...common} />
  ) : (
    <CleanupSheet {...common} />
  );
  return (
    <Frame shown={shown}>
      {summary}
      {sheet}
    </Frame>
  );
}
