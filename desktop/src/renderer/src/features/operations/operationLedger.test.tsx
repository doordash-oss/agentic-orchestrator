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

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperationCheck } from '../../../../shared/ipc';
import { buildCanonicalError } from '../../../../shared/errors';
import { featureSnapshot, installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { OperationCheckNotice } from './OperationCheckNotice';
import {
  admitOperation,
  admitOperationAfterRead,
  checkFor,
  classifyOperationError,
  clearOperation,
  loadOperationChecks,
  operationChecksRead,
  recordOperation,
  resetOperationLedgerForTests,
  unresolvedChecks,
} from './operationLedger';

function check(overrides: Partial<OperationCheck> = {}): OperationCheck {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    serverKey: 'server-a',
    featureId: featureSnapshot().id,
    sourceRun: 1,
    effect: 'stop',
    recordedAt: '2026-12-15T10:00:00.000Z',
    status: 'uncertain',
    error: { code: 'E_REQUEST_TIMEOUT', title: 'Request timed out', summary: 'Maybe running.' },
    ...overrides,
  };
}

describe('operation ledger', () => {
  let mock: AgenticoMock;
  beforeEach(() => {
    resetOperationLedgerForTests();
    mock = installAgenticoMock({ feature: featureSnapshot() });
  });
  afterEach(() => resetOperationLedgerForTests());

  it('separates definitive rejections from possibly applied failures', () => {
    expect(classifyOperationError(buildCanonicalError('E_REQUEST_TIMEOUT'))).toBe('uncertain');
    expect(classifyOperationError(buildCanonicalError('E_SERVER_SWITCHED'))).toBe('uncertain');
    expect(
      classifyOperationError({ code: 'conflict', class: 'blocking', title: 'C', summary: 'S' }),
    ).toBe('rejected');
  });

  it('admits one operation per feature across entry points and blocks related passes', async () => {
    await loadOperationChecks('server-a');
    await loadOperationChecks('server-b');
    const first = admitOperation({ serverKey: 'server-a', featureId: 'parent' }, ['pass']);
    expect(first).not.toBeNull();
    expect(admitOperation({ serverKey: 'server-a', featureId: 'parent' })).toBeNull();
    expect(admitOperation({ serverKey: 'server-a', featureId: 'pass' })).toBeNull();
    // Another server's identical id is unrelated work.
    expect(admitOperation({ serverKey: 'server-b', featureId: 'parent' })).not.toBeNull();
    first!.release();
    first!.release();
    expect(admitOperation({ serverKey: 'server-a', featureId: 'parent' })).not.toBeNull();
  });

  it('blocks admission while a durable check is unresolved, except for its own continuation', async () => {
    vi.mocked(mock.api.listOperationChecks).mockResolvedValue([
      check({ featureId: 'f', effect: 'delete' }),
    ]);
    await loadOperationChecks('server-a');
    expect(admitOperation({ serverKey: 'server-a', featureId: 'f' })).toBeNull();
    expect(
      admitOperation({ serverKey: 'server-a', featureId: 'f' }, [], { continuing: check().id }),
    ).not.toBeNull();
    expect(checkFor('server-b', 'f')).toBeUndefined();
  });

  it('never lets an older list read overwrite a newer one', async () => {
    let resolveOld!: (value: OperationCheck[]) => void;
    vi.mocked(mock.api.listOperationChecks)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveOld = resolve)))
      .mockResolvedValueOnce([]);
    const old = loadOperationChecks('server-a');
    await loadOperationChecks('server-a');
    resolveOld([check()]);
    await old;
    expect(unresolvedChecks('server-a')).toEqual([]);
  });

  it('refuses admission until the checks are read, whichever screen asks', async () => {
    expect(operationChecksRead('server-a')).toEqual({ status: 'unread' });
    expect(admitOperation({ serverKey: 'server-a', featureId: 'f' })).toBeNull();
    vi.mocked(mock.api.listOperationChecks).mockResolvedValue([check({ featureId: 'f' })]);
    // The read-first admission reads by itself and finds the persisted check.
    expect(await admitOperationAfterRead({ serverKey: 'server-a', featureId: 'f' })).toMatchObject({
      kind: 'unresolved',
    });
    expect(operationChecksRead('server-a')).toEqual({ status: 'ready' });
    expect(mock.api.listOperationChecks).toHaveBeenCalledTimes(1);
  });

  it('refuses on a failed read, records it, and admits once a retry succeeds', async () => {
    vi.mocked(mock.api.listOperationChecks)
      .mockRejectedValueOnce(new Error('store unreadable'))
      .mockResolvedValueOnce([]);
    const refused = await admitOperationAfterRead({ serverKey: 'server-a', featureId: 'f' });
    expect(refused.kind).toBe('unread');
    expect(refused).toHaveProperty('error');
    expect(operationChecksRead('server-a').status).toBe('failed');
    expect(admitOperation({ serverKey: 'server-a', featureId: 'f' })).toBeNull();

    const admitted = await admitOperationAfterRead({ serverKey: 'server-a', featureId: 'f' });
    expect(admitted.kind).toBe('admitted');
    expect(operationChecksRead('server-a')).toEqual({ status: 'ready' });
  });

  it('keeps a check recorded while an earlier list read was in flight', async () => {
    await loadOperationChecks('server-a');
    let resolveList!: (value: OperationCheck[]) => void;
    vi.mocked(mock.api.listOperationChecks).mockImplementationOnce(
      () => new Promise((resolve) => (resolveList = resolve)),
    );
    const recorded = check({ id: '22222222-2222-4222-8222-222222222222', featureId: 'f' });
    vi.mocked(mock.api.recordOperationCheck).mockResolvedValueOnce(recorded);
    const list = loadOperationChecks('server-a');
    await recordOperation({ serverKey: 'server-a', featureId: 'f', sourceRun: 1, effect: 'stop' });
    // Main answered the list before it saw the write.
    resolveList([]);
    await list;
    expect(unresolvedChecks('server-a')).toEqual([recorded]);
    expect(admitOperation({ serverKey: 'server-a', featureId: 'f' })).toBeNull();
  });

  it('never resurrects a check cleared while an earlier list read was in flight', async () => {
    const stale = check({ featureId: 'f' });
    vi.mocked(mock.api.listOperationChecks).mockResolvedValueOnce([stale]);
    await loadOperationChecks('server-a');
    let resolveList!: (value: OperationCheck[]) => void;
    vi.mocked(mock.api.listOperationChecks).mockImplementationOnce(
      () => new Promise((resolve) => (resolveList = resolve)),
    );
    const list = loadOperationChecks('server-a');
    await clearOperation(stale);
    resolveList([stale]);
    await list;
    expect(unresolvedChecks('server-a')).toEqual([]);
  });
});

describe('OperationCheckNotice', () => {
  let mock: AgenticoMock;
  beforeEach(() => {
    resetOperationLedgerForTests();
    mock = installAgenticoMock({ feature: featureSnapshot() });
  });
  afterEach(() => resetOperationLedgerForTests());

  it('rechecks once on arrival, read-only, and keeps an inconclusive status', async () => {
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({ actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }] }),
    );
    const onResolved = vi.fn();
    render(<OperationCheckNotice check={check()} onResolved={onResolved} />);
    const region = screen.getByRole('region', { name: 'Stop outcome unknown' });
    expect(region).toHaveTextContent('Request timed out.');
    expect(
      await screen.findByText(
        'The server still offers Stop for this run, so it may not have stopped.',
      ),
    ).toBeInTheDocument();
    expect(mock.api.getFeature).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('treats a failed read as inconclusive, never as a retry', async () => {
    mock.api.getFeature.mockRejectedValue(new Error('offline'));
    render(<OperationCheckNotice check={check()} onResolved={vi.fn()} />);
    expect(
      await screen.findByText(/could not be read, so the outcome is still unknown/),
    ).toBeInTheDocument();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('clears only on verified evidence and reports what is true', async () => {
    mock.api.getFeature.mockResolvedValue(featureSnapshot({ actions: [] }));
    mock.api.listSessions.mockResolvedValue([]);
    const onResolved = vi.fn();
    render(<OperationCheckNotice check={check()} onResolved={onResolved} />);
    await waitFor(() =>
      expect(onResolved).toHaveBeenCalledWith({
        kind: 'applied',
        message: 'Run 1 is stopped. No sessions are running.',
      }),
    );
    expect(mock.api.clearOperationCheck).toHaveBeenCalledOnce();
  });

  it('lets the reader acknowledge independent verification after an inconclusive check', async () => {
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({ actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }] }),
    );
    const onResolved = vi.fn();
    render(<OperationCheckNotice check={check()} onResolved={onResolved} />);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'I verified the outcome' });
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    // A second read-only check, still inconclusive, offers the acknowledgment again.
    await user.click(await screen.findByRole('button', { name: 'I verified the outcome' }));
    await waitFor(() => expect(mock.api.clearOperationCheck).toHaveBeenCalledOnce());
    expect(onResolved).toHaveBeenCalledOnce();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });
});
