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

import type {
  SessionTranscript,
  SessionTranscriptRequest,
  TranscriptMessage,
} from '../../../shared/ipc';
import { MAX_TRANSCRIPT_MESSAGES, reconcileMessages } from './transcript/conversation';

/**
 * Catch-up reads for a live cohort member and the saved-record read that
 * replaces its live rows once it finishes.
 *
 * Every read asks for at most one IPC page (500 records). The live tail
 * continues from each response's end cursor until it reaches the total it
 * reported, so a session longer than one page is never left with its newest
 * records missing; because only the 200-message live window is retained,
 * a continuation may start at the window's beginning instead of reading
 * pages that would be discarded. Responses are accepted only for the
 * requested session, and a cursor that does not advance ends the loop.
 */
export const LIVE_PAGE_SIZE = 500;
/** Upper bound on continuation reads for one catch-up; a runaway server cannot spin us. */
const MAX_CATCH_UP_READS = 8;

export type ReadTranscript = (request: SessionTranscriptRequest) => Promise<SessionTranscript>;

export interface LiveTail {
  messages: TranscriptMessage[];
  /** Where the live stream continues: the row after the last one read. */
  end: number;
}

function assertSession(page: SessionTranscript, sessionId: string): void {
  if (page.sessionId !== sessionId) {
    throw new Error('Transcript page answered for a different session.');
  }
}

/** Next offset that still covers the retained window, never behind `end`. */
function continuationOffset(end: number, total: number): number {
  return Math.max(end, total - MAX_TRANSCRIPT_MESSAGES);
}

export async function readLiveTail(
  read: ReadTranscript,
  sessionId: string,
  existing: readonly TranscriptMessage[] = [],
): Promise<LiveTail> {
  let page = await read({ sessionId, limit: LIVE_PAGE_SIZE });
  assertSession(page, sessionId);
  let messages = reconcileMessages(existing, page.messages);
  let end = page.cursor.end;
  for (let reads = 1; end < page.cursor.total && reads < MAX_CATCH_UP_READS; reads += 1) {
    const offset = continuationOffset(end, page.cursor.total);
    page = await read({ sessionId, offset, limit: LIVE_PAGE_SIZE });
    assertSession(page, sessionId);
    if (page.cursor.end <= end && page.messages.length === 0) break;
    messages = reconcileMessages(messages, page.messages);
    end = Math.max(end, page.cursor.end);
  }
  return { messages, end };
}

export interface SavedIdentity {
  sessionId: string;
  featureId: string;
  runNumber: number;
}

/**
 * The saved record's newest window for one session of one run, including
 * resumed segments. Its rows are returned whole — never merged with live
 * rows, whose indexes number a different space.
 */
export async function readSavedTail(
  read: ReadTranscript,
  identity: SavedIdentity,
): Promise<TranscriptMessage[]> {
  const first = await read({ ...identity, offset: 0, limit: LIVE_PAGE_SIZE });
  assertSession(first, identity.sessionId);
  if (first.cursor.end >= first.cursor.total) return reconcileMessages([], first.messages);
  const offset = Math.max(0, first.cursor.total - LIVE_PAGE_SIZE);
  const last = await read({ ...identity, offset, limit: LIVE_PAGE_SIZE });
  assertSession(last, identity.sessionId);
  return reconcileMessages([], last.messages);
}
