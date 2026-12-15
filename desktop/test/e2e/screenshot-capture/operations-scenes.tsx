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
 * Deterministic Phase 14 scenes: the shared Operations sheet for Stop and
 * Restart, the unresolved-check notice, and their stress states (many
 * sessions, long names, changed membership, failed reads, uncertain replies,
 * a changed budget). `variant` picks the fixture; the window.agentico
 * overrides make each state reproducible without timers.
 */
import React from 'react';
import { OperationCheckNotice } from '../../../src/renderer/src/features/operations/OperationCheckNotice';
import { RestartSheet } from '../../../src/renderer/src/features/operations/RestartSheet';
import { StopSheet } from '../../../src/renderer/src/features/operations/StopSheet';
import { featureCommandContextOf } from '../../../src/renderer/src/features/featureCommands';
import { CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../src/shared/errors';
import type { FeatureSnapshot, OperationCheck, SessionSummary } from '../../../src/shared/ipc';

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
  const sheet = variant.startsWith('restart') ? (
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
