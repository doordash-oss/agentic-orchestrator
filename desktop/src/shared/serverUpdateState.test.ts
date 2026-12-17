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
import type { ServerUpdateState } from './ipc';
import {
  serverUpdatePolicyLabel,
  serverUpdateStatusLabel,
  serverUpdateSummary,
  serverUpdateVerbs,
} from './serverUpdateState';

function state(overrides: Partial<ServerUpdateState> = {}): ServerUpdateState {
  return {
    status: 'available',
    policy: 'notify',
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    installation: 'tarball',
    signature: 'unverified',
    ...overrides,
  };
}

const IDLE = {
  features: 0,
  supervisorActive: false,
  supervisorWaiting: false,
  repository: 0,
  pendingAdmissions: 0,
  detectionFailed: false,
};
const NOW = Date.parse('2026-09-17T00:00:00Z');

describe('serverUpdateVerbs', () => {
  it('offers both install verbs for an available release under notify', () => {
    expect(serverUpdateVerbs(state({ activity: IDLE }), NOW)).toEqual({
      check: true,
      installWhenIdle: true,
      installNow: true,
      installNowStopsWork: false,
      moveToNow: false,
      cancel: false,
      cancelMaySkip: false,
    });
  });

  it.each([
    [
      'auto keeps Install now only',
      { policy: 'auto' as const },
      { installWhenIdle: false, installNow: true },
    ],
    [
      'notify, retryable settled failure',
      { status: 'failed' as const },
      { installWhenIdle: true, installNow: true, cancel: false },
    ],
    [
      'auto after a failure',
      { status: 'failed' as const, policy: 'auto' as const },
      { installWhenIdle: false, installNow: true },
    ],
    [
      'retained failure needs cancel first',
      { status: 'failed' as const, method: 'idle' as const },
      { installNow: false, installWhenIdle: false, cancel: true },
    ],
    [
      'suppressed rollback',
      { status: 'failed' as const, rolledBack: true },
      { installNow: false, installWhenIdle: false, check: true },
    ],
    [
      'stoppable work needs a stop decision',
      { activity: { ...IDLE, features: 1 } },
      { installNow: true, installNowStopsWork: true, installWhenIdle: true },
    ],
    [
      'waiting supervisor is stoppable',
      { activity: { ...IDLE, supervisorActive: true, supervisorWaiting: true } },
      { installNowStopsWork: true },
    ],
    [
      'repository work blocks now, not idle',
      { activity: { ...IDLE, repository: 1 } },
      { installNow: false, installWhenIdle: true },
    ],
    [
      'held admissions call for a stop decision, the server refuses protected ones',
      { activity: { ...IDLE, pendingAdmissions: 1 } },
      { installNow: true, installNowStopsWork: true },
    ],
    [
      'unread activity blocks any manual install',
      { activity: { ...IDLE, detectionFailed: true } },
      { installNow: false, installWhenIdle: false },
    ],
    [
      'missing activity blocks any manual install',
      { activity: undefined },
      { installNow: false, installWhenIdle: false },
    ],
    [
      'scheduled idle can move to now and cancel',
      { status: 'scheduled' as const, method: 'idle' as const, targetVersion: '2.0.0' },
      { check: false, moveToNow: true, cancel: true, installNow: false },
    ],
    [
      'scheduled window under auto may skip',
      {
        status: 'scheduled' as const,
        method: 'idle' as const,
        policy: 'auto' as const,
        scheduledFor: '2026-09-18T00:00:00Z',
      },
      { cancel: true, cancelMaySkip: true },
    ],
    [
      'downloading can cancel',
      { status: 'downloading' as const },
      { cancel: true, check: false, moveToNow: false },
    ],
    [
      'verified can cancel',
      { status: 'verified' as const, method: 'now' as const },
      { cancel: true, moveToNow: false },
    ],
    [
      'draining is final',
      { status: 'draining' as const },
      { cancel: false, check: false, installNow: false },
    ],
    ['restarting is final', { status: 'restarting' as const }, { cancel: false, check: false }],
    [
      'checking holds actions',
      { status: 'checking' as const },
      { check: false, installNow: false },
    ],
    [
      'confirmed can check',
      { status: 'confirmed' as const, latestVersion: '1.0.0' },
      { check: true, installNow: false },
    ],
    [
      'up to date can only check',
      { status: 'up_to_date' as const, latestVersion: '1.0.0' },
      { check: true, installNow: false, installWhenIdle: false },
    ],
  ])('%s', (_label, overrides, expected) => {
    expect(serverUpdateVerbs(state({ activity: IDLE, ...overrides }), NOW)).toMatchObject(expected);
  });

  it('offers nothing for disabled or unsupported installations', () => {
    for (const status of ['disabled', 'unsupported'] as const) {
      expect(serverUpdateVerbs(state({ status, activity: IDLE }), NOW)).toMatchObject({
        check: false,
        installNow: false,
        installWhenIdle: false,
        cancel: false,
      });
    }
  });

  it('honors the server retry deadline before offering Check', () => {
    const verbs = serverUpdateVerbs(
      state({ status: 'failed', activity: IDLE, retryNotBefore: '2026-09-17T01:00:00Z' }),
      NOW,
    );
    expect(verbs.check).toBe(false);
    expect(verbs.checkBlockedReason).toMatch(/accepts another check/);
    expect(
      serverUpdateVerbs(state({ activity: IDLE, retryNotBefore: '2026-09-16T01:00:00Z' }), NOW)
        .check,
    ).toBe(true);
  });
});

describe('server update copy', () => {
  it('names the policy and the waiting state in plain words', () => {
    expect(serverUpdatePolicyLabel(state({ policy: 'auto' }))).toBe(
      'Installs automatically when idle',
    );
    expect(serverUpdateStatusLabel(state({ status: 'scheduled' }))).toBe('Waiting for idle');
    expect(
      serverUpdateStatusLabel(
        state({ status: 'scheduled', scheduledFor: '2026-09-17T01:00:00.000Z' }),
      ),
    ).toBe('Waiting for window');
    expect(serverUpdateSummary(state({ status: 'scheduled', targetVersion: '2.0.0' }))).toMatch(
      /no deadline/i,
    );
  });

  it('never promises a schedule from policy alone', () => {
    expect(serverUpdateSummary(state({ policy: 'auto' }))).toBe(
      'Version 2.0.0 is available. Automatic policy installs it once the server is idle; nothing is scheduled yet.',
    );
  });

  it('confirms health only from a matching receipt', () => {
    expect(serverUpdateStatusLabel(state({ status: 'confirmed', currentVersion: '2.0.0' }))).toBe(
      'Finishing',
    );
    const confirmed = state({
      status: 'confirmed',
      currentVersion: '2.0.0',
      receipt: { outcome: 'confirmed', fromVersion: '1.0.0', toVersion: '2.0.0' },
    });
    expect(serverUpdateStatusLabel(confirmed)).toBe('Updated');
    expect(serverUpdateSummary(confirmed)).toMatch(/confirmed healthy/);
  });

  it('renders unsupported installs with the supplied remedy and rollbacks plainly', () => {
    expect(
      serverUpdateSummary(state({ status: 'unsupported', remediation: 'Use brew upgrade.' })),
    ).toBe('Use brew upgrade.');
    expect(serverUpdateStatusLabel(state({ status: 'failed', rolledBack: true }))).toBe(
      'Rolled back',
    );
  });
});
