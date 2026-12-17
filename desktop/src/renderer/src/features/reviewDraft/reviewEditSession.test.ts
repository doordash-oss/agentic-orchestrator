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

import { describe, expect, it, type vi } from 'vitest';
import { installAgenticoMock } from '../../test/agenticoMock';
import { exportReviewEdits, importReviewEdits, sharedReviewEdits } from './reviewEditSession';

describe('the session review-edit store', () => {
  it('starts every pending write at window teardown and hands its edits off', async () => {
    const api = installAgenticoMock().api as unknown as {
      saveLocalReviewDraft: ReturnType<typeof vi.fn>;
    };
    const key = {
      runtimeId: 'server-a',
      featureId: 'feature-a',
      reviewId: 'phase-plan',
      baseDraftRevision: 'rev-1',
    };
    sharedReviewEdits().edit(key, '# Plan!', {
      label: 'phase-plan.md',
      baseText: '# Plan',
      destinationFeatureId: 'feature-a',
    });
    window.dispatchEvent(new Event('pagehide'));
    await sharedReviewEdits().settled(key);
    expect(api.saveLocalReviewDraft).toHaveBeenCalledWith({ ...key, text: '# Plan!' });

    const handoff = exportReviewEdits();
    expect(handoff.edits).toMatchObject([{ key, text: '# Plan!', onDisk: true }]);
    importReviewEdits({ edits: 'not a handoff' });
    expect(sharedReviewEdits().latest(key)?.text).toBe('# Plan!');
  });
});
