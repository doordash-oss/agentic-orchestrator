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
import {
  SOURCE_PAGE_BYTES,
  applyFailure,
  applyMetadata,
  applyResponse,
  beginRequest,
  canResume,
  createPagingState,
  createPositionStore,
  openTarget,
  pagingView,
  reloadOffset,
  retryTarget,
  sourceKey,
  tailOffset,
  type PageRequest,
  type PagingState,
  type RequestIntent,
  type SourceKind,
  type SourceResponse,
} from './sourcePaging';

const PAGE = SOURCE_PAGE_BYTES;

function source(kind: SourceKind, size?: number, modifiedAt?: string) {
  return {
    serverKey: 'local',
    featureId: 'abcd1234ef567890',
    runNumber: 3,
    kind,
    id: kind === 'artifact' ? 'plan.md' : 'agent.log',
    ...(size === undefined ? {} : { size }),
    ...(modifiedAt === undefined ? {} : { modifiedAt }),
  };
}

/** A server stub: returns the window the request asked for, text unrelated to bytes. */
function serve(request: PageRequest, size: number, id: string, text = 'x'): SourceResponse {
  const offset = Math.min(request.offset, size);
  return {
    id,
    offset,
    limit: request.limit,
    size,
    text,
    truncated: offset + request.limit < size,
  };
}

function read(
  state: PagingState,
  offset: number,
  intent: RequestIntent,
  size: number,
  text = 'x',
): { state: PagingState; request: PageRequest } {
  const started = beginRequest(state, offset, intent);
  const result = applyResponse(
    started.state,
    started.request,
    serve(started.request, size, state.sourceId, text),
  );
  return { state: result.state, request: started.request };
}

describe('sourceKey', () => {
  it('joins server, feature, run, kind and source id', () => {
    expect(sourceKey(source('log'))).toBe('local|abcd1234ef567890|3|log|agent.log');
  });
});

describe('opening', () => {
  it('opens an artifact at byte 0 with a 64 KiB limit', () => {
    expect(openTarget('artifact', 210_000)).toEqual({ offset: 0, intent: 'open' });
    const { request } = beginRequest(createPagingState(source('artifact', 210_000)), 0, 'open');
    expect(request.limit).toBe(65_536);
  });

  it('opens a log at its tail when the size is known', () => {
    expect(openTarget('log', 210_000)).toEqual({ offset: 210_000 - PAGE, intent: 'open' });
    expect(openTarget('log', 1_000)).toEqual({ offset: 0, intent: 'open' });
  });

  it('probes an unsized log at 0, then jumps to the tail using the returned size', () => {
    const state = createPagingState(source('log'));
    const target = openTarget('log', undefined);
    expect(target).toEqual({ offset: 0, intent: 'probe' });
    const started = beginRequest(state, target.offset, target.intent);
    const result = applyResponse(
      started.state,
      started.request,
      serve(started.request, 210_000, 'agent.log'),
    );
    expect(result.state.section).toBeNull();
    expect(result.followUp).toEqual({ offset: 210_000 - PAGE, intent: 'open' });
  });
});

describe('paging', () => {
  it('traverses a 210,000-byte artifact to both edges with no gaps or overlaps', () => {
    let state = createPagingState(source('artifact', 210_000));
    ({ state } = read(state, 0, 'open', 210_000));
    const covered: Array<[number, number]> = [];
    covered.push([state.section!.offset, state.section!.end]);
    expect(pagingView(state).atStart).toBe(true);
    while (pagingView(state).canLater) {
      ({ state } = read(state, pagingView(state).laterOffset!, 'later', 210_000));
      covered.push([state.section!.offset, state.section!.end]);
    }
    expect(covered).toEqual([
      [0, 65_536],
      [65_536, 131_072],
      [131_072, 196_608],
      [196_608, 210_000],
    ]);
    expect(pagingView(state).atEnd).toBe(true);
    expect(pagingView(state).canLater).toBe(false);

    const backwards: Array<[number, number]> = [];
    while (pagingView(state).canEarlier) {
      ({ state } = read(state, pagingView(state).earlierOffset!, 'earlier', 210_000));
      backwards.push([state.section!.offset, state.section!.end]);
    }
    expect(backwards).toEqual([
      [131_072, 196_608],
      [65_536, 131_072],
      [0, 65_536],
    ]);
    expect(pagingView(state).atStart).toBe(true);
  });

  it('walks a log back from its tail to byte 0 without gaps', () => {
    let state = createPagingState(source('log', 210_000));
    ({ state } = read(state, openTarget('log', 210_000).offset, 'open', 210_000));
    let previousOffset = state.section!.offset;
    while (pagingView(state).canEarlier) {
      ({ state } = read(state, pagingView(state).earlierOffset!, 'earlier', 210_000));
      // Each earlier window reaches (at least) the previous section's start.
      expect(state.section!.end).toBeGreaterThanOrEqual(previousOffset);
      previousOffset = state.section!.offset;
    }
    expect(state.section!.offset).toBe(0);
  });

  it('pages by server byte offsets, not by multibyte text length', () => {
    let state = createPagingState(source('artifact', 200_000));
    // 3-byte characters: the string length is a third of the byte window.
    ({ state } = read(state, 0, 'open', 200_000, '€'.repeat(PAGE / 3)));
    expect(state.section!.text.length).toBeLessThan(PAGE);
    expect(pagingView(state).laterOffset).toBe(PAGE);
    // A redacted window with very short text still advances by bytes.
    ({ state } = read(state, PAGE, 'later', 200_000, '[REDACTED]'));
    expect(pagingView(state).laterOffset).toBe(2 * PAGE);
  });

  it('shows a tail with earlier bytes but no later ones as the end of file', () => {
    let state = createPagingState(source('log', 100_000));
    ({ state } = read(state, tailOffset(100_000), 'open', 100_000));
    const view = pagingView(state);
    expect(view.canEarlier).toBe(true);
    expect(view.canLater).toBe(false);
    expect(view.atEnd).toBe(true);
    expect(view.atStart).toBe(false);
  });

  it('reports an empty source', () => {
    let state = createPagingState(source('artifact', 0));
    ({ state } = read(state, 0, 'open', 0, ''));
    expect(pagingView(state)).toMatchObject({ empty: true, atStart: true, atEnd: true });
  });
});

describe('growth and change detection', () => {
  it('detects a growing log without moving the visible section', () => {
    let state = createPagingState(source('log', 100_000));
    ({ state } = read(state, tailOffset(100_000), 'open', 100_000));
    const shown = state.section;
    state = applyMetadata(state, { size: 112_288 });
    expect(state.section).toBe(shown);
    expect(pagingView(state).grewBy).toBe(12_288);
    expect(pagingView(state).canLater).toBe(true);

    // A later read that reveals more growth keeps reporting from the baseline.
    ({ state } = read(state, pagingView(state).earlierOffset!, 'earlier', 120_000));
    expect(pagingView(state).grewBy).toBe(20_000);

    // Latest fetches a fresh tail and resets the baseline.
    ({ state } = read(state, tailOffset(120_000), 'latest', 120_000));
    expect(pagingView(state).grewBy).toBe(0);
    expect(pagingView(state).atEnd).toBe(true);
  });

  it('marks an artifact rewritten when its size changes during paging', () => {
    let state = createPagingState(source('artifact', 210_000));
    ({ state } = read(state, 0, 'open', 210_000, 'first'));
    ({ state } = read(state, PAGE, 'later', 150_000, 'new body'));
    expect(state.stale).toBe('rewritten');
    expect(state.section!.text).toBe('first');
    expect(pagingView(state)).toMatchObject({ canEarlier: false, canLater: false });
    expect(reloadOffset(state)).toBe(0);
  });

  it('marks an artifact rewritten when its modification time changes', () => {
    let state = createPagingState(source('artifact', 1_000, '2026-01-01T00:00:00Z'));
    ({ state } = read(state, 0, 'open', 1_000));
    state = applyMetadata(state, { size: 1_000, modifiedAt: '2026-01-01T00:05:00Z' });
    expect(state.stale).toBe('rewritten');
    ({ state } = read(state, reloadOffset(state), 'reload', 1_000));
    expect(state.stale).toBeNull();
    expect(state.section!.modifiedAt).toBe('2026-01-01T00:05:00Z');
  });

  it('marks a log out of date when it shrinks below the shown section', () => {
    let state = createPagingState(source('log', 210_000));
    ({ state } = read(state, tailOffset(210_000), 'open', 210_000, 'tail'));
    state = applyMetadata(state, { size: 4_000 });
    expect(state.stale).toBe('shrunk');
    expect(state.section!.text).toBe('tail');
    expect(pagingView(state)).toMatchObject({ canEarlier: false, canLater: false, grewBy: 0 });
    expect(reloadOffset(state)).toBe(0);
  });

  it('marks a log out of date when a page read reveals truncation', () => {
    let state = createPagingState(source('log', 210_000));
    ({ state } = read(state, tailOffset(210_000), 'open', 210_000, 'tail'));
    ({ state } = read(state, pagingView(state).earlierOffset!, 'earlier', 50_000, 'other'));
    expect(state.stale).toBe('shrunk');
    expect(state.section!.text).toBe('tail');
  });
});

describe('failures and race safety', () => {
  it('retries exactly the failed range and keeps the last section', () => {
    let state = createPagingState(source('artifact', 210_000));
    ({ state } = read(state, 0, 'open', 210_000, 'first'));
    const started = beginRequest(state, PAGE, 'later');
    state = applyFailure(started.state, started.request, new Error('boom'));
    expect(state.section!.text).toBe('first');
    expect(state.failure?.reason).toBe('read-failed');
    expect(retryTarget(state)).toEqual({ offset: PAGE, intent: 'later' });
  });

  it('rejects a response for a different source id', () => {
    let state = createPagingState(source('artifact', 210_000));
    ({ state } = read(state, 0, 'open', 210_000, 'first'));
    const started = beginRequest(state, PAGE, 'later');
    const result = applyResponse(started.state, started.request, {
      ...serve(started.request, 210_000, 'other.md'),
      text: 'foreign',
    });
    expect(result.state.section!.text).toBe('first');
    expect(result.state.failure?.reason).toBe('source-changed');
    expect(retryTarget(result.state)?.offset).toBe(PAGE);
  });

  it('drops a late response from a superseded request', () => {
    let state = createPagingState(source('artifact', 210_000));
    ({ state } = read(state, 0, 'open', 210_000));
    const older = beginRequest(state, PAGE, 'later');
    const newer = beginRequest(older.state, 0, 'earlier');
    const late = applyResponse(
      newer.state,
      older.request,
      serve(older.request, 210_000, 'plan.md', 'old'),
    );
    expect(late.state).toBe(newer.state);
    expect(applyFailure(newer.state, older.request, new Error('late'))).toBe(newer.state);
  });

  it('falls back to a normal open when a resumed file changed size', () => {
    const state = createPagingState(source('log'));
    const started = beginRequest(state, 70_000, 'resume', 140_000);
    const result = applyResponse(
      started.state,
      started.request,
      serve(started.request, 150_000, 'agent.log'),
    );
    expect(result.state.section).toBeNull();
    expect(result.followUp).toEqual({ offset: 150_000 - PAGE, intent: 'open' });
  });
});

describe('position store', () => {
  it('evicts the least recently used entry and never stores bodies', () => {
    const store = createPositionStore(2);
    store.set('a', { offset: 0, scrollTop: 1, size: 10 });
    store.set('b', { offset: 0, scrollTop: 2, size: 10 });
    store.get('a');
    store.set('c', { offset: 0, scrollTop: 3, size: 10, text: 'body' } as never);
    expect(store.size).toBe(2);
    expect(store.get('b')).toBeUndefined();
    expect(store.get('c')).toEqual({ offset: 0, scrollTop: 3, size: 10 });
  });

  it('resumes only an unchanged file', () => {
    const position = { offset: PAGE, scrollTop: 40, size: 210_000, modifiedAt: 't1' };
    expect(canResume(position, { size: 210_000, modifiedAt: 't1' })).toBe(true);
    expect(canResume(position, {})).toBe(true);
    expect(canResume(position, { size: 210_001 })).toBe(false);
    expect(canResume(position, { modifiedAt: 't2' })).toBe(false);
    expect(canResume(undefined, {})).toBe(false);
  });
});
