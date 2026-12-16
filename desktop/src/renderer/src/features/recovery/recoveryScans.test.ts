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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecoverySnapshot } from '../../../../shared/ipc';
import { installAgenticoMock, orphanSessionError } from '../../test/agenticoMock';
import {
  backgroundRecoveryScan,
  invalidateRecoveryScan,
  isCurrentScan,
  recoveryScanHead,
  resetRecoveryScansForTests,
  scanRecovery,
  ScanServerChangedError,
  setRecoveryServer,
} from './recoveryScans';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function snapshot(id: string, alive = false): RecoverySnapshot {
  return {
    snapshotId: id,
    items: [
      {
        key: 'dead:alpha',
        featureId: 'abcd1234ef567890',
        repoName: 'alpha',
        processAlive: false,
        error: orphanSessionError(),
        allowedActions: ['resume', 'kill'],
        defaultAction: 'resume',
      },
      {
        key: 'live:beta',
        featureId: 'abcd1234ef567891',
        repoName: 'beta',
        pid: 7,
        processAlive: alive,
        error: orphanSessionError(),
        allowedActions: ['resume', 'kill'],
        defaultAction: 'resume',
      },
    ],
  };
}

afterEach(() => resetRecoveryScansForTests());

describe('recoveryScans', () => {
  it('supersedes every earlier scan, even with identical rows, and sorts live first', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(snapshot('one', true))
      .mockResolvedValueOnce(snapshot('two', true));
    setRecoveryServer('local');
    const first = await scanRecovery('local');
    expect(first.snapshot.items[0]!.processAlive).toBe(true);
    expect(isCurrentScan(first)).toBe(true);
    const second = await scanRecovery('local');
    expect(isCurrentScan(first)).toBe(false);
    expect(isCurrentScan(second)).toBe(true);
    expect(second.seq).toBeGreaterThan(first.seq);
  });

  it('joins a scan in flight, but a fresh ask waits for one sent after it', async () => {
    const mock = installAgenticoMock();
    const firstReply = deferred<RecoverySnapshot>();
    mock.api.scanRecovery
      .mockReturnValueOnce(firstReply.promise)
      .mockResolvedValueOnce(snapshot('fresh'));
    setRecoveryServer('local');
    const background = scanRecovery('local');
    const joined = scanRecovery('local');
    const fresh = scanRecovery('local', { fresh: true });
    firstReply.resolve(snapshot('early'));
    expect((await background).snapshot.snapshotId).toBe('early');
    expect((await joined).snapshot.snapshotId).toBe('early');
    expect((await fresh).snapshot.snapshotId).toBe('fresh');
    expect(mock.api.scanRecovery).toHaveBeenCalledTimes(2);
  });

  it('drops a late reply that arrives after the server changed', async () => {
    const mock = installAgenticoMock();
    const reply = deferred<RecoverySnapshot>();
    mock.api.scanRecovery.mockReturnValueOnce(reply.promise);
    setRecoveryServer('a');
    const pending = scanRecovery('a');
    setRecoveryServer('b');
    reply.resolve(snapshot('late'));
    await expect(pending).rejects.toBeInstanceOf(ScanServerChangedError);
    expect(recoveryScanHead('a').seq).toBe(0);
    expect(recoveryScanHead('b').seq).toBe(0);
  });

  it('keeps routine failures quiet and invalidation disarms until fresh evidence arrives', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery
      .mockResolvedValueOnce(snapshot('one'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(snapshot('two'));
    setRecoveryServer('local');
    const first = await scanRecovery('local');
    invalidateRecoveryScan('local', 'resync');
    expect(isCurrentScan(first)).toBe(false);
    expect(recoveryScanHead('local').invalidation).toBe('resync');
    backgroundRecoveryScan('local');
    await vi.waitFor(() => expect(mock.api.scanRecovery).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(recoveryScanHead('local').invalidation).toBe('resync');
    const second = await scanRecovery('local');
    expect(isCurrentScan(second)).toBe(true);
    expect(recoveryScanHead('local').invalidation).toBeNull();
  });
});
