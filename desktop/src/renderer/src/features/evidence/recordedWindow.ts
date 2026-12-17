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

import type { SessionTranscript, TranscriptMessage } from '../../../../shared/ipc';
import { MAX_RENDERED_ENTRIES } from '../timelineModel';

/**
 * A bounded, contiguous window over one recorded session's transcript.
 *
 * The window holds records [start, end) of a session of `total` records and
 * never more than `cap` of them. Every read is at most one page (500, the
 * IPC maximum). Earlier/Later requests start exactly at the window's edges,
 * so paging never leaves an inaccessible middle; merges dedupe by record
 * identity, so a boundary record is never repeated; and a merge that
 * exceeds the cap evicts from the side away from the reader. Because the
 * window's own [start, end) shrinks with the eviction, Earlier/Later stay
 * reachable from the new edges.
 *
 * Opening with an unknown total makes one probe, `offset 0, limit 500`.
 * When the session fits in that page (or a requested anchor lies inside it)
 * the probe is the read; otherwise the probe only teaches the total and the
 * follow-up reads the last page (`offset = max(0, total - 500)`) or the
 * page around the anchor. Short sessions therefore cost one request and
 * long ones two, without depending on how the server treats an offset past
 * the end.
 *
 * Every request carries a token (identity + range + generation). Only the
 * response to the single pending token is accepted; anything else, or a
 * response for a different session id, is dropped.
 */

export const RECORDED_PAGE_SIZE = 500;
/** Records held in memory at most (one page plus reading context). */
export const RECORDED_MEMORY_CAP = 600;
/** Timeline entries a Show earlier/later shift moves within memory. */
export const RENDER_STEP = MAX_RENDERED_ENTRIES - 50;

export interface RecordedIdentity {
  sessionId: string;
  featureId: string;
  runNumber: number;
}

export interface RecordedToken extends RecordedIdentity {
  offset: number;
  limit: number;
  generation: number;
}

export type RecordedIntent = 'probe' | 'open' | 'earlier' | 'later';
export type RecordedTarget = { kind: 'end' } | { kind: 'anchor'; index: number };

export interface RecordedRequest {
  token: RecordedToken;
  intent: RecordedIntent;
  /** What an opening read is for: the tail, or the page around an anchor. */
  target: RecordedTarget;
}

export interface RecordedWindow<E = unknown> {
  identity: RecordedIdentity;
  generation: number;
  cap: number;
  pageSize: number;
  /** Null until a response reports it. */
  total: number | null;
  /** Whether any range has been read; false while the first read is in flight. */
  loaded: boolean;
  start: number;
  end: number;
  /** Sorted by (index, blockIndex); every index lies in [start, end). */
  records: readonly TranscriptMessage[];
  pending: RecordedRequest | null;
  failure: { request: RecordedRequest; error: E } | null;
  /** The side the last merge evicted from, if any. */
  evicted: 'start' | 'end' | null;
}

export interface RecordedStep<E> {
  window: RecordedWindow<E>;
  request: RecordedRequest | null;
}

export function createRecordedWindow<E = unknown>(
  identity: RecordedIdentity,
  options: { generation?: number; cap?: number; pageSize?: number } = {},
): RecordedWindow<E> {
  const pageSize = Math.min(Math.max(1, options.pageSize ?? RECORDED_PAGE_SIZE), 500);
  return {
    identity: { ...identity },
    generation: options.generation ?? 0,
    cap: Math.max(pageSize, options.cap ?? RECORDED_MEMORY_CAP),
    pageSize,
    total: null,
    loaded: false,
    start: 0,
    end: 0,
    records: [],
    pending: null,
    failure: null,
    evicted: null,
  };
}

/** The IPC request a token stands for. */
export function transcriptRequest(token: RecordedToken) {
  return {
    sessionId: token.sessionId,
    featureId: token.featureId,
    runNumber: token.runNumber,
    offset: token.offset,
    limit: token.limit,
  };
}

function issue<E>(
  window: RecordedWindow<E>,
  intent: RecordedIntent,
  target: RecordedTarget,
  offset: number,
  limit: number,
): RecordedStep<E> {
  const generation = window.generation + 1;
  const request: RecordedRequest = {
    token: { ...window.identity, offset, limit, generation },
    intent,
    target,
  };
  return { window: { ...window, generation, pending: request, failure: null }, request };
}

function emptied<E>(window: RecordedWindow<E>): RecordedWindow<E> {
  return {
    ...window,
    total: 0,
    loaded: true,
    start: 0,
    end: 0,
    records: [],
    pending: null,
    failure: null,
    evicted: null,
  };
}

function tailRange(total: number, pageSize: number): { offset: number; limit: number } {
  const offset = Math.max(0, total - pageSize);
  return { offset, limit: total - offset };
}

function anchorRange(
  total: number,
  pageSize: number,
  anchor: number,
): { offset: number; limit: number } {
  const index = Math.min(Math.max(0, anchor), total - 1);
  const offset = Math.min(
    Math.max(0, index - Math.floor(pageSize / 2)),
    Math.max(0, total - pageSize),
  );
  return { offset, limit: Math.min(pageSize, total - offset) };
}

function openFor<E>(
  window: RecordedWindow<E>,
  target: RecordedTarget,
  total: number | undefined,
): RecordedStep<E> {
  const fresh: RecordedWindow<E> = {
    ...window,
    total: total ?? null,
    loaded: false,
    start: 0,
    end: 0,
    records: [],
    pending: null,
    failure: null,
    evicted: null,
  };
  if (total === undefined) return issue(fresh, 'probe', target, 0, window.pageSize);
  if (total === 0) return { window: emptied(fresh), request: null };
  const range =
    target.kind === 'end'
      ? tailRange(total, window.pageSize)
      : anchorRange(total, window.pageSize, target.index);
  return issue(fresh, 'open', target, range.offset, range.limit);
}

/** A fresh selection: read the last page (probing first when the total is unknown). */
export function openNearEnd<E>(window: RecordedWindow<E>, total?: number): RecordedStep<E> {
  return openFor(window, { kind: 'end' }, total);
}

/** Restore a reading place: read the page containing `anchor`. */
export function openAt<E>(
  window: RecordedWindow<E>,
  anchor: number,
  total?: number,
): RecordedStep<E> {
  return openFor(window, { kind: 'anchor', index: anchor }, total);
}

/** The page just before the window, or null at the beginning / while busy. */
export function earlier<E>(window: RecordedWindow<E>): RecordedStep<E> | null {
  if (!window.loaded || window.pending !== null || window.start === 0) return null;
  const offset = Math.max(0, window.start - window.pageSize);
  return issue(window, 'earlier', { kind: 'end' }, offset, window.start - offset);
}

/** The page just after the window, or null at the end / while busy. */
export function later<E>(window: RecordedWindow<E>): RecordedStep<E> | null {
  if (!window.loaded || window.pending !== null || window.total === null) return null;
  if (window.end >= window.total) return null;
  const limit = Math.min(window.pageSize, window.total - window.end);
  return issue(window, 'later', { kind: 'end' }, window.end, limit);
}

/** Re-issue the failed request for the same range under a new generation. */
export function retry<E>(window: RecordedWindow<E>): RecordedStep<E> | null {
  if (window.failure === null || window.pending !== null) return null;
  const { request } = window.failure;
  return issue(window, request.intent, request.target, request.token.offset, request.token.limit);
}

function sameToken(a: RecordedToken, b: RecordedToken): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.featureId === b.featureId &&
    a.runNumber === b.runNumber &&
    a.offset === b.offset &&
    a.limit === b.limit &&
    a.generation === b.generation
  );
}

/** Whether a response for `token` is the one the window is waiting for. */
export function isCurrent<E>(window: RecordedWindow<E>, token: RecordedToken): boolean {
  const pending = window.pending;
  return (
    pending !== null &&
    sameToken(pending.token, token) &&
    token.sessionId === window.identity.sessionId &&
    token.featureId === window.identity.featureId &&
    token.runNumber === window.identity.runNumber
  );
}

function compareRecords(a: TranscriptMessage, b: TranscriptMessage): number {
  return a.index - b.index || (a.blockIndex ?? 0) - (b.blockIndex ?? 0);
}

function recordKey(record: TranscriptMessage): string {
  return `${record.index}:${record.blockIndex ?? 0}`;
}

function mergeRecords(
  held: readonly TranscriptMessage[],
  incoming: readonly TranscriptMessage[],
): TranscriptMessage[] {
  const byKey = new Map<string, TranscriptMessage>();
  for (const record of held) byKey.set(recordKey(record), record);
  for (const record of incoming) {
    const key = recordKey(record);
    if (!byKey.has(key)) byKey.set(key, record);
  }
  return [...byKey.values()].sort(compareRecords);
}

export interface RecordedReceipt<E> extends RecordedStep<E> {
  accepted: boolean;
}

/**
 * Apply a response. A stale token or mismatched session id is dropped
 * (`accepted: false`, window unchanged). A probe that cannot serve its
 * target returns the follow-up request in `request`.
 */
export function receive<E>(
  window: RecordedWindow<E>,
  token: RecordedToken,
  transcript: SessionTranscript,
): RecordedReceipt<E> {
  if (!isCurrent(window, token) || transcript.sessionId !== token.sessionId) {
    return { window, request: null, accepted: false };
  }
  const pending = window.pending as RecordedRequest;
  const total = transcript.cursor.total;
  if (total === 0) return { window: emptied(window), request: null, accepted: true };
  const cursorStart = Math.min(transcript.cursor.start, total);
  const cursorEnd = Math.min(Math.max(transcript.cursor.end, cursorStart), total);
  const incoming = transcript.messages
    .filter((record) => record.index >= cursorStart && record.index < cursorEnd)
    .sort(compareRecords);

  if (pending.intent === 'probe') {
    const target = pending.target;
    const serves =
      target.kind === 'end'
        ? cursorEnd >= total
        : Math.min(Math.max(0, target.index), total - 1) < cursorEnd;
    if (!serves) {
      const base = { ...window, total, pending: null };
      const range =
        target.kind === 'end'
          ? tailRange(total, window.pageSize)
          : anchorRange(total, window.pageSize, target.index);
      const step = issue(base, 'open', target, range.offset, range.limit);
      return { ...step, accepted: true };
    }
  }

  const contiguous =
    window.loaded &&
    (pending.intent === 'earlier' || pending.intent === 'later') &&
    cursorStart <= window.end &&
    cursorEnd >= window.start;
  let start = contiguous ? Math.min(window.start, cursorStart) : cursorStart;
  let end = contiguous ? Math.max(window.end, cursorEnd) : cursorEnd;
  let records = contiguous ? mergeRecords(window.records, incoming) : mergeRecords([], incoming);
  let evicted: RecordedWindow<E>['evicted'] = null;
  if (end - start > window.cap) {
    if (pending.intent === 'earlier') {
      end = start + window.cap;
      evicted = 'end';
    } else {
      start = end - window.cap;
      evicted = 'start';
    }
    const keepStart = start;
    const keepEnd = end;
    records = records.filter((record) => record.index >= keepStart && record.index < keepEnd);
  }
  end = Math.min(end, total);
  return {
    window: {
      ...window,
      total,
      loaded: true,
      start,
      end,
      records,
      pending: null,
      failure: null,
      evicted,
    },
    request: null,
    accepted: true,
  };
}

/** Record a failed read; the held section stays readable. Stale failures are dropped. */
export function fail<E>(
  window: RecordedWindow<E>,
  token: RecordedToken,
  error: E,
): RecordedReceipt<E> {
  if (!isCurrent(window, token)) return { window, request: null, accepted: false };
  const request = window.pending as RecordedRequest;
  return {
    window: { ...window, pending: null, failure: { request, error } },
    request: null,
    accepted: true,
  };
}

export type RecordedPhase = 'loading' | 'empty' | 'ready' | 'failed';

export interface RecordedFacts {
  phase: RecordedPhase;
  /** A first read (or reopen) is in flight with nothing readable yet. */
  opening: boolean;
  atBeginning: boolean;
  atEnd: boolean;
  /** The 0-based record range currently being read or that failed. */
  pendingRange: { offset: number; limit: number } | null;
  failedRange: { offset: number; limit: number } | null;
}

export function recordedFacts<E>(window: RecordedWindow<E>): RecordedFacts {
  const range = (request: RecordedRequest | null | undefined) =>
    request === null || request === undefined
      ? null
      : { offset: request.token.offset, limit: request.token.limit };
  const failedRange = range(window.failure?.request);
  let phase: RecordedPhase;
  if (window.failure !== null) phase = 'failed';
  else if (!window.loaded) phase = 'loading';
  else if (window.total === 0) phase = 'empty';
  else phase = 'ready';
  return {
    phase,
    opening: !window.loaded && window.pending !== null,
    atBeginning: window.loaded && window.start === 0,
    atEnd: window.loaded && window.total !== null && window.end >= window.total,
    pendingRange: range(window.pending),
    failedRange,
  };
}

/* ---- Rendered slice: at most MAX_RENDERED_ENTRIES entries of the held window ---- */

interface IndexedEntry {
  records: readonly { index: number }[];
}

export type SliceFocus =
  { kind: 'tail' } | { kind: 'from'; index: number } | { kind: 'around'; index: number };

/** Position of the entry containing (or first following) record `index`. */
export function entryPosition(entries: readonly IndexedEntry[], index: number): number {
  const position = entries.findIndex((entry) =>
    entry.records.some((record) => record.index >= index),
  );
  return position < 0 ? Math.max(0, entries.length - 1) : position;
}

/** The [first, last) entry positions to render for a focus. */
export function sliceEntries(
  entries: readonly IndexedEntry[],
  focus: SliceFocus,
  max: number = MAX_RENDERED_ENTRIES,
): { first: number; last: number } {
  const highest = Math.max(0, entries.length - max);
  let first: number;
  if (focus.kind === 'tail') first = highest;
  else if (focus.kind === 'from') first = entryPosition(entries, focus.index);
  else first = entryPosition(entries, focus.index) - Math.floor(max / 2);
  first = Math.min(Math.max(0, first), highest);
  return { first, last: Math.min(entries.length, first + max) };
}

/** A `from` focus starting `delta` entries after the entry holding record `index`. */
export function focusFrom(
  entries: readonly IndexedEntry[],
  index: number,
  delta: number,
): SliceFocus {
  if (entries.length === 0) return { kind: 'tail' };
  const position = Math.min(Math.max(0, entryPosition(entries, index) + delta), entries.length - 1);
  return { kind: 'from', index: entries[position]!.records[0]!.index };
}

/**
 * Shift the rendered slice within memory. Returns null when the slice
 * already touches that edge of the held window (the caller then reads).
 */
export function shiftSlice(
  entries: readonly IndexedEntry[],
  focus: SliceFocus,
  direction: 'earlier' | 'later',
  max: number = MAX_RENDERED_ENTRIES,
  step: number = RENDER_STEP,
): SliceFocus | null {
  const { first, last } = sliceEntries(entries, focus, max);
  if (direction === 'earlier') {
    if (first === 0) return null;
    return { kind: 'from', index: entries[Math.max(0, first - step)]!.records[0]!.index };
  }
  if (last >= entries.length) return null;
  const next = Math.min(first + step, Math.max(0, entries.length - max));
  return { kind: 'from', index: entries[next]!.records[0]!.index };
}

/** "1,001–1,200" style 1-based range label. */
export function recordRangeLabel(offset: number, endExclusive: number): string {
  const format = (value: number) => value.toLocaleString('en-US');
  return `${format(offset + 1)}–${format(endExclusive)}`;
}
