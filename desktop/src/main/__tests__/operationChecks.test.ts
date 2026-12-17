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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanonicalErrorException } from '../../shared/errors';
import { OperationCheckStore } from '../operationChecks';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

describe('OperationCheckStore', () => {
  let dir: string;
  let serverKey: string | null;
  const now = () => new Date('2026-12-15T10:00:00.000Z');
  const make = () =>
    new OperationCheckStore(dir, { currentServerKey: () => serverKey, now, warn: vi.fn() });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-checks-'));
    serverKey = 'server-a';
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('persists a minimal record that survives a cold relaunch', () => {
    make().record({
      id: ID_A,
      serverKey: 'server-a',
      featureId: 'feat-1',
      sourceRun: 3,
      effect: 'rewind',
      rewind: { targetPhase: 'implement', roadmapPhase: 2 },
    });
    const reopened = make();
    expect(reopened.list('server-a')).toEqual([
      {
        id: ID_A,
        serverKey: 'server-a',
        featureId: 'feat-1',
        sourceRun: 3,
        effect: 'rewind',
        rewind: { targetPhase: 'implement', roadmapPhase: 2 },
        recordedAt: '2026-12-15T10:00:00.000Z',
        status: 'pending',
      },
    ]);
    const raw = fs.readFileSync(path.join(dir, 'operation-checks.json'), 'utf8');
    expect(raw).not.toMatch(/REWIND|consent|session|diagnostic/);
    expect(fs.statSync(path.join(dir, 'operation-checks.json')).mode & 0o777).toBe(0o600);
  });

  it('rejects extra fields so consent, typed text and session lists never persist', () => {
    expect(() =>
      make().record({
        id: ID_A,
        serverKey: 'server-a',
        featureId: 'feat-1',
        sourceRun: 1,
        effect: 'stop',
        typed: 'REWIND',
      } as never),
    ).toThrow(CanonicalErrorException);
  });

  it('isolates identical feature ids across servers', () => {
    const store = make();
    store.record({ id: ID_A, serverKey: 'server-a', featureId: 'f', sourceRun: 1, effect: 'stop' });
    serverKey = 'server-b';
    store.record({ id: ID_B, serverKey: 'server-b', featureId: 'f', sourceRun: 1, effect: 'stop' });
    expect(store.list('server-a').map((check) => check.id)).toEqual([ID_A]);
    expect(store.list('server-b').map((check) => check.id)).toEqual([ID_B]);
    expect(store.clear({ id: ID_A, serverKey: 'server-b' })).toBe(false);
    expect(store.list('server-a')).toHaveLength(1);
  });

  it('refuses to record for a server that is no longer connected', () => {
    serverKey = 'server-b';
    expect(() =>
      make().record({
        id: ID_A,
        serverKey: 'server-a',
        featureId: 'f',
        sourceRun: 1,
        effect: 'stop',
      }),
    ).toThrow(
      expect.objectContaining({
        canonical: expect.objectContaining({ code: 'E_OPERATION_CHECK_SERVER_CHANGED' }),
      }),
    );
  });

  it('reports a failed write as a save failure and keeps memory matching disk', () => {
    const store = make();
    fs.chmodSync(dir, 0o500);
    const writable = (() => {
      try {
        fs.writeFileSync(path.join(dir, 'probe'), 'x');
        return true;
      } catch {
        return false;
      }
    })();
    if (writable) {
      fs.chmodSync(dir, 0o700);
      return; // Running as root: permissions cannot force a write failure.
    }
    expect(() =>
      store.record({
        id: ID_A,
        serverKey: 'server-a',
        featureId: 'f',
        sourceRun: 1,
        effect: 'stop',
      }),
    ).toThrow(
      expect.objectContaining({
        canonical: expect.objectContaining({ code: 'E_OPERATION_CHECK_SAVE_FAILED' }),
      }),
    );
    fs.chmodSync(dir, 0o700);
    expect(store.list('server-a')).toEqual([]);
  });

  it('updates status and error without diagnostics, then clears', () => {
    const store = make();
    store.record({
      id: ID_A,
      serverKey: 'server-a',
      featureId: 'f',
      sourceRun: 1,
      effect: 'delete',
    });
    const updated = store.update({
      id: ID_A,
      serverKey: 'server-a',
      status: 'incomplete',
      serverOperationId: 'cascade:f',
      deletionStatus: 'cleanup_pending',
      error: { code: 'E_REQUEST_TIMEOUT', title: 'Request timed out', summary: 'Maybe running.' },
    });
    expect(updated).toMatchObject({ status: 'incomplete', serverOperationId: 'cascade:f' });
    expect(store.update({ id: ID_B, serverKey: 'server-a', status: 'uncertain' })).toBeNull();
    expect(store.clear({ id: ID_A, serverKey: 'server-a' })).toBe(true);
    expect(make().list('server-a')).toEqual([]);
  });

  it('moves a corrupt file aside and starts empty', () => {
    fs.writeFileSync(path.join(dir, 'operation-checks.json'), '{not json');
    const warn = vi.fn();
    const store = new OperationCheckStore(dir, { currentServerKey: () => serverKey, now, warn });
    expect(store.list('server-a')).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(dir, 'operation-checks.json.bak-1'))).toBe(true);
  });
  it('stores delivery targets by repository name only and refuses file lists or text', () => {
    make().record({
      id: ID_A,
      serverKey: 'server-a',
      featureId: 'feat-1',
      sourceRun: 2,
      effect: 'publish',
      targets: [
        { repo: 'api', kind: 'publish-new' },
        { repo: 'web', kind: 'publish-update' },
      ],
    });
    expect(make().list('server-a')[0]).toMatchObject({
      effect: 'publish',
      targets: [
        { repo: 'api', kind: 'publish-new' },
        { repo: 'web', kind: 'publish-update' },
      ],
    });
    expect(() =>
      make().record({
        id: ID_B,
        serverKey: 'server-a',
        featureId: 'feat-1',
        sourceRun: 2,
        effect: 'publish',
        targets: [{ repo: 'api', kind: 'publish-new', title: 'My PR' }],
      } as never),
    ).toThrow(CanonicalErrorException);
    expect(() =>
      make().record({
        id: ID_B,
        serverKey: 'server-a',
        featureId: 'feat-1',
        sourceRun: 2,
        effect: 'cleanup',
        dirtyFiles: ['a.txt'],
      } as never),
    ).toThrow(CanonicalErrorException);
  });

  it('keeps a Publish lock for the life of the process only, fenced by server', () => {
    const store = make();
    expect(store.listPublishLocks('server-a')).toEqual([]);
    store.lockPublish({ serverKey: 'server-a', featureId: 'feat-1' });
    expect(store.listPublishLocks('server-a')).toEqual(['feat-1']);
    expect(store.listPublishLocks('server-b')).toEqual([]);
    // Nothing reaches disk: a full quit and reopen is the documented remedy.
    expect(fs.existsSync(path.join(dir, 'operation-checks.json'))).toBe(false);
    expect(make().listPublishLocks('server-a')).toEqual([]);
    expect(() => store.lockPublish({ serverKey: 'server-a' } as never)).toThrow(
      CanonicalErrorException,
    );
  });
});
