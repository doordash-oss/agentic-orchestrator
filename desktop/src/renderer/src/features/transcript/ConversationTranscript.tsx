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

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AgenticoActivityMark,
  type AgenticoActivityState,
} from '../../components/AgenticoActivityMark';
import { HandoffMark } from '../../components/HandoffMark';
import { ConversationMarkdown } from './ConversationMarkdown';
import type { MarginMark } from './conversationMargin';
import type { ConversationItem } from './conversation';
import { ActivityGroup, CopyMessageButton, Notice, type Disclosure } from './transcriptRows';
import { FileChangeCard, TaskGroup, taskCounts } from './transcriptWork';

export { ActivityGroup } from './transcriptRows';
export { FileChangeCard, taskCounts } from './transcriptWork';

/** Within this distance of the bottom (inclusive) the reader follows new work. */
export const NEAR_BOTTOM_PX = 40;
/** Scrolling within this distance of the top asks for earlier rows. */
const NEAR_TOP_PX = 160;
/** The most local scroll offsets (wide tables, code, diffs) a position keeps. */
const MAX_LOCAL_SCROLLS = 20;

const VERDICT_MARKS: Readonly<
  Record<Extract<ConversationItem, { kind: 'verdict' }>['outcome'], string>
> = {
  allowed: '✓',
  answered: '✓',
  denied: '✕',
  interrupted: '‖',
};

/**
 * A reading anchor: the row's item key and its offset from the viewport
 * top, and, when the first visible line lies inside the row, the part it
 * lies in (`step:<key>` in a tool run, `task:<id>`, `block:<n>` for the
 * n-th paragraph, list, table or code block of a reply) with that part's
 * offset. A part outlives reflow better than the row's offset.
 */
export interface TranscriptAnchor {
  key: string;
  offset: number;
  part?: string;
  partOffset?: number;
}

/** A scrolled table, code block or diff inside a row, by its order in the row. */
export interface LocalScroll {
  key: string;
  index: number;
  left: number;
  top: number;
}

/**
 * Where the reader is: following the newest row (within 40 px of the
 * bottom), or reading at `anchor`; plus any locally scrolled regions.
 */
export interface TranscriptReadingPosition {
  follow: boolean;
  anchor: TranscriptAnchor | null;
  local: LocalScroll[];
}

/**
 * A position the owner asks the transcript to take, once per token:
 * `hold` keeps it off the bottom until a position is chosen, `top` holds it
 * at the top (beside the earlier-page row) on every commit, `follow` pins it
 * to the newest row, and `anchor` puts the row (or its part) back where it
 * was and restores local scroll offsets. Pinning to the bottom (a send or
 * Jump to latest) releases the request.
 */
export type TranscriptRestore =
  | { token: number; mode: 'hold' | 'top' | 'follow' }
  | ({ token: number; mode: 'anchor'; local?: readonly LocalScroll[] } & TranscriptAnchor);

interface ReadingAnchor {
  row: Element;
  key: string | null;
  offset: number;
  part: Element | null;
  partId?: string;
  partOffset?: number;
  /** The container's scrollTop when captured; a change since means the view was scrolled. */
  scrollTop: number;
}

function rowKey(row: Element): string | null {
  return row.getAttribute('data-item-key');
}

/** A row answers to its own key and to the keys it was known by before (aliases). */
function answersTo(row: Element, key: string): boolean {
  if (rowKey(row) === key) return true;
  return row.getAttribute('data-item-aliases')?.split(' ').includes(key) ?? false;
}

/** The keyed element of a direct child: itself, or a keyed wrapper's first child. */
function keyedOf(row: Element): Element | null {
  if (rowKey(row) !== null) return row;
  const inner = row.firstElementChild;
  return inner !== null && rowKey(inner) !== null ? inner : null;
}

function findRow(start: Element, key: string): Element | null {
  for (let row = start.nextElementSibling; row !== null; row = row.nextElementSibling) {
    const keyed = keyedOf(row);
    if (keyed !== null && answersTo(keyed, key)) return keyed;
  }
  return null;
}

/** Any keyed row in the container, by key or alias. */
function findKeyed(container: Element, key: string): Element | null {
  for (const row of container.querySelectorAll('[data-item-key]')) {
    if (answersTo(row, key)) return row;
  }
  return null;
}

function rowOffset(container: Element, row: Element): number {
  return row.getBoundingClientRect().top - container.getBoundingClientRect().top;
}

function distanceToBottom(container: HTMLElement): number {
  return container.scrollHeight - container.scrollTop - container.clientHeight;
}

/** A row's anchorable parts in reading order, each with its identity. */
function rowParts(row: Element): Array<{ element: Element; id: string }> {
  const parts: Array<{ element: Element; id: string }> = [];
  for (const element of row.querySelectorAll('[data-anchor-part]')) {
    parts.push({ element, id: element.getAttribute('data-anchor-part')! });
  }
  const markdown = row.querySelector('.conversation__markdown');
  if (markdown !== null) {
    [...markdown.children].forEach((element, index) => {
      parts.push({ element, id: `block:${String(index)}` });
    });
  }
  return parts;
}

function findPart(row: Element, id: string): Element | null {
  return rowParts(row).find((part) => part.id === id)?.element ?? null;
}

/** The first rendered part whose bottom is below the viewport top. */
function visiblePart(row: Element, viewportTop: number): { element: Element; id: string } | null {
  for (const part of rowParts(row)) {
    const rect = part.element.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > viewportTop) return part;
  }
  return null;
}

/**
 * The first visible row after the `start` marker and its offset from the
 * viewport top. An unkeyed row (the live activity line, trailing cards)
 * defers to the keyed row before it, so a remembered anchor is a content
 * identity whenever one exists.
 */
function captureReadingAnchor(container: HTMLElement, start: Element): ReadingAnchor | null {
  const viewportTop = container.getBoundingClientRect().top;
  let keyed: Element | null = null;
  for (let row = start.nextElementSibling; row !== null; row = row.nextElementSibling) {
    if (row instanceof HTMLElement && row.hidden) continue;
    if (row.getBoundingClientRect().bottom > viewportTop) {
      const own = keyedOf(row);
      const chosen = own ?? keyed ?? row;
      const part = chosen === own ? visiblePart(chosen, viewportTop) : null;
      return {
        row: chosen,
        key: rowKey(chosen),
        offset: chosen.getBoundingClientRect().top - viewportTop,
        part: part?.element ?? null,
        ...(part === null
          ? {}
          : {
              partId: part.id,
              partOffset: part.element.getBoundingClientRect().top - viewportTop,
            }),
        scrollTop: container.scrollTop,
      };
    }
    keyed = keyedOf(row) ?? keyed;
  }
  return null;
}

/** Puts `row` (or its `part`, when still rendered) back at the remembered offset. */
function alignRow(
  container: HTMLElement,
  row: Element,
  offset: number,
  part: Element | null,
  partOffset: number | undefined,
): void {
  if (part !== null && part.isConnected && partOffset !== undefined) {
    const rect = part.getBoundingClientRect();
    if (rect.height > 0) {
      container.scrollTop += rect.top - container.getBoundingClientRect().top - partOffset;
      return;
    }
  }
  container.scrollTop += rowOffset(container, row) - offset;
}

function captureLocal(container: Element): LocalScroll[] {
  const local: LocalScroll[] = [];
  for (const region of container.querySelectorAll<HTMLElement>('[data-local-scroll]')) {
    if (region.scrollLeft === 0 && region.scrollTop === 0) continue;
    const row = region.closest('[data-item-key]');
    const key = row === null ? null : rowKey(row);
    if (row === null || key === null) continue;
    const index = [...row.querySelectorAll('[data-local-scroll]')].indexOf(region);
    local.push({ key, index, left: region.scrollLeft, top: region.scrollTop });
    if (local.length >= MAX_LOCAL_SCROLLS) break;
  }
  return local;
}

function applyLocal(container: Element, local: readonly LocalScroll[]): void {
  for (const entry of local) {
    const row = findKeyed(container, entry.key);
    const region = row?.querySelectorAll<HTMLElement>('[data-local-scroll]')[entry.index];
    if (region === undefined) continue;
    region.scrollLeft = entry.left;
    region.scrollTop = entry.top;
  }
}

/**
 * What the newest rows hold: arrivals below the reader change it; earlier
 * pages, replays of the same records, elapsed ticks and a provisional reply
 * settling into its commit do not.
 */
function tailSignature(items: readonly ConversationItem[], trailing: boolean): string {
  const tail = items.slice(-3).map((item) => {
    switch (item.kind) {
      case 'message':
        return `${item.streamKey ?? item.key}:${String(item.text.length)}`;
      case 'activity':
        return `${item.key}:${String(item.steps.length)}`;
      case 'tasks':
        return `${item.key}:${item.tasks.map((task) => `${task.id}=${task.state}`).join(',')}`;
      case 'file-change':
        return `${item.key}:${String(item.change.detail?.length ?? 0)}`;
      default:
        return item.key;
    }
  });
  return `${tail.join('|')}|${trailing ? 'trailing' : ''}`;
}

/** Keys that scroll the focused transcript itself. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/** One row's stroke in the live margin, or nothing when the row has none. */
function MarginSlot({ mark, echoStartedAt }: { mark?: MarginMark; echoStartedAt?: number }) {
  if (mark === undefined) return null;
  return (
    <HandoffMark
      className="conversation__margin"
      kind={mark.meet ? 'meet' : mark.voice}
      interrupted={mark.state === 'interrupted'}
      {...(echoStartedAt === undefined ? {} : { echoStartedAt })}
    />
  );
}

interface ConversationTranscriptProps {
  items: ConversationItem[];
  /** True while the active agent is still working (drives the live spinner). */
  waiting: boolean;
  idleLabel: string;
  ariaLabel: string;
  assistantName?: string;
  className?: string;
  emptyState?: ReactNode;
  /** Status/loading/error rows rendered above the conversation. */
  status?: ReactNode;
  /** Interactive rows rendered after the newest turn (e.g. a pending question). */
  trailing?: ReactNode;
  /** Bump to follow the newest row once (an explicit send, Jump to latest). */
  pinToBottomToken?: number;
  /** Rows rendered directly above the first conversation row (e.g. a load-earlier status). */
  top?: ReactNode;
  /**
   * Called when the viewport scrolls within a threshold of the top, or when
   * the rows do not fill the viewport; the caller decides whether more exists.
   */
  onNearTop?(): void;
  /**
   * Holds the first visible row in place when rows are prepended above it,
   * or when rows above it change while the reader is not following. Also
   * enables `restore`, `onPositionChange` and `onReaderMove`.
   */
  anchorPrepend?: boolean;
  /** A remembered reading position to put back (see TranscriptRestore). */
  restore?: TranscriptRestore | null;
  /** The reader's position after a scroll, a restore, a resize, a disclosure or a pin. */
  onPositionChange?(position: TranscriptReadingPosition): void;
  /** The reader moved the view themselves: wheel, touch, scroll keys or the scrollbar. */
  onReaderMove?(): void;
  /** New work arrived below a reader who is not following. */
  onNewActivityBelow?(): void;
  /**
   * The reader's explicit disclosure choices by item key. Given together with
   * `onDisclosureChange`, every row's disclosure is controlled by the owner.
   */
  disclosures?: ReadonlyMap<string, boolean>;
  onDisclosureChange?(key: string, open: boolean): void;
  activityStartedAt?: string;
  lastActivityAt?: string;
  /** The live clock is the turn's time since its send, hidden while unknown. */
  turnClock?: boolean;
  /** A stable per-turn mark; only an explicit successful outcome becomes a check. */
  liveActivity?: { key: string; state: AgenticoActivityState };
  /**
   * The live margin's marks by item key. When given, the rows read as one
   * column beside a 20 px gutter instead of chat bubbles.
   */
  margin?: ReadonlyMap<string, MarginMark>;
  /** The row whose mark draws the first-send summit, and when that began. */
  marginEcho?: { key: string; startedAt: number } | null;
  /**
   * Work is streaming: the live region holds its announcements until the
   * reply settles, so it is read once rather than chunk by chunk.
   */
  busy?: boolean;
  /** A keyboard route from history to the controls after it. */
  skipLink?: { label: string; onActivate(): void };
}

/** Shared conversational renderer for the supervisor and the current-run live preview. */
export function ConversationTranscript({
  items,
  waiting,
  idleLabel,
  ariaLabel,
  assistantName = 'Agentico',
  className,
  emptyState,
  status,
  trailing,
  pinToBottomToken,
  top,
  onNearTop,
  anchorPrepend = false,
  activityStartedAt,
  lastActivityAt,
  turnClock = false,
  liveActivity,
  margin,
  marginEcho = null,
  busy = false,
  restore = null,
  onPositionChange,
  onReaderMove,
  onNewActivityBelow,
  disclosures,
  onDisclosureChange,
  skipLink,
}: ConversationTranscriptProps) {
  const scrollRef = useRef<HTMLElement>(null);
  const rowsStartRef = useRef<HTMLSpanElement>(null);
  const stickToBottom = useRef(!anchorPrepend || restore === null || restore.mode === 'follow');
  const lastItem = items.at(-1);
  const runningTasks = items.flatMap((item) =>
    item.kind === 'tasks' ? item.tasks.filter((task) => task.state === 'running') : [],
  );
  const hasTrailing = trailing !== undefined && trailing !== null;
  const anchor = useRef<ReadingAnchor | null>(null);
  const previousFirstKey = useRef(items[0]?.key);
  const previousTail = useRef<string | null>(null);
  const appliedRestore = useRef<number | null>(null);
  // A pin to the bottom (a send) outranks the restore request it interrupts.
  const releasedRestore = useRef<number | null>(null);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;
  const positionListener = useRef(onPositionChange);
  positionListener.current = onPositionChange;
  const newActivityListener = useRef(onNewActivityBelow);
  newActivityListener.current = onNewActivityBelow;
  const pinnedToken = useRef(pinToBottomToken);
  // Uncontrolled disclosures still pass through here, so every expansion
  // can be held in place.
  const [localDisclosures, setLocalDisclosures] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  // The row whose disclosure the reader just toggled, and its offset then.
  const held = useRef<{ key: string; offset: number } | null>(null);
  // The control the reader last focused in a row, to put focus back if a
  // re-render replaces it (a group settling, a live line moving inline).
  const focused = useRef<{ key: string; role: string; element: Element } | null>(null);

  const captureAnchor = useCallback(() => {
    anchor.current = null;
    const container = scrollRef.current;
    const start = rowsStartRef.current;
    if (!anchorPrepend || container === null || start === null) return;
    anchor.current = captureReadingAnchor(container, start);
  }, [anchorPrepend]);

  const reportPosition = useCallback(() => {
    const current = anchor.current;
    const container = scrollRef.current;
    positionListener.current?.({
      follow: stickToBottom.current,
      anchor:
        current === null || current.key === null
          ? null
          : {
              key: current.key,
              offset: current.offset,
              ...(current.partId === undefined
                ? {}
                : { part: current.partId, partOffset: current.partOffset }),
            },
      local: container === null ? [] : captureLocal(container),
    });
  }, []);

  /** Moves the held anchor row (or part) back to its captured offset. */
  const realign = useCallback((container: HTMLElement, start: Element) => {
    const current = anchor.current;
    if (current === null) return;
    const row =
      (current.key === null ? null : findRow(start, current.key)) ??
      (current.row.isConnected ? current.row : null);
    if (row === null) return;
    const part =
      current.partId === undefined
        ? null
        : current.part?.isConnected === true
          ? current.part
          : findPart(row, current.partId);
    alignRow(container, row, current.offset, part, current.partOffset);
  }, []);

  const restoreFocus = useCallback((container: HTMLElement) => {
    const memo = focused.current;
    if (memo === null || memo.element.isConnected) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const row = findKeyed(container, memo.key);
    const control = row?.querySelector<HTMLElement>(`[data-focus-role="${memo.role}"]`);
    if (control === null || control === undefined) return;
    control.focus({ preventScroll: true });
    memo.element = control;
  }, []);

  // After every commit: hold a just-toggled disclosure where it was (and
  // pause following when that leaves the bottom out of reach), apply a
  // pending restore request, otherwise keep the reader's first visible row
  // where it was when rows were prepended above it, or when rows above it
  // changed without the view being scrolled. Then note new work below a
  // reader who is not following.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    const start = rowsStartRef.current;
    const firstKey = items[0]?.key;
    const prepended = firstKey !== previousFirstKey.current;
    previousFirstKey.current = firstKey;
    const tail = tailSignature(items, hasTrailing);
    const arrived = previousTail.current !== null && tail !== previousTail.current;
    previousTail.current = items.length === 0 && !hasTrailing ? null : tail;
    if (container === null) return;
    restoreFocus(container);
    const request = restore !== null && restore.token !== releasedRestore.current ? restore : null;
    const pendingRequest =
      request !== null && (request.mode === 'top' || appliedRestore.current !== request.token);

    const toggled = held.current;
    if (toggled !== null) {
      held.current = null;
      const row = findKeyed(container, toggled.key);
      if (row !== null) container.scrollTop += rowOffset(container, row) - toggled.offset;
      if (distanceToBottom(container) > NEAR_BOTTOM_PX) stickToBottom.current = false;
      captureAnchor();
      if (anchorPrepend) reportPosition();
    } else if (anchorPrepend && start !== null) {
      if (request?.mode === 'top') {
        stickToBottom.current = false;
        container.scrollTop = 0;
        captureAnchor();
        return;
      }
      if (request !== null && appliedRestore.current !== request.token) {
        appliedRestore.current = request.token;
        stickToBottom.current = request.mode === 'follow';
        if (request.mode === 'follow') container.scrollTop = container.scrollHeight;
        if (request.mode === 'anchor') {
          const row = findRow(start, request.key);
          if (row !== null) {
            const part = request.part === undefined ? null : findPart(row, request.part);
            alignRow(container, row, request.offset, part, request.partOffset);
          }
          applyLocal(container, request.local ?? []);
        }
        captureAnchor();
        if (request.mode !== 'hold') reportPosition();
        return;
      }
      const current = anchor.current;
      if (!stickToBottom.current && current !== null) {
        if (prepended || container.scrollTop === current.scrollTop) realign(container, start);
      }
      captureAnchor();
    }
    if (arrived && !stickToBottom.current && !pendingRequest) newActivityListener.current?.();
  });

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null || !stickToBottom.current) return;
    // A long decision can exceed the viewport. Start at its question, keeping
    // the normal bottom anchor for short turns and streamed replies.
    const question = hasTrailing ? element.querySelector('.question-turn') : null;
    if (question && question.getBoundingClientRect().height > element.clientHeight - 32) {
      element.scrollTop +=
        question.getBoundingClientRect().top - element.getBoundingClientRect().top - 16;
    } else {
      element.scrollTop = element.scrollHeight;
    }
  }, [items, waiting, hasTrailing]);

  useEffect(() => {
    if (pinToBottomToken === undefined || pinToBottomToken === pinnedToken.current) return;
    pinnedToken.current = pinToBottomToken;
    stickToBottom.current = true;
    releasedRestore.current = restoreRef.current?.token ?? null;
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
    captureAnchor();
    reportPosition();
  }, [captureAnchor, pinToBottomToken, reportPosition]);

  // A resized viewport keeps a follower at the bottom and a reader on their row.
  useEffect(() => {
    if (!anchorPrepend) return;
    const onResize = (): void => {
      const container = scrollRef.current;
      const start = rowsStartRef.current;
      if (container === null || start === null) return;
      if (stickToBottom.current) container.scrollTop = container.scrollHeight;
      else realign(container, start);
      captureAnchor();
      reportPosition();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [anchorPrepend, captureAnchor, realign, reportPosition]);

  const readerMoved = (): void => {
    if (anchorPrepend) onReaderMove?.();
  };

  /** Notes where a row sits before its disclosure changes, to hold it there. */
  const holdRow = (key: string): void => {
    const container = scrollRef.current;
    const row = container === null ? null : findKeyed(container, key);
    held.current =
      container === null || row === null ? null : { key, offset: rowOffset(container, row) };
  };

  const disclosureFor = (key: string, aliases: readonly string[] = []): Disclosure => {
    const choices = onDisclosureChange === undefined ? localDisclosures : disclosures;
    let open = choices?.get(key);
    for (const alias of aliases) {
      if (open !== undefined) break;
      open = choices?.get(alias);
    }
    return {
      open,
      onOpenChange: (next) => {
        holdRow(key);
        if (onDisclosureChange !== undefined) onDisclosureChange(key, next);
        else setLocalDisclosures((current) => new Map(current).set(key, next));
      },
    };
  };

  const activityAliases = (item: Extract<ConversationItem, { kind: 'activity' }>): string[] =>
    item.steps.map((step) => `activity-${step.key}`);

  // Rows too few to scroll can never be scrolled near the top: ask at once.
  useEffect(() => {
    const element = scrollRef.current;
    if (
      onNearTop !== undefined &&
      element !== null &&
      element.scrollHeight <= element.clientHeight
    ) {
      onNearTop();
    }
  });

  const liveOwnsLast =
    liveActivity !== undefined && liveActivity.state !== 'resting' && lastItem?.kind === 'activity';

  return (
    <section
      ref={scrollRef}
      className={[
        'conversation__scroll',
        margin === undefined ? undefined : 'conversation--margin',
        className,
      ]
        .filter((name) => name !== undefined)
        .join(' ')}
      aria-label={ariaLabel}
      aria-live="polite"
      aria-busy={busy ? true : undefined}
      tabIndex={0}
      onScroll={(event) => {
        const element = event.currentTarget;
        stickToBottom.current = distanceToBottom(element) <= NEAR_BOTTOM_PX;
        captureAnchor();
        if (anchorPrepend) reportPosition();
        if (onNearTop !== undefined && element.scrollTop <= NEAR_TOP_PX) onNearTop();
      }}
      onScrollCapture={(event) => {
        // A wide table, code block or diff scrolled in place.
        if (event.target !== event.currentTarget && anchorPrepend) reportPosition();
      }}
      onFocus={(event) => {
        const role = event.target.getAttribute('data-focus-role');
        const row = event.target.closest('[data-item-key]');
        const key = row === null ? null : rowKey(row);
        focused.current =
          role === null || key === null ? null : { key, role, element: event.target };
      }}
      onWheel={readerMoved}
      onTouchMove={readerMoved}
      onPointerDown={(event) => {
        // The scrollbar belongs to the container itself; a row's controls do not count.
        if (event.target === event.currentTarget) readerMoved();
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && SCROLL_KEYS.has(event.key)) readerMoved();
      }}
    >
      {skipLink === undefined ? null : (
        <button type="button" className="conversation__skip" onClick={skipLink.onActivate}>
          {skipLink.label}
        </button>
      )}
      {status}
      {items.length === 0 && !waiting ? (emptyState ?? null) : null}
      {top}
      {anchorPrepend ? <span ref={rowsStartRef} hidden /> : null}
      {items.map((item, index) =>
        item.kind === 'message' ? (
          <article
            // A streamed reply and its commit share one element.
            key={item.streamKey ?? item.key}
            className="conversation__message"
            data-role={item.role}
            data-item-key={item.key}
            aria-label={item.role === 'user' ? 'You' : assistantName}
          >
            <MarginSlot
              mark={margin?.get(item.key)}
              echoStartedAt={marginEcho?.key === item.key ? marginEcho.startedAt : undefined}
            />
            {item.role === 'assistant' ? (
              <>
                <div className="conversation__markdown">
                  <ConversationMarkdown text={item.text} />
                </div>
                <CopyMessageButton text={item.text} />
              </>
            ) : item.text !== '' ? (
              <p>{item.text}</p>
            ) : null}
            {item.attachments !== undefined && item.attachments.length > 0 ? (
              <ol className="composer__chips conversation__attachments" aria-label="Attachments">
                {item.attachments.map((attachment, index) => (
                  <li
                    key={`${String(index)}:${attachment.name}`}
                    className="composer__chip"
                    data-kind={attachment.kind === 'image' ? 'image' : 'attachment'}
                  >
                    <span>
                      {attachment.kind === 'image' ? '🖼' : '📎'} {attachment.name}
                    </span>
                  </li>
                ))}
              </ol>
            ) : null}
            {item.footer !== undefined ? (
              <span className="conversation__message-footer">{item.footer}</span>
            ) : null}
          </article>
        ) : item.kind === 'auto-pick' ? (
          <article
            key={item.key}
            className="conversation__auto-pick"
            aria-label="Auto-picked response"
            data-item-key={item.key}
          >
            <p>{item.text}</p>
          </article>
        ) : item.kind === 'status' ? (
          <article
            key={item.key}
            className="conversation__status"
            role="status"
            data-item-key={item.key}
          >
            <span aria-hidden="true">✓</span>
            <p>{item.text}</p>
          </article>
        ) : item.kind === 'file-change' ? (
          <FileChangeCard
            key={item.key}
            change={item.change}
            itemKey={item.key}
            disclosure={disclosureFor(item.key)}
          />
        ) : item.kind === 'tasks' ? (
          <TaskGroup
            key={item.key}
            tasks={item.tasks}
            itemKey={item.key}
            disclosure={disclosureFor(item.key)}
          />
        ) : item.kind === 'verdict' ? (
          <p
            key={item.key}
            className="conversation__verdict"
            data-outcome={item.outcome}
            data-item-key={item.key}
          >
            <span className="conversation__verdict-mark" aria-hidden="true">
              {VERDICT_MARKS[item.outcome]}
            </span>
            <span className="conversation__verdict-text">{item.text}</span>
          </p>
        ) : item.kind === 'notice' ? (
          <Notice key={item.key} item={item} disclosure={disclosureFor(item.key)} />
        ) : (liveOwnsLast && index === items.length - 1) ||
          (item.steps.length === 0 &&
            !(liveActivity === undefined && waiting && index === items.length - 1)) ? null : (
          <ActivityGroup
            key={item.key}
            itemKey={item.key}
            disclosure={disclosureFor(item.key, activityAliases(item))}
            steps={item.steps}
            idleLabel={idleLabel}
            active={liveActivity === undefined && waiting && index === items.length - 1}
            startedAt={activityStartedAt}
            lastActivityAt={lastActivityAt}
            turnClock={turnClock}
          />
        ),
      )}
      {liveActivity !== undefined ? (
        <div key={liveActivity.key} hidden={liveActivity.state === 'resting'}>
          <ActivityGroup
            {...(lastItem?.kind === 'activity'
              ? {
                  itemKey: lastItem.key,
                  disclosure: disclosureFor(lastItem.key, activityAliases(lastItem)),
                }
              : {})}
            steps={lastItem?.kind === 'activity' ? lastItem.steps : []}
            idleLabel={liveActivity.state === 'working' ? idleLabel : ''}
            active={liveActivity.state === 'working'}
            startedAt={activityStartedAt}
            lastActivityAt={lastActivityAt}
            turnClock={turnClock}
            mark={
              <AgenticoActivityMark
                state={liveActivity.state}
                size={margin === undefined ? 26 : 20}
              />
            }
          />
        </div>
      ) : waiting && lastItem?.kind !== 'activity' ? (
        <ActivityGroup
          steps={[]}
          startedAt={activityStartedAt}
          lastActivityAt={lastActivityAt}
          turnClock={turnClock}
          idleLabel={runningTasks.length > 0 ? `Waiting on ${taskCounts(runningTasks)}` : idleLabel}
          active
        />
      ) : null}
      {trailing}
    </section>
  );
}
