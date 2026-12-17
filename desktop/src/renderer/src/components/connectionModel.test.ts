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

import { describe, expect, it } from 'vitest';
import { buildCanonicalError } from '../../../shared/errors';
import { ConnectionStateSchema, type ConnectionState } from '../../../shared/ipc';
import {
  EMPTY_HISTORY,
  failurePlan,
  headline,
  intendedServer,
  nextHistory,
  ownershipText,
  stageRows,
  type AttemptHistory,
} from './connectionModel';

function state(overrides: Record<string, unknown>): ConnectionState {
  return ConnectionStateSchema.parse({
    status: 'discovering',
    stage: 'discover',
    detail: 'Looking.',
    ownership: 'none',
    ...(overrides.status === 'ready' ? { kind: 'local' } : {}),
    ...overrides,
  });
}

function replay(states: ConnectionState[]): AttemptHistory {
  let history = EMPTY_HISTORY;
  let previous: ConnectionState | null = null;
  for (const next of states) {
    history = nextHistory(history, previous, next);
    previous = next;
  }
  return history;
}

const ALPHA = { serverKey: 'k-alpha', kind: 'local' as const, name: 'alpha', runtimeDir: '/rt/a' };
const FAR = { serverKey: '3f9a0c11', kind: 'remote' as const, name: 'far' };
const NEAR = { serverKey: '8d21bb07', kind: 'remote' as const, name: 'far' };

describe('stageRows', () => {
  it('marks the stages a launch actually passed as done, in order', () => {
    const steps = [
      state({ status: 'resolving-runtime', stage: 'resolve-runtime' }),
      state({ status: 'discovering', stage: 'discover' }),
      state({ status: 'launching', stage: 'connect', target: ALPHA }),
      state({ status: 'waiting-health', stage: 'wait-health', ownership: 'app-owned' }),
      state({ status: 'connecting', stage: 'authenticate', ownership: 'app-owned' }),
    ];
    const rows = stageRows(steps.at(-1)!, replay(steps));
    expect(rows.map((row) => [row.name, row.state])).toEqual([
      ['Resolve runtime', 'done'],
      ['Discover', 'done'],
      ['Connect', 'done'],
      ['Wait for health', 'done'],
      ['Authenticate', 'current'],
      ['Ready', 'pending'],
    ]);
  });

  it('skips health for an attach and never shows unreported stages as success', () => {
    // The view mounted after discovery: those stages were never observed.
    const steps = [
      state({ status: 'attaching', stage: 'connect', target: ALPHA }),
      state({ status: 'connecting', stage: 'authenticate', ownership: 'external' }),
    ];
    const rows = stageRows(steps.at(-1)!, replay(steps));
    expect(rows.map((row) => row.state)).toEqual([
      'unobserved',
      'unobserved',
      'done',
      'skipped',
      'current',
      'pending',
    ]);
  });

  it('pauses on a choice and fails at the failed stage', () => {
    const choice = state({
      status: 'awaiting-server-choice',
      stage: 'connect',
      candidates: [ALPHA, { ...ALPHA, serverKey: 'k-beta', name: 'beta', runtimeDir: '/rt/b' }],
    });
    expect(stageRows(choice, replay([choice]))[2]!.state).toBe('paused');

    const linkFailure = state({
      status: 'error',
      stage: 'connect',
      error: buildCanonicalError('E_REMOTE_UNREACHABLE'),
      startupLink: true,
    });
    const rows = stageRows(linkFailure, replay([linkFailure]));
    expect(rows.map((row) => row.state)).toEqual([
      'skipped',
      'skipped',
      'failed',
      'pending',
      'pending',
      'pending',
    ]);
    expect(rows[0]!.note).toBe('A server link names its server directly.');
  });

  it('starts a new attempt when a settled state gives way to progress', () => {
    const steps = [
      state({ status: 'discovering', stage: 'discover' }),
      state({ status: 'ready', stage: 'ready', ownership: 'external' }),
      state({ status: 'attaching', stage: 'connect', target: ALPHA }),
    ];
    const history = replay(steps);
    expect([...history.stages]).toEqual(['connect']);
    expect(history.fromSettled).toBe(true);
  });
});

describe('headline and identity', () => {
  it('leads with the server being reached, using a short ID for ambiguous remotes', () => {
    const attaching = state({ status: 'attaching', stage: 'connect', target: FAR });
    expect(headline(attaching, intendedServer(attaching, [FAR, NEAR]))).toBe(
      'Attaching to far (3f9a)',
    );
    expect(headline(attaching, intendedServer(attaching))).toBe('Attaching to far');
  });

  it('never implies control when ownership is unknown', () => {
    expect(ownershipText(state({}))).toEqual({
      label: 'Not known yet',
      explanation: 'Agentico only ever stops a server it started itself.',
    });
    expect(
      ownershipText(state({ status: 'ready', stage: 'ready', ownership: 'external' })).label,
    ).toBe('External runtime');
  });
});

describe('failurePlan', () => {
  const switchFailure = (code: string) =>
    state({
      status: 'error',
      stage: 'connect',
      error: { code, class: 'blocking', title: 'Switch failed', summary: 'The switch failed.' },
      switchContext: { attempted: FAR, previous: ALPHA },
    });

  it('leads with Back for incompatibility and credentials repaired elsewhere', () => {
    expect(failurePlan(switchFailure('E_REMOTE_INCOMPATIBLE'))!.actions).toEqual([
      { kind: 'back', label: 'Back to alpha', serverKey: 'k-alpha' },
      { kind: 'retry-switch', label: 'Retry', serverKey: FAR.serverKey },
      { kind: 'choose' },
    ]);
    const credentials = failurePlan(switchFailure('E_REMOTE_TOKEN_MISSING'))!;
    expect(credentials.actions[0]).toMatchObject({ kind: 'back' });
    expect(credentials.credentialNote).toContain('Settings → Servers');
  });

  it('leads with retrying the target for a transient switch failure', () => {
    expect(failurePlan(switchFailure('E_SWITCH_UNAVAILABLE'))!.actions.map((a) => a.kind)).toEqual([
      'retry-switch',
      'back',
      'choose',
    ]);
  });

  it('offers no Back when the previous server is unknown or the same', () => {
    const plan = failurePlan(
      state({
        status: 'error',
        stage: 'connect',
        error: buildCanonicalError('E_LAUNCH_FAILED'),
        switchContext: { attempted: ALPHA, previous: ALPHA, startLocal: true },
      }),
    )!;
    expect(plan.actions).toEqual([{ kind: 'retry-start', label: 'Retry' }, { kind: 'choose' }]);
  });

  it('gives a failed cold link its own Retry, the chooser and an explicit bundled start', () => {
    const plan = failurePlan(
      state({
        status: 'error',
        stage: 'connect',
        error: buildCanonicalError('E_REMOTE_UNREACHABLE'),
        startupLink: true,
      }),
    )!;
    expect(plan.actions.map((action) => ('label' in action ? action.label : action.kind))).toEqual([
      'Retry link',
      'choose',
      'Start bundled runtime',
    ]);
  });

  it('names a discovery Retry and explains it beforehand', () => {
    const plan = failurePlan(
      state({
        status: 'error',
        stage: 'connect',
        ownership: 'external',
        error: buildCanonicalError('E_EXTERNAL_RUNTIME_UNRESPONSIVE'),
        retryScope: 'discovery',
      }),
    )!;
    expect(plan.actions[0]).toEqual({ kind: 'retry', label: 'Retry discovery' });
    expect(plan.retryNote).toMatch(
      /may connect to a different server or start the bundled runtime/,
    );
  });

  it('reports main recovery and removes the promise once it stops', () => {
    const scheduled = failurePlan(
      state({
        status: 'crashed',
        stage: 'connect',
        error: buildCanonicalError('E_SERVER_CRASHED', { params: { outcome: 'exited' } }),
        recovery: { owner: 'app-managed', state: 'scheduled', attempt: 2, limit: 3 },
      }),
    )!;
    expect(scheduled.recoveryNote).toBe('Restarting automatically: attempt 2 of 3.');
    const exhausted = failurePlan(
      state({
        status: 'error',
        stage: 'connect',
        ownership: 'external',
        error: buildCanonicalError('E_REMOTE_SERVER_LOST'),
        recovery: { owner: 'remote', state: 'exhausted', attempt: 12 },
      }),
    )!;
    expect(exhausted.recoveryNote).toBe(
      'Automatic reconnect stopped. The server did not answer in time.',
    );
  });
});
