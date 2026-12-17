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

import { describe, expect, it, vi } from 'vitest';
import { buildCanonicalError, CanonicalErrorException } from '../shared/errors';
import type { FeatureActionView, FeatureSnapshot, FeatureSummaryView } from '../shared/ipc';
import { BulkService } from './bulk';

function summary(id: string, name: string): FeatureSummaryView {
  return { id, name, repos: ['alpha'] } as unknown as FeatureSummaryView;
}

function action(id: string, enabled: boolean, reason?: string): FeatureActionView {
  return {
    id,
    enabled,
    ...(reason === undefined ? {} : { disabledReasons: [{ code: 'x', message: reason }] }),
  } as unknown as FeatureActionView;
}

function snapshot(id: string, actions: FeatureActionView[], activeRun = 2): FeatureSnapshot {
  return { id, activeRun, actions } as unknown as FeatureSnapshot;
}

const IDS = [
  'aaaa000000000001',
  'aaaa000000000002',
  'aaaa000000000003',
  'aaaa000000000004',
  'aaaa000000000005',
];

describe('BulkService.preview', () => {
  it('prefers enabled Resume, then enabled Retry, and keeps the first applicable reason for exclusions', async () => {
    const details: Record<string, FeatureSnapshot | Error> = {
      [IDS[0]!]: snapshot(IDS[0]!, [action('resume', true), action('retry', true)]),
      [IDS[1]!]: snapshot(IDS[1]!, [
        action('resume', false, 'Resume is blocked by a review.'),
        action('retry', true),
      ]),
      [IDS[2]!]: snapshot(IDS[2]!, [
        action('resume', false, 'The feature is still running.'),
        action('retry', false, 'Nothing failed.'),
      ]),
      [IDS[3]!]: snapshot(IDS[3]!, [action('start', true)]),
      [IDS[4]!]: new CanonicalErrorException(
        buildCanonicalError('E_INTERNAL', { diagnostics: 'secret /home/someone/path' }),
      ),
    };
    const service = new BulkService({
      listFeatures: vi.fn(async () => ({
        features: IDS.map((id, index) => summary(id, `Feature ${index + 1}`)),
      })),
      getFeature: vi.fn(async (id: string) => {
        const detail = details[id]!;
        if (detail instanceof Error) throw detail;
        return detail;
      }),
    } as never);

    const preview = await service.preview();

    expect(preview.eligible).toEqual([
      expect.objectContaining({ featureId: IDS[0], action: 'resume', run: 2, repos: ['alpha'] }),
      expect.objectContaining({ featureId: IDS[1], action: 'retry', run: 2 }),
    ]);
    expect(preview.excluded.map((row) => [row.featureId, row.disabledReason])).toEqual([
      [IDS[2], 'The feature is still running.'],
      [IDS[3], 'Resume and Retry are not available for this feature.'],
      [IDS[4], expect.stringMatching(/^Couldn't read this feature: /)],
    ]);
    // A read failure names the canonical title only: no diagnostics cross.
    expect(preview.excluded[2]!.disabledReason).not.toContain('/home/');
  });
});
