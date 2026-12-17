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
import type { SupervisorReadingView } from '../../../../shared/ipc';
import { SessionNavigation, SUPERVISOR_DESTINATION } from '../../navigation/sessionNavigation';
import {
  parseReadingView,
  planReadingRestore,
  SUPERVISOR_READING_SLOT,
  type ReadingContext,
} from './supervisorReading';

const VIEW: SupervisorReadingView = {
  conversationId: 'conversation-1',
  generation: 2,
  follow: false,
  anchor: { key: 'message-250:0', seq: 250, live: false, offset: -20 },
  disclosures: [['notice-240', true]],
};

function context(overrides: Partial<ReadingContext> = {}): ReadingContext {
  const seqs = Array.from({ length: 100 }, (_, index) => 501 + index);
  return {
    conversationId: 'conversation-1',
    generation: 2,
    keys: seqs.map((seq) => `message-${String(seq)}:0`),
    itemSeqs: seqs,
    oldestSeq: 501,
    hasMoreBefore: true,
    earlierStatus: 'idle',
    ...overrides,
  };
}

describe('planReadingRestore', () => {
  it('anchors a loaded row at its remembered offset', () => {
    const view = { ...VIEW, anchor: { ...VIEW.anchor!, key: 'message-550:0', seq: 550 } };
    expect(planReadingRestore(view, context())).toEqual({
      kind: 'anchor',
      key: 'message-550:0',
      offset: -20,
    });
  });

  it('carries the step and the scrolled frames inside the row', () => {
    const local = [{ key: 'message-550:0', index: 1, left: 240, top: 0 }];
    const view = {
      ...VIEW,
      anchor: {
        ...VIEW.anchor!,
        key: 'message-550:0',
        seq: 550,
        part: 'block:3',
        partOffset: -4,
      },
      local,
    };
    expect(planReadingRestore(view, context())).toEqual({
      kind: 'anchor',
      key: 'message-550:0',
      offset: -20,
      part: 'block:3',
      partOffset: -4,
      local,
    });
  });

  it('follows a provisional reply or a re-keyed run to the row that now carries it', () => {
    const view = {
      ...VIEW,
      anchor: { key: 'activity-552:0', seq: 552, live: false, offset: 12, part: 'step:553:0' },
    };
    const aliases = new Map([['activity-552:0', 'message-550:0']]);
    expect(planReadingRestore(view, context({ aliases }))).toEqual({
      kind: 'anchor',
      key: 'message-550:0',
      offset: 12,
      part: 'step:553:0',
    });
  });

  it('pages back while the row is older than the loaded history, waiting on a page in flight', () => {
    expect(planReadingRestore(VIEW, context())).toEqual({ kind: 'page' });
    expect(planReadingRestore(VIEW, context({ earlierStatus: 'loading' }))).toEqual({
      kind: 'wait',
    });
    expect(planReadingRestore(VIEW, context({ earlierStatus: 'failed' }))).toEqual({
      kind: 'failed',
    });
  });

  it('lands on the nearest row, explained, when history is exhausted or the row is gone', () => {
    expect(planReadingRestore(VIEW, context({ hasMoreBefore: false }))).toEqual({
      kind: 'nearest',
      key: 'message-501:0',
      offset: -20,
      explained: true,
    });
    const gone = { ...VIEW, anchor: { ...VIEW.anchor!, key: 'message-550:0', seq: 550 } };
    const keys = context().keys.filter((key) => key !== 'message-550:0');
    const itemSeqs = context().itemSeqs.filter((seq) => seq !== 550);
    expect(planReadingRestore(gone, context({ keys, itemSeqs }))).toMatchObject({
      kind: 'nearest',
      key: 'message-551:0',
      explained: true,
    });
  });

  it('explains a reset when the conversation changed', () => {
    expect(planReadingRestore(VIEW, context({ conversationId: 'conversation-2' }))).toEqual({
      kind: 'reset',
    });
  });

  it('follows when the reader followed, or when nothing is loaded', () => {
    expect(planReadingRestore({ ...VIEW, follow: true }, context())).toEqual({ kind: 'follow' });
    expect(planReadingRestore(VIEW, context({ keys: [], itemSeqs: [] }))).toEqual({
      kind: 'follow',
    });
  });

  it('keeps a live row only in its generation; its committed successor stands in quietly', () => {
    const live: SupervisorReadingView = {
      ...VIEW,
      anchor: { key: 'provisional-2-stream-1', seq: 601, live: true, offset: 12 },
    };
    const keys = [...context().keys, 'provisional-2-stream-1'];
    expect(planReadingRestore(live, context({ keys }))).toEqual({
      kind: 'anchor',
      key: 'provisional-2-stream-1',
      offset: 12,
    });
    // A newer generation retired the stream: never page for a live row.
    const committed = context({
      generation: 3,
      keys: [...context().keys, 'message-601:0', 'provisional-2-stream-1'],
      itemSeqs: [...context().itemSeqs, 601],
    });
    expect(planReadingRestore(live, committed)).toEqual({
      kind: 'nearest',
      key: 'message-601:0',
      offset: 12,
      explained: false,
    });
  });
});

describe('supervisorReading view slot', () => {
  it('accepts only bounded, text-free views', () => {
    expect(parseReadingView(VIEW)).toEqual(VIEW);
    expect(parseReadingView({ ...VIEW, text: 'Message 250' })).toBeNull();
    expect(
      parseReadingView({ ...VIEW, anchor: { ...VIEW.anchor!, key: 'k'.repeat(201) } }),
    ).toBeNull();
    expect(
      parseReadingView({
        ...VIEW,
        disclosures: Array.from({ length: 101 }, (_, index) => [`notice-${String(index)}`, true]),
      }),
    ).toBeNull();
  });

  it('rides the session handoff across a reload, dropping an invalid value', () => {
    const before = new SessionNavigation();
    before.seed('server-a', SUPERVISOR_DESTINATION);
    before.seed('server-b', SUPERVISOR_DESTINATION);
    before.rememberView('server-a', SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT, VIEW);
    before.rememberView('server-b', SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT, {
      ...VIEW,
      follow: 'yes',
    });

    const after = new SessionNavigation();
    after.importHandoff(before.exportHandoff());

    expect(after.recallView('server-a', SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT)).toEqual(
      VIEW,
    );
    expect(
      after.recallView('server-b', SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT),
    ).toBeUndefined();
  });
});
