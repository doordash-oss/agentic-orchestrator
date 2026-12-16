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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DraftCaptureReportSchema,
  type ReviewDraftKey,
  type SessionDrafts,
} from '../../shared/ipc';
import { draftRevision, reviewDraftContent } from '../../shared/draftItems';
import type { AttentionDrafts } from './features/AttentionInbox';
import { CreationDraftsStore, freshCreationDraft } from './features/creationDrafts';
import { ReviewEditStore, reviewEditId } from './features/reviewDraft/reviewEditStore';
import { SupervisorDraftsStore } from './features/supervisor/supervisorDrafts';
import { answerDraftCapture, type DraftCaptureOwners } from './draftCapture';
import { collectSessionDrafts, exportSessionDrafts } from './sessionDrafts';

const KEY: ReviewDraftKey = {
  runtimeId: 'srv-a',
  featureId: 'abcd1234ef567890',
  reviewId: 'phase-plan',
  baseDraftRevision: 'rev-1',
};
const CTX = {
  label: 'phase-plan.md',
  baseText: '# Plan',
  destinationFeatureId: 'abcd1234ef567890',
};

interface Harness {
  owners: DraftCaptureOwners;
  log: string[];
  disk: Map<string, string>;
  supervisor: SupervisorDraftsStore;
  creation: CreationDraftsStore;
  reviewEdits: ReviewEditStore;
  attention: { current: ReadonlyMap<string, AttentionDrafts> };
  /** What the next handoff push does. */
  push: { mode: 'accept' | 'reject' | 'throw' | 'without-review-edits' };
}

function harness(): Harness {
  const log: string[] = [];
  const disk = new Map<string, string>();
  const supervisor = new SupervisorDraftsStore();
  const creation = new CreationDraftsStore();
  const reviewEdits = new ReviewEditStore({
    save: vi.fn(async (request: ReviewDraftKey & { text: string }) => {
      log.push(`save:${request.text}`);
      disk.set(reviewEditId(request), request.text);
      return Promise.resolve();
    }),
    discard: vi.fn(async (key: ReviewDraftKey) => {
      log.push('disk-discard');
      return Promise.resolve(disk.delete(reviewEditId(key)));
    }),
  });
  const attention: Harness['attention'] = { current: new Map() };
  const push: Harness['push'] = { mode: 'accept' };
  const owners: DraftCaptureOwners = {
    supervisor,
    creation,
    reviewEdits,
    attention: () => attention.current,
    setAttention: (next) => {
      attention.current = next;
    },
    pushHandoff: async () => {
      const owned = { supervisor, creation, attention: attention.current };
      log.push('push');
      if (push.mode === 'throw') throw new Error('main unavailable');
      if (push.mode === 'reject') return Promise.resolve(null);
      if (push.mode === 'without-review-edits') {
        const drafts: SessionDrafts | undefined = exportSessionDrafts(owned, {
          edits: [],
          pendingDiscards: [],
        });
        return Promise.resolve({ drafts });
      }
      return Promise.resolve({ drafts: exportSessionDrafts(owned, reviewEdits.exportEdits()) });
    },
  };
  return { owners, log, disk, supervisor, creation, reviewEdits, attention, push };
}

function seed(h: Harness): void {
  h.supervisor.setText('srv-a', 'An unsent thought');
  h.attention.current = new Map([
    ['srv-a', { questions: {}, help: { 'req-1': 'half an answer' } }],
  ]);
  h.creation.openDraft('srv-b');
  h.creation.persist('srv-b', { ...freshCreationDraft(), name: 'New search' });
  h.reviewEdits.edit(KEY, '# Plan, revised', CTX);
}

let h: Harness;

beforeEach(() => {
  h = harness();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('answerDraftCapture: capture', () => {
  it('reports every unsent item by kind and server, without contents, carried by the handoff', async () => {
    seed(h);
    const report = await answerDraftCapture({ requestId: 'r1' }, h.owners);
    expect(DraftCaptureReportSchema.parse(report)).toEqual(report);
    expect(report.requestId).toBe('r1');
    expect(report.discarded).toBeUndefined();
    expect(report.items.map((item) => [item.kind, item.serverKey, item.carried])).toEqual([
      ['supervisor-message', 'srv-a', true],
      ['attention-answer', 'srv-a', true],
      ['creation-form', 'srv-b', true],
      ['review-edit', 'srv-a', true],
    ]);
    const serialized = JSON.stringify(report);
    for (const text of ['An unsent thought', 'half an answer', 'New search', 'revised']) {
      expect(serialized).not.toContain(text);
    }
  });

  it('flushes a review edit typed inside the 350 ms debounce before answering', async () => {
    vi.useFakeTimers();
    h.reviewEdits.edit(KEY, '# Plan, last keystroke', CTX);
    vi.advanceTimersByTime(100);
    expect(h.log).toEqual([]);

    const report = await answerDraftCapture({ requestId: 'r2' }, h.owners);
    // The disk copy was written before the handoff push and the answer.
    expect(h.log).toEqual(['save:# Plan, last keystroke', 'push']);
    const review = report.items.find((item) => item.kind === 'review-edit');
    expect(review?.review?.key).toEqual(KEY);
    // Main's fingerprint of the disk copy matches the reported revision.
    const onDisk = h.disk.get(reviewEditId(KEY))!;
    expect(await draftRevision({ id: review!.id, content: reviewDraftContent(KEY, onDisk) })).toBe(
      review!.revision,
    );
  });

  it('marks nothing carried when the handoff push is refused or fails', async () => {
    seed(h);
    h.push.mode = 'reject';
    const refused = await answerDraftCapture({ requestId: 'r3' }, h.owners);
    expect(refused.items).toHaveLength(4);
    expect(refused.items.every((item) => !item.carried)).toBe(true);

    h.push.mode = 'throw';
    const failed = await answerDraftCapture({ requestId: 'r4' }, h.owners);
    expect(failed.items).toHaveLength(4);
    expect(failed.items.every((item) => !item.carried)).toBe(true);
  });

  it('reports a review edit the handoff could not fit as not carried', async () => {
    seed(h);
    h.push.mode = 'without-review-edits';
    const report = await answerDraftCapture({ requestId: 'r5' }, h.owners);
    const carried = Object.fromEntries(report.items.map((item) => [item.kind, item.carried]));
    expect(carried).toEqual({
      'supervisor-message': true,
      'attention-answer': true,
      'creation-form': true,
      'review-edit': false,
    });
  });

  it('never sends, saves remotely or discards anything on a plain capture', async () => {
    seed(h);
    await answerDraftCapture({ requestId: 'r6' }, h.owners);
    expect(h.supervisor.entry('srv-a').text).toBe('An unsent thought');
    expect(h.creation.entry('srv-b')?.open).toBe(true);
    expect(h.attention.current.get('srv-a')?.help['req-1']).toBe('half an answer');
    expect(h.log).not.toContain('disk-discard');
  });

  it('agrees with the full session drafts, including those over the handoff budget', () => {
    seed(h);
    const full = collectSessionDrafts(
      { supervisor: h.supervisor, creation: h.creation, attention: h.attention.current },
      h.reviewEdits.exportEdits(),
    );
    expect(full.reviewEdits?.edits).toHaveLength(1);
  });
});

describe('answerDraftCapture: discard one listed draft', () => {
  async function listed(kind: string) {
    const report = await answerDraftCapture({ requestId: 'list' }, h.owners);
    const item = report.items.find((candidate) => candidate.kind === kind);
    if (item === undefined) throw new Error(`no ${kind}`);
    return item;
  }

  it('drops exactly the matching draft and answers with fresh items', async () => {
    seed(h);
    const message = await listed('supervisor-message');
    h.log.length = 0;
    const report = await answerDraftCapture(
      { requestId: 'd1', discard: { itemId: message.id, revision: message.revision } },
      h.owners,
    );
    expect(report.discarded).toBe(true);
    expect(report.items.map((item) => item.kind)).toEqual([
      'attention-answer',
      'creation-form',
      'review-edit',
    ]);
    expect(h.supervisor.entry('srv-a').text).toBe('');
    // The handoff is pushed again after the drop.
    expect(h.log).toContain('push');
    expect(h.attention.current.get('srv-a')?.help['req-1']).toBe('half an answer');
  });

  it('keeps a draft edited since it was listed', async () => {
    seed(h);
    const message = await listed('supervisor-message');
    h.supervisor.setText('srv-a', 'An unsent thought, and more');
    const report = await answerDraftCapture(
      { requestId: 'd2', discard: { itemId: message.id, revision: message.revision } },
      h.owners,
    );
    expect(report.discarded).toBe(false);
    expect(h.supervisor.entry('srv-a').text).toBe('An unsent thought, and more');
    expect(report.items).toHaveLength(4);
  });

  it('drops an attention answer and a creation form from their owners', async () => {
    seed(h);
    const answer = await listed('attention-answer');
    const form = await listed('creation-form');
    const first = await answerDraftCapture(
      { requestId: 'd3', discard: { itemId: answer.id, revision: answer.revision } },
      h.owners,
    );
    expect(first.discarded).toBe(true);
    expect(h.attention.current.has('srv-a')).toBe(false);
    const second = await answerDraftCapture(
      { requestId: 'd4', discard: { itemId: form.id, revision: form.revision } },
      h.owners,
    );
    expect(second.discarded).toBe(true);
    expect(h.creation.entry('srv-b')).toBeUndefined();
    expect(second.items.map((item) => item.kind)).toEqual(['supervisor-message', 'review-edit']);
  });

  it('drops a review edit and its local disk copy', async () => {
    seed(h);
    const review = await listed('review-edit');
    expect(h.disk.has(reviewEditId(KEY))).toBe(true);
    const report = await answerDraftCapture(
      { requestId: 'd5', discard: { itemId: review.id, revision: review.revision } },
      h.owners,
    );
    expect(report.discarded).toBe(true);
    expect(h.disk.has(reviewEditId(KEY))).toBe(false);
    expect(h.reviewEdits.get(reviewEditId(KEY))).toBeNull();
  });

  it('drops queued and uncertain supervisor messages together', async () => {
    h.supervisor.enqueue('srv-a', {
      id: 'q1',
      text: 'queued',
      items: { images: [], attachments: [], imageUploads: [], attachmentUploads: [] },
      errorReference: null,
    });
    const queue = await listed('supervisor-queue');
    const report = await answerDraftCapture(
      { requestId: 'd6', discard: { itemId: queue.id, revision: queue.revision } },
      h.owners,
    );
    expect(report.discarded).toBe(true);
    expect(h.supervisor.entry('srv-a').queue).toEqual([]);
  });

  it('answers discarded false for an item it does not hold', async () => {
    seed(h);
    const report = await answerDraftCapture(
      {
        requestId: 'd7',
        discard: { itemId: 'main:nowhere:creation-form', revision: 'a'.repeat(64) },
      },
      h.owners,
    );
    expect(report.discarded).toBe(false);
    expect(report.items).toHaveLength(4);
  });
});
