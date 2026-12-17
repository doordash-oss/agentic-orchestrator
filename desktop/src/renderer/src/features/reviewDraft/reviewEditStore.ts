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
 * Session memory for unsaved review text, and the one ordered path to its
 * owner-only disk copy.
 *
 * Every keystroke lands here synchronously, so leaving a review — a pane
 * change, a server switch, readiness loss, an overlay or window teardown —
 * can never lose the last character to the 350 ms recovery debounce: the
 * departing surface flushes, and the debounce timer lives here rather than in
 * a component that may already be gone.
 *
 * Disk work is serialized per exact key (server, actual feature or child,
 * review, base revision): each write sends the latest text at the moment it
 * runs, and a retirement (save, discard, decision, revert to clean) bumps the
 * key's generation so a queued write drops, then removes the copy after any
 * in-flight write. A retired key stays marked until its removal succeeds, so
 * a fresh disk read never revives it. A failed write keeps the text here and
 * a failed removal stays retryable without its entry; both surface as
 * problems until an actual success resolves them.
 *
 * Nothing here talks to the server: navigation never saves remotely.
 */
import {
  MAX_REVIEW_EDITS,
  ReviewEditsHandoffSchema,
  type CanonicalError,
  type ReviewDraftKey,
  type ReviewEditsHandoff,
} from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';

export const LOCAL_RECOVERY_DEBOUNCE_MS = 350;

/** The local disk operations the store orders; the preload bridge in the app. */
export interface ReviewDraftDisk {
  save(request: ReviewDraftKey & { text: string }): Promise<unknown>;
  discard(key: ReviewDraftKey): Promise<boolean>;
}

/** What an edit is relative to and how it is named and reached. */
export interface ReviewEditContext {
  /** The review's name in messages, e.g. its artifact. */
  label: string;
  /** The server text the edit started from; reaching it again is clean. */
  baseText: string;
  /** The feature whose page shows this review (the parent for a child). */
  destinationFeatureId: string;
}

export interface ReviewEditSelection {
  start: number;
  end: number;
}

export interface ReviewEdit {
  id: string;
  key: ReviewDraftKey;
  text: string;
  label: string;
  destinationFeatureId: string;
  selection: ReviewEditSelection | null;
  /** Why the edit was left behind: its review closed elsewhere or its feature was deleted. */
  orphan: 'closed' | 'deleted' | null;
  /**
   * The newer server revision the reviewer chose to keep this text against
   * (Keep mine), while the key — and so the disk copy — stays on the
   * original base until a save succeeds. Null when no such choice was made.
   */
  keptAgainst: string | null;
  /** The server text this edit started from, when this session saw it. */
  originBase: string | null;
}

export interface ReviewEditProblem {
  id: string;
  /** `write`: the latest text is only in memory. `discard`: a retired copy is still on disk. */
  kind: 'write' | 'discard';
  key: ReviewDraftKey;
  label: string;
  destinationFeatureId: string;
  error: CanonicalError;
  /** What the surface that retired the key says when its removal fails. */
  caption?: string;
}

interface Lane {
  queue: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  /** The text last confirmed on disk under this key, or null. */
  written: string | null;
  /** True once anything may have been written under this key. */
  mayHoldCopy: boolean;
  /** Bumped on retirement so queued writes for the old content drop. */
  generation: number;
}

export type ReviewLookup = Pick<ReviewDraftKey, 'runtimeId' | 'featureId' | 'reviewId'>;

/** The exact key's identity string. */
export function reviewEditId(key: ReviewDraftKey): string {
  return [key.runtimeId, key.featureId, key.reviewId, key.baseDraftRevision].join('\u0000');
}

function lookupId(lookup: ReviewLookup): string {
  return [lookup.runtimeId, lookup.featureId, lookup.reviewId].join('\u0000');
}

function sameReview(key: ReviewDraftKey, lookup: ReviewLookup): boolean {
  return (
    key.runtimeId === lookup.runtimeId &&
    key.featureId === lookup.featureId &&
    key.reviewId === lookup.reviewId
  );
}

function plainKey(key: ReviewDraftKey): ReviewDraftKey {
  return {
    runtimeId: key.runtimeId,
    featureId: key.featureId,
    reviewId: key.reviewId,
    baseDraftRevision: key.baseDraftRevision,
  };
}

export class ReviewEditStore {
  private readonly edits = new Map<string, ReviewEdit & { order: number }>();
  private readonly lanes = new Map<string, Lane>();
  private readonly problemsById = new Map<string, ReviewEditProblem>();
  /** Retired keys whose disk removal has not succeeded yet. */
  private readonly retired = new Map<
    string,
    { key: ReviewDraftKey; label: string; destinationFeatureId: string; caption?: string }
  >();
  private readonly mounted = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly handoffListeners = new Set<() => void>();
  private readonly maxEdits: number;
  private order = 0;
  private version = 0;

  constructor(
    private readonly disk: ReviewDraftDisk,
    options: { maxEdits?: number } = {},
  ) {
    this.maxEdits = options.maxEdits ?? MAX_REVIEW_EDITS;
  }

  /**
   * Captures the latest text synchronously. Text equal to the base is clean:
   * the entry goes and a copy that may be on disk is removed. Otherwise the
   * disk write is (re)scheduled on the debounce.
   */
  edit(key: ReviewDraftKey, text: string, context: ReviewEditContext): void {
    const id = reviewEditId(key);
    const existing = this.edits.get(id);
    if (text === context.baseText) {
      const lane = this.lanes.get(id);
      if (lane?.mayHoldCopy === true) {
        void this.retire(key, context);
        return;
      }
      if (lane?.timer != null) clearTimeout(lane.timer);
      if (lane !== undefined) lane.timer = null;
      if (this.edits.delete(id)) this.changed();
      return;
    }
    this.order += 1;
    this.edits.set(id, {
      id,
      key: plainKey(key),
      text,
      label: context.label,
      destinationFeatureId: context.destinationFeatureId,
      selection: existing?.selection ?? null,
      orphan: null,
      keptAgainst: existing?.keptAgainst ?? null,
      originBase: existing === undefined ? context.baseText : existing.originBase,
      order: this.order,
    });
    const lane = this.lane(id);
    if (lane.timer !== null) clearTimeout(lane.timer);
    lane.timer = setTimeout(() => {
      lane.timer = null;
      this.enqueueWrite(id);
    }, LOCAL_RECOVERY_DEBOUNCE_MS);
    const structural = existing === undefined || existing.orphan !== null || this.retired.has(id);
    this.retired.delete(id);
    if (existing === undefined) this.evict();
    if (structural) this.changed();
    else this.handoffChanged();
  }

  /**
   * Records Keep mine: this key's text stays editable against `revision`
   * without moving off its original base, so the disk copy still names the
   * base it was written from and a full restart compares again.
   */
  keepAgainst(key: ReviewDraftKey, revision: string): void {
    const entry = this.edits.get(reviewEditId(key));
    if (entry === undefined || entry.keptAgainst === revision) return;
    entry.keptAgainst = revision;
    this.changed();
  }

  /** Remembers the caret as text offsets, for the read-only preserved view. */
  setSelection(key: ReviewDraftKey, selection: ReviewEditSelection): void {
    const entry = this.edits.get(reviewEditId(key));
    if (entry === undefined) return;
    entry.selection = selection;
    this.handoffChanged();
  }

  /** Marks a copy as already on disk (a recovered draft this surface adopted). */
  adoptDiskCopy(key: ReviewDraftKey, text: string): void {
    const lane = this.lane(reviewEditId(key));
    lane.mayHoldCopy = true;
    lane.written = text;
  }

  /** Writes a pending debounced edit now; resolves when the key's queue is idle. */
  flush(key: ReviewDraftKey): Promise<void> {
    const id = reviewEditId(key);
    const lane = this.lanes.get(id);
    if (lane === undefined) return Promise.resolve();
    if (lane.timer !== null) {
      clearTimeout(lane.timer);
      lane.timer = null;
      this.enqueueWrite(id);
    }
    return lane.queue;
  }

  /** Window teardown: start every pending write without waiting for a render. */
  flushAll(): void {
    for (const [id, lane] of this.lanes) {
      if (lane.timer === null) continue;
      clearTimeout(lane.timer);
      lane.timer = null;
      this.enqueueWrite(id);
    }
  }

  /**
   * Captures the last edit: starts every pending debounced write now and
   * resolves once every queued disk operation has finished, so each copy on
   * disk is the latest text unless its write failed (a `write` problem).
   */
  async flushAllSettled(): Promise<void> {
    this.flushAll();
    await Promise.all([...this.lanes.values()].map((lane) => lane.queue));
  }

  /** Resolves once every queued disk operation for this review has finished. */
  async settled(lookup: ReviewLookup): Promise<void> {
    const queues: Promise<void>[] = [];
    for (const [id, lane] of this.lanes) {
      const key = this.keyOf(id);
      if (key !== null && sameReview(key, lookup)) queues.push(lane.queue);
    }
    await Promise.all(queues);
  }

  /**
   * Retires exactly this key: drops its memory entry and pending write, then
   * removes its disk copy after any in-flight write. Resolves true when the
   * copy is gone; false leaves a retryable `discard` problem.
   */
  retire(
    key: ReviewDraftKey,
    context: Omit<ReviewEditContext, 'baseText'> & { failureCaption?: string },
  ): Promise<boolean> {
    const id = reviewEditId(key);
    const entry = this.edits.get(id);
    this.edits.delete(id);
    const lane = this.lane(id);
    if (lane.timer !== null) clearTimeout(lane.timer);
    lane.timer = null;
    lane.generation += 1;
    const problem = this.problemsById.get(id);
    if (problem?.kind === 'write') this.problemsById.delete(id);
    this.retired.set(id, {
      key: plainKey(key),
      label: entry?.label ?? context.label,
      destinationFeatureId: entry?.destinationFeatureId ?? context.destinationFeatureId,
      ...(context.failureCaption === undefined ? {} : { caption: context.failureCaption }),
    });
    this.changed();
    return this.enqueueDiscard(id);
  }

  /** True while a retired key's copy may still be on disk: never show it. */
  isRetired(key: ReviewDraftKey): boolean {
    return this.retired.has(reviewEditId(key));
  }

  /** Re-runs the latest applicable disk operation for a problem. */
  retry(id: string): Promise<unknown> {
    const problem = this.problemsById.get(id);
    if (problem === undefined) return Promise.resolve();
    if (problem.kind === 'discard') return this.enqueueDiscard(id);
    this.enqueueWrite(id);
    return this.lane(id).queue;
  }

  /** The most recent in-memory edit of this review on this server, at any base revision. */
  latest(lookup: ReviewLookup): ReviewEdit | null {
    let found: (ReviewEdit & { order: number }) | null = null;
    for (const entry of this.edits.values()) {
      if (!sameReview(entry.key, lookup)) continue;
      if (found === null || entry.order > found.order) found = entry;
    }
    return found === null ? null : this.view(found);
  }

  problem(key: ReviewDraftKey): ReviewEditProblem | null {
    return this.problemsById.get(reviewEditId(key)) ?? null;
  }

  /** One server's unresolved disk problems, oldest first. */
  problems(serverKey: string): ReviewEditProblem[] {
    return [...this.problemsById.values()].filter((problem) => problem.key.runtimeId === serverKey);
  }

  /** One server's edits left behind by a closed review or deleted feature. */
  orphans(serverKey: string): ReviewEdit[] {
    return [...this.edits.values()]
      .filter((entry) => entry.key.runtimeId === serverKey && entry.orphan !== null)
      .map((entry) => this.view(entry));
  }

  /**
   * Unsent edits a consequential operation on these features (or children
   * shown on their pages) would strand, oldest first.
   */
  editsAtRisk(serverKey: string, featureIds: readonly string[]): ReviewEdit[] {
    const ids = new Set(featureIds);
    return [...this.edits.values()]
      .filter(
        (entry) =>
          entry.key.runtimeId === serverKey &&
          entry.orphan === null &&
          (ids.has(entry.key.featureId) || ids.has(entry.destinationFeatureId)),
      )
      .sort((left, right) => left.order - right.order)
      .map((entry) => this.view(entry));
  }

  /**
   * Writes every pending debounced edit for these features now and waits for
   * their queues; returns the write problems still unresolved afterwards.
   */
  async secureEdits(
    serverKey: string,
    featureIds: readonly string[],
  ): Promise<ReviewEditProblem[]> {
    const edits = this.editsAtRisk(serverKey, featureIds);
    await Promise.all(edits.map((edit) => this.flush(edit.key)));
    const ids = new Set(edits.map((edit) => edit.id));
    return [...this.problemsById.values()].filter(
      (problem) => problem.kind === 'write' && ids.has(problem.id),
    );
  }

  get(id: string): ReviewEdit | null {
    const entry = this.edits.get(id);
    return entry === undefined ? null : this.view(entry);
  }

  /**
   * The feature's reviews other than `openReviewId` closed (decided or
   * replaced elsewhere): their unsaved text stays readable, never editable.
   */
  markReviewsClosed(serverKey: string, featureId: string, openReviewId?: string): void {
    let changed = false;
    for (const entry of this.edits.values()) {
      if (entry.key.runtimeId !== serverKey || entry.key.featureId !== featureId) continue;
      if (entry.key.reviewId === openReviewId || entry.orphan !== null) continue;
      entry.orphan = 'closed';
      changed = true;
    }
    if (changed) this.changed();
  }

  /** The feature (or a child shown on its page) was confirmed deleted on this server. */
  markFeatureDeleted(serverKey: string, featureId: string): void {
    let changed = false;
    for (const entry of this.edits.values()) {
      if (entry.key.runtimeId !== serverKey) continue;
      if (entry.key.featureId !== featureId && entry.destinationFeatureId !== featureId) continue;
      if (entry.orphan === 'deleted') continue;
      entry.orphan = 'deleted';
      changed = true;
    }
    if (changed) this.changed();
  }

  /** The user is done with a preserved orphan: forget it here and on disk. */
  dismiss(id: string): Promise<boolean> {
    const entry = this.edits.get(id);
    if (entry === undefined) return Promise.resolve(true);
    return this.retire(entry.key, entry);
  }

  /** Counts a mounted review surface, so workspace notices defer to it. */
  mount(lookup: ReviewLookup): () => void {
    const id = lookupId(lookup);
    this.mounted.set(id, (this.mounted.get(id) ?? 0) + 1);
    this.changed();
    return () => {
      const count = (this.mounted.get(id) ?? 1) - 1;
      if (count <= 0) this.mounted.delete(id);
      else this.mounted.set(id, count);
      this.changed();
    };
  }

  /** True while a review surface for this review is mounted. */
  isMounted(lookup: ReviewLookup): boolean {
    return this.mounted.has(lookupId(lookup));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Notified on every change a reload handoff carries — each keystroke
   * included — so a handoff owner can push coalesced copies.
   */
  subscribeHandoff(listener: () => void): () => void {
    this.handoffListeners.add(listener);
    return () => {
      this.handoffListeners.delete(listener);
    };
  }

  /** Changes on structural moves (entries, problems, orphans), not per keystroke. */
  snapshot(): number {
    return this.version;
  }

  /** The text-bearing session state a reload in the same process resumes. */
  exportEdits(): ReviewEditsHandoff {
    return {
      edits: [...this.edits.values()]
        .sort((a, b) => a.order - b.order)
        .slice(-this.maxEdits)
        .map((entry) => ({
          key: entry.key,
          text: entry.text,
          label: entry.label,
          destinationFeatureId: entry.destinationFeatureId,
          selection: entry.selection,
          orphan: entry.orphan,
          onDisk: this.lanes.get(entry.id)?.written === entry.text,
          ...(entry.keptAgainst === null ? {} : { keptAgainst: entry.keptAgainst }),
        })),
      pendingDiscards: [...this.retired.values()]
        .slice(-this.maxEdits)
        .map(({ key, label, destinationFeatureId }) => ({ key, label, destinationFeatureId })),
    };
  }

  /**
   * Resumes handed-off edits not already held here, then finishes their
   * unfinished disk work: unwritten text is written and pending removals are
   * retried, so their problems return only if they fail again. An invalid
   * handoff is ignored whole.
   */
  importEdits(handoff: unknown): void {
    const parsed = ReviewEditsHandoffSchema.safeParse(handoff);
    if (!parsed.success) return;
    for (const pending of parsed.data.pendingDiscards) {
      const id = reviewEditId(pending.key);
      if (this.edits.has(id) || this.retired.has(id)) continue;
      void this.retire(pending.key, pending);
    }
    for (const edit of parsed.data.edits) {
      const id = reviewEditId(edit.key);
      if (this.edits.has(id) || this.retired.has(id)) continue;
      this.order += 1;
      this.edits.set(id, {
        id,
        key: edit.key,
        text: edit.text,
        label: edit.label,
        destinationFeatureId: edit.destinationFeatureId,
        selection: edit.selection,
        orphan: edit.orphan,
        keptAgainst: edit.keptAgainst ?? null,
        // The base text is never handed across a reload.
        originBase: null,
        order: this.order,
      });
      const lane = this.lane(id);
      lane.mayHoldCopy = true;
      if (edit.onDisk) lane.written = edit.text;
      else this.enqueueWrite(id);
    }
    this.changed();
  }

  private enqueueWrite(id: string): void {
    const lane = this.lane(id);
    const generation = lane.generation;
    lane.mayHoldCopy = true;
    lane.queue = lane.queue.then(async () => {
      if (generation !== lane.generation) return;
      const entry = this.edits.get(id);
      if (entry === undefined) return;
      const text = entry.text;
      if (text === lane.written && !this.problemsById.has(id)) return;
      try {
        await this.disk.save({ ...entry.key, text });
      } catch (error) {
        if (generation !== lane.generation) return;
        this.problemsById.set(id, {
          id,
          kind: 'write',
          key: entry.key,
          label: entry.label,
          destinationFeatureId: entry.destinationFeatureId,
          error: parseIpcError(error),
        });
        this.changed();
        return;
      }
      lane.written = text;
      // Resolved only when the latest text is the one on disk.
      if (generation === lane.generation && this.edits.get(id)?.text === text) {
        if (this.problemsById.delete(id)) this.changed();
      }
    });
  }

  private enqueueDiscard(id: string): Promise<boolean> {
    const lane = this.lane(id);
    let removed = false;
    lane.queue = lane.queue.then(async () => {
      const retired = this.retired.get(id);
      // A newer edit under the same key revived it after this was queued.
      if (retired === undefined) {
        removed = true;
        return;
      }
      try {
        await this.disk.discard(retired.key);
      } catch (error) {
        if (!this.retired.has(id)) return;
        this.problemsById.set(id, {
          id,
          kind: 'discard',
          key: retired.key,
          label: retired.label,
          destinationFeatureId: retired.destinationFeatureId,
          error: parseIpcError(error),
          ...(retired.caption === undefined ? {} : { caption: retired.caption }),
        });
        this.changed();
        return;
      }
      removed = true;
      lane.written = null;
      if (this.retired.get(id) === retired) {
        this.retired.delete(id);
        lane.mayHoldCopy = false;
      }
      const problem = this.problemsById.get(id);
      if (problem?.kind === 'discard') this.problemsById.delete(id);
      this.changed();
    });
    return lane.queue.then(() => removed);
  }

  /** Over the bound, forgets the oldest edits already safe on disk; unsaved text is never dropped. */
  private evict(): void {
    if (this.edits.size <= this.maxEdits) return;
    const safe = [...this.edits.values()]
      .filter(
        (entry) =>
          entry.orphan === null &&
          !this.isMounted(entry.key) &&
          !this.problemsById.has(entry.id) &&
          this.lanes.get(entry.id)?.written === entry.text,
      )
      .sort((a, b) => a.order - b.order);
    for (const entry of safe) {
      if (this.edits.size <= this.maxEdits) return;
      this.edits.delete(entry.id);
    }
  }

  private lane(id: string): Lane {
    let lane = this.lanes.get(id);
    if (lane === undefined) {
      lane = {
        queue: Promise.resolve(),
        timer: null,
        written: null,
        mayHoldCopy: false,
        generation: 0,
      };
      this.lanes.set(id, lane);
    }
    return lane;
  }

  private keyOf(id: string): ReviewDraftKey | null {
    const [runtimeId, featureId, reviewId, baseDraftRevision] = id.split('\u0000');
    if (
      runtimeId === undefined ||
      featureId === undefined ||
      reviewId === undefined ||
      baseDraftRevision === undefined
    ) {
      return null;
    }
    return { runtimeId, featureId, reviewId, baseDraftRevision };
  }

  private view(entry: ReviewEdit & { order: number }): ReviewEdit {
    const { order: _order, ...rest } = entry;
    return { ...rest, key: { ...rest.key } };
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
    this.handoffChanged();
  }

  private handoffChanged(): void {
    for (const listener of this.handoffListeners) listener();
  }
}
