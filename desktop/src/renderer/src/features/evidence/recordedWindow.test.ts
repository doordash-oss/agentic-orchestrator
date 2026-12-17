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
import type { SessionTranscript, TranscriptMessage } from '../../../../shared/ipc';
import {
  RECORDED_MEMORY_CAP,
  createRecordedWindow,
  earlier,
  fail,
  later,
  openAt,
  openNearEnd,
  receive,
  recordRangeLabel,
  recordedFacts,
  retry,
  shiftSlice,
  sliceEntries,
  type RecordedRequest,
  type RecordedWindow,
} from './recordedWindow';

const IDENTITY = { sessionId: 'session-a', featureId: 'abcd1234ef567890', runNumber: 3 };

function record(index: number): TranscriptMessage {
  return { index, role: 'assistant', type: 'text', text: `record ${index}` };
}

/** What the server returns for a range of a `total`-record session. */
function serve(request: RecordedRequest, total: number, sessionId = IDENTITY.sessionId) {
  const start = Math.min(request.token.offset, total);
  const end = Math.min(start + request.token.limit, total);
  const transcript: SessionTranscript = {
    sessionId,
    cursor: { total, start, end },
    messages: Array.from({ length: end - start }, (_, i) => record(start + i)),
  };
  return transcript;
}

function indices(window: RecordedWindow): number[] {
  return window.records.map((entry) => entry.index);
}

function expectContiguous(window: RecordedWindow) {
  const held = indices(window);
  expect(new Set(held).size).toBe(held.length);
  expect(held).toEqual(
    Array.from({ length: window.end - window.start }, (_, i) => window.start + i),
  );
  expect(held.length).toBeLessThanOrEqual(RECORDED_MEMORY_CAP);
}

describe('recordedWindow', () => {
  it('opens a fresh selection with one probe and then reads the tail', () => {
    const opened = openNearEnd(createRecordedWindow(IDENTITY));
    expect(opened.request?.intent).toBe('probe');
    expect(opened.request?.token).toMatchObject({ offset: 0, limit: 500 });
    expect(recordedFacts(opened.window).phase).toBe('loading');

    const probed = receive(opened.window, opened.request!.token, serve(opened.request!, 1200));
    expect(probed.accepted).toBe(true);
    expect(probed.request?.intent).toBe('open');
    expect(probed.request?.token).toMatchObject({ offset: 700, limit: 500 });
    expect(probed.window.records).toHaveLength(0);

    const read = receive(probed.window, probed.request!.token, serve(probed.request!, 1200));
    expect(read.window).toMatchObject({ start: 700, end: 1200, total: 1200, loaded: true });
    expect(recordedFacts(read.window)).toMatchObject({ phase: 'ready', atEnd: true });
  });

  it('adopts the probe when the whole session fits in it', () => {
    const opened = openNearEnd(createRecordedWindow(IDENTITY));
    const read = receive(opened.window, opened.request!.token, serve(opened.request!, 42));
    expect(read.request).toBeNull();
    expect(read.window).toMatchObject({ start: 0, end: 42 });
    expect(recordedFacts(read.window)).toMatchObject({ atBeginning: true, atEnd: true });
  });

  it('reads the tail directly when the total is known', () => {
    const opened = openNearEnd(createRecordedWindow(IDENTITY), 1200);
    expect(opened.request).toMatchObject({ intent: 'open', token: { offset: 700, limit: 500 } });
  });

  it('traverses 1,200 records end to beginning and back with each index read once per pass', () => {
    const total = 1200;
    let step = openNearEnd(createRecordedWindow(IDENTITY), total);
    let window = step.window;
    const fetchedDown: number[] = [];
    const load = (request: RecordedRequest, sink: number[]) => {
      const response = serve(request, total);
      const held = new Set(indices(window));
      for (const entry of response.messages) {
        // A page never re-reads a record the window already holds.
        expect(held.has(entry.index)).toBe(false);
        sink.push(entry.index);
      }
      const result = receive(window, request.token, response);
      expect(result.accepted).toBe(true);
      window = result.window;
      expectContiguous(window);
    };
    load(step.request!, fetchedDown);
    for (let next = earlier(window); next !== null; next = earlier(window)) {
      expect(next.request!.token.offset + next.request!.token.limit).toBe(window.start);
      expect(next.request!.token.limit).toBeLessThanOrEqual(500);
      window = next.window;
      load(next.request!, fetchedDown);
    }
    expect(recordedFacts(window).atBeginning).toBe(true);
    expect([...fetchedDown].sort((a, b) => a - b)).toEqual(
      Array.from({ length: total }, (_, i) => i),
    );

    // Going back: every index is either still held or read exactly once.
    const seenUp = new Set(indices(window));
    const fetchedUp: number[] = [];
    for (let next = later(window); next !== null; next = later(window)) {
      expect(next.request!.token.offset).toBe(window.end);
      window = next.window;
      load(next.request!, fetchedUp);
      for (const index of indices(window)) seenUp.add(index);
    }
    expect(new Set(fetchedUp).size).toBe(fetchedUp.length);
    expect(seenUp.size).toBe(total);
    expect(recordedFacts(window).atEnd).toBe(true);
    expect(window.evicted).toBe('start');
    step = { window, request: null };
    expect(later(step.window)).toBeNull();
  });

  it('retries a failed range with the same offset and limit and keeps the held section', () => {
    const opened = openNearEnd(createRecordedWindow<string>(IDENTITY), 1200);
    const read = receive(opened.window, opened.request!.token, serve(opened.request!, 1200));
    const before = earlier(read.window)!;
    const failed = fail(before.window, before.request!.token, 'boom');
    expect(failed.accepted).toBe(true);
    expect(recordedFacts(failed.window)).toMatchObject({
      phase: 'failed',
      failedRange: { offset: 200, limit: 500 },
    });
    expect(failed.window.records).toHaveLength(500);

    const again = retry(failed.window)!;
    expect(again.request!.token).toMatchObject({ offset: 200, limit: 500 });
    expect(again.request!.token.generation).toBeGreaterThan(before.request!.token.generation);
    expect(recordedFacts(again.window).phase).toBe('ready');
  });

  it('drops stale tokens and mismatched sessions', () => {
    const first = openNearEnd(createRecordedWindow(IDENTITY), 1200);
    const read = receive(first.window, first.request!.token, serve(first.request!, 1200));
    const next = earlier(read.window)!;
    // A response to the superseded open request is stale.
    const stale = receive(next.window, first.request!.token, serve(first.request!, 1200));
    expect(stale.accepted).toBe(false);
    expect(stale.window).toBe(next.window);
    // A response for another session id is dropped even with a current token.
    const foreign = receive(
      next.window,
      next.request!.token,
      serve(next.request!, 1200, 'session-b'),
    );
    expect(foreign.accepted).toBe(false);
    // A stale failure does not mark the window failed.
    expect(fail(next.window, first.request!.token, 'late').accepted).toBe(false);
    // Reopening the same session supersedes in-flight requests by generation.
    const reopened = openNearEnd(next.window, 1200);
    expect(receive(reopened.window, next.request!.token, serve(next.request!, 1200)).accepted).toBe(
      false,
    );
  });

  it('reports an empty session without reading again', () => {
    const known = openNearEnd(createRecordedWindow(IDENTITY), 0);
    expect(known.request).toBeNull();
    expect(recordedFacts(known.window).phase).toBe('empty');

    const probe = openNearEnd(createRecordedWindow(IDENTITY));
    const read = receive(probe.window, probe.request!.token, serve(probe.request!, 0));
    expect(read.request).toBeNull();
    expect(recordedFacts(read.window)).toMatchObject({ phase: 'empty' });
    expect(earlier(read.window)).toBeNull();
    expect(later(read.window)).toBeNull();
  });

  it('opens the page around an anchor, probing first when the total is unknown', () => {
    const probe = openAt(createRecordedWindow(IDENTITY), 900);
    const probed = receive(probe.window, probe.request!.token, serve(probe.request!, 1200));
    expect(probed.request!.token).toMatchObject({ offset: 650, limit: 500 });
    const inProbe = openAt(createRecordedWindow(IDENTITY), 12);
    const adopted = receive(inProbe.window, inProbe.request!.token, serve(inProbe.request!, 1200));
    expect(adopted.request).toBeNull();
    expect(adopted.window).toMatchObject({ start: 0, end: 500 });
  });

  it('bounds and shifts the rendered slice within memory', () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({ records: [{ index: 700 + i }] }));
    expect(sliceEntries(entries, { kind: 'tail' })).toEqual({ first: 300, last: 500 });
    const back = shiftSlice(entries, { kind: 'tail' }, 'earlier')!;
    expect(sliceEntries(entries, back)).toEqual({ first: 150, last: 350 });
    expect(shiftSlice(entries, { kind: 'from', index: 700 }, 'earlier')).toBeNull();
    expect(shiftSlice(entries, { kind: 'tail' }, 'later')).toBeNull();
    expect(sliceEntries(entries, { kind: 'around', index: 1000 })).toEqual({
      first: 200,
      last: 400,
    });
    expect(recordRangeLabel(1000, 1200)).toBe('1,001–1,200');
  });
});
