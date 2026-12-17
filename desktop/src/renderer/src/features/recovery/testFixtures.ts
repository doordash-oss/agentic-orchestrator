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

/** Shared fixtures for the Recovery sheet's renderer tests. */
import type {
  BulkPreview,
  FeatureSnapshot,
  RecoveryItemView,
  RecoverySnapshot,
} from '../../../../shared/ipc';
import { featureSnapshot, orphanSessionError } from '../../test/agenticoMock';

export const LIVE_ID = 'abcd1234ef567890';
export const DEAD_ID = 'abcd1234ef567891';

export function orphan(overrides: Partial<RecoveryItemView> = {}): RecoveryItemView {
  return {
    key: `${LIVE_ID}:repo-a`,
    featureId: LIVE_ID,
    featureName: 'Live target',
    repoName: 'repo-a',
    phase: 'implement',
    iteration: 2,
    pid: 4242,
    processAlive: true,
    error: orphanSessionError(),
    logAvailable: true,
    allowedActions: ['resume', 'kill'],
    defaultAction: 'resume',
    ...overrides,
  };
}

export function deadOrphan(overrides: Partial<RecoveryItemView> = {}): RecoveryItemView {
  return orphan({
    key: `${DEAD_ID}:repo-b`,
    featureId: DEAD_ID,
    featureName: 'Stopped target',
    repoName: 'repo-b',
    pid: 5353,
    processAlive: false,
    error: orphanSessionError({ code: 'orphan_session_stale', title: 'Orphaned session state' }),
    ...overrides,
  });
}

export function scanOf(snapshotId: string, items: RecoveryItemView[]): RecoverySnapshot {
  return { snapshotId, items };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const BULK_IDS = [
  'b0000000000000a1',
  'b0000000000000a2',
  'b0000000000000a3',
  'b0000000000000a4',
  'b0000000000000a5',
];

export function bulkPreviewOf(ids = BULK_IDS): BulkPreview {
  return {
    previewId: 'bulk-1',
    eligible: ids.map((featureId, index) => ({
      featureId,
      featureName: `Bulk ${index + 1}`,
      action: index % 2 === 0 ? ('resume' as const) : ('retry' as const),
      enabled: true,
      repos: ['alpha'],
      run: 1,
    })),
    excluded: [
      {
        featureId: 'b0000000000000f9',
        featureName: 'Busy feature',
        action: 'resume',
        enabled: false,
        disabledReason: 'The feature is still running.',
        repos: ['beta'],
      },
    ],
  };
}

export function featureWith(
  id: string,
  action: 'resume' | 'retry',
  enabled = true,
): FeatureSnapshot {
  return featureSnapshot({
    id,
    activeRun: 1,
    actions: [
      {
        id: action,
        enabled,
        disabledReasons: enabled ? [] : [{ code: 'busy', message: 'Already running again.' }],
      },
    ] as FeatureSnapshot['actions'],
  });
}
