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
 * Deterministic Phase 14 scenes: the shared Operations sheet for Stop,
 * Restart, Delete and Rewind, the unresolved-check notice, the rewind
 * landing, and their stress states (many sessions, long names and paths,
 * changed membership, failed reads, uncertain replies, a changed budget,
 * passes, incomplete deletion). `variant` picks the fixture; the window.agentico
 * overrides make each state reproducible without timers.
 */
import React from 'react';
import { OperationCheckNotice } from '../../../src/renderer/src/features/operations/OperationCheckNotice';
import { DeleteSheet } from '../../../src/renderer/src/features/operations/DeleteSheet';
import { RewindLanding } from '../../../src/renderer/src/features/operations/RewindLanding';
import { RewindJourney } from '../../../src/renderer/src/features/RewindJourney';
import { RestartSheet } from '../../../src/renderer/src/features/operations/RestartSheet';
import { StopSheet } from '../../../src/renderer/src/features/operations/StopSheet';
import { featureCommandContextOf } from '../../../src/renderer/src/features/featureCommands';
import { CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../src/shared/errors';
import type {
  CompletionPreflightResult,
  FeatureSnapshot,
  OperationCheck,
  RelationshipChildView,
  RewindPreviewView,
  SessionSummary,
} from '../../../src/shared/ipc';

const SERVER = 'default-runtime';
const FEATURE_ID = 'abcd1234ef567890';
const LONG_NAME =
  'Rework the repository-preparation pipeline so cloned and initialised workspaces share one validated source of truth';

export function operationsVariant(): string {
  return new URLSearchParams(window.location.search).get('variant') ?? 'stop';
}

function snapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return {
    id: FEATURE_ID,
    name: operationsVariant().includes('long') ? LONG_NAME : 'Search revamp',
    slug: 'search-revamp',
    status: 'Implementing',
    currentPhase: 'Implement',
    pipeline: 'medium',
    repos: ['agentic-orchestrator', 'publish-web'],
    createdAt: '2026-12-10T10:00:00Z',
    activeRun: 3,
    warnings: [],
    errors: [],
    actions: [
      { id: 'pause-stop', enabled: true, disabledReasons: [] },
      { id: 'restart', enabled: true, disabledReasons: [] },
    ],
    reviewGate: {
      reviewingGate: false,
      reviewFixing: false,
      validatingPlan: false,
      validatorStatuses: {},
    },
    automaticReview: { mode: 'default', enabled: true, source: 'global' },
    ...overrides,
  } as FeatureSnapshot;
}

function session(index: number, overrides: Partial<SessionSummary> = {}): SessionSummary {
  const repos = ['agentic-orchestrator', 'publish-web', 'packages/desktop-shell/src/renderer'];
  return {
    id: `${(index + 10).toString(16).padStart(8, '0')}-session-${index}`,
    featureId: FEATURE_ID,
    runNumber: 3,
    phase: 'implement',
    kind: index % 3 === 0 ? 'reviewer' : 'implementer',
    label: index % 3 === 0 ? 'Reviewer' : 'Implementer',
    repo: repos[index % repos.length],
    status: 'running',
    startedAt: '2026-12-15T09:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
    ...overrides,
  } as SessionSummary;
}

function sessionsFor(variant: string): SessionSummary[] {
  if (variant.includes('many')) return Array.from({ length: 24 }, (_, index) => session(index));
  if (variant.includes('zero')) return [];
  return [session(1), session(3)];
}

const TIMEOUT = {
  code: 'E_REQUEST_TIMEOUT',
  class: 'warning' as const,
  title: 'Request timed out',
  summary:
    'The runtime did not answer within the request bound; the operation may still be running.',
};

function rejectWith(error: object): Promise<never> {
  return Promise.reject(new Error(`${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(error)}`));
}

function pass(id: string, name: string): RelationshipChildView {
  return {
    id,
    name,
    kind: 'refactor',
    displayToken: 'R1',
    displayState: 'closed',
    pipeline: 'refactor',
    status: 'Done',
    startedAt: '2026-12-14T10:00:00Z',
    cost: { totalUsd: 0, byPhase: {} },
    integrationState: 'integrated',
    warnings: [],
  };
}

const LONG_PATH =
  '/home/operator/workspaces/agentico/features/search-revamp/worktrees/packages/desktop-shell/src/renderer';

/** Delete's server-owned facts: the action, its cascade preview and passes. */
function deleteOverrides(variant: string): Partial<FeatureSnapshot> {
  const withPasses = variant.includes('passes');
  const long = variant.includes('long');
  const passNames = long
    ? Array.from({ length: 9 }, (_, index) => `${LONG_NAME} — pass ${index + 1}`)
    : ['Slop removal pass', 'Earlier pass'];
  return {
    status: 'Done',
    ...(withPasses
      ? {
          activeChild: pass('child00000000001', passNames[0]!),
          childHistory: passNames
            .slice(1)
            .map((name, index) => pass(`child0000000010${index}`, name)),
        }
      : {}),
    actions: [
      {
        id: 'delete',
        enabled: true,
        disabledReasons: [],
        ...(withPasses
          ? {
              impactPreview: {
                kind: 'parent_cascade_delete' as const,
                subject: { id: FEATURE_ID, name: long ? LONG_NAME : 'Search revamp' },
                categories: [
                  { key: 'children', label: 'Child records removed', items: passNames },
                  {
                    key: 'sessions',
                    label: 'Sessions stopped',
                    items: long
                      ? Array.from({ length: 12 }, (_, index) => `implement (session-${index})`)
                      : ['implement (s-1)'],
                  },
                  {
                    key: 'worktrees',
                    label: 'Worktrees removed',
                    items: long ? [LONG_PATH, `${LONG_PATH}/nested/another`] : ['/w/repo-a'],
                  },
                  { key: 'branches', label: 'Branches removed', items: ['feature/search-revamp'] },
                  {
                    key: 'history',
                    label: 'Relationship history removed',
                    items: passNames.slice(1),
                  },
                ],
                retained: [],
              },
            }
          : {}),
      },
    ],
  };
}

function deletePreflight(variant: string): CompletionPreflightResult {
  const long = variant.includes('long');
  return {
    featureId: FEATURE_ID,
    sourceRevision: 'rev-1',
    canMarkDone: false,
    repos: [
      {
        repo: long ? 'packages/desktop-shell/src/renderer' : 'agentic-orchestrator',
        publishable: true,
        touched: true,
        status: 'eligible',
        branch: 'feature/search-revamp',
        pendingDirty: true,
        pendingDirtyFiles: long
          ? [`${LONG_PATH}/components/OperationSheet.tsx`, `${LONG_PATH}/styles/operations.css`]
          : ['src/a.ts', 'src/b.ts'],
        pendingDirtyFileTotal: 7,
        pendingCommits: 2,
      },
      {
        repo: 'publish-web',
        publishable: true,
        touched: false,
        status: 'eligible',
        branch: 'feature/search-revamp',
        pendingDirty: false,
        pendingCommits: 0,
      },
    ],
  } as CompletionPreflightResult;
}

function rewindPreview(
  request: { targetPhase: string; roadmapPhase?: number; upgradePipeline?: string },
  long: boolean,
): RewindPreviewView {
  const repos = long
    ? Array.from({ length: 6 }, (_, index) => `packages/desktop-shell-${index}/src/renderer`)
    : ['agentic-orchestrator'];
  return {
    eligible: true,
    sourceRunNumber: 3,
    sourceRevision: 'rev-3',
    targetPhase: request.targetPhase,
    effectivePhase: request.targetPhase,
    validPhases: [{ phase: 'design' }, { phase: 'plan' }, { phase: 'implement' }],
    carriedPhases: request.targetPhase === 'design' ? [] : ['design'],
    carriedFromRun: 3,
    prConsequences: repos.map((repo, index) => ({
      repo,
      prUrl: `https://github.com/acme/${repo.replace(/\//g, '-')}/pull/${42 + index}`,
    })),
    worktreeConsequences: repos.map((repo, index) => ({
      repo,
      resetKind: index % 2 === 0 ? 'base' : 'commit',
    })),
    backupBranchRepos: repos,
    ...(request.targetPhase === 'implement' ? { validRoadmapPhases: [1, 2] } : {}),
    ...(request.roadmapPhase === undefined ? {} : { roadmapPhase: request.roadmapPhase }),
    ...(request.upgradePipeline === undefined ? {} : { upgradePipeline: request.upgradePipeline }),
  } as RewindPreviewView;
}

/** Installs the window.agentico overrides each variant needs. */
export function installOperationsFixture(): void {
  const variant = operationsVariant();
  const api = window.agentico as unknown as Record<string, unknown>;
  const budget = variant.includes('budget');
  const base = snapshot(
    budget
      ? {
          status: 'Failed',
          currentPhase: variant.includes('plan') ? 'Plan' : 'Implement',
          failure: {
            code: 'iteration_budget_exhausted',
            class: 'blocking',
            title: 'Iteration budget exhausted',
            summary: 'The phase used all of its iterations.',
          },
        }
      : variant.includes('autoresume')
        ? {
            status: 'Failed',
            autoResume: {
              provider: 'claude',
              resetAt: '2026-12-15T12:00:00Z',
              resumeAt: '2026-12-15T12:01:00Z',
              scheduledAt: '2026-12-15T10:00:00Z',
            },
          }
        : variant.startsWith('delete')
          ? deleteOverrides(variant)
          : variant.startsWith('rewind')
            ? { currentRoadmapPhase: 2, totalRoadmapPhases: 3 }
            : {},
  );
  // The membership change arrives only after the reader asks to stop, so
  // StrictMode's rehearsal reads on open all see the original list.
  let confirmed = false;
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button')?.textContent === 'Stop feature') confirmed = true;
    },
    true,
  );
  api['getFeature'] = () => Promise.resolve(base);
  api['listSessions'] = () => {
    if (variant === 'stop-read-failed') {
      return rejectWith({
        code: 'E_GATEWAY',
        class: 'blocking',
        title: 'Server unreachable',
        summary: 'The server did not answer the request.',
      });
    }
    if (variant === 'stop-changed' && confirmed) {
      return Promise.resolve([session(1), session(5, { label: 'Fixer', kind: 'fixer' })]);
    }
    return Promise.resolve(sessionsFor(variant));
  };
  api['listOperationChecks'] = () => Promise.resolve([]);
  api['recordOperationCheck'] = (request: object) =>
    Promise.resolve({ ...request, recordedAt: '2026-12-15T10:00:00.000Z', status: 'pending' });
  api['updateOperationCheck'] = () => Promise.resolve(null);
  api['clearOperationCheck'] = () => Promise.resolve(true);
  api['preflightCompletion'] = () => Promise.resolve(deletePreflight(variant));
  api['deleteFeatureCascade'] = () =>
    variant.includes('uncertain')
      ? rejectWith(TIMEOUT)
      : variant.includes('incomplete')
        ? Promise.resolve({
            featureId: FEATURE_ID,
            operationId: `cascade:${FEATURE_ID}`,
            status: 'cleanup_pending',
            diagnostics: [{ message: 'Worktree for publish-web is still locked by git.' }],
          })
        : new Promise(() => {});
  api['getRewindPreview'] = (request: { targetPhase: string }) =>
    Promise.resolve(rewindPreview(request, variant.includes('long')));
  api['executeRewind'] = () =>
    variant.includes('uncertain') ? rejectWith(TIMEOUT) : new Promise(() => {});
  // A lost rewind reply whose source run is not sealed stays uncertain.
  api['getRun'] = (request: { runNumber: number }) =>
    Promise.resolve({ runNumber: request.runNumber, artifactCount: 0 });
  api['dispatchFeatureAction'] = () =>
    variant.includes('uncertain') ? rejectWith(TIMEOUT) : new Promise(() => {});
}

export function OperationsScene(): React.ReactElement {
  const variant = operationsVariant();
  const [base] = React.useState(() => snapshot());
  const [shown, setShown] = React.useState<FeatureSnapshot | null>(null);
  React.useEffect(() => {
    void window.agentico.getFeature(FEATURE_ID).then(setShown);
  }, []);
  if (variant.startsWith('notice')) {
    const check: OperationCheck = {
      id: '11111111-1111-4111-8111-111111111111',
      serverKey: SERVER,
      featureId: FEATURE_ID,
      sourceRun: 3,
      effect: variant.includes('delete') ? 'delete' : 'stop',
      recordedAt: '2026-12-15T10:00:00.000Z',
      status: variant.includes('incomplete') ? 'incomplete' : 'uncertain',
      error: { code: TIMEOUT.code, title: TIMEOUT.title, summary: TIMEOUT.summary },
      ...(variant.includes('incomplete')
        ? { serverOperationId: `cascade:${FEATURE_ID}`, deletionStatus: 'cleanup_pending' as const }
        : {}),
    };
    return (
      <div className="cockpit" style={{ padding: 24, maxWidth: 760 }}>
        <OperationCheckNotice check={check} onResolved={() => undefined} />
      </div>
    );
  }
  if (shown === null) return <div>Loading…</div>;
  const context = featureCommandContextOf(SERVER, shown);
  const sheet = variant.startsWith('rewind-landing') ? (
    <div className="cockpit" style={{ position: 'absolute', top: 96, left: 24, maxWidth: 760 }}>
      <RewindLanding
        outcome={{
          featureId: FEATURE_ID,
          sourceRunNumber: 3,
          newRunNumber: 4,
          warnings: variant.includes('warnings')
            ? [
                {
                  code: 'E_REWIND_BACKUP_FAILED',
                  class: 'warning',
                  title: 'Backup branch not created',
                  summary: 'The backup branch for publish-web could not be pushed.',
                },
              ]
            : [],
          detail: {
            runNumber: 4,
            artifactCount: 0,
            carriedFromRun: 3,
            carriedPhases: ['design'],
            backupBranchRepos: ['agentic-orchestrator', 'publish-web'],
          },
        }}
        activeRun={4}
        focusOnMount
        onFocused={() => undefined}
        onOpenSource={() => undefined}
        onRetryDetail={() => Promise.resolve(true)}
        onDismiss={() => undefined}
      />
    </div>
  ) : variant.startsWith('rewind') ? (
    <RewindJourney
      serverKey={SERVER}
      featureId={FEATURE_ID}
      featureName={shown.name}
      validPhaseOptions={['design', 'plan', 'implement']}
      currentRoadmapPhase={2}
      totalRoadmapPhases={3}
      currentPipeline="medium"
      reconcileSourceRunNumber={3}
      onClose={() => undefined}
      onRewindComplete={() => undefined}
    />
  ) : variant.startsWith('delete') ? (
    <DeleteSheet
      serverKey={SERVER}
      snapshot={shown}
      onDismiss={() => undefined}
      onDeleted={() => undefined}
      onSettled={() => undefined}
    />
  ) : variant.startsWith('restart') ? (
    <RestartSheet
      serverKey={SERVER}
      snapshot={shown}
      openedContext={context}
      onDismiss={() => undefined}
      onSettled={() => undefined}
    />
  ) : (
    <StopSheet
      serverKey={SERVER}
      snapshot={shown}
      openedContext={context}
      onDismiss={() => undefined}
      onSettled={() => undefined}
    />
  );
  return (
    <div className="app-frame" style={{ height: '100vh' }}>
      <main className="cockpit" aria-label={`Feature ${base.name}`}>
        <h1 style={{ padding: 24 }}>{base.name}</h1>
      </main>
      {sheet}
    </div>
  );
}
