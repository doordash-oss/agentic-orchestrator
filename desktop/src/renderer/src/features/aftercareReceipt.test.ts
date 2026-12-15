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
import { featureSnapshot } from '../test/agenticoMock';
import { phasesFact } from './aftercareReceipt';

describe('phasesFact', () => {
  it('counts the phases the run detail actually recorded', () => {
    const snapshot = featureSnapshot({ pipeline: 'medium' });
    const fact = phasesFact(snapshot, {
      runNumber: 8,
      artifactCount: 0,
      timing: { totalSeconds: 100, byPhase: { Plan: 10, Implement: 60 } },
    });
    expect(fact.summary).toBe(`2 of ${fact.stages} phases recorded`);
  });

  it('makes no claim when the run detail carries no per-phase record', () => {
    expect(phasesFact(featureSnapshot({ pipeline: 'medium' }), null).summary).toBeNull();
    expect(
      phasesFact(featureSnapshot({ pipeline: 'medium' }), { runNumber: 8, artifactCount: 0 })
        .summary,
    ).toBeNull();
  });
});
