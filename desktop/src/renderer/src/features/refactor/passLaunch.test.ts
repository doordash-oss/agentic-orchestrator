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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FeatureSnapshot,
  OperationCheck,
  OperationCheckRecordRequest,
  RelationshipChildView,
} from '../../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../../test/agenticoMock';
import {
  admitOperation,
  loadOperationChecks,
  resetOperationLedgerForTests,
  unresolvedChecks,
} from '../operations/operationLedger';
import { verifyOperation } from '../operations/operationVerifiers';
import { canonicalRejection } from '../delivery/deliveryFixtures';
import { runPassLaunch, upToDateMessage, type PassLaunchReply } from './passLaunch';

const SERVER = 'local';
const PARENT = 'parent1234ef5678';
const CHILD = 'child1234ef567890';

function parent(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    id: PARENT,
    name: 'Electron app',
    status: 'Published',
    activeRun: 2,
    actions: [{ id: 'rebase', enabled: true, disabledReasons: [] }],
    ...overrides,
  });
}

function view(overrides: Partial<RelationshipChildView> = {}): RelationshipChildView {
  return {
    id: CHILD,
    name: 'Rebase onto main',
    kind: 'rebase',
    displayToken: 'rebase:x',
    displayState: 'Active',
    pipeline: 'medium',
    status: 'Created',
    startedAt: '2026-12-15T10:00:30Z',
    cost: { totalUsd: 0, byPhase: {} },
    integrationState: 'pending',
    warnings: [],
    ...overrides,
  };
}

let records: OperationCheckRecordRequest[];
let cleared: string[];

function install(features: Record<string, FeatureSnapshot | Error>) {
  installAgenticoMock();
  records = [];
  cleared = [];
  window.agentico.getFeature = vi.fn((id: string) => {
    const found = features[id];
    if (found === undefined || found instanceof Error) {
      return Promise.reject(found ?? new Error('missing'));
    }
    return Promise.resolve(found);
  });
  window.agentico.recordOperationCheck = vi.fn((request: OperationCheckRecordRequest) => {
    records.push(request);
    return Promise.resolve({
      ...request,
      recordedAt: '2026-12-15T10:00:00Z',
      status: 'pending',
    } as OperationCheck);
  });
  window.agentico.clearOperationCheck = vi.fn(({ id }: { id: string }) => {
    cleared.push(id);
    return Promise.resolve();
  }) as never;
  window.agentico.updateOperationCheck = vi.fn(() => Promise.resolve(null)) as never;
}

function launch(
  send: () => Promise<PassLaunchReply>,
  serverKey: () => string | null = () => SERVER,
) {
  return runPassLaunch({
    serverKey: SERVER,
    parent: parent(),
    effect: 'launch-rebase',
    currentServerKey: serverKey,
    send,
  });
}

beforeEach(resetOperationLedgerForTests);
afterEach(() => vi.restoreAllMocks());

describe('runPassLaunch', () => {
  it('saves a minimal check before the single send and validates the reply', async () => {
    const child = featureSnapshot({ id: CHILD, name: 'Rebase onto main', parentId: PARENT });
    install({ [PARENT]: parent(), [CHILD]: child });
    const order: string[] = [];
    const send = vi.fn(() => {
      order.push(`send after ${records.length} check`);
      return Promise.resolve({ childId: CHILD, parentId: PARENT, result: 'ok' });
    });
    const outcome = await launch(send);
    expect(outcome.kind).toBe('launched');
    expect(send).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['send after 1 check']);
    // Server, owner, run, operation and effect only.
    expect(Object.keys(records[0]!).sort()).toEqual(
      ['effect', 'featureId', 'id', 'serverKey', 'sourceRun'].sort(),
    );
    expect(records[0]).toMatchObject({ featureId: PARENT, sourceRun: 2, effect: 'launch-rebase' });
    expect(cleared).toEqual([records[0]!.id]);
  });

  it('a failed check write blocks the launch', async () => {
    install({ [PARENT]: parent() });
    window.agentico.recordOperationCheck = vi.fn(() => Promise.reject(new Error('disk full')));
    const send = vi.fn();
    const outcome = await launch(send);
    expect(outcome.kind).toBe('save-failed');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses while another operation on the parent or its pass is in flight', async () => {
    install({ [PARENT]: parent() });
    await loadOperationChecks(SERVER);
    const held = admitOperation({ serverKey: SERVER, featureId: PARENT });
    const send = vi.fn();
    expect((await launch(send)).kind).toBe('refused');
    expect(send).not.toHaveBeenCalled();
    held?.release();
  });

  it('rejects a changed target without substituting another command', async () => {
    install({
      [PARENT]: parent({
        actions: [
          {
            id: 'rebase',
            enabled: false,
            disabledReasons: [{ code: 'x', message: 'Publishing is in progress.' }],
          },
        ],
      }),
    });
    const send = vi.fn();
    const outcome = await launch(send);
    expect(outcome).toEqual({ kind: 'changed', reason: 'Publishing is in progress.' });
    expect(send).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
  });

  it('stops when the run moved or the server changed before sending', async () => {
    install({ [PARENT]: parent({ activeRun: 3 }) });
    const send = vi.fn();
    expect((await launch(send)).kind).toBe('changed');
    install({ [PARENT]: parent() });
    expect((await launch(send, () => 'remote-b')).kind).toBe('changed');
    expect(send).not.toHaveBeenCalled();
  });

  it('reports up to date quietly and clears the check', async () => {
    install({ [PARENT]: parent() });
    const outcome = await launch(() =>
      Promise.reject(
        canonicalRejection({
          code: 'rebase_already_up_to_date',
          class: 'warning',
          title: 'Already up to date',
          summary: 'Nothing to rebase.',
          context: { repositories: [{ name: 'alpha', rebase_target: 'origin/main' }] },
        }),
      ),
    );
    expect(outcome.kind).toBe('up-to-date');
    expect(cleared).toHaveLength(1);
    if (outcome.kind === 'up-to-date') {
      expect(upToDateMessage(outcome.error)).toBe(
        'Already up to date: alpha with origin/main. Nothing to rebase, so no pass was created.',
      );
    }
  });

  it('keeps the check uncertain on a lost reply and never resends', async () => {
    install({ [PARENT]: parent() });
    const send = vi.fn(() => Promise.reject(canonicalRejection('E_REQUEST_TIMEOUT')));
    const outcome = await launch(send);
    expect(outcome.kind).toBe('uncertain');
    expect(send).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveLength(0);
    expect(unresolvedChecks(SERVER)).toHaveLength(1);
  });

  it('flags a reply whose child belongs to another parent', async () => {
    const stranger = featureSnapshot({
      id: CHILD,
      name: 'Someone else',
      parentId: 'other12345678901',
    });
    install({ [PARENT]: parent(), [CHILD]: stranger });
    const outcome = await launch(() =>
      Promise.resolve({ childId: CHILD, parentId: PARENT, result: 'ok' }),
    );
    expect(outcome.kind).toBe('mismatch');
  });

  it('allows a deliberate feedback replay only against the active feedback pass', async () => {
    const feedbackView = view({ kind: 'review-feedback', name: 'Address feedback' });
    const busy = parent({
      activeChild: feedbackView,
      actions: [
        {
          id: 'review-feedback',
          enabled: false,
          disabledReasons: [{ code: 'x', message: 'A pass is active.' }],
        },
      ],
    });
    const child = featureSnapshot({ id: CHILD, name: 'Address feedback', parentId: PARENT });
    const replay = (childId: string, replayFlag = true) => {
      install({ [PARENT]: busy, [CHILD]: child });
      const send = vi.fn(() => Promise.resolve({ childId, parentId: PARENT, result: 'replayed' }));
      return runPassLaunch({
        serverKey: SERVER,
        parent: busy,
        effect: 'launch-feedback',
        currentServerKey: () => SERVER,
        send,
        replay: replayFlag,
      }).then((outcome) => ({ outcome, send }));
    };

    const same = await replay(CHILD);
    expect(same.outcome.kind).toBe('launched');
    expect(same.send).toHaveBeenCalledTimes(1);

    // An unrelated child in the reply is never accepted as the replay.
    expect((await replay('another1234567890')).outcome.kind).toBe('mismatch');

    // Without a deliberate replay the active pass blocks the launch.
    const plain = await replay(CHILD, false);
    expect(plain.outcome.kind).toBe('changed');
    expect(plain.send).not.toHaveBeenCalled();
  });
});

describe('pass launch verifier', () => {
  const check: OperationCheck = {
    id: '00000000-0000-4000-8000-000000000001',
    serverKey: SERVER,
    featureId: PARENT,
    sourceRun: 2,
    effect: 'launch-rebase',
    recordedAt: '2026-12-15T10:00:00Z',
    status: 'uncertain',
  };

  it('offers a later pass of the same kind only as a candidate to confirm', async () => {
    install({ [PARENT]: parent({ activeChild: view() }) });
    const outcome = await verifyOperation(check);
    expect(outcome.kind).toBe('inconclusive');
    expect(outcome.kind === 'inconclusive' ? outcome.candidate : undefined).toEqual({
      id: CHILD,
      name: 'Rebase onto main',
      active: true,
    });
  });

  it('ignores a pass that started before the launch or is another kind', async () => {
    install({
      [PARENT]: parent({
        activeChild: view({ startedAt: '2026-12-15T09:00:00Z' }),
        childHistory: [view({ id: 'other12345678901', kind: 'refactor' })],
      }),
    });
    const outcome = await verifyOperation(check);
    expect(outcome.kind === 'inconclusive' ? outcome.candidate : 'x').toBeUndefined();
  });

  it('confirms a discard only from the child’s own closure', async () => {
    const discard = { ...check, effect: 'discard-pass' as const, passId: CHILD };
    install({ [CHILD]: featureSnapshot({ id: CHILD, name: 'Pass', closeOutcome: 'discarded' }) });
    expect((await verifyOperation(discard)).kind).toBe('applied');
    install({ [CHILD]: featureSnapshot({ id: CHILD, name: 'Pass' }) });
    expect((await verifyOperation(discard)).kind).toBe('inconclusive');
  });
});
