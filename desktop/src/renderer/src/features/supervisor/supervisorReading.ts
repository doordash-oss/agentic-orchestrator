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
 * Resuming the Supervisor transcript where it was being read.
 *
 * The page remembers, per server and under the Supervisor destination, the
 * conversation and generation it was read in, whether the reader followed
 * the newest row, the first visible row (its item key and the seq of the
 * record it starts at) with its offset, and the disclosures the reader
 * opened or closed. On return it validates the conversation, restores the
 * disclosures before anything is measured, and pages back with the
 * ordinary earlier-page requests until the remembered row is loaded; the
 * view waits at the top beside the earlier-page row meanwhile, never at the
 * bottom. A failed page keeps that gap row with Retry; a reset conversation,
 * exhausted history or a missing row lands on a valid position with a
 * sentence saying why. The reader scrolling, a send or Jump to latest ends
 * restoration. Inside the row it also remembers the step, task or block
 * reading stood in (preferred after reflow), scrolled tables, code and
 * diffs, and whether unseen work had arrived below a paused reader.
 *
 * While a restoration is unfinished the remembered view is never
 * overwritten, so leaving before it completes resumes it next time.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SupervisorReadingViewSchema, type SupervisorReadingView } from '../../../../shared/ipc';
import { SUPERVISOR_DESTINATION, useSessionNavigation } from '../../navigation/sessionNavigation';
import { defined } from '../../../../shared/defined';
import type {
  LocalScroll,
  TranscriptAnchor,
  TranscriptReadingPosition,
  TranscriptRestore,
} from '../transcript/ConversationTranscript';

/** The remembered-view slot holding the Supervisor reading position. */
export const SUPERVISOR_READING_SLOT = 'supervisorReading';

/** How long scrolling must pause before the position is remembered. */
const REMEMBER_DELAY_MS = 150;

/** The most disclosure choices remembered; the newest win. */
const MAX_DISCLOSURES = 100;

export const READING_COPY = {
  reset: 'The conversation you were reading was reset. Showing the newest messages.',
  missing: 'The message you were reading is no longer available. Showing the nearest one.',
  earlierFailed: "Couldn't load earlier messages to return to where you were reading.",
} as const;

/** Why a restoration landed somewhere other than the remembered row. */
export type ReadingLanding = keyof Pick<typeof READING_COPY, 'reset' | 'missing'>;

/** The remembered view when it is a valid reading view, else null. */
export function parseReadingView(value: unknown): SupervisorReadingView | null {
  const parsed = SupervisorReadingViewSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** What the page has loaded, as a restoration sees it. */
export interface ReadingContext {
  conversationId: string;
  generation: number;
  /** The conversation's item keys in order, committed items first. */
  keys: readonly string[];
  /** The record seq each committed item starts at, index-aligned with `keys`. */
  itemSeqs: readonly number[];
  oldestSeq: number | undefined;
  hasMoreBefore: boolean;
  earlierStatus: 'idle' | 'loading' | 'failed';
  /**
   * Keys a row was known by before: a provisional reply's key for its
   * commit, a tool run's former key after an earlier page extended it.
   */
  aliases?: ReadonlyMap<string, string>;
}

/** The next move toward a remembered reading position. */
export type ReadingStep =
  | { kind: 'follow' }
  | { kind: 'reset' }
  | ({ kind: 'anchor'; local?: readonly LocalScroll[] } & TranscriptAnchor)
  | { kind: 'page' }
  | { kind: 'wait' }
  | { kind: 'failed' }
  | { kind: 'nearest'; key: string; offset: number; explained: boolean };

/**
 * Decides the next restoration move. A live (streamed) row is valid only in
 * the generation that streamed it; otherwise its committed successor — the
 * first item at or after the seq it was remembered at — stands in quietly.
 * A committed row older than the loaded history pages back while more
 * exists; once history is exhausted, or the row is gone, the nearest item
 * by seq is the explained landing.
 */
export function planReadingRestore(
  view: SupervisorReadingView,
  context: ReadingContext,
): ReadingStep {
  if (view.conversationId !== context.conversationId) return { kind: 'reset' };
  const anchor = view.anchor;
  if (view.follow || anchor === undefined || context.keys.length === 0) return { kind: 'follow' };
  const part =
    anchor.part === undefined
      ? {}
      : { part: anchor.part, ...defined('partOffset', anchor.partOffset) };
  const local = view.local === undefined ? {} : { local: view.local };
  const aliased = context.aliases?.get(anchor.key);
  if (aliased !== undefined && context.keys.includes(aliased)) {
    return { kind: 'anchor', key: aliased, offset: anchor.offset, ...part, ...local };
  }
  const retired = anchor.live && view.generation !== context.generation;
  if (!retired && context.keys.includes(anchor.key)) {
    return { kind: 'anchor', key: anchor.key, offset: anchor.offset, ...part, ...local };
  }
  if (
    !anchor.live &&
    context.hasMoreBefore &&
    context.oldestSeq !== undefined &&
    anchor.seq < context.oldestSeq
  ) {
    if (context.earlierStatus === 'loading') return { kind: 'wait' };
    if (context.earlierStatus === 'failed') return { kind: 'failed' };
    return { kind: 'page' };
  }
  return {
    kind: 'nearest',
    key: nearestKey(context, anchor.seq),
    offset: anchor.offset,
    explained: !anchor.live,
  };
}

/** The first committed item at or after `seq`, else the newest committed item. */
function nearestKey(context: ReadingContext, seq: number): string {
  const committed = Math.min(context.itemSeqs.length, context.keys.length);
  for (let index = 0; index < committed; index += 1) {
    if ((context.itemSeqs[index] ?? -1) >= seq) return context.keys[index]!;
  }
  return context.keys[committed - 1] ?? context.keys.at(-1)!;
}

export interface SupervisorReadingInput {
  serverKey: string;
  /** The loaded read model's conversation, or null before it loads. */
  conversationId: string | null;
  generation: number;
  /** The current conversation's newest page has loaded. */
  historyReady: boolean;
  keys: readonly string[];
  itemSeqs: readonly number[];
  /** The newest committed record's seq; a live row is remembered just after it. */
  lastSeq: number;
  oldestSeq: number | undefined;
  hasMoreBefore: boolean;
  earlierStatus: 'idle' | 'loading' | 'failed';
  /** Requests the page before the oldest loaded record (the ordinary paging path). */
  loadEarlier(): void;
  /** Bumped by every send and Jump to latest; following ends restoration. */
  pinToBottom: number;
  /** See ReadingContext.aliases. */
  aliases?: ReadonlyMap<string, string>;
  /** Unseen work is waiting below the paused reader. */
  newActivity: boolean;
}

export interface SupervisorReading {
  /** The reader's current place, for a later `returnTo`. */
  capture(): SupervisorReadingView | null;
  returnTo(view: SupervisorReadingView): void;
  restore: TranscriptRestore | null;
  disclosures: ReadonlyMap<string, boolean>;
  onDisclosureChange(key: string, open: boolean): void;
  onPositionChange(position: TranscriptReadingPosition): void;
  onReaderMove(): void;
  /** True while a restoration waits on an earlier page that failed. */
  restoreFailed: boolean;
  landing: ReadingLanding | null;
  dismissLanding(): void;
  /** A restored paused view had unseen work below it; bumped once per restoration. */
  restoredCue: number;
}

export function useSupervisorReading(input: SupervisorReadingInput): SupervisorReading {
  const navigation = useSessionNavigation();
  const latest = useRef(input);
  latest.current = input;
  const [recalled] = useState(() =>
    parseReadingView(
      navigation.recallView(input.serverKey, SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT),
    ),
  );
  // The remembered view still being restored; null once restoration ends.
  const pending = useRef<SupervisorReadingView | null>(
    recalled !== null && !recalled.follow && recalled.anchor !== undefined ? recalled : null,
  );
  const [restoring, setRestoring] = useState(pending.current !== null);
  const token = useRef(1);
  const [restore, setRestore] = useState<TranscriptRestore | null>(() =>
    pending.current === null ? null : { token: 1, mode: 'hold' },
  );
  // Disclosures are restored on the first render, before any row is measured.
  const [disclosures, setDisclosures] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(recalled?.disclosures ?? []),
  );
  const disclosuresRef = useRef(disclosures);
  const [landing, setLanding] = useState<ReadingLanding | null>(null);
  const [restoredCue, setRestoredCue] = useState(0);
  const position = useRef<TranscriptReadingPosition | null>(null);
  const validated = useRef(false);
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);

  const request = useCallback(
    (
      next: TranscriptRestore['mode'],
      anchor?: TranscriptAnchor & { local?: readonly LocalScroll[] },
    ) => {
      setRestore((current) => {
        if (next === 'top' && current?.mode === 'top') return current;
        token.current += 1;
        return next === 'anchor' && anchor !== undefined
          ? { token: token.current, mode: 'anchor', ...anchor }
          : { token: token.current, mode: next as 'hold' | 'top' | 'follow' };
      });
    },
    [],
  );

  const finish = useCallback(() => {
    pending.current = null;
    setRestoring(false);
  }, []);

  /** The reader's current place as a reading view; null before history loads. */
  const viewNow = useCallback((): SupervisorReadingView | null => {
    const current = latest.current;
    if (current.conversationId === null) return null;
    const saved = pending.current;
    let view: SupervisorReadingView;
    if (saved !== null) {
      // Unfinished: keep the remembered target, with the reader's disclosures.
      view = { ...saved, disclosures: [...disclosuresRef.current].slice(-MAX_DISCLOSURES) };
    } else {
      const at = position.current;
      const index = at?.anchor === null || at === null ? -1 : current.keys.indexOf(at.anchor.key);
      const seq = current.itemSeqs[index];
      const paused = at !== null && !at.follow && at.anchor !== null && index >= 0;
      view = {
        conversationId: current.conversationId,
        generation: current.generation,
        follow: at?.follow ?? true,
        disclosures: [...disclosuresRef.current].slice(-MAX_DISCLOSURES),
        ...(!paused || at.anchor === null
          ? {}
          : {
              anchor: {
                key: at.anchor.key,
                seq: seq ?? current.lastSeq + 1,
                live: seq === undefined,
                offset: at.anchor.offset,
                ...defined('part', at.anchor.part),
                ...defined('partOffset', at.anchor.partOffset),
              },
              ...(at.local.length === 0 ? {} : { local: at.local }),
              newActivity: current.newActivity,
              seenSeq: current.lastSeq,
            }),
      };
    }
    return parseReadingView(view);
  }, []);

  const remember = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const current = latest.current;
    if (current.conversationId === null || !validated.current) return;
    const parsed = viewNow();
    if (parsed === null) return;
    navigation.rememberView(
      current.serverKey,
      SUPERVISOR_DESTINATION,
      SUPERVISOR_READING_SLOT,
      parsed,
    );
  }, [navigation, viewNow]);

  const scheduleRemember = useCallback(() => {
    if (!mounted.current) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(remember, REMEMBER_DELAY_MS);
  }, [remember]);

  // Departure (Back, Forward, a server switch) and reload keep the latest position.
  useEffect(() => {
    mounted.current = true;
    const flush = (): void => {
      if (timer.current !== null) remember();
    };
    // Captured, so it lands before the shell hands the session off on pagehide.
    window.addEventListener('pagehide', flush, true);
    return () => {
      window.removeEventListener('pagehide', flush, true);
      remember();
      mounted.current = false;
    };
  }, [remember]);

  const {
    historyReady,
    conversationId,
    generation,
    keys,
    itemSeqs,
    oldestSeq,
    hasMoreBefore,
    earlierStatus,
    aliases,
  } = input;
  // Each commit that changes what is loaded moves restoration one step,
  // before paint, so no intermediate position is ever shown.
  useLayoutEffect(() => {
    if (!historyReady || conversationId === null) return;
    if (!validated.current) {
      validated.current = true;
      if (recalled !== null && recalled.conversationId !== conversationId) {
        disclosuresRef.current = new Map();
        setDisclosures(disclosuresRef.current);
      }
    }
    const view = pending.current;
    if (view === null) return;
    const step = planReadingRestore(view, {
      conversationId,
      generation,
      keys,
      itemSeqs,
      oldestSeq,
      hasMoreBefore,
      earlierStatus,
      ...defined('aliases', aliases),
    });
    // A paused view comes back with its cue when work arrived unseen,
    // before or during the detour.
    const cue = (): void => {
      const lastSeq = latest.current.lastSeq;
      if (view.newActivity === true || (view.seenSeq !== undefined && lastSeq > view.seenSeq)) {
        setRestoredCue((current) => current + 1);
      }
    };
    switch (step.kind) {
      case 'reset':
        finish();
        setLanding('reset');
        request('follow');
        return;
      case 'follow':
        finish();
        request('follow');
        return;
      case 'anchor': {
        finish();
        const { kind: _kind, ...target } = step;
        request('anchor', target);
        cue();
        return;
      }
      case 'nearest':
        finish();
        if (step.explained) setLanding('missing');
        request('anchor', { key: step.key, offset: step.offset });
        cue();
        return;
      case 'page':
        latest.current.loadEarlier();
        request('top');
        return;
      case 'wait':
      case 'failed':
        request('top');
        return;
    }
  }, [
    aliases,
    conversationId,
    earlierStatus,
    finish,
    generation,
    hasMoreBefore,
    historyReady,
    itemSeqs,
    keys,
    oldestSeq,
    recalled,
    request,
  ]);

  const cancel = useCallback(() => {
    if (pending.current === null) return;
    finish();
    setRestore(null);
  }, [finish]);

  // A send follows its reply: restoration and any landing note end there.
  const pinned = useRef(input.pinToBottom);
  useEffect(() => {
    if (input.pinToBottom === pinned.current) return;
    pinned.current = input.pinToBottom;
    cancel();
    setLanding(null);
  }, [cancel, input.pinToBottom]);

  const onPositionChange = useCallback(
    (next: TranscriptReadingPosition) => {
      position.current = next;
      if (pending.current === null) scheduleRemember();
    },
    [scheduleRemember],
  );

  const onDisclosureChange = useCallback(
    (key: string, open: boolean) => {
      const next = new Map(disclosuresRef.current);
      next.delete(key);
      next.set(key, open);
      disclosuresRef.current = next;
      setDisclosures(next);
      scheduleRemember();
    },
    [scheduleRemember],
  );

  /**
   * Returns to a captured place without a history entry: the same row, part
   * and local offsets, following again when it was following. A row that
   * reflowed away or is no longer loaded lands on the nearest one, with the
   * usual explanation; another conversation keeps the reader where they are.
   */
  const returnTo = useCallback(
    (view: SupervisorReadingView) => {
      const current = latest.current;
      if (current.conversationId === null) return;
      const step = planReadingRestore(view, {
        conversationId: current.conversationId,
        generation: current.generation,
        keys: current.keys,
        itemSeqs: current.itemSeqs,
        oldestSeq: current.oldestSeq,
        hasMoreBefore: current.hasMoreBefore,
        earlierStatus: current.earlierStatus,
        ...defined('aliases', current.aliases),
      });
      if (step.kind === 'reset') {
        setLanding('reset');
        return;
      }
      if (step.kind === 'follow') {
        request('follow');
        return;
      }
      if (step.kind === 'anchor') {
        const { kind: _kind, ...anchor } = step;
        request('anchor', anchor);
        return;
      }
      const key =
        step.kind === 'nearest' ? step.key : (current.keys[0] ?? current.keys.at(-1) ?? '');
      if (key === '') return;
      request('anchor', { key, offset: view.anchor?.offset ?? 0 });
      setLanding('missing');
    },
    [request],
  );

  return {
    capture: viewNow,
    returnTo,
    restore,
    disclosures,
    onDisclosureChange,
    onPositionChange,
    onReaderMove: cancel,
    restoreFailed: restoring && earlierStatus === 'failed',
    landing,
    dismissLanding: useCallback(() => setLanding(null), []),
    restoredCue,
  };
}
