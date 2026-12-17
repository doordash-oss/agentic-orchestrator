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
import { firstBlocker, reviewGate, type ReviewGateInput } from './reviewGate';

const base: ReviewGateInput = {
  dirty: false,
  mutating: false,
  conflict: false,
  comparing: false,
  unverified: false,
  canIterate: true,
  savedRevision: 'r2',
  validation: {
    kind: 'done',
    result: { applicable: true, valid: true, revision: 'r2', findings: [] },
  },
};

describe('reviewGate', () => {
  it('allows both decisions for a saved, checked, conflict-free draft', () => {
    const gate = reviewGate(base);
    expect(gate.approve).toEqual({ enabled: true, reason: null });
    expect(gate.iterate).toEqual({ enabled: true, reason: null });
    expect(gate.save.enabled).toBe(false);
  });

  it('never decides unsaved text, but lets it be saved even with findings', () => {
    const gate = reviewGate({
      ...base,
      dirty: true,
      validation: {
        kind: 'done',
        result: {
          applicable: true,
          valid: false,
          revision: 'r2',
          findings: [{ code: 'a', message: 'A' }],
        },
      },
    });
    expect(gate.save.enabled).toBe(true);
    expect(gate.approve.reason).toBe('Save the draft before you approve.');
    expect(gate.iterate.reason).toBe('Save the draft before you iterate.');
    expect(gate.issueCount).toBe(1);
  });

  it('lets Iterate follow the server permission regardless of findings', () => {
    const findings = {
      kind: 'done' as const,
      result: {
        applicable: true,
        valid: false,
        revision: 'r2',
        findings: [
          { code: 'a', message: 'A' },
          { code: 'b', message: 'B' },
        ],
      },
    };
    const gate = reviewGate({ ...base, validation: findings });
    expect(gate.iterate.enabled).toBe(true);
    expect(gate.approve.reason).toBe('Fix 2 issues before approving.');
    expect(reviewGate({ ...base, canIterate: false }).iterate.reason).toBe(
      'This review does not accept feedback for iteration.',
    );
  });

  it('waits for a check of exactly the saved revision before approving', () => {
    expect(reviewGate({ ...base, validation: { kind: 'pending' } }).approve.reason).toBe(
      'Checking the saved draft…',
    );
    expect(
      reviewGate({
        ...base,
        validation: {
          kind: 'done',
          result: { applicable: true, valid: true, revision: 'r1', findings: [] },
        },
      }).approve.enabled,
    ).toBe(false);
    expect(
      reviewGate({
        ...base,
        validation: { kind: 'failed', error: { code: 'E_X', summary: 'x' } as never },
      }).approve.reason,
    ).toBe('The check failed. Retry validation.');
    // A check that does not apply to this review is a success.
    expect(
      reviewGate({
        ...base,
        validation: {
          kind: 'done',
          result: { applicable: false, valid: false, revision: 'r0', findings: [] },
        },
      }).approve.enabled,
    ).toBe(true);
  });

  it('blocks Save, its shortcut and both decisions while a conflict is unresolved', () => {
    const gate = reviewGate({ ...base, dirty: true, conflict: true });
    expect(gate.save.enabled).toBe(false);
    expect(gate.iterate.enabled).toBe(false);
    expect(gate.approve.enabled).toBe(false);
    expect(firstBlocker(gate)).toBe('Compare with the newer server draft before you approve.');
  });

  it('blocks everything while a mutation is in flight or the review is unverified', () => {
    const mutating = reviewGate({ ...base, dirty: true, mutating: true });
    expect([mutating.save.enabled, mutating.iterate.enabled, mutating.approve.enabled]).toEqual([
      false,
      false,
      false,
    ]);
    const unverified = reviewGate({ ...base, unverified: true });
    expect(unverified.approve.reason).toBe('Check the review’s status before you approve.');
  });
});
