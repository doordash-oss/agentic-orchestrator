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
 * Per-server Supervisor composer drafts, modelled on the creation-drafts
 * store. One entry per server connection key holds the conversation it
 * belongs to, the draft text, the hidden error reference attached by an
 * "Explain in chat", the attachment items (local paths and staged uploads)
 * and the local message queue. The page reads and writes the entry instead
 * of component state, so a draft survives opening a feature and coming
 * back, and switching servers and back. In memory only: a window reload
 * hands the entries to the main process and back (`exportHandoff` /
 * `importHandoff`), a relaunch starts fresh, and nothing is copied between
 * servers.
 *
 * Carry-over: when the server's current conversation differs from the
 * entry's (a reset elsewhere), the text, attachments and error reference
 * move to the new conversation and the old queue is kept apart, for Copy or
 * Remove only. A confirmed local reset discards that conversation's queue.
 *
 * Delivery: one message at a time leaves the composer or the queue as the
 * entry's `inFlight`, until its reply or a committed record carrying its
 * idempotency key settles it. See `SupervisorInFlight`.
 */
import { createContext, useContext, useRef, useSyncExternalStore } from 'react';
import {
  CREATION_ATTACHMENT_LIMIT,
  CREATION_IMAGE_LIMIT,
  SESSION_DRAFT_QUEUE_LIMIT,
  SUPERVISOR_MESSAGE_MAX_CHARS,
  SessionSupervisorDraftSchema,
  type CanonicalError,
  type ErrorReference,
  type SessionSupervisorDraft,
} from '../../../../shared/ipc';
import {
  interruptUploads,
  UPLOAD_INTERRUPTED_BY_RELOAD,
  type ComposerUploadItem,
} from '../stagedItems';
import { defined } from '../../../../shared/defined';

/** The composer's attachment items: local paths and staged uploads. */
export interface SupervisorDraftItems {
  images: readonly string[];
  attachments: readonly string[];
  imageUploads: readonly ComposerUploadItem[];
  attachmentUploads: readonly ComposerUploadItem[];
}

/** One locally queued message; it keeps its own text and attachments until sent. */
export interface SupervisorQueuedMessage {
  id: string;
  text: string;
  items: SupervisorDraftItems;
  errorReference: ErrorReference | null;
  /** Set by "Send now": delivered at the next idle whatever the turn's outcome. */
  next?: boolean;
  /**
   * The idempotency key an earlier attempt already sent. A retry reuses it,
   * so the server deduplicates a delivery that did land, and a committed
   * record carrying it confirms this message and no other.
   */
  clientMessageId?: string;
  /** A refused delivery held on the item until Edit, Send now or Remove. */
  failure?: CanonicalError;
  /**
   * The harness the message was queued for. Once another harness is
   * committed the message is held for an explicit release; empty or absent
   * when no harness was chosen at admission.
   */
  destination?: string;
  /** Why the message waits for an explicit Send now, Edit or Remove. */
  hold?: SupervisorQueueHold;
  /** The background task an "Ask to stop" request was written for. */
  task?: SupervisorQueuedTask;
}

/** An explicit hold on one queued message. */
export interface SupervisorQueueHold {
  /** `stop-failed`: a stop-first Send now could not stop the turn. `task-review`: its task changed. */
  reason: 'stop-failed' | 'task-review';
  detail?: string;
}

/** The identity an "Ask to stop" request is bound to; rechecked before every delivery. */
export interface SupervisorQueuedTask {
  conversationId: string;
  generation: number;
  taskId: string;
  providerId: string;
  title: string;
}

/** Why a message cannot join the queue now; null when it fits. */
export type SupervisorQueueRefusal = 'rows' | 'size';

/** Why a queued message cannot move into the composer without losing something. */
export type SupervisorEditRefusal = 'text' | 'images' | 'files' | 'reference';

/** A queued message whose conversation was replaced elsewhere: Copy or Remove only. */
export interface SupervisorOrphanedMessage extends SupervisorQueuedMessage {
  /** The replaced conversation it was queued for. */
  conversationId: string;
}

/**
 * The one message that has left the composer or the queue and whose
 * delivery is unresolved. `sending` while this window awaits the reply;
 * `unconfirmed` once the reply was uncertain or the window that sent it is
 * gone. An unconfirmed delivery holds every later send until a committed
 * record carrying its key confirms it, or the person retries or removes it.
 */
export interface SupervisorInFlight {
  message: SupervisorQueuedMessage & { clientMessageId: string };
  conversationId: string | null;
  origin: 'composer' | 'queue';
  status: 'sending' | 'unconfirmed';
  /** Fences replies: only the attempt that is in flight may settle it. */
  attempt: number;
  /** When this window sent it; starts the turn clock. Absent after a reload. */
  sentAt?: string;
}

/** Why a draft is back with the person instead of in the conversation. */
export interface SupervisorSendFailure {
  error: CanonicalError;
  /**
   * The send may have reached the server (a timeout or a lost connection):
   * a matching record arriving later reconciles it instead of a resend.
   */
  uncertain: boolean;
  /** The conversation the send went to. */
  conversationId: string | null;
  /** The text that went out, to recognise a late commit. */
  sentText: string;
  /** The send's idempotency key; when known, only a record carrying it reconciles. */
  clientMessageId?: string;
}

/** A message the person can bring back into the composer. */
export interface SupervisorDraftContent {
  text: string;
  items: SupervisorDraftItems;
  errorReference: ErrorReference | null;
}

/** The draft beside the composer: intact, never merged, never sent by itself. */
export interface SupervisorAlternateDraft extends SupervisorDraftContent {
  failure: SupervisorSendFailure | null;
}

/** One server's composer draft. */
export interface SupervisorDraftEntry {
  /** The conversation the draft and queue belong to; null until a state loads. */
  conversationId: string | null;
  text: string;
  errorReference: ErrorReference | null;
  items: SupervisorDraftItems;
  queue: readonly SupervisorQueuedMessage[];
  inFlight: SupervisorInFlight | null;
  /** Queues of conversations another client replaced, kept for Copy or Remove. */
  orphaned: readonly SupervisorOrphanedMessage[];
  /** Set while the composer holds a message whose send failed. */
  failure: SupervisorSendFailure | null;
  /** The other unsent draft after a rejection that found new typing. */
  alternate: SupervisorAlternateDraft | null;
  /** The conversation whose first-send handoff already played. */
  handoffConversation: string | null;
}

/**
 * Failures after which the server may still have committed the message: the
 * request timed out, or the connection or server went away mid-send.
 */
const UNCERTAIN_SEND_CODES: ReadonlySet<string> = new Set([
  'E_REQUEST_TIMEOUT',
  'E_IPC_UNREACHABLE',
  'E_SERVER_CRASHED',
  'E_SERVER_EXITED',
  'E_SERVER_SWITCHED',
  'E_GATEWAY',
  'E_REMOTE_UNREACHABLE',
  'E_REMOTE_SERVER_LOST_REPROBING',
  'E_REMOTE_SERVER_LOST',
  'E_MALFORMED_RESPONSE',
  'E_BAD_API_RESPONSE',
]);

/** True when a failed send may still have reached the conversation. */
export function isUncertainSendError(error: CanonicalError): boolean {
  return UNCERTAIN_SEND_CODES.has(error.code);
}

const EMPTY_SUPERVISOR_DRAFT_ITEMS: SupervisorDraftItems = Object.freeze({
  images: Object.freeze([]) as readonly string[],
  attachments: Object.freeze([]) as readonly string[],
  imageUploads: Object.freeze([]) as readonly ComposerUploadItem[],
  attachmentUploads: Object.freeze([]) as readonly ComposerUploadItem[],
});

const EMPTY_SUPERVISOR_DRAFT: SupervisorDraftEntry = Object.freeze({
  conversationId: null,
  text: '',
  errorReference: null,
  items: EMPTY_SUPERVISOR_DRAFT_ITEMS,
  queue: Object.freeze([]) as readonly SupervisorQueuedMessage[],
  inFlight: null,
  orphaned: Object.freeze([]) as readonly SupervisorOrphanedMessage[],
  failure: null,
  alternate: null,
  handoffConversation: null,
});

/** True when the items hold no image or file of either source. */
export function draftItemsEmpty(items: SupervisorDraftItems): boolean {
  return (
    items.images.length === 0 &&
    items.attachments.length === 0 &&
    items.imageUploads.length === 0 &&
    items.attachmentUploads.length === 0
  );
}

/** How many images and files the items hold, of either source. */
export function draftItemCount(items: SupervisorDraftItems): number {
  return (
    items.images.length +
    items.attachments.length +
    items.imageUploads.length +
    items.attachmentUploads.length
  );
}

/** The union of two item sets, keeping order and dropping repeated paths or chips. */
function mergeDraftItems(
  current: SupervisorDraftItems,
  added: SupervisorDraftItems,
): SupervisorDraftItems {
  const paths = (a: readonly string[], b: readonly string[]): readonly string[] => [
    ...a,
    ...b.filter((path) => !a.includes(path)),
  ];
  const uploads = (
    a: readonly ComposerUploadItem[],
    b: readonly ComposerUploadItem[],
  ): readonly ComposerUploadItem[] => [
    ...a,
    ...b.filter((item) => !a.some((known) => known.id === item.id)),
  ];
  return {
    images: paths(current.images, added.images),
    attachments: paths(current.attachments, added.attachments),
    imageUploads: uploads(current.imageUploads, added.imageUploads),
    attachmentUploads: uploads(current.attachmentUploads, added.attachmentUploads),
  };
}

/** Sets an empty composer to the draft; otherwise appends it after a blank line. */
function appendDraftText(current: string, draft: string): string {
  return current.trim() === '' ? draft : `${current.trimEnd()}\n\n${draft}`;
}

/**
 * Gives a message whose send failed back to the person: an empty composer
 * takes it with its error; new typing stays and the message waits beside it.
 */
function withSendFailure(
  entry: SupervisorDraftEntry,
  message: SupervisorDraftContent,
  error: CanonicalError,
  context: { conversationId: string | null; uncertain: boolean; clientMessageId?: string },
): SupervisorDraftEntry {
  const failure: SupervisorSendFailure = {
    error,
    uncertain: context.uncertain,
    conversationId: context.conversationId,
    sentText: message.text,
    ...defined('clientMessageId', context.clientMessageId),
  };
  const content = {
    text: message.text,
    items: message.items,
    errorReference: message.errorReference,
  };
  if (entry.text === '' && draftItemsEmpty(entry.items)) {
    return {
      ...entry,
      text: content.text,
      items: content.items,
      errorReference: entry.errorReference ?? content.errorReference,
      failure,
    };
  }
  return { ...entry, alternate: { ...content, failure } };
}

/**
 * A queued message without its per-attempt marks (Next, a held failure, an
 * explicit hold); its destination and task binding stay.
 */
function plainQueued(message: SupervisorQueuedMessage): SupervisorQueuedMessage {
  return {
    id: message.id,
    text: message.text,
    items: message.items,
    errorReference: message.errorReference,
    ...defined('clientMessageId', message.clientMessageId),
    ...defined('destination', message.destination),
    ...defined('task', message.task),
  };
}

/** A queued message's attachments counted by kind, of either source. */
function itemKinds(items: SupervisorDraftItems): { images: number; files: number } {
  return {
    images: items.images.length + items.imageUploads.length,
    files: items.attachments.length + items.attachmentUploads.length,
  };
}

/** True when two error references point at the same error. */
function sameReference(a: ErrorReference, b: ErrorReference): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Whether moving `item` into a composer holding `entry`'s draft loses
 * nothing: the joined text, the merged images and files fit the message
 * limits, and at most one distinct error reference rides along.
 */
export function editRefusal(
  entry: Pick<SupervisorDraftEntry, 'text' | 'items' | 'errorReference'>,
  item: SupervisorQueuedMessage,
): SupervisorEditRefusal | null {
  const text = item.text === '' ? entry.text : appendDraftText(entry.text, item.text);
  if (text.length > SUPERVISOR_MESSAGE_MAX_CHARS) return 'text';
  const merged = itemKinds(mergeDraftItems(entry.items, item.items));
  if (merged.images > CREATION_IMAGE_LIMIT) return 'images';
  if (merged.files > CREATION_ATTACHMENT_LIMIT) return 'files';
  if (
    entry.errorReference !== null &&
    item.errorReference !== null &&
    !sameReference(entry.errorReference, item.errorReference)
  ) {
    return 'reference';
  }
  return null;
}

/** Tags messages with the replaced conversation they were queued for. */
function orphansOf(
  conversationId: string,
  messages: readonly SupervisorQueuedMessage[],
): SupervisorOrphanedMessage[] {
  return messages.map((message) => ({ ...plainQueued(message), conversationId }));
}

/**
 * In-memory, per-server Supervisor drafts. Every write goes through
 * `update`, which notifies subscribers only when the entry changed.
 */
export class SupervisorDraftsStore {
  private readonly entries = new Map<string, SupervisorDraftEntry>();
  private readonly listeners = new Set<() => void>();
  private attempts = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** The server's entry, or the shared empty entry when none is held. */
  entry(serverKey: string): SupervisorDraftEntry {
    return this.entries.get(serverKey) ?? EMPTY_SUPERVISOR_DRAFT;
  }

  /** Replaces the server's entry with `fn(current)`; the generic write path. */
  update(serverKey: string, fn: (entry: SupervisorDraftEntry) => SupervisorDraftEntry): void {
    const current = this.entry(serverKey);
    const next = fn(current);
    if (next === current) return;
    this.entries.set(serverKey, next);
    this.notify();
  }

  setText(serverKey: string, text: string): void {
    this.update(serverKey, (entry) => (entry.text === text ? entry : { ...entry, text }));
  }

  setErrorReference(serverKey: string, errorReference: ErrorReference | null): void {
    this.update(serverKey, (entry) =>
      entry.errorReference === errorReference ? entry : { ...entry, errorReference },
    );
  }

  /** Applies a functional update to one item list, as the composer hands them out. */
  updateItems<K extends keyof SupervisorDraftItems>(
    serverKey: string,
    key: K,
    fn: (items: SupervisorDraftItems[K]) => SupervisorDraftItems[K],
  ): void {
    this.update(serverKey, (entry) => {
      const next = fn(entry.items[key]);
      return next === entry.items[key]
        ? entry
        : { ...entry, items: { ...entry.items, [key]: next } };
    });
  }

  /**
   * Drafts routed text into the composer (appended after a blank line when
   * it already holds text); a routed reference replaces the attached one.
   */
  appendDraft(serverKey: string, draft?: string, errorReference?: ErrorReference): void {
    this.update(serverKey, (entry) => ({
      ...entry,
      ...defined('text', draft === undefined ? undefined : appendDraftText(entry.text, draft)),
      ...defined('errorReference', errorReference),
    }));
  }

  /** Empties the composer (text, reference, items and its send error); the queue stays. */
  clearComposer(serverKey: string): void {
    this.update(serverKey, (entry) =>
      entry.text === '' &&
      entry.errorReference === null &&
      draftItemsEmpty(entry.items) &&
      entry.failure === null
        ? entry
        : {
            ...entry,
            text: '',
            errorReference: null,
            items: EMPTY_SUPERVISOR_DRAFT_ITEMS,
            failure: null,
          },
    );
  }

  /**
   * Gives a message whose send failed back to the person. An empty composer
   * takes it back with its error; one the person has started typing in keeps
   * that text and caret, and the failed message waits intact beside it as
   * the one alternate (the newest failure is the one worth keeping).
   */
  recordSendFailure(
    serverKey: string,
    message: SupervisorDraftContent,
    error: CanonicalError,
    context: { conversationId: string | null; uncertain: boolean; clientMessageId?: string },
  ): void {
    this.update(serverKey, (entry) => withSendFailure(entry, message, error, context));
  }

  /**
   * Exchanges the composer's draft and the alternate whole: text, items,
   * reference and error context travel with their own draft. An empty
   * composer simply takes the alternate back.
   */
  swapAlternate(serverKey: string): void {
    this.update(serverKey, (entry) => {
      const alternate = entry.alternate;
      if (alternate === null) return entry;
      const composerEmpty = entry.text === '' && draftItemsEmpty(entry.items);
      return {
        ...entry,
        text: alternate.text,
        items: alternate.items,
        errorReference: alternate.errorReference,
        failure: alternate.failure,
        alternate: composerEmpty
          ? null
          : {
              text: entry.text,
              items: entry.items,
              errorReference: entry.errorReference,
              failure: entry.failure,
            },
      };
    });
  }

  /** Drops the alternate draft; the composer is untouched. */
  discardAlternate(serverKey: string): void {
    this.update(serverKey, (entry) =>
      entry.alternate === null ? entry : { ...entry, alternate: null },
    );
  }

  /** Clears both drafts' send errors (a new conversation); the drafts stay. */
  clearSendErrors(serverKey: string): void {
    this.update(serverKey, (entry) =>
      entry.failure === null && (entry.alternate?.failure ?? null) === null
        ? entry
        : {
            ...entry,
            failure: null,
            alternate: entry.alternate === null ? null : { ...entry.alternate, failure: null },
          },
    );
  }

  /**
   * A user record committed in `conversationId` with `text`: a failed send
   * of that text to that conversation reached it after all. Its error
   * clears, and a draft still holding exactly the sent message goes, so it
   * is never sent twice. A failure that knows its send's idempotency key
   * reconciles only with a record carrying that key, never with an
   * unrelated identical message. True when something was reconciled.
   */
  reconcileCommitted(
    serverKey: string,
    conversationId: string,
    text: string,
    clientMessageId?: string,
  ): boolean {
    let reconciled = false;
    const matches = (failure: SupervisorSendFailure | null): boolean =>
      failure !== null &&
      failure.conversationId === conversationId &&
      failure.sentText === text &&
      (failure.clientMessageId === undefined || failure.clientMessageId === clientMessageId);
    this.update(serverKey, (entry) => {
      let next = entry;
      if (matches(entry.failure)) {
        reconciled = true;
        next =
          entry.text === text
            ? {
                ...next,
                text: '',
                items: EMPTY_SUPERVISOR_DRAFT_ITEMS,
                errorReference: null,
                failure: null,
              }
            : { ...next, failure: null };
      }
      const alternate = entry.alternate;
      if (alternate !== null && matches(alternate.failure)) {
        reconciled = true;
        next =
          alternate.text === text
            ? { ...next, alternate: null }
            : { ...next, alternate: { ...alternate, failure: null } };
      }
      return next;
    });
    return reconciled;
  }

  /** True the first time a conversation's first-send handoff is claimed. */
  claimHandoff(serverKey: string, conversationId: string): boolean {
    if (this.entry(serverKey).handoffConversation === conversationId) return false;
    this.update(serverKey, (entry) => ({ ...entry, handoffConversation: conversationId }));
    return true;
  }

  /**
   * Whether `message` can join the queue's tail within the session bounds:
   * the row limit, leaving room for an unresolved delivery to come back to
   * the queue, and the serialized size a reload hands off.
   */
  queueRefusal(serverKey: string, message: SupervisorQueuedMessage): SupervisorQueueRefusal | null {
    const entry = this.entry(serverKey);
    const reserved = entry.inFlight === null ? 0 : 1;
    if (entry.queue.length + reserved >= SESSION_DRAFT_QUEUE_LIMIT) return 'rows';
    const probe = handoffForm(serverKey, {
      ...entry,
      queue: [...entry.queue, message],
      inFlight: null,
    });
    // The unresolved delivery returns to the queue on a refusal: count it.
    const returning = entry.inFlight === null ? [] : [plainQueued(entry.inFlight.message)];
    const parsed = SessionSupervisorDraftSchema.safeParse({
      ...probe,
      queue: [...returning, ...probe.queue],
    });
    return parsed.success ? null : 'size';
  }

  /**
   * Appends a message to the queue's tail when it fits; otherwise nothing
   * changes and the reason comes back, so the unsent draft stays intact.
   */
  enqueue(serverKey: string, message: SupervisorQueuedMessage): SupervisorQueueRefusal | null {
    const refusal = this.queueRefusal(serverKey, message);
    if (refusal !== null) return refusal;
    this.update(serverKey, (entry) => ({ ...entry, queue: [...entry.queue, message] }));
    return null;
  }

  /** Puts a message back at the queue's head (a send the server refused as stale). */
  requeueFront(serverKey: string, message: SupervisorQueuedMessage): void {
    this.update(serverKey, (entry) => ({
      ...entry,
      queue: [message, ...entry.queue.filter((item) => item.id !== message.id)],
    }));
  }

  /** Drops one queued message; unknown ids change nothing. */
  removeQueued(serverKey: string, id: string): void {
    this.update(serverKey, (entry) =>
      entry.queue.some((item) => item.id === id)
        ? { ...entry, queue: entry.queue.filter((item) => item.id !== id) }
        : entry,
    );
  }

  /**
   * Marks one queued message as next: it moves to the head with its held
   * failure and hold cleared, the mark leaves every other row, and the rest
   * keep their relative order. `destination` re-targets it at the harness
   * it is explicitly released to.
   */
  markNext(serverKey: string, id: string, destination?: string): void {
    this.update(serverKey, (entry) => {
      const item = entry.queue.find((candidate) => candidate.id === id);
      if (item === undefined) return entry;
      const marked: SupervisorQueuedMessage = {
        ...plainQueued(item),
        ...defined('destination', destination ?? item.destination),
        next: true,
      };
      return {
        ...entry,
        queue: [
          marked,
          ...entry.queue
            .filter((candidate) => candidate.id !== id)
            .map((candidate) =>
              candidate.next === true ? { ...candidate, next: false } : candidate,
            ),
        ],
      };
    });
  }

  /** Clears a Send now mark without sending (a decision or another hold disarmed it). */
  clearNext(serverKey: string, id: string): void {
    this.update(serverKey, (entry) =>
      entry.queue.some((item) => item.id === id && item.next === true)
        ? {
            ...entry,
            queue: entry.queue.map((item) => (item.id === id ? { ...item, next: false } : item)),
          }
        : entry,
    );
  }

  /** Holds one queued message at the head with a reason, disarming any Send now mark. */
  holdQueued(serverKey: string, id: string, hold: SupervisorQueueHold): void {
    this.update(serverKey, (entry) => {
      const item = entry.queue.find((candidate) => candidate.id === id);
      if (item === undefined) return entry;
      return {
        ...entry,
        queue: [
          { ...plainQueued(item), hold },
          ...entry.queue.filter((candidate) => candidate.id !== id),
        ],
      };
    });
  }

  /**
   * "Resume queue" after a harness change: every message queued for another
   * harness is re-targeted at `harness`, in order; other holds stay.
   */
  releaseDestination(serverKey: string, harness: string): void {
    this.update(serverKey, (entry) =>
      entry.queue.some((item) => isProviderHeld(item, harness))
        ? {
            ...entry,
            queue: entry.queue.map((item) =>
              isProviderHeld(item, harness) ? { ...item, destination: harness } : item,
            ),
          }
        : entry,
    );
  }

  /**
   * Moves a queued message back into the composer: its text appended after
   * a blank line, its attachments merged, its reference attached when the
   * composer has none. When that would lose something (a limit or a second
   * reference) both stay where they are and the reason comes back.
   */
  editQueued(serverKey: string, id: string): SupervisorEditRefusal | null {
    const current = this.entry(serverKey);
    const target = current.queue.find((candidate) => candidate.id === id);
    if (target === undefined) return null;
    const refusal = editRefusal(current, target);
    if (refusal !== null) return refusal;
    this.update(serverKey, (entry) => {
      const item = entry.queue.find((candidate) => candidate.id === id);
      if (item === undefined) return entry;
      return {
        ...entry,
        text: item.text === '' ? entry.text : appendDraftText(entry.text, item.text),
        items: mergeDraftItems(entry.items, item.items),
        errorReference: entry.errorReference ?? item.errorReference,
        queue: entry.queue.filter((candidate) => candidate.id !== id),
      };
    });
    return null;
  }

  /** Empties the queue. */
  clearQueue(serverKey: string): void {
    this.update(serverKey, (entry) =>
      entry.queue.length === 0 ? entry : { ...entry, queue: EMPTY_SUPERVISOR_DRAFT.queue },
    );
  }

  /**
   * Binds the entry to the server's current conversation. A different
   * conversation keeps the text, attachments and error reference; the old
   * conversation's queue and any unconfirmed delivery move to the orphaned
   * list, labelled for Copy or Remove and never sent into the replacement.
   * The same conversation changes nothing.
   */
  adoptConversation(serverKey: string, conversationId: string): void {
    this.update(serverKey, (entry) => {
      if (entry.conversationId === conversationId) return entry;
      const previous = entry.conversationId;
      if (previous === null) {
        return { ...entry, conversationId, queue: EMPTY_SUPERVISOR_DRAFT.queue };
      }
      const unconfirmed = entry.inFlight?.status === 'unconfirmed' ? entry.inFlight : null;
      return {
        ...entry,
        conversationId,
        queue: EMPTY_SUPERVISOR_DRAFT.queue,
        inFlight: unconfirmed === null ? entry.inFlight : null,
        orphaned: [
          ...entry.orphaned,
          ...(unconfirmed === null
            ? []
            : orphansOf(unconfirmed.conversationId ?? previous, [unconfirmed.message])),
          ...orphansOf(previous, entry.queue),
        ],
      };
    });
  }

  /**
   * An explicitly confirmed "New conversation" here: the reset
   * conversation's queue and unconfirmed delivery are discarded, including
   * any its replacement's state already orphaned; orphans of conversations
   * replaced elsewhere stay.
   *
   * With `acknowledged`, only the messages the person saw counted in the
   * confirmation are discarded: anything queued for the old conversation
   * after it is kept apart as orphaned (Copy or Remove only), never lost and
   * never sent into the new conversation.
   */
  applyLocalReset(
    serverKey: string,
    reset: { previousConversationId: string; conversationId: string },
    acknowledged?: ReadonlySet<string>,
  ): void {
    const discarded = (id: string): boolean => acknowledged === undefined || acknowledged.has(id);
    this.update(serverKey, (entry) => {
      const retiring = entry.conversationId === reset.previousConversationId;
      const unconfirmed =
        entry.inFlight?.status === 'unconfirmed' &&
        entry.inFlight.conversationId === reset.previousConversationId
          ? entry.inFlight
          : null;
      const keptQueue = retiring ? entry.queue.filter((item) => !discarded(item.id)) : [];
      const keptInFlight =
        unconfirmed !== null && !discarded(unconfirmed.message.id) ? [unconfirmed.message] : [];
      return {
        ...entry,
        conversationId: reset.conversationId,
        queue: EMPTY_SUPERVISOR_DRAFT.queue,
        inFlight: unconfirmed === null ? entry.inFlight : null,
        orphaned: [
          ...entry.orphaned.filter(
            (item) => item.conversationId !== reset.previousConversationId || !discarded(item.id),
          ),
          ...orphansOf(reset.previousConversationId, [...keptInFlight, ...keptQueue]),
        ],
      };
    });
  }

  /** Drops one orphaned message; unknown ids change nothing. */
  removeOrphaned(serverKey: string, id: string): void {
    this.update(serverKey, (entry) =>
      entry.orphaned.some((item) => item.id === id)
        ? { ...entry, orphaned: entry.orphaned.filter((item) => item.id !== id) }
        : entry,
    );
  }

  /**
   * Starts delivering one message: a queued item leaves the visible queue
   * and the message is held as in flight under a fresh attempt. Null while
   * another delivery is unresolved: one message at a time, in order.
   */
  beginDelivery(
    serverKey: string,
    request: { message: SupervisorQueuedMessage; origin: SupervisorInFlight['origin'] },
  ): number | null {
    if (this.entry(serverKey).inFlight !== null) return null;
    this.attempts += 1;
    const attempt = this.attempts;
    const { message, origin } = request;
    this.update(serverKey, (entry) => ({
      ...entry,
      queue:
        origin === 'queue' ? entry.queue.filter((item) => item.id !== message.id) : entry.queue,
      inFlight: {
        message: {
          ...plainQueued(message),
          clientMessageId: message.clientMessageId ?? crypto.randomUUID(),
        },
        conversationId: entry.conversationId,
        origin,
        status: 'sending',
        attempt,
        sentAt: new Date().toISOString(),
      },
    }));
    return attempt;
  }

  /** Applies `fn` to the entry only while `attempt` is the delivery in flight. */
  private settle(
    serverKey: string,
    attempt: number,
    fn: (entry: SupervisorDraftEntry, inFlight: SupervisorInFlight) => SupervisorDraftEntry,
  ): void {
    this.update(serverKey, (entry) =>
      entry.inFlight === null || entry.inFlight.attempt !== attempt
        ? entry
        : fn(entry, entry.inFlight),
    );
  }

  /** The send's reply confirmed it. */
  settleDelivered(serverKey: string, attempt: number): void {
    this.settle(serverKey, attempt, (entry) => ({ ...entry, inFlight: null }));
  }

  /**
   * The message goes back where it waits: the queue's head, or the orphaned
   * list when its conversation was replaced meanwhile.
   */
  private returnToQueue(
    entry: SupervisorDraftEntry,
    inFlight: SupervisorInFlight,
    failure?: CanonicalError,
  ): SupervisorDraftEntry {
    const message: SupervisorQueuedMessage = {
      ...plainQueued(inFlight.message),
      ...defined('failure', failure),
    };
    if (inFlight.conversationId !== null && inFlight.conversationId !== entry.conversationId) {
      return {
        ...entry,
        inFlight: null,
        orphaned: [...entry.orphaned, ...orphansOf(inFlight.conversationId, [message])],
      };
    }
    return {
      ...entry,
      inFlight: null,
      queue: [message, ...entry.queue.filter((item) => item.id !== message.id)],
    };
  }

  /** The server was mid-turn and took nothing: the message waits at the head, without an error. */
  settleBusy(serverKey: string, attempt: number): void {
    this.settle(serverKey, attempt, (entry, inFlight) => this.returnToQueue(entry, inFlight));
  }

  /**
   * The send failed. A composer message comes back to the composer (or
   * beside new typing). A queued one is held at the head with its error
   * when the failure is certain, and stays unconfirmed when it may have
   * landed, holding every later send.
   */
  settleFailed(serverKey: string, attempt: number, error: CanonicalError): void {
    const uncertain = isUncertainSendError(error);
    this.settle(serverKey, attempt, (entry, inFlight) => {
      if (inFlight.origin === 'composer') {
        return withSendFailure({ ...entry, inFlight: null }, inFlight.message, error, {
          conversationId: inFlight.conversationId,
          uncertain,
          clientMessageId: inFlight.message.clientMessageId,
        });
      }
      if (!uncertain) return this.returnToQueue(entry, inFlight, error);
      if (inFlight.conversationId !== null && inFlight.conversationId !== entry.conversationId) {
        return this.returnToQueue(entry, inFlight);
      }
      return { ...entry, inFlight: { ...inFlight, status: 'unconfirmed' } };
    });
  }

  /**
   * A committed user record carrying `clientMessageId` in `conversationId`:
   * that message was delivered. Only its own key in its own conversation
   * confirms it — identical words never do. True when something was settled.
   */
  confirmDelivered(serverKey: string, conversationId: string, clientMessageId: string): boolean {
    let confirmed = false;
    this.update(serverKey, (entry) => {
      const inFlight = entry.inFlight;
      const inFlightMatches =
        inFlight !== null &&
        inFlight.conversationId === conversationId &&
        inFlight.message.clientMessageId === clientMessageId;
      const queueMatches =
        entry.conversationId === conversationId &&
        entry.queue.some((item) => item.clientMessageId === clientMessageId);
      const orphanMatches = entry.orphaned.some(
        (item) =>
          item.conversationId === conversationId && item.clientMessageId === clientMessageId,
      );
      if (!inFlightMatches && !queueMatches && !orphanMatches) return entry;
      confirmed = true;
      return {
        ...entry,
        inFlight: inFlightMatches ? null : inFlight,
        queue: queueMatches
          ? entry.queue.filter((item) => item.clientMessageId !== clientMessageId)
          : entry.queue,
        orphaned: orphanMatches
          ? entry.orphaned.filter(
              (item) =>
                item.conversationId !== conversationId || item.clientMessageId !== clientMessageId,
            )
          : entry.orphaned,
      };
    });
    return confirmed;
  }

  /**
   * Retry of an unconfirmed delivery: it goes back to the queue's head as
   * Next with the same idempotency key, so a copy that did land is
   * deduplicated by the server rather than repeated.
   */
  retryUnconfirmed(serverKey: string): void {
    this.update(serverKey, (entry) => {
      const inFlight = entry.inFlight;
      if (inFlight?.status !== 'unconfirmed' || inFlight.conversationId !== entry.conversationId) {
        return entry;
      }
      return {
        ...entry,
        inFlight: null,
        queue: [
          { ...plainQueued(inFlight.message), next: true },
          ...entry.queue.map((item) => (item.next === true ? { ...item, next: false } : item)),
        ],
      };
    });
  }

  /** Remove of an unconfirmed delivery: the person accepts it may or may not have landed. */
  removeUnconfirmed(serverKey: string): void {
    this.update(serverKey, (entry) =>
      entry.inFlight?.status === 'unconfirmed' ? { ...entry, inFlight: null } : entry,
    );
  }

  /** Forgets the server's entry entirely. */
  discard(serverKey: string): void {
    if (this.entries.delete(serverKey)) this.notify();
  }

  /**
   * Every server's drafts in their handoff form, for a reload to restore:
   * an upload in flight is handed off failed and retryable, a delivery in
   * flight as one whose outcome the next window must confirm. An entry that
   * does not fit the bounded schema stays behind rather than costing the
   * others their handoff.
   */
  exportHandoff(): SessionSupervisorDraft[] {
    const drafts: SessionSupervisorDraft[] = [];
    for (const [serverKey, entry] of this.entries) {
      if (entryEmpty(entry)) continue;
      const parsed = SessionSupervisorDraftSchema.safeParse(handoffForm(serverKey, entry));
      if (parsed.success) drafts.push(parsed.data);
    }
    return drafts;
  }

  /**
   * Restores handed-off drafts before any page reads them. A delivery that
   * was in flight comes back unconfirmed, never resent by itself, and a
   * "Send now" mark does not outlive the window that set it.
   */
  importHandoff(drafts: readonly SessionSupervisorDraft[]): void {
    for (const draft of drafts) {
      const { serverKey, inFlight, queue, ...rest } = draft;
      this.entries.set(serverKey, {
        ...rest,
        queue: queue.map((item) => (item.next === true ? { ...item, next: false } : item)),
        inFlight: inFlight === null ? null : { ...inFlight, status: 'unconfirmed', attempt: 0 },
      });
    }
    if (drafts.length > 0) this.notify();
  }
}

/**
 * The entry in the shape a reload hands off: uploads in flight become
 * failed and retryable, the transient Send now mark and the in-flight
 * attempt bookkeeping stay behind.
 */
function handoffForm(serverKey: string, entry: SupervisorDraftEntry) {
  const items = (value: SupervisorDraftItems): SupervisorDraftItems => ({
    ...value,
    imageUploads: interruptUploads(value.imageUploads, UPLOAD_INTERRUPTED_BY_RELOAD),
    attachmentUploads: interruptUploads(value.attachmentUploads, UPLOAD_INTERRUPTED_BY_RELOAD),
  });
  const message = <T extends SupervisorQueuedMessage>(value: T): T => {
    const { next: _next, ...rest } = value;
    return { ...rest, items: items(value.items) } as T;
  };
  return {
    serverKey,
    conversationId: entry.conversationId,
    text: entry.text,
    errorReference: entry.errorReference,
    items: items(entry.items),
    queue: entry.queue.slice(0, SESSION_DRAFT_QUEUE_LIMIT).map(message),
    inFlight:
      entry.inFlight === null
        ? null
        : {
            message: message(entry.inFlight.message),
            conversationId: entry.inFlight.conversationId,
            origin: entry.inFlight.origin,
          },
    orphaned: entry.orphaned.slice(-SESSION_DRAFT_QUEUE_LIMIT).map(message),
    failure: entry.failure,
    alternate:
      entry.alternate === null ? null : { ...entry.alternate, items: items(entry.alternate.items) },
    handoffConversation: entry.handoffConversation,
  };
}

/**
 * True when a committed `harness` differs from the one the message was
 * queued for: it waits for an explicit Send now or Resume queue.
 */
export function isProviderHeld(item: SupervisorQueuedMessage, harness: string): boolean {
  return (
    item.destination !== undefined &&
    item.destination !== '' &&
    harness !== '' &&
    item.destination !== harness
  );
}

/** True when the entry holds nothing a reload would need to restore. */
function entryEmpty(entry: SupervisorDraftEntry): boolean {
  return (
    entry.text === '' &&
    entry.errorReference === null &&
    draftItemsEmpty(entry.items) &&
    entry.queue.length === 0 &&
    entry.inFlight === null &&
    entry.orphaned.length === 0 &&
    entry.failure === null &&
    entry.alternate === null &&
    entry.handoffConversation === null
  );
}

export const SupervisorDraftsContext = createContext<SupervisorDraftsStore | null>(null);

/**
 * The app-session Supervisor drafts store. The provider (App) supplies the
 * store that outlives page mounts and server switches; without one, a
 * private per-mount store keeps standalone renders self-contained.
 */
export function useSupervisorDrafts(): SupervisorDraftsStore {
  const provided = useContext(SupervisorDraftsContext);
  const fallback = useRef<SupervisorDraftsStore | null>(null);
  if (provided !== null) return provided;
  if (fallback.current === null) fallback.current = new SupervisorDraftsStore();
  return fallback.current;
}

/** Reactively reads one server's draft entry. */
export function useSupervisorDraftEntry(
  store: SupervisorDraftsStore,
  serverKey: string,
): SupervisorDraftEntry {
  return useSyncExternalStore(
    store.subscribe,
    () => store.entry(serverKey),
    () => EMPTY_SUPERVISOR_DRAFT,
  );
}
