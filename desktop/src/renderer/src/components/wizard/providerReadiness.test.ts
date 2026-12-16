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
import type { ProviderReadiness } from '../../../../shared/ipc';
import {
  providerAuthenticationLabel,
  providerExecutableLabel,
  providerRemedyCommand,
  providerStateLabel,
} from './providerReadiness';

const unauthenticated: ProviderReadiness = {
  name: 'claude',
  installed: true,
  version: '2.1.0',
  ready: false,
  issue: {
    code: 'unauthenticated',
    class: 'blocking',
    title: 'Unauthenticated',
    summary: 'Not signed in.',
    remediation: { hint: 'claude login' },
  },
};

describe('provider readiness language', () => {
  it('reports sign-in only as far as readiness evidences it', () => {
    expect(providerAuthenticationLabel({ name: 'c', installed: true, ready: true })).toBe(
      'signed in',
    );
    expect(providerAuthenticationLabel(unauthenticated)).toBe('not signed in');
    // Installed but blocked by something else: sign-in is unknown, not assumed.
    expect(
      providerAuthenticationLabel({
        ...unauthenticated,
        issue: { ...unauthenticated.issue!, code: 'version_unsupported' },
      }),
    ).toBe('—');
    expect(providerAuthenticationLabel({ name: 'c', installed: false, ready: false })).toBe('—');
  });

  it('words installation, state and the remedy command', () => {
    expect(providerExecutableLabel(unauthenticated)).toBe('installed');
    expect(providerExecutableLabel({ name: 'c', installed: false, ready: false })).toBe(
      'not found',
    );
    expect(providerStateLabel(unauthenticated)).toBe('Needs attention');
    expect(providerStateLabel({ name: 'c', installed: true, ready: true })).toBe('Ready');
    expect(providerRemedyCommand(unauthenticated)).toBe('claude login');
    expect(providerRemedyCommand({ name: 'c', installed: true, ready: true })).toBeUndefined();
  });
});
