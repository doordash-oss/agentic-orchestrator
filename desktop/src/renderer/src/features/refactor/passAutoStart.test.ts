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

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeatureSnapshot } from '../../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../../test/agenticoMock';
import {
  armAutoStart,
  autoStartIntent,
  cancelAutoStart,
  checkAutoStart,
  holdAutoStart,
  resetPassAutoStartForTests,
  supersedeAutoStart,
  usePassAutoStartDriver,
} from './passAutoStart';

const SERVER = 'local';
const PARENT = 'parent1234ef5678';
const CHILD = 'child1234ef567890';

function child(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    id: CHILD,
    name: 'Rebase onto main',
    status: 'Created',
    parentId: PARENT,
    setupComplete: true,
    setup: { status: 'done', attempt: 1, tasks: [] },
    actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
    ...overrides,
  });
}

function parent(activeChildId: string | null = CHILD): FeatureSnapshot {
  return featureSnapshot({
    id: PARENT,
    name: 'Electron app',
    status: 'Published',
    ...(activeChildId === null
      ? {}
      : {
          activeChild: {
            id: activeChildId,
            name: 'Rebase onto main',
            kind: 'rebase',
            displayToken: 'rebase:x',
            displayState: 'Active',
            pipeline: 'medium',
            status: 'Created',
            startedAt: '2026-12-15T10:00:00Z',
            cost: { totalUsd: 0, byPhase: {} },
            integrationState: 'pending',
            warnings: [],
          },
        }),
  });
}

function install(childSnapshot: FeatureSnapshot, parentSnapshot = parent()) {
  const mock = installAgenticoMock();
  const dispatch = vi.fn(() => Promise.resolve({ result: 'started' }));
  window.agentico.getFeature = vi.fn((id: string) =>
    Promise.resolve(id === CHILD ? childSnapshot : parentSnapshot),
  );
  window.agentico.dispatchFeatureAction = dispatch as never;
  return { mock, dispatch };
}

beforeEach(resetPassAutoStartForTests);
afterEach(() => vi.restoreAllMocks());

describe('pass automatic start', () => {
  it('starts the exact confirmed child once, however many checks race', async () => {
    const { dispatch } = install(child());
    armAutoStart(SERVER, PARENT, CHILD);
    await Promise.all([
      checkAutoStart(SERVER, CHILD),
      checkAutoStart(SERVER, CHILD),
      checkAutoStart(SERVER, CHILD),
    ]);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ featureId: CHILD, action: 'start' });
    expect(autoStartIntent(SERVER, CHILD)?.status).toBe('sent');
  });

  it('never re-arms: a canceled start stays canceled on a replayed launch', async () => {
    const { dispatch } = install(child());
    armAutoStart(SERVER, PARENT, CHILD);
    cancelAutoStart(SERVER, CHILD, 'user');
    expect(armAutoStart(SERVER, PARENT, CHILD)).toBe(false);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).not.toHaveBeenCalled();
    expect(autoStartIntent(SERVER, CHILD)).toMatchObject({ status: 'canceled', reason: 'user' });
  });

  it('waits while setup runs and starts on the event that reports setup done', async () => {
    let snapshot = child({
      status: 'SettingUpWorktrees',
      setupComplete: false,
      actions: [{ id: 'start', enabled: false, disabledReasons: [] }],
    });
    const { mock, dispatch } = install(snapshot);
    window.agentico.getFeature = vi.fn((id: string) =>
      Promise.resolve(id === CHILD ? snapshot : parent()),
    );
    renderHook(() => usePassAutoStartDriver(SERVER));
    armAutoStart(SERVER, PARENT, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).not.toHaveBeenCalled();
    snapshot = child();
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature', featureId: CHILD } as never);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
  });

  it('cancels on failed setup and leaves Start to the user after repair', async () => {
    const { dispatch } = install(
      child({ setup: { status: 'failed', attempt: 1, tasks: [] }, setupComplete: false }),
    );
    armAutoStart(SERVER, PARENT, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(autoStartIntent(SERVER, CHILD)).toMatchObject({
      status: 'canceled',
      reason: 'setup-failed',
    });
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cancels when the parent no longer lists the child or lists a replacement', async () => {
    const { dispatch } = install(child(), parent('another1234ef567'));
    armAutoStart(SERVER, PARENT, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(autoStartIntent(SERVER, CHILD)).toMatchObject({ reason: 'replaced' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cancels on a closed child', async () => {
    const { dispatch } = install(child({ closeOutcome: 'discarded' }));
    armAutoStart(SERVER, PARENT, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(autoStartIntent(SERVER, CHILD)).toMatchObject({ reason: 'closed' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cancels unsent starts when the connection drops or the server changes', () => {
    install(child());
    armAutoStart(SERVER, PARENT, CHILD);
    armAutoStart('remote-b', PARENT, CHILD);
    const { rerender } = renderHook(({ key }) => usePassAutoStartDriver(key), {
      initialProps: { key: SERVER as string | null },
    });
    expect(autoStartIntent(SERVER, CHILD)?.status).toBe('armed');
    expect(autoStartIntent('remote-b', CHILD)).toMatchObject({ reason: 'connection' });
    rerender({ key: null });
    expect(autoStartIntent(SERVER, CHILD)).toMatchObject({ reason: 'connection' });
  });

  it('a manual Start withdraws the automatic one', async () => {
    const { dispatch } = install(child());
    armAutoStart(SERVER, PARENT, CHILD);
    supersedeAutoStart(SERVER, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('holds during discard review and resumes the original choice after a fresh check', async () => {
    const { dispatch } = install(child());
    armAutoStart(SERVER, PARENT, CHILD);
    holdAutoStart(SERVER, CHILD, true);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).not.toHaveBeenCalled();
    holdAutoStart(SERVER, CHILD, false);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
  });

  it('a failed Start belongs to the child and is never retried', async () => {
    const { dispatch } = install(child());
    dispatch.mockRejectedValueOnce(new Error('boom'));
    armAutoStart(SERVER, PARENT, CHILD);
    await checkAutoStart(SERVER, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(autoStartIntent(SERVER, CHILD)?.status).toBe('failed');
  });

  it('keeps identical child ids on different servers apart', async () => {
    const { dispatch } = install(child());
    armAutoStart('remote-b', PARENT, CHILD);
    await checkAutoStart(SERVER, CHILD);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
