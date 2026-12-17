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

/**
 * Pure paging model for the named artifact/log viewer.
 *
 * Every position here is a server BYTE offset. Displayed character counts
 * (multibyte text, redaction) never feed back into paging: the end of a
 * returned window is `min(response.offset + response.limit, response.size)`
 * and that end is the next section's offset. No file body is ever retained
 * outside the current section.
 */

/** Every read asks for exactly this many bytes (64 KiB). */
export const SOURCE_PAGE_BYTES = 64 * 1024;

export type SourceKind = 'artifact' | 'log';

export interface SourceIdentity {
  serverKey?: string;
  featureId: string;
  runNumber: number;
  kind: SourceKind;
  id: string;
}

/** Stable position-store key: `serverKey|featureId|runNumber|kind|sourceId`. */
export function sourceKey(identity: SourceIdentity): string {
  return [
    identity.serverKey ?? '',
    identity.featureId,
    String(identity.runNumber),
    identity.kind,
    identity.id,
  ].join('|');
}

/** The server's bounded text window (`RunTextContent`). */
export interface SourceResponse {
  id: string;
  offset: number;
  limit: number;
  size: number;
  text: string;
  truncated: boolean;
}

/** The section currently shown — the last readable window. */
export interface SourceSection {
  offset: number;
  /** Exclusive end byte: min(offset + limit, size). */
  end: number;
  /** Total size reported with this section. */
  size: number;
  text: string;
  /** Artifact modification time known when this section was read. */
  modifiedAt?: string;
}

export type RequestIntent = 'open' | 'probe' | 'resume' | 'earlier' | 'later' | 'latest' | 'reload';

/** A request token: source identity + range + generation. */
export interface PageRequest {
  key: string;
  offset: number;
  limit: number;
  generation: number;
  intent: RequestIntent;
  /** For resume: the size the remembered position was taken at. */
  expectSize?: number;
}

export type StaleReason = 'rewritten' | 'shrunk';

export interface PagingFailure {
  request: PageRequest;
  reason: 'read-failed' | 'source-changed';
  error?: unknown;
}

export interface PagingState {
  key: string;
  kind: SourceKind;
  sourceId: string;
  generation: number;
  section: SourceSection | null;
  pending: PageRequest | null;
  failure: PagingFailure | null;
  stale: StaleReason | null;
  /** Log size when the tail was last deliberately fetched (growth baseline). */
  baselineSize: number | null;
  /** Largest size known from props or responses. */
  knownSize: number | null;
  knownModifiedAt: string | null;
}

export interface PagingSourceInput extends SourceIdentity {
  size?: number;
  modifiedAt?: string;
}

export function createPagingState(source: PagingSourceInput): PagingState {
  return {
    key: sourceKey(source),
    kind: source.kind,
    sourceId: source.id,
    generation: 0,
    section: null,
    pending: null,
    failure: null,
    stale: null,
    baselineSize: null,
    knownSize: source.size ?? null,
    knownModifiedAt: source.modifiedAt ?? null,
  };
}

/** Tail offset: the last 64 KiB of a file of `size` bytes. */
export function tailOffset(size: number): number {
  return Math.max(0, size - SOURCE_PAGE_BYTES);
}

/** Exclusive end byte of a returned window, from server numbers only. */
export function responseEnd(response: Pick<SourceResponse, 'offset' | 'limit' | 'size'>): number {
  return Math.min(response.offset + response.limit, response.size);
}

/** The default opening read: artifacts at byte 0, logs at their tail. */
export function openTarget(
  kind: SourceKind,
  knownSize: number | null | undefined,
): { offset: number; intent: RequestIntent } {
  if (kind === 'artifact') return { offset: 0, intent: 'open' };
  if (knownSize === null || knownSize === undefined) return { offset: 0, intent: 'probe' };
  return { offset: tailOffset(knownSize), intent: 'open' };
}

/** Starts a new request: bumps the generation so older responses are dropped. */
export function beginRequest(
  state: PagingState,
  offset: number,
  intent: RequestIntent,
  expectSize?: number,
): { state: PagingState; request: PageRequest } {
  const generation = state.generation + 1;
  const request: PageRequest = {
    key: state.key,
    offset,
    limit: SOURCE_PAGE_BYTES,
    generation,
    intent,
    ...(expectSize === undefined ? {} : { expectSize }),
  };
  return { state: { ...state, generation, pending: request, failure: null }, request };
}

/** Whether a settled request still owns the viewer (identity + range + generation). */
export function isCurrentRequest(state: PagingState, request: PageRequest): boolean {
  const pending = state.pending;
  return (
    pending !== null &&
    pending.generation === request.generation &&
    pending.key === request.key &&
    pending.offset === request.offset &&
    pending.limit === request.limit &&
    request.key === state.key
  );
}

const RESETTING_INTENTS: ReadonlySet<RequestIntent> = new Set([
  'open',
  'probe',
  'resume',
  'latest',
  'reload',
]);

export interface ResponseResult {
  state: PagingState;
  /** A follow-up read the caller must start (log probe → tail, stale resume → default open). */
  followUp?: { offset: number; intent: RequestIntent };
}

/** Applies a settled read. Late or foreign responses leave the state untouched. */
export function applyResponse(
  state: PagingState,
  request: PageRequest,
  response: SourceResponse,
): ResponseResult {
  if (!isCurrentRequest(state, request)) return { state };
  if (response.id !== state.sourceId) {
    return {
      state: { ...state, pending: null, failure: { request, reason: 'source-changed' } },
    };
  }
  const end = responseEnd(response);

  if (request.intent === 'resume' && request.expectSize !== response.size) {
    // The file changed since the remembered position; open normally instead.
    const target = openTarget(state.kind, response.size);
    return { state: { ...state, pending: null }, followUp: target };
  }
  if (request.intent === 'probe' && end < response.size) {
    return {
      state: { ...state, pending: null, knownSize: response.size },
      followUp: { offset: tailOffset(response.size), intent: 'open' },
    };
  }

  const resetting = RESETTING_INTENTS.has(request.intent);
  const shown = state.section;
  if (!resetting && shown !== null) {
    if (state.kind === 'artifact' && response.size !== shown.size) {
      return { state: { ...state, pending: null, stale: 'rewritten', knownSize: response.size } };
    }
    if (state.kind === 'log' && response.size < shown.size) {
      return { state: { ...state, pending: null, stale: 'shrunk', knownSize: response.size } };
    }
  }

  const section: SourceSection = {
    offset: response.offset,
    end,
    size: response.size,
    text: response.text,
    ...(state.kind === 'artifact' && state.knownModifiedAt !== null
      ? { modifiedAt: state.knownModifiedAt }
      : {}),
  };
  const knownSize = resetting
    ? response.size
    : Math.max(state.knownSize ?? response.size, response.size);
  return {
    state: {
      ...state,
      pending: null,
      failure: null,
      section,
      stale: resetting ? null : state.stale,
      baselineSize: resetting || state.baselineSize === null ? response.size : state.baselineSize,
      knownSize,
    },
  };
}

/** Records a failed read so Retry can target exactly the same range. */
export function applyFailure(
  state: PagingState,
  request: PageRequest,
  error: unknown,
): PagingState {
  if (!isCurrentRequest(state, request)) return state;
  return { ...state, pending: null, failure: { request, reason: 'read-failed', error } };
}

/** The read that Retry repeats: identical offset, limit and intent. */
export function retryTarget(
  state: PagingState,
): { offset: number; intent: RequestIntent; expectSize?: number } | null {
  const failed = state.failure?.request;
  if (failed === undefined) return null;
  return {
    offset: failed.offset,
    intent: failed.intent,
    ...(failed.expectSize === undefined ? {} : { expectSize: failed.expectSize }),
  };
}

/** Applies a newer list/prop size or modification time without touching the section. */
export function applyMetadata(
  state: PagingState,
  meta: { size?: number; modifiedAt?: string },
): PagingState {
  let next = state;
  if (meta.modifiedAt !== undefined && meta.modifiedAt !== state.knownModifiedAt) {
    next = { ...next, knownModifiedAt: meta.modifiedAt };
  }
  const shown = state.section;
  if (state.kind === 'artifact') {
    if (shown !== null) {
      const sizeChanged = meta.size !== undefined && meta.size !== shown.size;
      const timeChanged =
        meta.modifiedAt !== undefined &&
        shown.modifiedAt !== undefined &&
        meta.modifiedAt !== shown.modifiedAt;
      if (sizeChanged || timeChanged) next = { ...next, stale: 'rewritten' };
    }
    if (meta.size !== undefined) next = { ...next, knownSize: meta.size };
    return next;
  }
  if (meta.size === undefined) return next;
  if (shown !== null && meta.size < shown.size) {
    return { ...next, stale: 'shrunk', knownSize: meta.size };
  }
  if (meta.size > (next.knownSize ?? 0)) next = { ...next, knownSize: meta.size };
  return next;
}

export interface PagingView {
  atStart: boolean;
  atEnd: boolean;
  canEarlier: boolean;
  canLater: boolean;
  earlierOffset: number | null;
  laterOffset: number | null;
  /** Bytes a log grew since its tail was last fetched; 0 when unchanged. */
  grewBy: number;
  empty: boolean;
}

/** Derived controls and edge states for the current section. */
export function pagingView(state: PagingState): PagingView {
  const section = state.section;
  if (section === null) {
    return {
      atStart: false,
      atEnd: false,
      canEarlier: false,
      canLater: false,
      earlierOffset: null,
      laterOffset: null,
      grewBy: 0,
      empty: false,
    };
  }
  const effectiveSize =
    state.kind === 'log' ? Math.max(section.size, state.knownSize ?? 0) : section.size;
  const atStart = section.offset === 0;
  const atEnd = section.end >= effectiveSize;
  // A newer click supersedes a pending read (its token retires the older one).
  const pagingOpen = state.stale === null;
  const grewBy =
    state.kind === 'log' && state.baselineSize !== null && state.stale === null
      ? Math.max(0, (state.knownSize ?? 0) - state.baselineSize)
      : 0;
  return {
    atStart,
    atEnd,
    canEarlier: pagingOpen && !atStart,
    canLater: pagingOpen && !atEnd,
    earlierOffset: atStart ? null : Math.max(0, section.offset - SOURCE_PAGE_BYTES),
    laterOffset: atEnd ? null : section.end,
    grewBy,
    empty: section.size === 0,
  };
}

/** Where "Reload from start/tail" reads after a rewrite or shrink. */
export function reloadOffset(state: PagingState): number {
  if (state.kind === 'artifact') return 0;
  return tailOffset(state.knownSize ?? state.section?.size ?? 0);
}

// --- Resume positions ------------------------------------------------------

/** A remembered position. Never holds file bodies. */
export interface SourcePosition {
  offset: number;
  scrollTop: number;
  size: number;
  modifiedAt?: string;
}

export interface SourcePositionStore {
  get(key: string): SourcePosition | undefined;
  set(key: string, position: SourcePosition): void;
  delete(key: string): void;
  clear(): void;
  readonly size: number;
}

/** A bounded LRU of positions; the least recently used entry is evicted first. */
export function createPositionStore(capacity = 50): SourcePositionStore {
  const entries = new Map<string, SourcePosition>();
  return {
    get(key) {
      const found = entries.get(key);
      if (found === undefined) return undefined;
      entries.delete(key);
      entries.set(key, found);
      return { ...found };
    },
    set(key, position) {
      entries.delete(key);
      entries.set(key, {
        offset: position.offset,
        scrollTop: position.scrollTop,
        size: position.size,
        ...(position.modifiedAt === undefined ? {} : { modifiedAt: position.modifiedAt }),
      });
      while (entries.size > capacity) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

/** The renderer-wide, in-memory position store (cleared on reload). */
export const sourcePositions = createPositionStore(50);

/**
 * Whether a remembered position may resume: the file must be unchanged in
 * every fact the caller knows (size, modification time).
 */
export function canResume(
  position: SourcePosition | undefined,
  source: { size?: number; modifiedAt?: string },
): position is SourcePosition {
  if (position === undefined) return false;
  if (source.size !== undefined && source.size !== position.size) return false;
  if (
    source.modifiedAt !== undefined &&
    position.modifiedAt !== undefined &&
    source.modifiedAt !== position.modifiedAt
  ) {
    return false;
  }
  return true;
}
