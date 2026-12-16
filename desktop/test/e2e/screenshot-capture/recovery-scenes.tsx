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
 * Deterministic Phase 17 scenes: the Recovery sheet with its orphan scan
 * states (current, failed, stale after an action, long and many rows), the
 * Kill confirmation (and a target that changes at confirmation), the bulk
 * preview (live-orphan and other exclusions, a failed orphan check, many long
 * rows), a running queue held at a deterministic boundary, its cancellation
 * and the reconciled outcome. `variant` picks the fixture; the
 * window.agentico overrides make every state reproducible without timers.
 */
import React from 'react';
import { RecoverySheet } from '../../../src/renderer/src/features/RecoverySheet';
import { setRecoveryServer } from '../../../src/renderer/src/features/recovery/recoveryScans';
import { CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../src/shared/errors';
import type {
  BulkPreview,
  BulkPreviewRow,
  FeatureSnapshot,
  RecoveryItemView,
  RecoverySnapshot,
} from '../../../src/shared/ipc';

const SERVER = 'default-runtime';
const LONG_NAME =
  'Rework the repository-preparation pipeline so cloned and initialised workspaces share one validated source of truth';
const LONG_REPO = 'agentic-orchestrator-desktop-integration-with-an-unusually-long-repository-name';

export function recoveryVariant(): string {
  return new URLSearchParams(window.location.search).get('variant') ?? 'orphans';
}

function rejectWith(error: object): Promise<never> {
  return Promise.reject(new Error(`${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(error)}`));
}

const SCAN_FAILED = {
  code: 'E_INTERNAL',
  class: 'blocking' as const,
  title: 'Recovery scan failed',
  summary: 'The server could not list orphan sessions. Nothing was changed.',
};

const CONFLICT = {
  code: 'E_CONFLICT',
  class: 'blocking' as const,
  title: 'Retry was rejected',
  summary: 'The feature changed state before Retry could start.',
};

const TIMEOUT = {
  code: 'E_REQUEST_TIMEOUT',
  class: 'warning' as const,
  title: 'Request timed out',
  summary:
    'The runtime did not answer within the request bound; the operation may still be running.',
};

function orphanError(live: boolean) {
  return {
    code: live ? 'orphan_session_live' : 'orphan_session_stale',
    class: 'needs_action' as const,
    title: live ? 'Orphaned session running' : 'Orphaned session state',
    summary: live
      ? "The Implement phase at iteration 2 is still running outside Agentico's supervision."
      : 'The Implement phase at iteration 1 left recovery state behind with no process running.',
    remediation: { hint: 'Resume relaunches the phase; Kill cleans up only.', actions: ['resume'] },
  };
}

function item(index: number, live: boolean, overrides: Partial<RecoveryItemView> = {}) {
  const long = recoveryVariant().includes('long');
  const featureId = `abcd1234ef56${String(7000 + index)}`;
  const repo = long && index % 2 === 0 ? LONG_REPO : `repo-${index}`;
  return {
    key: `${featureId}:${repo}`,
    featureId,
    featureName: long
      ? `${LONG_NAME} (${index})`
      : ['Search revamp', 'Billing export', 'Docs site'][index % 3]!,
    repoName: repo,
    phase: 'implement',
    iteration: live ? 2 : 1,
    ...(live ? { pid: 48213 + index } : {}),
    processAlive: live,
    error: orphanError(live),
    logAvailable: true,
    allowedActions: ['resume', 'kill'],
    defaultAction: 'resume',
    ...overrides,
  } satisfies RecoveryItemView;
}

function orphanScan(id: string, pidShift = 0): RecoverySnapshot {
  const variant = recoveryVariant();
  if (variant.includes('long')) {
    return {
      snapshotId: id,
      items: Array.from({ length: 12 }, (_, index) => item(index, index < 3)),
    };
  }
  return {
    snapshotId: id,
    items: [
      item(0, true, pidShift === 0 ? {} : { pid: 48213 + pidShift }),
      item(1, false),
      item(2, false, { key: 'abcd1234ef567002:', repoName: undefined }),
    ],
  };
}

const BULK_NAMES = [
  'Search revamp',
  'Billing export',
  'Docs site',
  'Payments audit',
  'Index rebuild',
];

function bulkRow(index: number, overrides: Partial<BulkPreviewRow> = {}): BulkPreviewRow {
  const long = recoveryVariant().includes('long');
  return {
    featureId: `b00000000000${String(1000 + index)}`,
    featureName: long ? `${LONG_NAME} (${index})` : (BULK_NAMES[index] ?? `Feature ${index}`),
    action: index % 2 === 0 ? 'resume' : 'retry',
    enabled: true,
    repos: long ? [LONG_REPO, 'publish-web'] : ['agentic-orchestrator'],
    run: 1,
    ...overrides,
  };
}

function bulkPreview(): BulkPreview {
  const variant = recoveryVariant();
  const eligibleCount = variant.startsWith('queue') ? 5 : variant.includes('long') ? 3 : 4;
  const excluded: BulkPreviewRow[] = [
    bulkRow(20, {
      featureName: 'Mobile onboarding',
      enabled: false,
      disabledReason: 'The feature is still running.',
    }),
    bulkRow(21, {
      featureName: 'Analytics backfill',
      enabled: false,
      disabledReason: "Couldn't read this feature: Request timed out",
    }),
  ];
  if (variant.includes('long')) {
    for (let index = 0; index < 12; index += 1) {
      excluded.push(
        bulkRow(30 + index, {
          enabled: false,
          disabledReason:
            'Resume is unavailable while the review gate waits for a decision on the plan. Answer the review first.',
        }),
      );
    }
  }
  return {
    previewId: 'bulk-preview-scene',
    eligible: [
      // The first eligible feature has a live orphan in the scan, so the
      // renderer moves it to the exclusions with its PID.
      bulkRow(0, { featureId: orphanScan('x').items[0]!.featureId }),
      ...Array.from({ length: eligibleCount }, (_, index) => bulkRow(index + 1)),
    ],
    excluded,
  };
}

function feature(featureId: string, action: 'resume' | 'retry', enabled = true): FeatureSnapshot {
  return {
    id: featureId,
    name: featureId,
    activeRun: 1,
    actions: [
      {
        id: action,
        enabled,
        disabledReasons: enabled
          ? []
          : [{ code: 'busy', message: 'The feature started running again.' }],
      },
    ],
  } as unknown as FeatureSnapshot;
}

export function installRecoveryFixture(): void {
  setRecoveryServer(SERVER);
  const variant = recoveryVariant();
  const api = window.agentico as unknown as Record<string, unknown>;
  let scans = 0;
  api['scanRecovery'] = () => {
    scans += 1;
    if (variant.includes('scan-failed')) return rejectWith(SCAN_FAILED);
    // A Kill target that changes between the review and the confirmation.
    if (variant === 'kill-changed' && scans > 1) {
      return Promise.resolve(orphanScan(`scan-${scans}`, 7));
    }
    return Promise.resolve(orphanScan(`scan-${scans}`));
  };
  api['readRecoveryLog'] = () =>
    Promise.resolve({
      id: 'log',
      offset: 0,
      limit: 4096,
      size: 400,
      text: '[implement] iteration 2 started\n[tool] go test ./internal/... -run TestRecoveryAdapter_ExecuteRecovery_TerminatesTheProcessGroupBeforeRemovingThePIDFile\n[provider] stream interrupted: connection reset by peer',
      truncated: true,
    });
  api['executeRecovery'] = () => Promise.resolve({ result: 'recovery executed' });
  api['bulkPreview'] = () => Promise.resolve(bulkPreview());

  // The queue holds its fourth check until the reader presses Cancel after
  // current, so progress and cancellation can both be captured.
  let release: (() => void) | null = null;
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button')?.textContent === 'Cancel after current') {
        setTimeout(() => release?.(), 600);
      }
    },
    true,
  );
  const ids = bulkPreview().eligible.map((row) => row.featureId);
  api['getFeature'] = (featureId: string) => {
    const index = ids.indexOf(featureId);
    const action = index % 2 === 0 ? 'resume' : 'retry';
    if (variant === 'queue' && index === 4) {
      return new Promise<FeatureSnapshot>((resolve) => {
        release = () => resolve(feature(featureId, action));
      });
    }
    return Promise.resolve(feature(featureId, action, index !== 3));
  };
  api['dispatchFeatureAction'] = ({ featureId }: { featureId: string }) => {
    const index = ids.indexOf(featureId);
    if (variant === 'queue-timeout') return rejectWith(TIMEOUT);
    if (index === 2) return rejectWith(CONFLICT);
    return Promise.resolve({ result: 'accepted' });
  };
}

export function RecoveryScene(): React.ReactElement {
  const variant = recoveryVariant();
  const bulk = variant.startsWith('preview') || variant.startsWith('queue');
  return (
    <RecoverySheet
      serverKey={SERVER}
      bulkPreviewKey={bulk ? 1 : null}
      onClose={() => undefined}
      onNavigateToFeature={() => undefined}
    />
  );
}
