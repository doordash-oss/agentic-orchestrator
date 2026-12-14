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
 * The queue strip: messages submitted during a turn, waiting above the
 * composer in delivery order. Each item can go back to the composer (Edit),
 * jump the line (Send now) or be dropped (Remove); a delivery that failed
 * shows its error inline until one of those resolves it. A delivery whose
 * outcome is unknown leads the strip, intact, until Retry or Remove, and
 * every later message waits behind it.
 *
 * Beside it, the orphaned strip keeps the queue of a conversation another
 * client replaced: those messages are never sent, only copied or removed.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ErrorSurface } from '../../components/ErrorSurface';
import {
  draftItemCount,
  isProviderHeld,
  type SupervisorOrphanedMessage,
  type SupervisorQueuedMessage,
} from './supervisorDrafts';
import { harnessLabel } from './supervisorModel';

/** What an unconfirmed delivery says: what happened, and the cost of each choice. */
export const UNCONFIRMED_DELIVERY_COPY =
  "Delivery of this message wasn't confirmed. Sending it again may duplicate it.";

/** What the orphaned strip says about its messages. */
export const ORPHANED_QUEUE_COPY =
  "This conversation was replaced from another window or device. These messages weren't sent and won't be.";

/** The strip's own words: holds, the stop-first warning and the compact toggle. */
export const QUEUE_COPY = {
  sendNowStopsFirst: 'Send now stops the current turn first.',
  stopping: 'Stopping the turn…',
  awaitingIdle: 'Sends when the turn has stopped.',
  stopFailed:
    "Couldn't stop the turn to send this first. Send now to try again, or Edit or Remove.",
  taskReview:
    "The task this asks to stop changed or can't be found. Check background work, then Send now, Edit or Remove.",
  providerHeld: (from: string, to: string) =>
    `Queued for ${from}. The conversation now uses ${to}; release it with Send now or Resume queue.`,
  resumeQueue: (to: string) => `Resume queue with ${to}`,
  sendNowTo: (to: string) => `Send now to ${to}`,
  showAll: (count: number) => `Show all ${String(count)}`,
  showLess: 'Show less',
  total: (count: number) => (count === 1 ? '1 queued' : `${String(count)} queued`),
} as const;

/** Rows beyond which the strip starts collapsed to the next item and the total. */
const COLLAPSE_ABOVE = 3;
/** Window heights at or below which any queue longer than one row collapses. */
const SHORT_HEIGHT_QUERY = '(max-height: 560px)';

/** The first line of a queued message, for its one-line row. */
function firstLine(text: string): string {
  return text.trim().split('\n', 1)[0] ?? '';
}

/** A row's text and attachment count, shared by every strip. */
function MessageSummary({ message }: { message: SupervisorQueuedMessage }) {
  const count = draftItemCount(message.items);
  const line = firstLine(message.text);
  const full = message.text.trim();
  return (
    <>
      <span className="supervisor-queue__text" title={full === '' ? undefined : full}>
        {line === '' ? <em>Attachments only</em> : line}
        {/* The whole message for assistive technology when the row shows a part. */}
        {full !== line ? <span className="sr-only">{full.slice(line.length)}</span> : null}
      </span>
      {count > 0 ? (
        <span className="supervisor-queue__count">
          {count === 1 ? '1 attachment' : `${String(count)} attachments`}
        </span>
      ) : null}
    </>
  );
}

/** True when the window is short enough that the strip starts collapsed. */
function useShortWindow(): boolean {
  const query =
    typeof window.matchMedia === 'function' ? window.matchMedia(SHORT_HEIGHT_QUERY) : null;
  const [short, setShort] = useState(query?.matches ?? false);
  useEffect(() => {
    if (query === null) return;
    const update = (): void => setShort(query.matches);
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, [query]);
  return short;
}

export function SupervisorQueueStrip({
  queue,
  unconfirmed,
  harness = '',
  turnActive = false,
  sendNowBlocked = null,
  stopFirst = null,
  note = null,
  onEdit,
  onSendNow,
  onRemove,
  onRetryUnconfirmed,
  onRemoveUnconfirmed,
  onResumeQueue,
  onEmptied,
}: {
  queue: readonly SupervisorQueuedMessage[];
  /** The delivery whose outcome is unknown, shown first; null when none. */
  unconfirmed: SupervisorQueuedMessage | null;
  /** The conversation's committed harness: rows queued for another are held. */
  harness?: string;
  /** A turn is running: Send now stops it first, and says so before activation. */
  turnActive?: boolean;
  /** Why Send now is unavailable on every row right now; null when it is not. */
  sendNowBlocked?: string | null;
  /** The Send now row whose stop-first interrupt is underway. */
  stopFirst?: { id: string; phase: 'stopping' | 'awaiting-idle' } | null;
  /** Why the queue is not moving on its own, or why the last Send now could not go. */
  note?: string | null;
  onEdit(id: string): void;
  onSendNow(id: string): void;
  onRemove(id: string): void;
  onRetryUnconfirmed(): void;
  onRemoveUnconfirmed(): void;
  /** Releases every row held for another harness to the current one, in order. */
  onResumeQueue?(): void;
  /** The last row left: the host decides where focus goes. */
  onEmptied?(): void;
}) {
  const noteId = useId();
  const listRef = useRef<HTMLOListElement | null>(null);
  const short = useShortWindow();
  const [expanded, setExpanded] = useState<boolean | null>(null);
  // After a removal, focus lands on the row that took its place (or the one
  // before it) once the list re-renders.
  const [focusAfterRemoval, setFocusAfterRemoval] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (focusAfterRemoval === null) return;
    setFocusAfterRemoval(null);
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-queue-id="${CSS.escape(focusAfterRemoval)}"] button`,
    );
    row?.focus();
  }, [focusAfterRemoval, queue]);

  const total = queue.length + (unconfirmed === null ? 0 : 1);
  if (total === 0) return null;
  const offset = unconfirmed === null ? 0 : 1;
  const collapsible = total > 1 && (short || total > COLLAPSE_ABOVE);
  const open = !collapsible || (expanded ?? false);
  const shown = open ? queue : unconfirmed === null ? queue.slice(0, 1) : [];
  const providerHeld = harness === '' ? [] : queue.filter((item) => isProviderHeld(item, harness));
  const target = harnessLabel(harness);

  const remove = (id: string): void => {
    const index = queue.findIndex((item) => item.id === id);
    const survivor = queue[index + 1] ?? queue[index - 1];
    onRemove(id);
    if (survivor !== undefined) setFocusAfterRemoval(survivor.id);
    else if (unconfirmed === null) onEmptied?.();
  };

  return (
    <section
      className="supervisor-queue"
      aria-label="Queued messages"
      data-collapsed={open ? undefined : 'true'}
    >
      {collapsible || turnActive || providerHeld.length > 0 ? (
        <div className="supervisor-queue__header">
          <span className="supervisor-queue__total">{QUEUE_COPY.total(total)}</span>
          {turnActive ? (
            <span id={noteId} className="supervisor-queue__hint">
              {QUEUE_COPY.sendNowStopsFirst}
            </span>
          ) : null}
          {providerHeld.length > 0 && onResumeQueue !== undefined ? (
            <button
              type="button"
              className="supervisor-queue__resume"
              disabled={sendNowBlocked !== null}
              onClick={onResumeQueue}
            >
              {QUEUE_COPY.resumeQueue(target)}
            </button>
          ) : null}
          {collapsible ? (
            <button
              type="button"
              className="supervisor-queue__toggle"
              aria-expanded={open}
              onClick={() => setExpanded(!open)}
            >
              {open ? QUEUE_COPY.showLess : QUEUE_COPY.showAll(total)}
            </button>
          ) : null}
        </div>
      ) : null}
      {/* One status line: the blocker that applies to every row wins. */}
      {(sendNowBlocked ?? note) !== null ? (
        <p className="supervisor-queue__note" role="status">
          {sendNowBlocked ?? note}
        </p>
      ) : null}
      <ol ref={listRef} className="supervisor-queue__list">
        {unconfirmed !== null ? (
          <li
            key={unconfirmed.id}
            className="supervisor-queue__item"
            data-failed="true"
            data-queue-id={unconfirmed.id}
          >
            <span className="supervisor-queue__order" aria-hidden="true">
              1
            </span>
            <MessageSummary message={unconfirmed} />
            <span className="supervisor-queue__actions">
              <button type="button" onClick={onRetryUnconfirmed}>
                Retry
              </button>
              <button type="button" onClick={onRemoveUnconfirmed}>
                Remove
              </button>
            </span>
            <p className="supervisor-queue__error supervisor-composer__blocked" role="status">
              {UNCONFIRMED_DELIVERY_COPY}
            </p>
          </li>
        ) : null}
        {shown.map((item) => {
          const index = queue.indexOf(item);
          const heldFor = isProviderHeld(item, harness) ? item.destination! : null;
          const stopping = stopFirst?.id === item.id ? stopFirst.phase : null;
          const reason =
            stopping === 'stopping'
              ? QUEUE_COPY.stopping
              : stopping === 'awaiting-idle'
                ? QUEUE_COPY.awaitingIdle
                : item.hold?.reason === 'stop-failed'
                  ? QUEUE_COPY.stopFailed
                  : item.hold?.reason === 'task-review'
                    ? QUEUE_COPY.taskReview
                    : heldFor !== null
                      ? QUEUE_COPY.providerHeld(harnessLabel(heldFor), target)
                      : null;
          return (
            <li
              key={item.id}
              className="supervisor-queue__item"
              data-queue-id={item.id}
              data-next={item.next === true ? 'true' : undefined}
              data-failed={item.failure === undefined ? undefined : 'true'}
              data-held={reason === null || stopping !== null ? undefined : 'true'}
            >
              <span className="supervisor-queue__order" aria-hidden="true">
                {item.next === true ? 'Next' : String(index + 1 + offset)}
              </span>
              <MessageSummary message={item} />
              <span className="supervisor-queue__actions">
                <button type="button" onClick={() => onEdit(item.id)}>
                  Edit
                </button>
                <button
                  type="button"
                  disabled={sendNowBlocked !== null || stopping !== null}
                  aria-describedby={turnActive ? noteId : undefined}
                  onClick={() => onSendNow(item.id)}
                >
                  {heldFor !== null ? QUEUE_COPY.sendNowTo(target) : 'Send now'}
                </button>
                <button type="button" onClick={() => remove(item.id)}>
                  Remove
                </button>
              </span>
              {reason !== null ? (
                <p className="supervisor-queue__error supervisor-composer__blocked">
                  {item.hold?.detail !== undefined ? `${reason} ${item.hold.detail}` : reason}
                </p>
              ) : null}
              {item.failure !== undefined ? (
                <div className="supervisor-queue__error">
                  <ErrorSurface error={item.failure} variant="compact" />
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function SupervisorOrphanedStrip({
  messages,
  onCopy,
  onRemove,
}: {
  messages: readonly SupervisorOrphanedMessage[];
  onCopy(text: string): void;
  onRemove(id: string): void;
}) {
  if (messages.length === 0) return null;
  return (
    <section className="supervisor-queue" aria-label="Messages from a replaced conversation">
      <p className="supervisor-queue__note">{ORPHANED_QUEUE_COPY}</p>
      <ul className="supervisor-queue__list">
        {messages.map((item) => (
          <li key={item.id} className="supervisor-queue__item">
            <span className="supervisor-queue__order" aria-hidden="true" />
            <MessageSummary message={item} />
            <span className="supervisor-queue__actions">
              <button type="button" onClick={() => onCopy(item.text)}>
                Copy
              </button>
              <button type="button" onClick={() => onRemove(item.id)}>
                Remove
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
