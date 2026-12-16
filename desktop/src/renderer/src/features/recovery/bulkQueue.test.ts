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

import { describe, expect, it, vi } from 'vitest';
import type { FeatureSnapshot, RecoverySnapshot } from '../../../../shared/ipc';
import { ipcError, orphanSessionError } from '../../test/agenticoMock';
import { parseIpcError } from '../../wizard/ipcError';
import { runBulkQueue, tallyQueue, type QueueDeps } from './bulkQueue';
import type { BulkCandidate } from './recoveryModel';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const id = (n: number) => `feed00000000000${n}`;

function rows(count: number): BulkCandidate[] {
  return Array.from({ length: count }, (_, index) => ({
    featureId: id(index + 1),
    featureName: `Feature ${index + 1}`,
    action: 'resume' as const,
    repos: ['alpha'],
    run: 1,
  }));
}

function feature(featureId: string, enabled = true, run = 1): FeatureSnapshot {
  return {
    id: featureId,
    activeRun: run,
    actions: [
      {
        id: 'resume',
        enabled,
        ...(enabled
          ? {}
          : { disabledReasons: [{ code: 'busy', message: 'The feature is running.' }] }),
      },
    ],
  } as unknown as FeatureSnapshot;
}

const emptyScan: RecoverySnapshot = { snapshotId: 's', items: [] };

function harness(overrides: Partial<QueueDeps> = {}) {
  let cancelled = false;
  let connected = true;
  const dispatch = vi.fn(async () => ({ result: 'accepted' }));
  const deps: QueueDeps = {
    getFeature: vi.fn(async (featureId: string) => feature(featureId)),
    scanOrphans: vi.fn(async () => emptyScan),
    dispatch,
    connected: () => connected,
    cancelled: () => cancelled,
    admit: async () => ({ kind: 'admitted', release: () => {} }),
    onStage: vi.fn(),
    onSettled: vi.fn(),
    ...overrides,
  };
  return {
    deps,
    dispatch: deps.dispatch as ReturnType<typeof vi.fn>,
    cancel: () => {
      cancelled = true;
    },
    disconnect: () => {
      connected = false;
    },
  };
}

describe('runBulkQueue', () => {
  it('settles one success, one ordinary failure and one ineligible row, then cancels during the fourth check', async () => {
    const fourthRead = deferred<FeatureSnapshot>();
    const h = harness();
    h.deps.getFeature = vi.fn(async (featureId: string) => {
      if (featureId === id(3)) return feature(featureId, false);
      if (featureId === id(4)) return fourthRead.promise;
      return feature(featureId);
    });
    h.dispatch.mockImplementation(async ({ featureId }: { featureId: string }) => {
      if (featureId === id(2)) throw ipcError('E_CONFLICT', 'Resume was rejected.');
      return { result: 'accepted' };
    });

    const run = runBulkQueue(rows(5), h.deps);
    await vi.waitFor(() => expect(h.deps.getFeature).toHaveBeenCalledWith(id(4)));
    h.cancel();
    fourthRead.resolve(feature(id(4)));
    const result = await run;

    expect(result.cause).toBe('cancelled');
    expect(result.results.map((r) => r.kind)).toEqual([
      'succeeded',
      'failed',
      'ineligible',
      'not-started',
      'not-started',
    ]);
    expect(tallyQueue(result.results)).toMatchObject({
      succeeded: 1,
      failed: 1,
      ineligible: 1,
      notStarted: 2,
    });
    // Only the first two rows were ever sent: nothing for the ineligible,
    // the cancelled check or the row after it.
    expect(h.dispatch.mock.calls.map(([request]) => request.featureId)).toEqual([id(1), id(2)]);
  });

  it('lets only the in-flight action finish when cancel arrives during dispatch', async () => {
    const send = deferred<{ result: string }>();
    const h = harness();
    h.dispatch.mockImplementation(async ({ featureId }: { featureId: string }) =>
      featureId === id(2) ? send.promise : { result: 'accepted' },
    );
    const run = runBulkQueue(rows(4), h.deps);
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(2));
    h.cancel();
    send.resolve({ result: 'accepted' });
    const result = await run;
    expect(result.cause).toBe('cancelled');
    expect(result.results.map((r) => r.kind)).toEqual([
      'succeeded',
      'succeeded',
      'not-started',
      'not-started',
    ]);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it('does not send a row whose recheck succeeded after cancel was requested', async () => {
    const scan = deferred<RecoverySnapshot>();
    const h = harness({ scanOrphans: vi.fn(() => scan.promise) });
    const run = runBulkQueue(rows(1), h.deps);
    await vi.waitFor(() => expect(h.deps.scanOrphans).toHaveBeenCalled());
    h.cancel();
    scan.resolve(emptyScan);
    const result = await run;
    expect(result.cause).toBe('cancelled');
    expect(result.results).toEqual([{ kind: 'not-started' }]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('stops before sending when the orphan check fails and counts the remainder as not started', async () => {
    const h = harness();
    let scans = 0;
    h.deps.scanOrphans = vi.fn(async () => {
      scans += 1;
      if (scans === 2) throw ipcError('E_INTERNAL', 'The recovery scan failed.');
      return emptyScan;
    });
    const result = await runBulkQueue(rows(3), h.deps);
    expect(result.cause).toBe('scan-failed');
    expect(result.stopError?.code).toBe('E_INTERNAL');
    expect(result.results.map((r) => r.kind)).toEqual(['succeeded', 'not-started', 'not-started']);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('skips only the feature with a newly live orphan and names its process', async () => {
    const h = harness();
    h.deps.scanOrphans = vi.fn(async () => ({
      snapshotId: 's2',
      items: [
        {
          key: `${id(1)}:alpha`,
          featureId: id(1),
          repoName: 'alpha',
          pid: 4242,
          processAlive: true,
          error: orphanSessionError(),
          allowedActions: ['resume', 'kill'],
          defaultAction: 'resume',
        },
      ],
    }));
    const result = await runBulkQueue(rows(2), h.deps);
    expect(result.cause).toBe('completed');
    expect(result.results[0]).toEqual({
      kind: 'ineligible',
      reason: expect.stringContaining('PID 4242'),
    });
    expect(result.results[1]!.kind).toBe('succeeded');
    expect(h.dispatch.mock.calls.map(([request]) => request.featureId)).toEqual([id(2)]);
  });

  it('never substitutes another action and skips a row whose run moved on', async () => {
    const h = harness();
    h.deps.getFeature = vi.fn(async (featureId: string) =>
      featureId === id(1)
        ? ({
            id: featureId,
            activeRun: 1,
            actions: [
              {
                id: 'resume',
                enabled: false,
                disabledReasons: [{ code: 'x', message: 'Paused by a review.' }],
              },
              { id: 'retry', enabled: true },
            ],
          } as unknown as FeatureSnapshot)
        : feature(featureId, true, 2),
    );
    const result = await runBulkQueue(rows(2), h.deps);
    expect(result.results).toEqual([
      { kind: 'ineligible', reason: 'Paused by a review.' },
      { kind: 'ineligible', reason: 'The feature moved from run 1 to run 2 after the preview.' },
    ]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('stops on a timed-out mutation, marks it unconfirmed, and sends nothing more', async () => {
    const h = harness();
    h.dispatch.mockImplementation(async ({ featureId }: { featureId: string }) => {
      if (featureId === id(1)) throw ipcError('E_REQUEST_TIMEOUT', 'The request timed out.');
      return { result: 'accepted' };
    });
    const result = await runBulkQueue(rows(3), h.deps);
    expect(result.cause).toBe('unconfirmed');
    expect(result.results[0]).toMatchObject({ kind: 'failed', unconfirmed: true });
    expect(result.results.slice(1).map((r) => r.kind)).toEqual(['not-started', 'not-started']);
    expect(tallyQueue(result.results)).toMatchObject({ failed: 1, unconfirmed: 1, notStarted: 2 });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('stops on lost connection without replaying anything', async () => {
    const h = harness();
    h.dispatch.mockImplementation(async () => {
      h.disconnect();
      return { result: 'accepted' };
    });
    const result = await runBulkQueue(rows(3), h.deps);
    expect(result.cause).toBe('connection-lost');
    expect(result.results.map((r) => r.kind)).toEqual(['succeeded', 'not-started', 'not-started']);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('settles an ordinary feature-read failure and continues', async () => {
    const h = harness();
    h.deps.getFeature = vi.fn(async (featureId: string) => {
      if (featureId === id(1)) throw ipcError('E_NOT_FOUND', 'Feature not found.');
      return feature(featureId);
    });
    const result = await runBulkQueue(rows(2), h.deps);
    expect(result.results.map((r) => r.kind)).toEqual(['failed', 'succeeded']);
    expect(result.results[0]).toMatchObject({ unconfirmed: false });
  });

  it('refuses a row another entry point already holds', async () => {
    const h = harness({ admit: async () => ({ kind: 'busy' }) });
    const result = await runBulkQueue(rows(1), h.deps);
    expect(result.results[0]).toEqual({
      kind: 'ineligible',
      reason: 'Another operation on this feature is still in progress.',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('skips a row whose earlier action still has an unresolved saved check', async () => {
    const h = harness({ admit: async () => ({ kind: 'unresolved' }) });
    const result = await runBulkQueue(rows(1), h.deps);
    expect(result.results[0]).toEqual({
      kind: 'ineligible',
      reason:
        'An earlier action on this feature has an unconfirmed outcome. Check it on the feature first.',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('stops before sending anything when the saved checks cannot be read', async () => {
    const error = parseIpcError(ipcError('E_INTERNAL', 'The checks store is unreadable.'));
    const h = harness({ admit: async () => ({ kind: 'unread', error }) });
    const result = await runBulkQueue(rows(2), h.deps);
    expect(result.cause).toBe('checks-unread');
    expect(result.stopError).toEqual(error);
    expect(result.results.map((r) => r.kind)).toEqual(['not-started', 'not-started']);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});
