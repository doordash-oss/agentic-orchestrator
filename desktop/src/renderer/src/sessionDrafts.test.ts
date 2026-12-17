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
import { SessionHandoffSchema, type ReviewEditsHandoff } from '../../shared/ipc';
import { CreationDraftsStore } from './features/creationDrafts';
import { SupervisorDraftsStore } from './features/supervisor/supervisorDrafts';
import { exportReviewEdits, importReviewEdits } from './features/reviewDraft/reviewEditSession';
import { exportSessionDrafts, importSessionDrafts } from './sessionDrafts';

function owners() {
  return {
    supervisor: new SupervisorDraftsStore(),
    creation: new CreationDraftsStore(),
    attention: new Map(),
  };
}

function edits(text: string): ReviewEditsHandoff {
  return {
    edits: [
      {
        key: {
          runtimeId: 'server-a',
          featureId: 'feature-a',
          reviewId: 'phase-plan',
          baseDraftRevision: 'rev-1',
        },
        text,
        label: 'phase-plan.md',
        destinationFeatureId: 'feature-a',
        selection: { start: text.length, end: text.length },
        orphan: null,
        onDisk: false,
      },
    ],
    pendingDiscards: [],
  };
}

describe('session drafts handoff', () => {
  it('carries the review editors’ latest text across a reload', () => {
    importReviewEdits(edits('# Plan with the last keystroke!'));
    const drafts = exportSessionDrafts(owners());
    expect(drafts?.reviewEdits?.edits[0]?.text).toBe('# Plan with the last keystroke!');
    // The whole handoff still validates at the IPC boundary.
    expect(SessionHandoffSchema.safeParse({ generation: 1, servers: [], drafts }).success).toBe(
      true,
    );

    importSessionDrafts(drafts!, owners());
    expect(exportReviewEdits().edits[0]?.text).toBe('# Plan with the last keystroke!');
  });

  it('leaves review edits behind, keeping the other drafts, when they would not fit', () => {
    // Five near-cap edits exceed the IPC budget; disk recovery covers them.
    const big = edits('x'.repeat(1024 * 1024 - 16));
    const many: ReviewEditsHandoff = {
      edits: Array.from({ length: 5 }, (_, index) => ({
        ...big.edits[0]!,
        key: { ...big.edits[0]!.key, reviewId: `review-${index}` },
      })),
      pendingDiscards: [],
    };
    importReviewEdits(many);
    const drafts = exportSessionDrafts(owners());
    expect(drafts).toBeDefined();
    expect(drafts?.reviewEdits).toBeUndefined();
  });
});
