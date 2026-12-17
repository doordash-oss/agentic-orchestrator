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

import React from 'react';
import { StopSheet } from '../../../src/renderer/src/features/operations/StopSheet';
import { MergeSheet } from '../../../src/renderer/src/features/delivery/MergeSheet';
import { RecoverySheet } from '../../../src/renderer/src/features/RecoverySheet';
import { setRecoveryServer } from '../../../src/renderer/src/features/recovery/recoveryScans';
import { featureCommandContextOf } from '../../../src/renderer/src/features/featureCommands';
import type {
  CompletionPreflightRepo,
  FeatureSnapshot,
  SessionSummary,
} from '../../../src/shared/ipc';

const SERVER = 'default-runtime';
const FEATURE_ID = 'abcd1234ef567890';
const LONG_NAME =
  'Rework the repository-preparation pipeline so cloned and initialised workspaces share one validated source of truth';

function snapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return {
    id: FEATURE_ID,
    name: LONG_NAME,
    slug: 'search-revamp',
    status: 'Implementing',
    currentPhase: 'Implement',
    pipeline: 'medium',
    repos: ['agentic-orchestrator', 'publish-web'],
    createdAt: '2026-12-10T10:00:00Z',
    activeRun: 3,
    warnings: [],
    errors: [],
    actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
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

function session(index: number): SessionSummary {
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
  } as SessionSummary;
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
    branch: 'feature/search-revamp',
    baseBranch: 'main',
    pendingCommits: 2,
    pendingDirty: false,
    ...overrides,
  };
}

function mergeRepos(): CompletionPreflightRepo[] {
  return [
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
      prUrl: 'https://github.example/acme/web-console/pull/7',
      pendingCommits: 0,
    }),
    repo('docs-site', {
      publishable: false,
      touched: false,
      status: 'untouched',
      pendingCommits: 0,
    }),
  ];
}
const running = snapshot();
const merge = snapshot({
  name: 'Search revamp',
  status: 'CodeReady',
  currentPhase: 'Done',
  repos: mergeRepos().map((row) => row.repo),
  actions: [{ id: 'merge', enabled: true, disabledReasons: [] }],
});

export function installOperationsFixture(scene: string): void {
  if (scene === 'recovery') {
    // Use the live orphan from the shared mock.
    setRecoveryServer(SERVER);
    return;
  }
  const api = window.agentico;
  api.getFeature = async () => (scene === 'delivery' ? merge : running);
  api.listSessions = async () => Array.from({ length: 24 }, (_, index) => session(index));
  api.preflightCompletion = async () => ({
    featureId: FEATURE_ID,
    sourceRevision: 'rev-1',
    canMarkDone: true,
    repos: mergeRepos(),
  });
}

export function OperationsScene({ scene }: { scene: string }): React.ReactElement {
  if (scene === 'recovery')
    return (
      <RecoverySheet
        serverKey={SERVER}
        bulkPreviewKey={null}
        onClose={() => undefined}
        onNavigateToFeature={() => undefined}
      />
    );
  const shown = scene === 'delivery' ? merge : running;
  const common = {
    serverKey: SERVER,
    snapshot: shown,
    openedContext: featureCommandContextOf(SERVER, shown),
    onDismiss: () => undefined,
  };
  return (
    <div className="app-frame" style={{ height: '100vh' }}>
      {scene === 'delivery' ? (
        <MergeSheet
          {...common}
          openedEffect={null}
          rebaseAvailable
          onStartRebase={() => undefined}
          onDelivered={() => undefined}
          onRefresh={async () => undefined}
        />
      ) : (
        <StopSheet {...common} onSettled={() => undefined} />
      )}
    </div>
  );
}
