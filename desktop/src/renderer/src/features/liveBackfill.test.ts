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
import type { SessionTranscriptRequest, TranscriptMessage } from '../../../shared/ipc';
import { LIVE_PAGE_SIZE, readLiveTail, readSavedTail } from './liveBackfill';

function records(total: number, prefix = 'row'): TranscriptMessage[] {
  return Array.from({ length: total }, (_, index) => ({
    index,
    role: 'assistant',
    type: 'text',
    text: `${prefix} ${index}`,
  }));
}

/** A server page reader over `rows`, honouring offset/limit like the API. */
function server(rows: TranscriptMessage[], sessionId = 'live-1') {
  return vi.fn((request: SessionTranscriptRequest) => {
    const offset = Math.min(request.offset ?? 0, rows.length);
    const limit = request.limit ?? 100;
    const end = Math.min(offset + limit, rows.length);
    return Promise.resolve({
      sessionId,
      cursor: { total: rows.length, start: offset, end },
      messages: rows.slice(offset, end),
    });
  });
}

describe('readLiveTail', () => {
  it('reads a short session in one page and continues streaming from its end', async () => {
    const read = server(records(12));
    const tail = await readLiveTail(read, 'live-1');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({ sessionId: 'live-1', limit: LIVE_PAGE_SIZE });
    expect(tail.end).toBe(12);
    expect(tail.messages.map((message) => message.index)).toEqual(
      Array.from({ length: 12 }, (_, index) => index),
    );
  });

  it('continues from the end cursor so the newest records of a long session arrive', async () => {
    const read = server(records(1200));
    const tail = await readLiveTail(read, 'live-1');
    // The second read starts at the retained window, never before the first end.
    expect(read.mock.calls.map(([request]) => request.offset)).toEqual([undefined, 1000]);
    for (const [request] of read.mock.calls) expect(request.limit).toBeLessThanOrEqual(500);
    expect(tail.end).toBe(1200);
    expect(tail.messages).toHaveLength(200);
    expect(tail.messages[0]!.index).toBe(1000);
    expect(tail.messages.at(-1)!.index).toBe(1199);
  });

  it('reconciles overlapping blocks in order without duplicates', async () => {
    const rows = records(520);
    rows.push({ index: 519, blockIndex: 1, role: 'assistant', type: 'text', text: 'second block' });
    const read = server(rows);
    const existing = [{ index: 510, role: 'assistant', type: 'text', text: 'row 510' }];
    const tail = await readLiveTail(read, 'live-1', existing);
    const keys = tail.messages.map((message) => `${message.index}:${message.blockIndex ?? 0}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.slice(-2)).toEqual(['519:0', '519:1']);
  });

  it('rejects a page for another session', async () => {
    const read = server(records(3), 'other-session');
    await expect(readLiveTail(read, 'live-1')).rejects.toThrow(/different session/);
  });

  it('stops when the cursor stops advancing', async () => {
    const read = vi.fn(() =>
      Promise.resolve({
        sessionId: 'live-1',
        cursor: { total: 900, start: 0, end: 0 },
        messages: [],
      }),
    );
    const tail = await readLiveTail(read, 'live-1');
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
    expect(tail.end).toBe(0);
  });
});

describe('readSavedTail', () => {
  const identity = { sessionId: 'live-1', featureId: 'f'.repeat(16), runNumber: 3 };

  it('returns the whole saved record of a short session from one read', async () => {
    const read = server(records(40, 'saved'));
    const saved = await readSavedTail(read, identity);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({ ...identity, offset: 0, limit: 500 });
    expect(saved[0]!.text).toBe('saved 0');
  });

  it('reads the saved tail of a long session, including resumed segments', async () => {
    const read = server(records(1200, 'saved'));
    const saved = await readSavedTail(read, identity);
    expect(read.mock.calls.map(([request]) => request.offset)).toEqual([0, 700]);
    expect(saved.at(-1)!.text).toBe('saved 1199');
    expect(saved).toHaveLength(200);
  });

  it('surfaces a failed read so the caller can mark the live lines incomplete', async () => {
    const read = vi.fn(() => Promise.reject(new Error('offline')));
    await expect(readSavedTail(read, identity)).rejects.toThrow('offline');
  });
});
