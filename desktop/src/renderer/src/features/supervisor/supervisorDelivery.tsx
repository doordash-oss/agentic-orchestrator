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
 * The session-wide Supervisor delivery controller: the one place a message
 * leaves the composer or the queue for the server. It lives beside the
 * drafts store at the app root, follows the ready server's supervisor
 * stream, and advances that server's queue by one message after each turn
 * it watched complete naturally — whether or not the Supervisor page is
 * mounted or the window is visible. It never polls, focuses, navigates or
 * touches unread state.
 *
 * Release rules, in order:
 * - Only the ready server's queue moves; a server change, a lost
 *   connection or a stream reset forgets the turn being watched, so a
 *   snapshot, remount, reconnect or return alone never sends.
 * - One delivery at a time; an unresolved (sending or unconfirmed) one holds
 *   everything behind it, and each delivery waits for its own turn to
 *   complete before the next.
 * - Nothing goes while a decision is pending, a confirmation dialog pauses
 *   delivery, the settings are unset, failed or still changing, or the
 *   conversation is not the one the queue belongs to.
 * - The head goes only after a watched turn completed naturally and only
 *   when it carries no held failure, explicit hold or other destination.
 * - A Send now row goes at the first confirmed moment without an active
 *   turn; while a turn runs it stops that turn once first.
 * - A stop request bound to a background task is rechecked against the
 *   live task: a finished task skips it without spending a send, a changed
 *   identity holds it for review.
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  CanonicalError,
  ErrorReference,
  SupervisorEvent,
  SupervisorMessageRequest,
  SupervisorMessageResult,
  SupervisorPendingRequest,
  SupervisorRecord,
  SupervisorState,
} from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import { submittableReferences } from '../stagedItems';
import {
  isProviderHeld,
  type SupervisorDraftItems,
  type SupervisorDraftsStore,
  type SupervisorInFlight,
  type SupervisorQueuedMessage,
  type SupervisorQueuedTask,
} from './supervisorDrafts';
import { isTurnActive, settingsChosen } from './supervisorModel';

/** The server's machine code for a send refused because a turn is running. */
export const TURN_ACTIVE = 'turn_active';

/** A message on its way: the composer's or a queued item's content. */
export interface OutgoingMessage {
  text: string;
  items: SupervisorDraftItems;
  errorReference: ErrorReference | null;
}

/** What one server's delivery looks like to the page. */
export interface DeliverySnapshot {
  /** A watched turn completed and the queue may release its next message. */
  ready: boolean;
  /**
   * A turn was being watched when the stream reset or the connection
   * dropped: its completion may have been missed, so nothing goes until an
   * explicit Send now or a new turn completes.
   */
  missed: boolean;
  /** The Send now row whose stop-first interrupt is in progress. */
  stopFirst: { id: string; phase: 'stopping' | 'awaiting-idle' } | null;
  /** Open confirmations that pause automatic delivery. */
  paused: boolean;
  /** The latest thing delivery did on its own that the person should know. */
  notice: DeliveryNotice | null;
}

/** Something delivery did or could not do that it explains once. */
export type DeliveryNotice =
  | { kind: 'task-finished'; title: string; id: number }
  | { kind: 'stop-failed'; error: CanonicalError; id: number };

/** Why Send now cannot go right now; null when it can. */
export type SendNowRefusal = 'loading' | 'decision' | 'unresolved' | 'switch-pending' | 'busy';

interface ServerDelivery {
  state: SupervisorState | null;
  /** Requests streamed ahead of the state that lists them. */
  requests: readonly SupervisorPendingRequest[];
  /** The turn this session saw begin and has not seen end. */
  tracked: { conversationId: string; generation: number } | null;
  ready: boolean;
  /**
   * Resume queue released held work while nothing was running: the head may
   * go without a watched completion, once, under every other rule.
   */
  released: boolean;
  missed: boolean;
  stopFirst: DeliverySnapshot['stopFirst'];
  pauses: number;
  notice: DeliveryNotice | null;
  /** Counts streamed states, so an acknowledgment that raced one is not applied. */
  streamTick: number;
  /** The newest streamed state showed no turn running. */
  streamedAtRest: boolean;
  snapshot: DeliverySnapshot;
}

/** The narrow slice of the preload bridge delivery uses. */
export interface DeliveryBridge {
  sendSupervisorMessage(request: SupervisorMessageRequest): Promise<SupervisorMessageResult>;
  interruptSupervisor(): Promise<{ state: SupervisorState }>;
}

const EMPTY_SNAPSHOT: DeliverySnapshot = Object.freeze({
  ready: false,
  missed: false,
  stopFirst: null,
  paused: false,
  notice: null,
});

/** No turn and no launch underway: a Send now row may go. */
function atRest(state: SupervisorState): boolean {
  return !isTurnActive(state.lifecycle);
}

/** A decision is outstanding: the lifecycle waits on one, or one is listed. */
export function decisionPending(
  state: SupervisorState,
  requests: readonly SupervisorPendingRequest[] = [],
): boolean {
  return (
    state.lifecycle === 'waiting_permission' ||
    state.lifecycle === 'waiting_question' ||
    state.pendingRequests.length > 0 ||
    requests.length > 0
  );
}

/**
 * How a stop request's task stands now: still worth asking about, already
 * finished (skip it), or no longer the task it was written for (hold it).
 */
export function taskVerdict(
  task: SupervisorQueuedTask,
  state: SupervisorState,
): 'active' | 'finished' | 'review' {
  if (task.conversationId !== state.conversationId) return 'review';
  const live = state.backgroundTasks?.find((candidate) => candidate.id === task.taskId);
  if (live === undefined) return 'review';
  if (live.providerId !== task.providerId || live.generation !== task.generation) return 'review';
  if (live.state === 'watching' || live.state === 'running') return 'active';
  return 'finished';
}

/** The request one outgoing message becomes: local paths as paths, staged items as references. */
export function deliveryRequest(
  message: OutgoingMessage,
  clientMessageId: string,
  uploadServerKey: string | null,
): SupervisorMessageRequest {
  const { items } = message;
  const imageUploads = submittableReferences(items.imageUploads, 'image', uploadServerKey);
  const attachmentUploads = submittableReferences(
    items.attachmentUploads,
    'attachment',
    uploadServerKey,
  );
  return {
    text: message.text,
    clientMessageId,
    ...(message.errorReference === null ? {} : { errorReference: message.errorReference }),
    ...(items.images.length === 0 ? {} : { images: [...items.images] }),
    ...(items.attachments.length === 0 ? {} : { attachments: [...items.attachments] }),
    ...(imageUploads.length === 0 ? {} : { imageUploads }),
    ...(attachmentUploads.length === 0 ? {} : { attachmentUploads }),
  };
}

/** Listener for a delivery whose reply landed, with the conversation it went to. */
type DeliveredListener = (
  serverKey: string,
  conversationId: string | null,
  result: SupervisorMessageResult,
) => void;

export class SupervisorDeliveryController {
  private readonly servers = new Map<string, ServerDelivery>();
  private readonly listeners = new Set<() => void>();
  private readonly delivered = new Set<DeliveredListener>();
  private attached: string | null = null;
  private uploadServerKey: string | null = null;
  private scheduled = false;
  private notices = 0;

  constructor(
    private readonly drafts: SupervisorDraftsStore,
    private readonly bridge: () => DeliveryBridge = () => window.agentico,
  ) {
    // A queue change (Resume queue, Remove of a held head) can make the next
    // message eligible without any new stream event.
    drafts.subscribe(() => this.schedule());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Notified when a delivery's reply lands, so a mounted page merges the record at once. */
  onDelivered(listener: DeliveredListener): () => void {
    this.delivered.add(listener);
    return () => this.delivered.delete(listener);
  }

  snapshot(serverKey: string): DeliverySnapshot {
    return this.servers.get(serverKey)?.snapshot ?? EMPTY_SNAPSHOT;
  }

  /** The server delivery judges by is the ready one. */
  get attachedServer(): string | null {
    return this.attached;
  }

  /**
   * Points delivery at the ready server (or none). Leaving a server forgets
   * the turn it watched there: coming back never sends by itself.
   */
  attach(serverKey: string | null, uploadServerKey: string | null = serverKey): void {
    this.uploadServerKey = uploadServerKey;
    if (this.attached === serverKey) return;
    if (this.attached !== null) this.interrupt(this.attached);
    this.attached = serverKey;
    if (serverKey !== null) this.interrupt(serverKey);
  }

  /** A server's watched turn can no longer be followed: forget it, noting a possible miss. */
  private interrupt(serverKey: string): void {
    this.write(serverKey, (server) =>
      server.tracked === null && !server.ready && !server.released && server.stopFirst === null
        ? server
        : {
            ...server,
            missed: server.missed || server.tracked !== null,
            tracked: null,
            ready: false,
            released: false,
            stopFirst: null,
          },
    );
  }

  /** One stream event for `serverKey`, the attached server. */
  observeEvent(serverKey: string, event: SupervisorEvent): void {
    if (event.type === 'reset') {
      this.interrupt(serverKey);
      return;
    }
    if (event.type === 'stream-status') return;
    if (event.type === 'record') {
      this.observeRecord(serverKey, event.conversationId, event.record);
    } else if (event.type === 'state') {
      this.observeStreamState(serverKey, event.state);
    } else if (event.type === 'request') {
      const current = this.servers.get(serverKey)?.state ?? null;
      if (current !== null && event.generation < current.generation) return;
      this.write(serverKey, (server) =>
        server.requests.some((request) => request.id === event.request.id)
          ? server
          : { ...server, requests: [...server.requests, event.request] },
      );
      this.disarmForDecision(serverKey);
    }
  }

  /** A committed user record confirms its own delivery, even one kept apart. */
  observeRecord(serverKey: string, conversationId: string, record: SupervisorRecord): void {
    if (record.kind !== 'user') return;
    if (record.clientMessageId !== undefined) {
      this.drafts.confirmDelivered(serverKey, conversationId, record.clientMessageId);
    }
    // A composer send that failed uncertainly but committed after all: its
    // held draft goes, once, so it is never sent twice.
    const text = record.messages
      .map((message) => message.text ?? '')
      .join('')
      .trim();
    this.drafts.reconcileCommitted(serverKey, conversationId, text, record.clientMessageId);
  }

  /** The page answered a request: it no longer blocks delivery ahead of the next state. */
  resolveRequest(serverKey: string, id: string): void {
    this.write(serverKey, (server) =>
      server.requests.some((request) => request.id === id)
        ? { ...server, requests: server.requests.filter((request) => request.id !== id) }
        : server,
    );
  }

  /**
   * A streamed state: the only source of turn transitions. A turn this
   * session saw begin and then saw end naturally arms one release.
   */
  observeStreamState(serverKey: string, state: SupervisorState): void {
    const previous = this.servers.get(serverKey)?.state ?? null;
    // A retired generation's state for the same conversation is stale.
    if (
      previous !== null &&
      previous.conversationId === state.conversationId &&
      state.generation < previous.generation
    ) {
      return;
    }
    this.write(serverKey, (server) => {
      let { tracked, ready, missed } = server;
      if (tracked !== null && tracked.conversationId !== state.conversationId) {
        tracked = null;
        ready = false;
      }
      if (previous !== null && previous.conversationId !== state.conversationId) ready = false;
      let { released } = server;
      if (isTurnActive(state.lifecycle)) {
        tracked = { conversationId: state.conversationId, generation: state.generation };
        ready = false;
        released = false;
      } else if (tracked !== null) {
        if (
          state.lifecycle === 'idle' &&
          state.lastTurnOutcome === 'completed' &&
          state.generation >= tracked.generation
        ) {
          ready = true;
          missed = false;
        }
        tracked = null;
      }
      return {
        ...server,
        state,
        // Streamed requests wait for the state that lists or clears them.
        requests: isTurnActive(state.lifecycle)
          ? server.requests.filter(
              (request) => !state.pendingRequests.some((known) => known.id === request.id),
            )
          : [],
        tracked,
        ready,
        released,
        missed,
        streamTick: server.streamTick + 1,
        streamedAtRest: atRest(state),
      };
    });
    this.drafts.adoptConversation(serverKey, state.conversationId);
    this.disarmForDecision(serverKey);
    this.schedule();
  }

  /**
   * A fetched read model: it updates what delivery judges by and may start
   * watching a turn it shows active, but never completes one — only a live
   * transition does. It is dropped when a streamed state arrived since `tick`.
   */
  observeSnapshot(serverKey: string, state: SupervisorState, tick?: number): void {
    const server = this.servers.get(serverKey);
    if (tick !== undefined && (server?.streamTick ?? 0) !== tick) return;
    this.write(serverKey, (current) => {
      if (current.state === state) return current;
      const watching =
        current.tracked === null && isTurnActive(state.lifecycle)
          ? {
              tracked: { conversationId: state.conversationId, generation: state.generation },
              missed: false,
            }
          : {};
      return { ...current, state, ...watching };
    });
    this.drafts.adoptConversation(serverKey, state.conversationId);
    this.disarmForDecision(serverKey);
    this.schedule();
  }

  /** The streamed-state count; pass it back to `observeSnapshot` for a fetch started now. */
  streamTick(serverKey: string): number {
    return this.servers.get(serverKey)?.streamTick ?? 0;
  }

  /** Pauses automatic delivery while a confirmation is open; call the result to resume. */
  pause(serverKey: string): () => void {
    this.write(serverKey, (server) => ({ ...server, pauses: server.pauses + 1 }));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.write(serverKey, (server) => ({ ...server, pauses: Math.max(0, server.pauses - 1) }));
      this.schedule();
    };
  }

  /**
   * Resume queue: rows held for another harness are re-targeted at `harness`
   * in order. With nothing running the head may go now; during a turn it
   * waits for that turn's natural end. Every other check still applies.
   */
  resumeQueue(serverKey: string, harness: string): void {
    this.drafts.releaseDestination(serverKey, harness);
    const state = this.servers.get(serverKey)?.state ?? null;
    if (state !== null && atRest(state) && state.lifecycle !== 'failed') {
      this.write(serverKey, (server) => ({ ...server, released: true }));
    }
    this.schedule();
  }

  /** Forgets a notice the page has shown. */
  dismissNotice(serverKey: string, id: number): void {
    this.write(serverKey, (server) =>
      server.notice?.id === id ? { ...server, notice: null } : server,
    );
  }

  /**
   * Why Send now on a row cannot go now, judged at activation: the state is
   * not loaded, a decision waits, an earlier delivery is unresolved or a
   * harness switch is pending.
   */
  sendNowRefusal(serverKey: string): SendNowRefusal | null {
    const server = this.servers.get(serverKey);
    const state = server?.state ?? null;
    if (server === undefined || state === null) return 'loading';
    if (decisionPending(state, server.requests)) return 'decision';
    if (this.drafts.entry(serverKey).inFlight !== null) return 'unresolved';
    if (state.pendingChange?.kind === 'harness') return 'switch-pending';
    if (server.stopFirst !== null) return 'busy';
    return null;
  }

  /**
   * Send now: the row goes next, to `destination` when it is released from
   * a provider hold. During a turn it stops the turn once and waits for a
   * confirmed end before sending; at rest it sends at once. A failed stop
   * disarms it and holds the row with the reason.
   */
  async sendNow(
    serverKey: string,
    id: string,
    destination?: string,
  ): Promise<SendNowRefusal | null> {
    const refusal = this.sendNowRefusal(serverKey);
    if (refusal !== null) return refusal;
    const server = this.servers.get(serverKey)!;
    const state = server.state!;
    this.drafts.markNext(serverKey, id, destination);
    if (atRest(state)) {
      this.schedule();
      return null;
    }
    this.write(serverKey, (current) => ({ ...current, stopFirst: { id, phase: 'stopping' } }));
    try {
      // The acknowledgment alone never confirms the turn ended: the row goes
      // on the streamed state that shows it at rest.
      await this.bridge().interruptSupervisor();
      this.write(serverKey, (current) =>
        current.stopFirst?.id === id
          ? { ...current, stopFirst: { id, phase: 'awaiting-idle' } }
          : current,
      );
    } catch (error) {
      const parsed = parseIpcError(error);
      if (this.servers.get(serverKey)?.stopFirst?.id === id) {
        this.write(serverKey, (current) => ({
          ...current,
          stopFirst: null,
          notice: { kind: 'stop-failed', error: parsed, id: ++this.notices },
        }));
        this.drafts.holdQueued(serverKey, id, { reason: 'stop-failed', detail: parsed.summary });
      }
    }
    this.schedule();
    return null;
  }

  /**
   * Sends one message as the server's single delivery in flight. Resolves
   * with the failure the drafts store recorded, or null on success. A
   * composer message that finds a delivery unresolved waits at the queue's
   * head instead.
   */
  async deliver(
    serverKey: string,
    message: SupervisorQueuedMessage,
    origin: SupervisorInFlight['origin'],
  ): Promise<CanonicalError | null> {
    const attempt = this.drafts.beginDelivery(serverKey, { message, origin });
    if (attempt === null) {
      if (origin === 'composer') this.drafts.requeueFront(serverKey, message);
      return null;
    }
    // Each delivery waits for its own turn before the queue moves again.
    this.write(serverKey, (server) =>
      server.ready || server.missed || server.released
        ? { ...server, ready: false, missed: false, released: false }
        : server,
    );
    const inFlight = this.drafts.entry(serverKey).inFlight!;
    const held = inFlight.message;
    try {
      const result = await this.bridge().sendSupervisorMessage(
        deliveryRequest(held, held.clientMessageId, this.uploadServerKey),
      );
      for (const listener of this.delivered) listener(serverKey, inFlight.conversationId, result);
      this.drafts.settleDelivered(serverKey, attempt);
      return null;
    } catch (error) {
      const parsed = parseIpcError(error);
      if (parsed.code === TURN_ACTIVE) this.drafts.settleBusy(serverKey, attempt);
      else this.drafts.settleFailed(serverKey, attempt, parsed);
      return parsed;
    } finally {
      this.schedule();
    }
  }

  /** Re-evaluates the attached server's queue once the current task settles. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.attached !== null) this.evaluate(this.attached);
    });
  }

  /** Releases at most one queued message when every rule allows it. */
  private evaluate(serverKey: string): void {
    const server = this.servers.get(serverKey);
    const state = server?.state ?? null;
    if (server === undefined || state === null) return;
    const entry = this.drafts.entry(serverKey);
    if (entry.inFlight !== null || server.pauses > 0) return;
    if (entry.conversationId !== state.conversationId) return;
    if (!settingsChosen(state.settings) || decisionPending(state, server.requests)) return;
    const head = entry.queue[0];
    if (head === undefined) return;
    if (head.next === true) {
      if (server.stopFirst?.phase === 'stopping') return;
      if (!atRest(state) || state.pendingChange?.kind === 'harness') return;
      // After a stop-first interrupt only a streamed state confirms the end.
      if (server.stopFirst !== null && !server.streamedAtRest) return;
      if (server.stopFirst !== null) {
        this.write(serverKey, (current) => ({ ...current, stopFirst: null }));
      }
      void this.deliver(serverKey, head, 'queue');
      return;
    }
    if (server.released) {
      if (!atRest(state) || state.lifecycle === 'failed') return;
    } else {
      if (!server.ready) return;
      if (state.lifecycle !== 'idle' || state.lastTurnOutcome !== 'completed') return;
    }
    if (state.pendingChange !== undefined || state.failure !== undefined) return;
    if (
      head.failure !== undefined ||
      head.hold !== undefined ||
      isProviderHeld(head, state.settings.harness)
    ) {
      // An explicit release covers the head it was given for, not a later one.
      if (server.released) this.write(serverKey, (current) => ({ ...current, released: false }));
      return;
    }
    if (head.task !== undefined) {
      const verdict = taskVerdict(head.task, state);
      if (verdict === 'finished') {
        // Skipped without spending the release: the next message may go.
        const title = head.task.title;
        this.drafts.removeQueued(serverKey, head.id);
        this.write(serverKey, (current) => ({
          ...current,
          notice: { kind: 'task-finished', title, id: ++this.notices },
        }));
        this.schedule();
        return;
      }
      if (verdict === 'review') {
        this.drafts.holdQueued(serverKey, head.id, { reason: 'task-review' });
        return;
      }
    }
    void this.deliver(serverKey, head, 'queue');
  }

  /** A decision arriving while a Send now waits disarms it; the row keeps its place. */
  private disarmForDecision(serverKey: string): void {
    const server = this.servers.get(serverKey);
    const state = server?.state ?? null;
    if (server === undefined || state === null) return;
    if (!decisionPending(state, server.requests)) return;
    const marked = this.drafts.entry(serverKey).queue.find((item) => item.next === true);
    if (marked !== undefined) this.drafts.clearNext(serverKey, marked.id);
    // Answering a decision alone never releases the queue: only a turn
    // completing after it does.
    if (server.stopFirst !== null || server.ready || server.released) {
      this.write(serverKey, (current) => ({
        ...current,
        stopFirst: null,
        ready: false,
        released: false,
      }));
    }
  }

  private write(serverKey: string, fn: (server: ServerDelivery) => ServerDelivery): void {
    const current: ServerDelivery = this.servers.get(serverKey) ?? {
      state: null,
      requests: [],
      tracked: null,
      ready: false,
      released: false,
      missed: false,
      stopFirst: null,
      pauses: 0,
      notice: null,
      streamTick: 0,
      streamedAtRest: false,
      snapshot: EMPTY_SNAPSHOT,
    };
    const next = fn(current);
    if (next === current) return;
    const shown = current.snapshot;
    const changed =
      shown.ready !== next.ready ||
      shown.missed !== next.missed ||
      shown.stopFirst !== next.stopFirst ||
      shown.paused !== next.pauses > 0 ||
      shown.notice !== next.notice;
    this.servers.set(serverKey, {
      ...next,
      snapshot: changed
        ? {
            ready: next.ready,
            missed: next.missed,
            stopFirst: next.stopFirst,
            paused: next.pauses > 0,
            notice: next.notice,
          }
        : shown,
    });
    if (changed) for (const listener of this.listeners) listener();
  }
}

/** Feeds a controller from the supervisor stream for one server; returns the unsubscribe. */
export function connectDelivery(
  controller: SupervisorDeliveryController,
  serverKey: string,
): () => void {
  return window.agentico.onSupervisorEvent((event) => controller.observeEvent(serverKey, event));
}

export const SupervisorDeliveryContext = createContext<SupervisorDeliveryController | null>(null);

/**
 * The app-session delivery controller. Without a provider (standalone page
 * renders) the page gets a private one and feeds it itself: `standalone`.
 */
export function useSupervisorDelivery(drafts: SupervisorDraftsStore): {
  controller: SupervisorDeliveryController;
  standalone: boolean;
} {
  const provided = useContext(SupervisorDeliveryContext);
  const fallback = useRef<SupervisorDeliveryController | null>(null);
  if (provided !== null) return { controller: provided, standalone: false };
  if (fallback.current === null) fallback.current = new SupervisorDeliveryController(drafts);
  return { controller: fallback.current, standalone: true };
}

/** Reactively reads one server's delivery snapshot. */
export function useDeliverySnapshot(
  controller: SupervisorDeliveryController,
  serverKey: string,
): DeliverySnapshot {
  return useSyncExternalStore(
    controller.subscribe,
    () => controller.snapshot(serverKey),
    () => EMPTY_SNAPSHOT,
  );
}

/**
 * Feeds the controller for the ready server (or none): that server's
 * stream, and its state each time it becomes ready or the stream resets.
 * Mounted once at the app root, it keeps the queue moving while any page is
 * shown or the window is hidden.
 */
export function useSupervisorDeliveryFeed(
  controller: SupervisorDeliveryController,
  serverKey: string | null,
  uploadServerKey: string | null = serverKey,
): void {
  useEffect(() => {
    controller.attach(serverKey, uploadServerKey);
    if (serverKey === null) return;
    let alive = true;
    const load = (): void => {
      const tick = controller.streamTick(serverKey);
      void window.agentico
        .getSupervisorState()
        .then((state) => {
          if (alive) controller.observeSnapshot(serverKey, state, tick);
        })
        .catch(() => {
          // The stream keeps delivery current; a missed load only delays it.
        });
    };
    const unsubscribe = window.agentico.onSupervisorEvent((event) => {
      controller.observeEvent(serverKey, event);
      if (event.type === 'reset') load();
    });
    load();
    return () => {
      alive = false;
      unsubscribe();
      controller.attach(null);
    };
  }, [controller, serverKey, uploadServerKey]);
}

/** Mounts the app-session controller for the ready server and provides it. */
export function SupervisorDeliveryProvider({
  controller,
  serverKey,
  uploadServerKey,
  children,
}: {
  controller: SupervisorDeliveryController;
  /** The ready server's drafts key, or null while none is ready. */
  serverKey: string | null;
  /** The connection's own server identity that staged references are scoped to. */
  uploadServerKey: string | null;
  children: ReactNode;
}) {
  useSupervisorDeliveryFeed(controller, serverKey, uploadServerKey);
  return (
    <SupervisorDeliveryContext.Provider value={controller}>
      {children}
    </SupervisorDeliveryContext.Provider>
  );
}
