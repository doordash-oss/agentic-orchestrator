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
import type { RunDetailView } from '../../../../shared/ipc';
import { installAgenticoMock, featureSnapshot } from '../../test/agenticoMock';
import { determineRewind, determineRewindOutcome, type RewindRequestFacts } from './rewindOutcome';

const REQUEST: RewindRequestFacts = {
  featureId: 'abcd1234ef567890',
  sourceRun: 3,
  targetPhase: 'implement',
  roadmapPhase: 2,
};

function run(overrides: Partial<RunDetailView>): RunDetailView {
  return { runNumber: 3, artifactCount: 0, ...overrides };
}

const SEALED = run({
  sealedAt: '2026-12-15T10:00:00Z',
  sealReason: 'rewind',
  rewindTarget: 'implement',
  rewindRoadmapPhase: 2,
});
const SUCCESSOR = run({ runNumber: 4, carriedFromRun: 3, carriedPhases: ['plan'] });

describe('determineRewind', () => {
  it('applies only with a matching seal, a finished direct successor and an active run', () => {
    const outcome = determineRewind(REQUEST, {
      feature: { activeRun: 4, pipeline: 'medium' },
      source: SEALED,
      successor: SUCCESSOR,
    });
    expect(outcome.kind).toBe('applied');
    expect(outcome.kind === 'applied' && outcome.newRunNumber).toBe(4);
  });

  it('never infers success from an increased run number alone', () => {
    const outcome = determineRewind(REQUEST, {
      feature: { activeRun: 4, pipeline: 'medium' },
      source: run({}),
      successor: SUCCESSOR,
    });
    expect(outcome.kind).toBe('inconclusive');
    expect(outcome.message).toMatch(/not sealed/);
    expect(outcome.message).toMatch(/may already have changed/);
  });

  it('reports a different rewind (other target or scope) as superseded', () => {
    expect(
      determineRewind(REQUEST, {
        feature: { activeRun: 4, pipeline: 'medium' },
        source: { ...SEALED, rewindTarget: 'plan' },
        successor: SUCCESSOR,
      }).kind,
    ).toBe('superseded');
    expect(
      determineRewind(REQUEST, {
        feature: { activeRun: 4, pipeline: 'medium' },
        source: { ...SEALED, rewindRoadmapPhase: 1 },
        successor: SUCCESSOR,
      }).kind,
    ).toBe('superseded');
  });

  it('treats a recorded roadmap phase of 0 as a whole-phase rewind', () => {
    const outcome = determineRewind(
      { ...REQUEST, roadmapPhase: undefined },
      {
        feature: { activeRun: 4, pipeline: 'medium' },
        source: { ...SEALED, rewindRoadmapPhase: 0 },
        successor: SUCCESSOR,
      },
    );
    expect(outcome.kind).toBe('applied');
  });

  it('keeps an unrelated fork (not carried from the source) uncertain', () => {
    const outcome = determineRewind(REQUEST, {
      feature: { activeRun: 4, pipeline: 'medium' },
      source: SEALED,
      successor: { ...SUCCESSOR, carriedFromRun: 2 },
    });
    expect(outcome.kind).toBe('inconclusive');
  });

  it('keeps a still-committing successor uncertain', () => {
    const outcome = determineRewind(REQUEST, {
      feature: { activeRun: 4, pipeline: 'medium' },
      source: SEALED,
      successor: { ...SUCCESSOR, committing: true },
    });
    expect(outcome.kind).toBe('inconclusive');
    expect(outcome.message).toMatch(/still being created/);
  });

  it('keeps an inactive successor or an unconfirmed upgrade uncertain', () => {
    expect(
      determineRewind(REQUEST, {
        feature: { activeRun: 3, pipeline: 'medium' },
        source: SEALED,
        successor: SUCCESSOR,
      }).kind,
    ).toBe('inconclusive');
    expect(
      determineRewind(
        { ...REQUEST, upgradePipeline: 'large' },
        { feature: { activeRun: 4, pipeline: 'medium' }, source: SEALED, successor: SUCCESSOR },
      ).kind,
    ).toBe('inconclusive');
  });

  it('names a later successor instead of calling the created run current', () => {
    const outcome = determineRewind(REQUEST, {
      feature: { activeRun: 6, pipeline: 'medium' },
      source: SEALED,
      successor: SUCCESSOR,
    });
    expect(outcome.kind).toBe('applied');
    expect(outcome.kind === 'applied' && outcome.laterRun).toBe(6);
    expect(outcome.message).toMatch(/Run 6 has replaced it since/);
  });
});

describe('determineRewindOutcome', () => {
  it('reads the feature, the source and the direct successor only', async () => {
    const mock = installAgenticoMock({ feature: featureSnapshot({ activeRun: 4 }) });
    mock.api.getRun.mockImplementation(({ runNumber }: { runNumber: number }) =>
      Promise.resolve(runNumber === 3 ? SEALED : SUCCESSOR),
    );
    const outcome = await determineRewindOutcome(REQUEST);
    expect(outcome.kind).toBe('applied');
    expect(mock.api.getRun.mock.calls.map(([request]) => request.runNumber)).toEqual([3, 4]);
  });

  it('does not look for a successor while the source is still active', async () => {
    const mock = installAgenticoMock({ feature: featureSnapshot({ activeRun: 3 }) });
    mock.api.getRun.mockResolvedValue(run({}));
    const outcome = await determineRewindOutcome(REQUEST);
    expect(outcome.kind).toBe('inconclusive');
    expect(mock.api.getRun).toHaveBeenCalledTimes(1);
  });
});
