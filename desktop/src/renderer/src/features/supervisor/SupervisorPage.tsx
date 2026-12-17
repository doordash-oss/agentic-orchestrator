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
 * The Supervisor page: one durable conversation with the server's
 * supervisor, read through the shared conversation transcript (ascending,
 * pinned to the bottom) above the shared description composer.
 *
 * The page snapshots the read model and the newest transcript page, then
 * follows the supervisor stream: committed `record`s merge by seq, `delta`s
 * build a provisional assistant row keyed by generation and stream message
 * id until the matching record commits, `state` replaces the read model,
 * `request` adds a pending card ahead of its state change, and `reset`
 * re-snapshots, keeping records streamed during the reload above the
 * fetched page's head. Deltas and requests from a retired generation, and
 * deltas for a stream message that already committed, are dropped.
 *
 * Older history loads a page at a time as the person scrolls near the top,
 * with the previously first visible row held in place. Each page request is
 * stamped with the reset epoch and server epoch it started in; a page that
 * lands after a reset or a server switch is discarded. Pending
 * permissions and questions sit at the bottom of the transcript in the
 * shared attention card and question turn, and are answered through the
 * existing attention submit path.
 *
 * A routed compose request ("Explain in chat", ⌘⇧M) focuses the composer
 * and may draft text into it unsent, carrying an error reference that rides
 * hidden with the next send.
 *
 * The draft (text, reference, attachments) and the local message queue live
 * in the renderer-wide drafts store, keyed by server, so they survive
 * navigation and server switches. A message submitted during a turn queues;
 * the queue sends one message per turn when a turn completes naturally and
 * holds after an interrupted, failed or restart-cut one. Escape that reaches
 * the page unhandled stops a working turn. "New conversation" resets the
 * server's conversation, confirming first only when work would be lost.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  CanonicalError,
  ConnectionState,
  ErrorReference,
  SupervisorBackgroundTask,
  SupervisorPendingRequest,
  SupervisorRecord,
  SupervisorSettingsRequest,
  SupervisorSettings,
  SupervisorState,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ChevronDownIcon, StopIcon } from '../../components/icons';
import { retryAction, useConnectionState } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import {
  AttentionDetail,
  attentionError,
  runAttentionSubmit,
  unsentAttentionText,
  type AttentionAction,
  type AttentionDrafts,
  type AttentionSubmitOptions,
} from '../AttentionInbox';
import { useModelCatalogue } from '../ConfigEditor';
import {
  DescriptionComposer,
  runComposerSlashCommand,
  type ComposerSlashCommand,
  type ComposerPlace,
  type DescriptionComposerHandle,
} from '../DescriptionComposer';
import {
  QuestionComposer,
  QuestionConversationTurn,
  questionAnswersRequest,
} from '../QuestionTurn';
import { ConversationTranscript } from '../transcript/ConversationTranscript';
import type { ConversationAttachment } from '../transcript/conversation';
import { conversationMargin } from '../transcript/conversationMargin';
import { HANDOFF_ECHO_MS, HandoffMark } from '../../components/HandoffMark';
import { usePrefersReducedMotion } from '../../hooks';
import {
  daypartFor,
  greetingFor,
  welcomeEligible,
  welcomeSetupCue,
  WELCOME_QUESTION,
} from './supervisorWelcomeModel';
import { Horizon } from '../../components/Horizon';
import { RouteIcon, StackIcon, InspectIcon, ArrowUpRightIcon } from '../../components/icons';
import { SupervisorWelcome, type WelcomeOverview } from './SupervisorWelcome';
import { claimSupervisorEntry, entryFocusTarget } from './supervisorEntry';
import { isBlockingStagedItem, STAGED_ITEMS_BLOCK_SUBMIT } from '../stagedItems';
import { SupervisorModelChip } from './SupervisorModelChip';
import { SupervisorContextRing } from './SupervisorContextRing';
import { SupervisorSwitchDialog, type SupervisorSwitchChoice } from './SupervisorSwitchDialog';
import { SupervisorOrphanedStrip, SupervisorQueueStrip } from './SupervisorQueueStrip';
import {
  backgroundTaskActive,
  SupervisorBackgroundWork,
  backgroundWorkSummary,
} from './SupervisorBackgroundWork';
import {
  SupervisorResetDialog,
  resetNeedsConfirmation,
  type SupervisorResetImpact,
} from './SupervisorResetDialog';
import {
  draftItemCount,
  draftItemsEmpty,
  isProviderHeld,
  isUncertainSendError,
  useSupervisorDraftEntry,
  useSupervisorDrafts,
  type SupervisorDraftItems,
  type SupervisorEditRefusal,
  type SupervisorQueuedMessage,
  type SupervisorQueueRefusal,
} from './supervisorDrafts';
import {
  connectDelivery,
  useDeliverySnapshot,
  useSupervisorDelivery,
  type SendNowRefusal,
} from './supervisorDelivery';
import {
  findCatalogueModel,
  harnessLabel,
  supervisorHarnessGroups,
  isPausedByRestart,
  isTurnActive,
  isWaitingOnRequest,
  mergeRecords,
  mergeSnapshotRecords,
  settingsChosen,
  streamKey,
  SUPERVISOR_COPY,
  supervisorConversationBuilder,
  supervisorConversationTail,
  supervisorStatusLine,
  type ProvisionalReply,
} from './supervisorModel';
import { READING_COPY, useSupervisorReading } from './supervisorReading';
import type { AttentionItem, SupervisorReadingView } from '../../../../shared/ipc';
import { SESSION_DRAFT_QUEUE_LIMIT, SUPERVISOR_MESSAGE_MAX_CHARS } from '../../../../shared/ipc';
import { defined } from '../../../../shared/defined';
import { type RefreshAttention } from '../attention/attentionRead';
import { RequestSequenceHeader, useRequestSequence } from '../attention/RequestSequence';
import {
  attentionKey,
  attentionOccurrenceKey,
  nextInSequence,
  ownerSequenceKey,
} from '../attention/attentionModel';

const NO_REPOSITORIES: readonly never[] = [];
const NO_FILES: readonly never[] = [];
const ignoreUpdate = (): void => {};
/** The drafts-store key when the shell supplies no server key (standalone renders). */
const DEFAULT_SERVER_KEY = 'default';

/**
 * A routed ask to focus the composer, optionally drafting `draft` into it
 * with the error reference the drafted message carries. Handled once per id.
 */
export interface SupervisorComposeRequest {
  id: number;
  draft?: string;
  errorReference?: ErrorReference;
  /**
   * The server whose surface asked. A request superseded by a server switch
   * is dropped rather than written into another server's draft.
   */
  serverKey?: string;
}

/** One routed "New conversation" intent; the page applies its confirmation rule. */
export interface SupervisorNewConversationRequest {
  id: number;
}

const STARTERS = [
  {
    title: 'Plan a feature',
    icon: RouteIcon,
    text: 'Help me turn this idea into a feature plan. Ask about the scope and how we’ll verify it before starting work. My idea is ',
  },
  {
    title: 'Explore a repository',
    icon: StackIcon,
    text: 'Walk me through the architecture, entry points and test setup of ',
  },
  {
    title: 'Review progress',
    icon: InspectIcon,
    text: 'Summarize my active features. Which decisions are waiting on me, and what should I review next?',
  },
];

interface SupervisorPageProps {
  overview?: WelcomeOverview | undefined;
  /** The connection key the page's draft and queue are stored under. */
  serverKey?: string;
  attentionDrafts: AttentionDrafts;
  setAttentionDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  /** Refreshes the shell-wide attention snapshot after an answer. */
  refreshAttention: RefreshAttention;
  /** Owned by the shell: the newest routed compose request, until handled. */
  composeRequest?: SupervisorComposeRequest | null;
  onComposeRequestHandled?(): void;
  /** Owned by the shell: the inbox's exact choice among the pending requests. */
  attentionRequest?: {
    requestId: number;
    attentionId?: string;
    attentionKind?: AttentionItem['kind'];
  } | null;
  /**
   * Owned by the shell: the newest "New conversation" intent (toolbar button,
   * palette, Navigate menu), until handled. Each request has a fresh id.
   */
  newConversationRequest?: SupervisorNewConversationRequest | null;
  onNewConversationRequestHandled?(): void;
  /**
   * This mount is an ordinary entry: the first one per server in this app
   * process places focus once its content is ready.
   */
  entryFocus?: boolean;
}

/** What a failed send that may have landed says instead of the bare error. */
const UNCERTAIN_SEND_SUMMARY =
  'This message may have reached the supervisor before the connection dropped. It is kept here; check the conversation before sending it again.';

const EMPTY_ITEMS: SupervisorDraftItems = Object.freeze({
  images: [],
  attachments: [],
  imageUploads: [],
  attachmentUploads: [],
});

/** The visible message Ask to stop sends: the task by name and provider id. */
function askToStopText(task: SupervisorBackgroundTask): string {
  const noun = task.kind === 'scheduled' ? 'schedule' : 'task';
  return `Stop ${JSON.stringify(task.title)} (background ${noun} ${task.providerId}). Confirm when it has stopped.`;
}

/** What a refused Send now says, by reason. */
const SEND_NOW_REFUSALS: Record<SendNowRefusal, string> = {
  loading: 'The supervisor is still loading. Try Send now again in a moment.',
  decision: 'Answer the pending request first. The message keeps its place.',
  unresolved: 'An earlier message is still being delivered. Send now waits until it is confirmed.',
  'switch-pending':
    'A harness switch is pending. Cancel it, or use Stop turn & apply, before sending a queued message now.',
  busy: 'Another message is already being sent first.',
};

/** What a refused Edit says: both messages stay where they are. */
const EDIT_REFUSALS: Record<SupervisorEditRefusal, string> = {
  text: 'Editing would make the draft longer than 100,000 characters. Shorten or send the draft first; both messages are kept.',
  images:
    'Editing would put more than 12 images in the draft. Remove some first; both messages are kept.',
  files:
    'Editing would put more than 24 files in the draft. Remove some first; both messages are kept.',
  reference:
    'The draft and the queued message explain different errors. Send or clear the draft first; both messages are kept.',
};

/** A one-line preview of a held draft: its first line and attachment count. */
function draftPreview(text: string, items: SupervisorDraftItems): string {
  const firstLine = text.trim().split('\n', 1)[0] ?? '';
  const count = draftItemCount(items);
  const attachments = count === 0 ? '' : `${String(count)} attachment${count === 1 ? '' : 's'}`;
  if (firstLine === '') return attachments;
  return attachments === '' ? firstLine : `${firstLine} · ${attachments}`;
}

/** An outgoing message's attachments as optimistic chips. */
function outgoingChips(items: SupervisorDraftItems): ConversationAttachment[] {
  return [
    ...items.images.map((path) => ({ kind: 'image' as const, name: basename(path) })),
    ...items.imageUploads.map((item) => ({ kind: 'image' as const, name: item.name })),
    ...items.attachments.map((path) => ({ kind: 'file' as const, name: basename(path) })),
    ...items.attachmentUploads.map((item) => ({ kind: 'file' as const, name: item.name })),
  ];
}

function basename(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

/** Where loading the page before the oldest loaded record stands. */
type EarlierPageStatus = 'idle' | 'loading' | 'failed';

/** The epochs a page request started in; a mismatch on arrival discards it. */
interface PageStamp {
  resetEpoch: number;
  serverEpoch: number;
}

/** The stream ids committed in one generation; replaced when the generation changes. */
interface CommittedStreams {
  generation: number;
  ids: Set<string>;
}

/** The server's machine code for a transcript cursor beyond the head. */
const CURSOR_OUT_OF_RANGE = 'cursor_out_of_range';

export function SupervisorPage({
  overview,
  serverKey = DEFAULT_SERVER_KEY,
  attentionDrafts,
  setAttentionDrafts,
  refreshAttention,
  composeRequest = null,
  onComposeRequestHandled,
  attentionRequest = null,
  newConversationRequest = null,
  onNewConversationRequestHandled,
  entryFocus = false,
}: SupervisorPageProps) {
  const catalogue = useModelCatalogue();
  const [state, setState] = useState<SupervisorState | null>(null);
  const [stateError, setStateError] = useState<CanonicalError | null>(null);
  const [records, setRecords] = useState<SupervisorRecord[]>([]);
  const [transcriptError, setTranscriptError] = useState<CanonicalError | null>(null);
  // The conversation whose newest transcript page last loaded successfully,
  // and whether a snapshot read is in flight. Together they tell an empty
  // conversation apart from history that is still loading or unavailable.
  const [historyConversation, setHistoryConversation] = useState<string | null>(null);
  const [historyReading, setHistoryReading] = useState(true);
  const [provisional, setProvisional] = useState<ReadonlyMap<string, ProvisionalReply>>(
    () => new Map(),
  );
  // The draft text, the hidden error reference attached to it (set by a
  // routed explain, a later one replacing it; cleared by a successful send
  // or by the person emptying the composer), the attachments and the queue
  // all live in the per-server drafts store.
  const drafts = useSupervisorDrafts();
  const entry = useSupervisorDraftEntry(drafts, serverKey);
  const draft = entry.text;
  const errorReference = entry.errorReference;
  const draftItems = entry.items;
  const queue = entry.queue;
  const connection = useConnectionState();
  const connectionServerKey = connection.status === 'ready' ? (connection.serverKey ?? null) : null;
  // Delivery lives at the app root so the queue moves while this page is
  // unmounted; a standalone render feeds a private controller itself.
  const { controller: delivery, standalone } = useSupervisorDelivery(drafts);
  const deliveryState = useDeliverySnapshot(delivery, serverKey);
  const [focusToken, setFocusToken] = useState(0);
  const composerRef = useRef<DescriptionComposerHandle | null>(null);
  const chipTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  // The first-send handoff on screen: the ridges fading and the summit
  // drawing in the margin, for one conversation, once.
  const [handoff, setHandoff] = useState<{ conversationId: string; startedAt: number } | null>(
    null,
  );
  // A record handler outlives renders; it reconciles against the live key.
  const serverKeyRef = useRef(serverKey);
  serverKeyRef.current = serverKey;
  const handledComposeRequest = useRef<number | null>(null);
  const handledNewConversationRequest = useRef<number | null>(null);
  // An open New conversation confirmation: the conversation it was asked
  // for, the /new argument to draft afterwards and the full command to give
  // back if it is cancelled or fails.
  const [resetConfirm, setResetConfirm] = useState<{
    conversationId: string;
    draft?: string;
    command?: string;
  } | null>(null);
  // A New conversation request is on its way; another waits for its outcome.
  const [resetting, setResetting] = useState(false);
  const pageRef = useRef<HTMLElement | null>(null);
  const [stopping, setStopping] = useState(false);
  const [inlineError, setInlineError] = useState<CanonicalError | null>(null);
  // Why the last Queue or Edit could not go through without losing work.
  const [queueRefusal, setQueueRefusal] = useState<SupervisorQueueRefusal | null>(null);
  // Why the last Edit left a queued message where it was.
  const [editRefusal, setEditRefusal] = useState<SupervisorEditRefusal | null>(null);
  // Why the last Send now could not go.
  const [sendNowNote, setSendNowNote] = useState<string | null>(null);
  // The passage an explicit decision jump left from older history, kept for
  // one return; a conversation replacement or reset invalidates it.
  const [decisionReturn, setDecisionReturn] = useState<{
    conversationId: string;
    view: SupervisorReadingView;
    composer: ComposerPlace | null;
  } | null>(null);
  const [decisionNote, setDecisionNote] = useState<string | null>(null);
  // Set by an answer from this page: once its card leaves, focus moves on.
  const focusAfterAnswer = useRef(false);
  const [openSection, setOpenSection] = useState<{
    section: 'model' | 'effort';
    filter: string;
    token: number;
  } | null>(null);
  const [switchChoice, setSwitchChoice] = useState<SupervisorSwitchChoice | null>(null);
  const [attentionBusy, setAttentionBusy] = useState<string | null>(null);
  // Requests answered from this page: hidden at once, before the server's
  // next state confirms they are gone.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const [pinToBottom, setPinToBottom] = useState(0);
  // The reader's place relative to the newest line: following it, or
  // paused above it with a cue once new work arrives below.
  const [following, setFollowing] = useState(true);
  const [newActivity, setNewActivity] = useState(false);
  const jumpRef = useRef<HTMLButtonElement | null>(null);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const [earlierStatus, setEarlierStatus] = useState<EarlierPageStatus>('idle');
  const loadRequest = useRef(0);
  const conversationIdRef = useRef<string | null>(null);
  conversationIdRef.current = state?.conversationId ?? null;
  // The current read model's generation: deltas and requests below it belong
  // to a retired process. Also set by stream state events directly, so an
  // event in the same tick as the state change is already judged by it.
  const generationRef = useRef(0);
  generationRef.current = state?.generation ?? 0;
  // Bumped by every snapshot reload (stream reset or out-of-range cursor) and
  // by every server switch; an earlier-page request compares its stamp.
  const resetEpoch = useRef(0);
  const serverEpoch = useRef(0);
  const earlierRequest = useRef<PageStamp | null>(null);
  // Records the stream delivered while a snapshot reload was in flight, with
  // the conversation each belongs to: a reload that lands on a different
  // conversation (a reset) keeps only that conversation's records.
  const reloadStreamed = useRef<{ conversationId: string; record: SupervisorRecord }[] | null>(
    null,
  );
  const committedStreams = useRef<CommittedStreams>({ generation: -1, ids: new Set() });
  // Counts the stream's state events. A fetched read model is applied only
  // if no stream state arrived while it was in flight: the stream's is newer,
  // and a stale "running" snapshot landing after the turn's idle event would
  // otherwise stick, since nothing follows an idle turn to correct it.
  const streamStateTick = useRef(0);

  const refreshState = useCallback(async () => {
    const tick = streamStateTick.current;
    try {
      const next = await window.agentico.getSupervisorState();
      if (tick !== streamStateTick.current) return;
      setState(next);
      setStateError(null);
      delivery.observeSnapshot(serverKeyRef.current, next);
    } catch {
      // The stream keeps the read model current; a missed refresh is not fatal.
    }
  }, [delivery]);

  /** Remembers committed stream ids, starting a fresh set for a newer generation. */
  const rememberCommitted = useCallback((committed: readonly SupervisorRecord[]) => {
    for (const record of committed) {
      if (record.streamMessageId === undefined) continue;
      if (record.generation > committedStreams.current.generation) {
        committedStreams.current = { generation: record.generation, ids: new Set() };
      }
      if (record.generation === committedStreams.current.generation) {
        committedStreams.current.ids.add(record.streamMessageId);
      }
    }
  }, []);

  /**
   * Snapshots the read model and the newest transcript page. `replace`
   * (after a stream reset) discards what the page held except records the
   * stream delivered meanwhile above the fetched head, and abandons any
   * earlier page in flight; the first load merges, so records that streamed
   * in while it was in flight survive.
   */
  const load = useCallback(
    async (replace: boolean) => {
      const request = ++loadRequest.current;
      const tick = streamStateTick.current;
      const previousConversation = conversationIdRef.current;
      setHistoryReading(true);
      if (replace) {
        resetEpoch.current += 1;
        earlierRequest.current = null;
        reloadStreamed.current = [];
        setEarlierStatus('idle');
      }
      // Start both reads together, but let the initial state unlock the
      // model and composer while a large history is still crossing the wire.
      // Keep reset snapshots atomic so old rows never acquire a new owner.
      const stateRead = window.agentico.getSupervisorState();
      const pageRead = Promise.allSettled([window.agentico.getSupervisorTranscript({})]);
      const [stateResult] = await Promise.allSettled([stateRead]);
      if (request !== loadRequest.current) return;
      const fetchedConversation =
        stateResult.status === 'fulfilled'
          ? stateResult.value.conversationId
          : previousConversation;
      const swapped =
        previousConversation !== null &&
        fetchedConversation !== null &&
        fetchedConversation !== previousConversation;
      const settledPage = replace || swapped ? await pageRead : null;
      if (request !== loadRequest.current) return;
      if (stateResult.status === 'fulfilled') {
        if (tick === streamStateTick.current || swapped) {
          conversationIdRef.current = stateResult.value.conversationId;
          setState(stateResult.value);
          delivery.observeSnapshot(serverKeyRef.current, stateResult.value);
        }
        setStateError(null);
      } else {
        setStateError(parseIpcError(stateResult.reason));
      }
      const [pageResult] = settledPage ?? (await pageRead);
      if (request !== loadRequest.current) return;
      setHistoryReading(false);
      const streamed = reloadStreamed.current ?? [];
      reloadStreamed.current = null;
      if (pageResult.status === 'fulfilled') {
        const fetched = pageResult.value;
        if (replace || swapped) {
          const kept = mergeSnapshotRecords(
            fetched.items,
            fetched.headSeq,
            streamed
              .filter((item) => item.conversationId === fetchedConversation)
              .map((item) => item.record),
          );
          committedStreams.current = { generation: -1, ids: new Set() };
          rememberCommitted(kept);
          setRecords(kept);
          setProvisional(new Map());
        } else {
          rememberCommitted(fetched.items);
          setRecords((current) => mergeRecords(current, fetched.items));
        }
        setHasMoreBefore(fetched.hasMoreBefore);
        setTranscriptError(null);
        setHistoryConversation(fetchedConversation);
      } else {
        setTranscriptError(parseIpcError(pageResult.reason));
      }
    },
    [delivery, rememberCommitted],
  );

  const oldestSeq = records[0]?.seq;

  /**
   * Requests the page before the oldest loaded record. A page that lands
   * after a reset or a server switch is discarded; an out-of-range cursor
   * (the transcript moved under it) re-snapshots silently; any other failure
   * leaves the Retry row in place of the loading row.
   */
  const loadEarlier = useCallback(
    async (retry: boolean) => {
      if (earlierRequest.current !== null || oldestSeq === undefined || !hasMoreBefore) return;
      // A snapshot reload in flight is about to replace the oldest record:
      // a page before the old one would leave a gap.
      if (reloadStreamed.current !== null) return;
      if (earlierStatus === 'failed' && !retry) return;
      const stamp: PageStamp = {
        resetEpoch: resetEpoch.current,
        serverEpoch: serverEpoch.current,
      };
      const current = (): boolean =>
        earlierRequest.current === stamp &&
        stamp.resetEpoch === resetEpoch.current &&
        stamp.serverEpoch === serverEpoch.current;
      earlierRequest.current = stamp;
      setEarlierStatus('loading');
      try {
        const earlier = await window.agentico.getSupervisorTranscript({ before: oldestSeq });
        if (!current()) return;
        earlierRequest.current = null;
        rememberCommitted(earlier.items);
        setRecords((loaded) => mergeRecords(loaded, earlier.items));
        setHasMoreBefore(earlier.hasMoreBefore);
        setEarlierStatus('idle');
      } catch (error) {
        if (!current()) return;
        earlierRequest.current = null;
        if (parseIpcError(error).code === CURSOR_OUT_OF_RANGE) {
          setEarlierStatus('idle');
          void load(true);
          return;
        }
        setEarlierStatus('failed');
      }
    },
    [earlierStatus, hasMoreBefore, load, oldestSeq, rememberCommitted],
  );

  // A server switch abandons any earlier page in flight; the stream's reset
  // that follows the switch re-snapshots the newest page.
  useEffect(() => {
    let serverKey: string | null | undefined;
    const observe = (connection: ConnectionState): void => {
      const next = connection.serverKey ?? null;
      if (next === null) return;
      if (serverKey !== undefined && serverKey !== null && next !== serverKey) {
        serverEpoch.current += 1;
        earlierRequest.current = null;
        committedStreams.current = { generation: -1, ids: new Set() };
        setEarlierStatus('idle');
      }
      serverKey = next;
    };
    const unsubscribe = window.agentico.onConnectionChanged(observe);
    void window.agentico
      .getConnectionStatus()
      .then((connection) => {
        if (serverKey === undefined) observe(connection);
      })
      .catch(() => {
        // The shell surfaces connection failures; paging simply keeps its epoch.
      });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const unsubscribe = window.agentico.onSupervisorEvent((event) => {
      if (event.type === 'reset') {
        void load(true);
        return;
      }
      if (event.type === 'stream-status') return;
      if (event.type === 'record') {
        reloadStreamed.current?.push({
          conversationId: event.conversationId,
          record: event.record,
        });
      }
      const conversationId = conversationIdRef.current;
      if (conversationId !== null && event.conversationId !== conversationId) return;
      if (event.type === 'record') {
        const { record } = event;
        rememberCommitted([record]);
        setRecords((current) => mergeRecords(current, [record]));
        if (record.streamMessageId !== undefined) {
          const committed = streamKey(record.generation, record.streamMessageId);
          setProvisional((current) => {
            if (!current.has(committed)) return current;
            const next = new Map(current);
            next.delete(committed);
            return next;
          });
        }
      } else if (event.type === 'delta') {
        const { delta } = event;
        // A retired generation's text, or a chunk of a message that already
        // committed (a replay or a late chunk), never becomes a row.
        if (event.generation < generationRef.current) return;
        if (
          event.generation === committedStreams.current.generation &&
          committedStreams.current.ids.has(delta.streamMessageId)
        ) {
          return;
        }
        const key = streamKey(event.generation, delta.streamMessageId);
        setProvisional((current) => {
          const known = current.get(key);
          const chunks = new Map(known?.chunks ?? []);
          chunks.set(delta.chunkIndex, delta.text);
          const next = new Map(current);
          next.set(key, {
            streamMessageId: delta.streamMessageId,
            generation: event.generation,
            chunks,
          });
          return next;
        });
      } else if (event.type === 'state') {
        streamStateTick.current += 1;
        generationRef.current = event.state.generation;
        if (event.state.generation !== committedStreams.current.generation) {
          committedStreams.current = { generation: event.state.generation, ids: new Set() };
        }
        setState(event.state);
        setStateError(null);
        // A turn that ended without committing its streamed text (an
        // interrupt) leaves nothing provisional behind.
        if (!isTurnActive(event.state.lifecycle)) setProvisional(new Map());
      } else {
        const { request } = event;
        if (event.generation < generationRef.current) return;
        setState((current) =>
          current === null || current.pendingRequests.some((item) => item.id === request.id)
            ? current
            : { ...current, pendingRequests: [...current.pendingRequests, request] },
        );
      }
    });
    void load(false);
    return () => {
      loadRequest.current += 1;
      unsubscribe();
    };
  }, [load, rememberCommitted]);

  // A standalone render (no app-root controller) feeds its own delivery.
  useEffect(() => {
    if (!standalone) return;
    delivery.attach(serverKey, connectionServerKey);
    return connectDelivery(delivery, serverKey);
  }, [connectionServerKey, delivery, serverKey, standalone]);

  // A delivery's reply merges its committed record at once, unless the
  // conversation it went to was replaced meanwhile.
  useEffect(
    () =>
      delivery.onDelivered((key, conversationId, result) => {
        if (key !== serverKeyRef.current) return;
        if (conversationId === conversationIdRef.current) {
          rememberCommitted([result.record]);
          setRecords((current) => mergeRecords(current, [result.record]));
        }
        void refreshState();
      }),
    [delivery, refreshState, rememberCommitted],
  );

  // Each routed compose request is handled once by its id, so a re-render
  // carrying the same request never replays its draft.
  useEffect(() => {
    if (composeRequest === null || handledComposeRequest.current === composeRequest.id) return;
    handledComposeRequest.current = composeRequest.id;
    if (composeRequest.serverKey !== undefined && composeRequest.serverKey !== serverKey) {
      onComposeRequestHandled?.();
      return;
    }
    drafts.appendDraft(serverKey, composeRequest.draft, composeRequest.errorReference);
    setFocusToken((token) => token + 1);
    onComposeRequestHandled?.();
  }, [composeRequest, drafts, onComposeRequestHandled, serverKey]);

  // The draft belongs to one conversation: when the server's current one
  // differs (a reset elsewhere), the text and attachments carry over and the
  // old queue is kept apart, never sent into the replacement.
  const loadedConversation = state?.conversationId ?? null;
  useEffect(() => {
    if (loadedConversation === null) return;
    drafts.adoptConversation(serverKey, loadedConversation);
  }, [drafts, loadedConversation, serverKey]);

  // On return (a remount or a reload), an unresolved delivery reconciles
  // against the history the page loaded: only a committed record carrying
  // its own key confirms it.
  const awaitingConfirmation =
    entry.inFlight !== null || entry.queue.some((item) => item.clientMessageId !== undefined);
  useEffect(() => {
    if (!awaitingConfirmation) return;
    for (const record of records) {
      if (record.kind !== 'user' || record.clientMessageId === undefined) continue;
      drafts.confirmDelivered(serverKey, record.conversationId, record.clientMessageId);
    }
  }, [awaitingConfirmation, drafts, records, serverKey]);

  // Focus lands after the drafted text commits, so the caret sits at its end.
  useEffect(() => {
    if (focusToken === 0) return;
    composerRef.current?.focus();
  }, [focusToken]);

  // The handoff plays once and leaves; a reduced-motion reader never sees it.
  useEffect(() => {
    if (handoff === null) return;
    const timer = window.setTimeout(() => setHandoff(null), HANDOFF_ECHO_MS);
    return () => window.clearTimeout(timer);
  }, [handoff]);

  // The folded committed history rebuilds only when the records change; a
  // delta recomputes just the provisional tail.
  const committedConversation = useMemo(
    () => supervisorConversationBuilder.committed(records),
    [records],
  );
  // The greeting and the panorama's lighting are frozen together when the
  // page mounts, so neither flips while the empty conversation is on screen;
  // the next mount reads the clock again.
  const [welcome] = useState(() => {
    const now = new Date();
    return { greeting: greetingFor(now), daypart: daypartFor(now) };
  });

  // The message on its way, shown once until its record commits: the drafts
  // store's delivery in flight, so a remount mid-send still shows it. Its
  // idempotency key tells it apart from an earlier message with the same
  // text, and its send time starts the turn clock.
  const inFlight = entry.inFlight;
  const sending = inFlight?.status === 'sending';
  const optimistic = useMemo(() => {
    if (
      inFlight?.status !== 'sending' ||
      inFlight.conversationId !== (state?.conversationId ?? null)
    ) {
      return null;
    }
    const { message } = inFlight;
    if (records.some((record) => record.clientMessageId === message.clientMessageId)) return null;
    return {
      text: message.text,
      attachments: outgoingChips(message.items),
      clientMessageId: message.clientMessageId,
      sentAt: inFlight.sentAt ?? new Date().toISOString(),
    };
  }, [inFlight, records, state?.conversationId]);

  const conversation = useMemo(
    () =>
      supervisorConversationTail(committedConversation, {
        optimistic: optimistic?.text ?? null,
        optimisticAttachments: optimistic?.attachments ?? [],
        provisional: [...provisional.values()],
        backgroundTasks: state?.backgroundTasks,
        activeTurnId: isTurnActive(state?.lifecycle ?? 'stopped')
          ? (records.findLast((record) => record.kind === 'user')?.turnId ?? '')
          : '',
      }),
    [
      committedConversation,
      optimistic,
      provisional,
      state?.lifecycle,
      state?.backgroundTasks,
      records,
    ],
  );

  const lifecycle = state?.lifecycle ?? 'stopped';
  const settings = state?.settings ?? { harness: '', model: '', effort: '' };
  const chosen = settingsChosen(settings);
  const statePendingRequests = state?.pendingRequests;
  const pendingRequests: SupervisorPendingRequest[] = useMemo(
    () => (statePendingRequests ?? []).filter((item) => !answered.has(item.id)),
    [answered, statePendingRequests],
  );
  // Root and delegated requests in one sequence, one form at a time; the
  // inbox's direct choice takes precedence over the oldest.
  const requestSequence = useRequestSequence(
    pendingRequests,
    attentionRequest,
    (item) => unsentAttentionText(item, attentionDrafts),
    state !== null,
  );
  const requestPending = pendingRequests.length > 0;
  const turnActive = isTurnActive(lifecycle);
  // In-flight, failed or foreign-server uploads block Send until removed.
  const uploadsBlocking = [...draftItems.imageUploads, ...draftItems.attachmentUploads].some(
    (item) => isBlockingStagedItem(item, connectionServerKey),
  );
  const composerFilled = draft.trim() !== '' || !draftItemsEmpty(draftItems);
  // Submitting during a turn, while a send is in flight, or while an earlier
  // delivery is unconfirmed queues instead: later sends hold behind it.
  const queues = turnActive || entry.inFlight !== null;
  // Sending waits for a successful read of the current conversation's history,
  // so a message never lands on a conversation the page cannot show.
  const historyReady = state !== null && historyConversation === state.conversationId;
  const historyBlocked = state !== null && !historyReady && transcriptError !== null;
  const conversationKeys = useMemo(() => conversation.map((item) => item.key), [conversation]);
  // Keys a row was known by before: a streamed preview's for its commit,
  // and a tool run's former keys once an earlier page extended it.
  const readingAliases = useMemo(() => {
    const aliases = new Map<string, string>();
    for (const item of conversation) {
      if (item.kind === 'message' && item.streamKey !== undefined) {
        const [generation, ...id] = item.streamKey.split(':');
        aliases.set(`provisional-${generation ?? ''}-${id.join(':')}`, item.key);
      }
      if (item.kind === 'activity') {
        for (const step of item.steps) {
          const former = `activity-${step.key}`;
          if (former !== item.key) aliases.set(former, item.key);
        }
      }
    }
    return aliases;
  }, [conversation]);
  const reading = useSupervisorReading({
    serverKey,
    conversationId: state?.conversationId ?? null,
    generation: state?.generation ?? 0,
    historyReady,
    keys: conversationKeys,
    itemSeqs: committedConversation.itemSeqs ?? [],
    lastSeq: records.at(-1)?.seq ?? 0,
    oldestSeq,
    hasMoreBefore,
    earlierStatus,
    loadEarlier: () => void loadEarlier(false),
    pinToBottom,
    aliases: readingAliases,
    newActivity,
  });
  useEffect(() => {
    if (reading.restoredCue > 0) setNewActivity(true);
  }, [reading.restoredCue]);
  const waitingOnRequest = isWaitingOnRequest(lifecycle);
  // A decision blocks every send: the waiting lifecycle or a live request,
  // whichever arrives first.
  const decisionWaiting = requestPending || waitingOnRequest;
  // The queue's room, keeping one row for an unresolved delivery to return.
  const queueFull = queue.length + (inFlight === null ? 0 : 1) >= SESSION_DRAFT_QUEUE_LIMIT;
  /** Why the composer's Send or Queue cannot go; null when it can (or the draft is empty). */
  const submitBlockedReason =
    state === null
      ? null
      : !chosen
        ? SUPERVISOR_COPY.blockedSetup
        : decisionWaiting
          ? SUPERVISOR_COPY.blockedDecision
          : !historyReady
            ? null
            : uploadsBlocking
              ? STAGED_ITEMS_BLOCK_SUBMIT
              : queues && queueFull && composerFilled
                ? SUPERVISOR_COPY.queueFull
                : null;
  const canSend =
    state !== null &&
    historyReady &&
    chosen &&
    !decisionWaiting &&
    !uploadsBlocking &&
    composerFilled &&
    !(queues && queueFull);
  const askToStopBlocked =
    state === null || !chosen
      ? SUPERVISOR_COPY.blockedSetup
      : decisionWaiting
        ? SUPERVISOR_COPY.blockedDecision
        : lifecycle === 'stopped' || lifecycle === 'failed'
          ? SUPERVISOR_COPY.askToStopNotRunning
          : queueFull
            ? SUPERVISOR_COPY.queueFull
            : null;
  // One line explains why Send or Queue is unavailable for a written draft.
  const blockedNote = historyBlocked
    ? SUPERVISOR_COPY.historyBlocksSend
    : queueRefusal !== null && composerFilled
      ? queueRefusal === 'rows'
        ? SUPERVISOR_COPY.queueFull
        : SUPERVISOR_COPY.queueTooLarge
      : uploadsBlocking || (composerFilled && submitBlockedReason !== null)
        ? submitBlockedReason
        : null;
  /** Why Send now is unavailable on every queued row; null when it is available. */
  const sendNowBlocked =
    queue.length === 0
      ? null
      : decisionWaiting
        ? SUPERVISOR_COPY.blockedDecision
        : state?.pendingChange?.kind === 'harness'
          ? SEND_NOW_REFUSALS['switch-pending']
          : inFlight !== null
            ? SEND_NOW_REFUSALS.unresolved
            : null;
  /** Why the queue's head is not moving on its own, when nothing else explains it. */
  const queueHeldNote =
    queue.length === 0 || inFlight !== null || turnActive || decisionWaiting || state === null
      ? null
      : deliveryState.paused
        ? SUPERVISOR_COPY.queuePaused
        : state.failure !== undefined
          ? SUPERVISOR_COPY.queueHeldFailure
          : deliveryState.missed
            ? SUPERVISOR_COPY.queueMissed
            : !deliveryState.ready &&
                (state.lastTurnOutcome === 'failed' || state.lastTurnOutcome === 'interrupted')
              ? SUPERVISOR_COPY.queueHeldStopped
              : null;
  const placeholderOverride = decisionWaiting
    ? SUPERVISOR_COPY.pendingPlaceholder
    : state !== null && !chosen
      ? SUPERVISOR_COPY.unsetPlaceholder
      : undefined;
  const transcriptWaiting =
    sending || (turnActive && !waitingOnRequest && !requestPending && provisional.size === 0);
  const latestUserRecord = records.findLast((record) => record.kind === 'user');
  // The turn clock starts at the send: the outgoing message's time until its
  // record commits, then the record's, so a remount never restarts it.
  const turnStartedAt = optimistic?.sentAt ?? latestUserRecord?.createdAt;
  // Once the first send handed off, the conversation stays in chat, even if
  // that send was rejected and nothing committed.
  const handedOff = state !== null && entry.handoffConversation === state.conversationId;
  const showWelcome =
    !handedOff &&
    welcomeEligible({
      conversationId: state?.conversationId ?? null,
      historyConversation,
      historyReading,
      historyFailed: transcriptError !== null,
      records: records.length,
      hasMoreBefore,
      outgoing: sending || optimistic !== null || queue.length > 0 || entry.inFlight !== null,
      liveText: provisional.size > 0,
      turnActive,
      awaitingAnswer: requestPending || waitingOnRequest,
    });
  const activityState =
    sending || (turnActive && !waitingOnRequest && !requestPending)
      ? 'working'
      : lifecycle === 'idle' && state?.lastTurnOutcome === 'completed'
        ? 'complete'
        : 'resting';
  const statusInput = {
    lifecycle,
    startingStep: state?.startingStep,
    lastTurnOutcome: state?.lastTurnOutcome ?? 'none',
    interruptedBy: state?.interruptedBy ?? 'none',
    harness: settings.harness,
  } as const;
  const statusLine = supervisorStatusLine(statusInput, sending, requestPending);
  const usableHarnesses = useMemo(
    () =>
      catalogue === null
        ? null
        : supervisorHarnessGroups(catalogue)
            .filter((group) => group.models.length > 0)
            .map((group) => group.harness),
    [catalogue],
  );
  const setupCue = welcomeSetupCue({
    harness: settings.harness,
    model: settings.model,
    harnessLabel: harnessLabel(settings.harness),
    usableHarnesses,
  });
  // The margin's marks, and the first user row while the handoff draws.
  const margin = useMemo(
    () =>
      conversationMargin(conversation, { interruptedFooter: SUPERVISOR_COPY.interruptedFooter }),
    [conversation],
  );
  const marginEcho =
    handoff !== null && handoff.conversationId === state?.conversationId
      ? (() => {
          const first = conversation.find(
            (item) => item.kind === 'message' && item.role === 'user',
          );
          return first === undefined ? null : { key: first.key, startedAt: handoff.startedAt };
        })()
      : null;
  const sendFailure = entry.failure;
  const shownSendFailure =
    sendFailure === null
      ? null
      : sendFailure.uncertain
        ? { ...sendFailure.error, summary: UNCERTAIN_SEND_SUMMARY }
        : sendFailure.error;
  const paused = !sending && isPausedByRestart(statusInput);
  // The launch failure lives in the read model, so its card survives a
  // reload and leaves with the `failed` lifecycle. The sender got the same
  // canonical error; one card says it once.
  const failure = lifecycle === 'failed' ? (state?.failure ?? null) : null;
  const shownInlineError =
    inlineError !== null && failure !== null && inlineError.code === failure.code
      ? null
      : inlineError;

  /**
   * Queues a message at the tail when the session bounds allow it. On
   * refusal nothing is queued and the reason is shown, so the caller keeps
   * the unsent draft and its files.
   */
  const queueMessage = (message: SupervisorQueuedMessage): boolean => {
    const refusal = drafts.enqueue(serverKey, message);
    setQueueRefusal(refusal);
    return refusal === null;
  };

  const send = async (options: { fromButton?: boolean } = {}): Promise<void> => {
    if (runComposerSlashCommand(draft, slashCommands)) {
      drafts.setText(serverKey, '');
      return;
    }
    if (!canSend) return;
    const message: SupervisorQueuedMessage = {
      id: crypto.randomUUID(),
      text: draft.trim(),
      items: draftItems,
      errorReference,
      ...defined('destination', settings.harness === '' ? undefined : settings.harness),
    };
    if (queues) {
      // Only the accepted draft clears; a refused one stays intact.
      if (queueMessage(message)) drafts.clearComposer(serverKey);
      if (options.fromButton === true) composerRef.current?.focus();
      return;
    }
    drafts.clearComposer(serverKey);
    // Typing continues where it was.
    if (options.fromButton === true) composerRef.current?.focus();
    // An explicit send follows its reply once; automatic deliveries and
    // their late acknowledgments leave the reader's choice alone.
    setPinToBottom((token) => token + 1);
    // The first real send of an empty conversation hands the landscape over
    // to the margin, once per conversation.
    const sentIn = state?.conversationId ?? null;
    if (
      showWelcome &&
      sentIn !== null &&
      drafts.claimHandoff(serverKey, sentIn) &&
      !reducedMotion
    ) {
      setHandoff({ conversationId: sentIn, startedAt: Date.now() });
    }
    setInlineError(null);
    // A manual send goes ahead of held items; the queue resumes after the
    // turn it starts completes, not on the idle state already showing.
    await delivery.deliver(serverKey, message, 'composer');
    void refreshState();
  };

  const swapDrafts = (): void => {
    drafts.swapAlternate(serverKey);
    setFocusToken((token) => token + 1);
  };

  const editQueued = (id: string): void => {
    const refusal = drafts.editQueued(serverKey, id);
    setEditRefusal(refusal);
    // Edit never sends: the item waits in the focused composer.
    if (refusal === null) setFocusToken((token) => token + 1);
  };

  const removeQueued = (id: string): void => {
    // Staged references the item held are left to the server's sweep.
    drafts.removeQueued(serverKey, id);
  };

  /**
   * Ask to stop: a visible Supervisor message naming one active task, bound
   * to its server, conversation, process generation and identity. It goes
   * at once when nothing is in the way, queues during a turn, and never
   * touches the person's draft or interrupts the foreground turn.
   */
  const askToStop = (task: SupervisorBackgroundTask): void => {
    if (state === null || askToStopBlocked !== null) return;
    const message: SupervisorQueuedMessage = {
      id: crypto.randomUUID(),
      text: askToStopText(task),
      items: EMPTY_ITEMS,
      errorReference: null,
      ...defined('destination', settings.harness === '' ? undefined : settings.harness),
      task: {
        conversationId: state.conversationId,
        generation: task.generation,
        taskId: task.id,
        providerId: task.providerId,
        title: task.title,
      },
    };
    if (turnActive || inFlight !== null || queue.length > 0) {
      queueMessage(message);
      return;
    }
    void delivery.deliver(serverKey, message, 'queue');
  };

  const copyOrphaned = (text: string): void => {
    void window.agentico.writeClipboardText(text).catch(() => {
      // The message stays listed; the person can copy it again.
    });
  };

  const stop = async (): Promise<void> => {
    if (stopping) return;
    setStopping(true);
    setInlineError(null);
    const tick = streamStateTick.current;
    try {
      const result = await window.agentico.interruptSupervisor();
      if (tick === streamStateTick.current) setState(result.state);
    } catch (error) {
      setInlineError(parseIpcError(error));
    } finally {
      setStopping(false);
    }
  };

  // Escape stops a working turn, exactly as Stop does, when it reaches the
  // page unhandled: the slash and mention lists, the chip popover, the
  // palette and dialogs claim it first by preventing its default. Listening
  // on the window runs after those document- and element-level handlers.
  const stopRef = useRef(stop);
  stopRef.current = stop;
  // Escape stops a starting or running turn once, never one waiting on a
  // decision (Stop stays explicit there).
  const escapeStops = (lifecycle === 'running' || lifecycle === 'starting') && !decisionWaiting;
  useEffect(() => {
    if (!escapeStops) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (event.repeat) return;
      const target = event.target;
      const onPage =
        target === document.body ||
        (target instanceof Node && pageRef.current?.contains(target) === true);
      if (!onPage) return;
      event.preventDefault();
      void stopRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [escapeStops]);

  /**
   * Starts a new conversation: the queue is discarded, the draft text and
   * attachments carry over (or become `nextDraft` from `/new <text>`), and
   * the page swaps to the empty conversation the server returns.
   */
  /** Gives a cancelled or failed /new its command back, beside any newer typing. */
  const restoreCommand = (command: string | undefined): void => {
    if (command === undefined) return;
    const current = drafts.entry(serverKey).text;
    drafts.setText(serverKey, current.trim() === '' ? command : `${current}\n\n${command}`);
  };

  /**
   * Swaps the page to the conversation a reset produced. Only the messages
   * the person saw counted (`acknowledged`) are discarded with the old one.
   */
  const adoptReset = (
    previousConversationId: string,
    next: SupervisorState,
    noop: boolean,
    acknowledged: ReadonlySet<string>,
    nextDraft?: string,
  ): void => {
    drafts.applyLocalReset(
      serverKey,
      { previousConversationId, conversationId: next.conversationId },
      acknowledged,
    );
    if (nextDraft !== undefined) drafts.setText(serverKey, nextDraft);
    // Both unsent drafts stay; the old send errors no longer apply.
    drafts.clearSendErrors(serverKey);
    setResetConfirm(null);
    if (noop) {
      setState(next);
      return;
    }
    conversationIdRef.current = next.conversationId;
    generationRef.current = next.generation;
    committedStreams.current = { generation: -1, ids: new Set() };
    setState(next);
    setRecords([]);
    setProvisional(new Map());
    setAnswered(new Set());
    setHasMoreBefore(false);
    setInlineError(null);
    void load(true);
  };

  /** The queued and unresolved messages a reset confirmed now would discard. */
  const acknowledgedLoss = (): ReadonlySet<string> =>
    new Set([...queue.map((item) => item.id), ...(inFlight === null ? [] : [inFlight.message.id])]);

  const performReset = async (
    acknowledged: ReadonlySet<string>,
    nextDraft?: string,
    command?: string,
  ): Promise<void> => {
    const previousConversationId = state?.conversationId ?? null;
    setResetting(true);
    try {
      const result = await window.agentico.resetSupervisor();
      adoptReset(
        result.previousConversationId,
        result.state,
        result.result === 'noop',
        acknowledged,
        nextDraft,
      );
    } catch (error) {
      const parsed = parseIpcError(error);
      setResetConfirm(null);
      // The reply was lost, not refused: the server may have started the new
      // conversation anyway. Settle that before offering another attempt.
      if (isUncertainSendError(parsed) && previousConversationId !== null) {
        let current: SupervisorState | null = null;
        try {
          current = await window.agentico.getSupervisorState();
        } catch {
          current = null;
        }
        if (current !== null && current.conversationId !== previousConversationId) {
          adoptReset(previousConversationId, current, false, acknowledged, nextDraft);
          return;
        }
        restoreCommand(command);
        setInlineError(
          current === null
            ? {
                ...parsed,
                summary:
                  'The new conversation may or may not have started. Nothing was discarded; reconnect and check before trying again.',
              }
            : {
                ...parsed,
                summary: 'The new conversation did not start. Nothing was discarded; try again.',
              },
        );
        if (current !== null) setState(current);
        return;
      }
      restoreCommand(command);
      setInlineError(parsed);
    } finally {
      setResetting(false);
    }
  };

  /** What starting over would end or discard right now. */
  const resetImpact: SupervisorResetImpact = {
    turnActive,
    queued: queue.length,
    unresolved: inFlight !== null,
    background: (state?.backgroundTasks ?? [])
      .filter(backgroundTaskActive)
      .map((task) => task.title),
    pendingSettings:
      state?.pendingChange === undefined
        ? null
        : state.pendingChange.kind === 'harness'
          ? harnessLabel(state.pendingChange.target.harness)
          : state.pendingChange.kind === 'model'
            ? state.pendingChange.target.model
            : `${state.pendingChange.target.effort || 'Default'} effort`,
  };

  /** The one "New conversation" handler: confirms only when work would be lost. */
  const requestReset = (nextDraft?: string, command?: string): void => {
    if (resetting) {
      restoreCommand(command);
      return;
    }
    if (state !== null && resetNeedsConfirmation(resetImpact)) {
      setResetConfirm({
        conversationId: state.conversationId,
        ...defined('draft', nextDraft),
        ...defined('command', command),
      });
      return;
    }
    void performReset(acknowledgedLoss(), nextDraft, command);
  };

  /** Confirmed: recheck it is still the conversation the person saw, then reset once. */
  const confirmReset = async (): Promise<void> => {
    const pending = resetConfirm;
    if (pending === null || resetting) return;
    if (state?.conversationId !== pending.conversationId) {
      setResetConfirm(null);
      restoreCommand(pending.command);
      setInlineError({
        code: 'conversation_changed',
        class: 'blocking',
        title: 'Conversation changed',
        summary:
          'This conversation was replaced before the new one started. Nothing was discarded; check it and try again.',
      });
      return;
    }
    await performReset(acknowledgedLoss(), pending.draft, pending.command);
  };

  const cancelReset = (): void => {
    restoreCommand(resetConfirm?.command);
    setResetConfirm(null);
  };

  // Each routed "New conversation" (toolbar, palette, Navigate menu) is
  // handled once by its id, after the read model has loaded.
  useEffect(() => {
    if (newConversationRequest === null || state === null) return;
    if (handledNewConversationRequest.current === newConversationRequest.id) return;
    handledNewConversationRequest.current = newConversationRequest.id;
    onNewConversationRequestHandled?.();
    requestReset();
    // requestReset reads the latest render's lifecycle and queue.
  }, [newConversationRequest, onNewConversationRequestHandled, state === null]);

  const sendQueuedNow = (id: string): void => {
    const item = queue.find((candidate) => candidate.id === id);
    if (item === undefined) return;
    // Send now on a row queued for another harness releases just that row
    // to the current one; every other held row stays held.
    const destination = isProviderHeld(item, settings.harness) ? settings.harness : undefined;
    // Send now follows at the click; the stop-first delivery that comes
    // later never overrides a scroll choice made meanwhile.
    setPinToBottom((token) => token + 1);
    setSendNowNote(null);
    void delivery.sendNow(serverKey, id, destination).then((refusal) => {
      if (refusal !== null) setSendNowNote(SEND_NOW_REFUSALS[refusal]);
    });
  };

  /** Resume queue: rows queued for the former harness go to the current one, in order. */
  const resumeQueue = (): void => {
    if (!settingsChosen(settings)) return;
    delivery.resumeQueue(serverKey, settings.harness);
  };

  // Automatic delivery pauses while a switch or reset confirmation is open;
  // a turn completing meanwhile is kept and rechecked on Cancel.
  const confirming = resetConfirm !== null || switchChoice !== null;
  useEffect(() => {
    if (!confirming) return;
    return delivery.pause(serverKey);
  }, [confirming, delivery, serverKey]);

  const commitSettings = async (
    target: Pick<SupervisorSettingsRequest, 'harness' | 'model' | 'effort'>,
  ): Promise<void> => {
    if (state === null) return;
    try {
      if (state.pendingChange !== undefined) {
        const cancelled = await window.agentico.cancelSupervisorPendingChange({
          requestId: state.pendingChange.requestId,
        });
        setState(cancelled);
      }
      const request: SupervisorSettingsRequest = {
        ...target,
        requestId: crypto.randomUUID(),
        expectedGeneration: state.generation,
      };
      const next = await window.agentico.updateSupervisorSettings(request);
      setState(next);
    } catch (error) {
      await refreshState();
      throw error;
    }
  };

  const chooseSwitch = (harness: string, model?: string): void => {
    if (settingsChosen(settings) && harness !== settings.harness && (state?.headSeq ?? 0) > 0) {
      setSwitchChoice({ harness, ...defined('model', model) });
      return;
    }
    void commitSettings({ harness, ...defined('model', model) }).catch((error) =>
      setInlineError(parseIpcError(error)),
    );
  };

  const retrySwitch = async (target: SupervisorSettings): Promise<void> => {
    try {
      await commitSettings(target);
      await send();
    } catch (error) {
      setInlineError(parseIpcError(error));
    }
  };

  const slashCommands: readonly ComposerSlashCommand[] = [
    {
      name: '/model',
      description: 'Change the supervisor model',
      onExecute: (argument) => {
        const query = argument.trim().toLocaleLowerCase();
        const matches = Object.entries(catalogue?.phaseProviderModels.chat ?? {})
          .flatMap(([harness, ids]) =>
            ids.map((id) => ({
              harness,
              model: findCatalogueModel(catalogue, harness, id) ?? { id },
            })),
          )
          .filter(({ model }) =>
            [model.id, model.displayName ?? '', ...(model.aliases ?? [])].some(
              (name) => name.toLocaleLowerCase() === query,
            ),
          );
        if (query !== '' && matches.length === 1) {
          const { harness, model } = matches[0]!;
          if (harness !== settings.harness) chooseSwitch(harness, model.id);
          else {
            const effort =
              settings.effort !== '' &&
              !model.effortCapabilities?.includes(settings.effort as never)
                ? ''
                : settings.effort;
            void commitSettings({ ...settings, model: model.id, effort }).catch((error) =>
              setInlineError(parseIpcError(error)),
            );
          }
        } else setOpenSection({ section: 'model', filter: argument.trim(), token: Date.now() });
      },
    },
    {
      name: '/effort',
      description: 'Change the supervisor effort',
      onExecute: (argument) => {
        const query = argument.trim().toLocaleLowerCase();
        const levels = [
          '',
          ...(findCatalogueModel(catalogue, settings.harness, settings.model)?.effortCapabilities ??
            []),
        ];
        const matched = levels.find((level) => (level === '' ? 'default' : level) === query);
        if (query !== '' && matched !== undefined) {
          void commitSettings({ ...settings, effort: matched }).catch((error) =>
            setInlineError(parseIpcError(error)),
          );
        } else setOpenSection({ section: 'effort', filter: argument.trim(), token: Date.now() });
      },
    },
    {
      name: '/new',
      description: 'Start a new conversation',
      onExecute: (argument) => {
        // The composer clears after a command runs; `<text>` becomes the new
        // conversation's draft once the reset lands, unsent.
        const nextDraft = argument.trim();
        requestReset(
          nextDraft === '' ? undefined : nextDraft,
          nextDraft === '' ? '/new' : `/new ${nextDraft}`,
        );
      },
    },
  ];

  const submitAttention = async (
    item: SupervisorPendingRequest,
    action: AttentionAction,
    options: AttentionSubmitOptions = {},
  ): Promise<void> => {
    if (attentionBusy !== null) return;
    setAttentionBusy(item.id);
    setInlineError(null);
    requestSequence.beginAnswer(item);
    try {
      await runAttentionSubmit(attentionOccurrenceKey(item), action, refreshAttention, {
        collapseOnSuccess: false,
        // Supervisor requests are verified against the conversation's own state.
        verify: false,
        ...options,
      });
      focusAfterAnswer.current = true;
      // Continue down the order from the answered request, wrapping.
      const next = nextInSequence(pendingRequests, item, ownerSequenceKey(item));
      if (next !== null) requestSequence.select(attentionKey(next));
      delivery.resolveRequest(serverKey, item.id);
      setAnswered((current) => new Set(current).add(item.id));
      void refreshState();
    } catch (error) {
      setInlineError(attentionError(error));
    } finally {
      setAttentionBusy(null);
    }
  };

  // The first ordinary entry places focus once, when its content is ready:
  // a pending request's heading, returning history, the setup control or
  // the composer. An explicit compose request, a modal dialog, or the
  // person moving focus first all win; nothing later moves it again.
  const [entryClaimed] = useState(() => entryFocus && claimSupervisorEntry(serverKey));
  const entryPending = useRef(entryClaimed);
  const entryStartFocus = useRef<Element | null>(
    typeof document === 'undefined' ? null : document.activeElement,
  );
  // Identity alone misses focus that leaves and returns to the same control
  // (a palette handing focus back to the shell switcher), so any focus change
  // while the entry is pending counts as the person having moved.
  const entryFocusMoved = useRef(false);
  useEffect(() => {
    if (!entryPending.current) return;
    const onFocusIn = () => {
      entryFocusMoved.current = true;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);
  const entryTarget = entryFocusTarget({
    stateLoaded: state !== null,
    historySettled: historyReady || transcriptError !== null,
    requestPending,
    returning: records.length > 0 || hasMoreBefore,
    chosen,
  });
  useEffect(() => {
    if (!entryPending.current) return;
    if (composeRequest !== null || focusToken > 0) {
      entryPending.current = false;
      return;
    }
    if (entryTarget === null) return;
    entryPending.current = false;
    const active = document.activeElement;
    const moved =
      entryFocusMoved.current ||
      (active !== null && active !== document.body && active !== entryStartFocus.current);
    if (moved || document.querySelector('[aria-modal="true"]') !== null) return;
    const page = pageRef.current;
    if (entryTarget === 'request') {
      const heading = page?.querySelector<HTMLElement>('.supervisor-request__heading');
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView?.({ block: 'nearest' });
    } else if (entryTarget === 'history') {
      page
        ?.querySelector<HTMLElement>('.supervisor-page__transcript')
        ?.focus({ preventScroll: true });
    } else if (entryTarget === 'setup') {
      chipTriggerRef.current?.focus();
    } else {
      composerRef.current?.focus();
    }
  }, [composeRequest, entryTarget, focusToken]);

  /**
   * The decision jump: reveal and focus the first outstanding request's
   * heading without choosing or submitting anything. From older history it
   * first captures the passage and the composer's place for one return.
   * Details still arriving: recheck and say so rather than target a stale
   * or unrelated item.
   */
  const jumpToDecision = (): void => {
    const heading = pageRef.current?.querySelector<HTMLElement>(
      '.supervisor-page__requests .supervisor-request__heading',
    );
    if (heading === null || heading === undefined) {
      setDecisionNote(SUPERVISOR_COPY.requestArriving);
      void refreshState();
      return;
    }
    setDecisionNote(null);
    const view = reading.capture();
    if (!following && view !== null && state !== null) {
      setDecisionReturn({
        conversationId: state.conversationId,
        view,
        composer: composerRef.current?.capture() ?? null,
      });
    }
    heading.scrollIntoView?.({ block: 'start' });
    heading.focus({ preventScroll: true });
  };

  /** The return link: the saved passage, follow mode and composer place, no history entry. */
  const returnFromDecision = (): void => {
    const saved = decisionReturn;
    setDecisionReturn(null);
    if (saved === null) return;
    reading.returnTo(saved.view);
    if (saved.composer !== null) composerRef.current?.restore(saved.composer);
    else composerRef.current?.focus();
  };

  // After an answer, focus the next outstanding heading or, with none left,
  // the return link or the conversation where the outcome shows — only when
  // focus fell to the page (the answered card left), never over newer focus.
  const pendingIds = pendingRequests.map((item) => item.id).join('\u0000');
  useEffect(() => {
    if (!focusAfterAnswer.current) return;
    const active = document.activeElement;
    const page = pageRef.current;
    const orphaned =
      active === null ||
      active === document.body ||
      (page?.querySelector('.supervisor-page__requests')?.contains(active) ?? false);
    if (!orphaned) {
      focusAfterAnswer.current = false;
      return;
    }
    const next = page?.querySelector<HTMLElement>(
      '.supervisor-page__requests .supervisor-request__heading',
    );
    if (next !== null && next !== undefined && pendingIds !== '') {
      if (next.contains(active)) return;
      focusAfterAnswer.current = false;
      next.focus({ preventScroll: true });
      next.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (pendingIds !== '') return;
    focusAfterAnswer.current = false;
    const back = page?.querySelector<HTMLElement>('.supervisor-return__link');
    if (back !== null && back !== undefined) back.focus({ preventScroll: true });
    else
      page
        ?.querySelector<HTMLElement>('.supervisor-page__transcript')
        ?.focus({ preventScroll: true });
  }, [pendingIds]);

  // A replaced or reset conversation retires the return link and its note.
  useEffect(() => {
    setDecisionReturn((current) =>
      current === null || current.conversationId === loadedConversation ? current : null,
    );
    setDecisionNote(null);
  }, [loadedConversation]);
  // The arriving-details note clears once the request can be reached.
  useEffect(() => {
    if (pendingIds !== '') setDecisionNote(null);
  }, [pendingIds]);

  /** Back to the newest line: follow again, retire the strip, keep scrolling by keyboard. */
  const jumpToLatest = (): void => {
    pageRef.current
      ?.querySelector<HTMLElement>('.supervisor-page__transcript')
      ?.focus({ preventScroll: true });
    setNewActivity(false);
    setPinToBottom((token) => token + 1);
  };

  /** From history to the controls after it, leaving the reading position alone. */
  const skipToEnd = (): void => {
    if (jumpRef.current !== null) jumpRef.current.focus({ preventScroll: true });
    else composerRef.current?.focus();
  };

  if (state === null && stateError !== null) {
    return (
      <section
        className="supervisor-page"
        data-welcome={showWelcome}
        aria-label={SUPERVISOR_COPY.title}
        ref={pageRef}
      >
        <div className="supervisor-page__failure">
          <ErrorSurface
            error={stateError}
            variant="compact"
            localAction={retryAction(() => void load(false))}
          />
        </div>
      </section>
    );
  }

  const activeRequest = requestSequence.active as SupervisorPendingRequest | undefined;
  const trailing = requestPending ? (
    <div className="supervisor-page__requests">
      <RequestSequenceHeader state={requestSequence} showHeading={false} />
      {(activeRequest === undefined ? [] : [activeRequest]).map((item) =>
        item.kind === 'permission' ? (
          <div key={`${item.kind}:${item.id}`} className="supervisor-request">
            <RequestHeading kind={item.kind} headingRef={requestSequence.headingRef} />
            <AttentionDetail
              item={item}
              busy={attentionBusy === item.id}
              drafts={attentionDrafts}
              setDrafts={setAttentionDrafts}
              submit={(action, options) => void submitAttention(item, action, options)}
            />
          </div>
        ) : (
          <div
            key={`${item.kind}:${item.id}`}
            className="supervisor-request supervisor-request--question"
          >
            <RequestHeading kind={item.kind} headingRef={requestSequence.headingRef} />
            <QuestionConversationTurn
              item={item}
              busy={attentionBusy === item.id}
              drafts={attentionDrafts}
              setDrafts={setAttentionDrafts}
              onSubmit={() =>
                void submitAttention(item, () =>
                  window.agentico.answerQuestions(questionAnswersRequest(item, attentionDrafts)),
                )
              }
            />
            <QuestionComposer
              item={item}
              busy={attentionBusy === item.id}
              drafts={attentionDrafts}
              setDrafts={setAttentionDrafts}
              onSubmit={() =>
                void submitAttention(item, () =>
                  window.agentico.answerQuestions(questionAnswersRequest(item, attentionDrafts)),
                )
              }
            />
          </div>
        ),
      )}
    </div>
  ) : undefined;

  return (
    <section
      className="supervisor-page"
      data-welcome={showWelcome}
      aria-label={SUPERVISOR_COPY.title}
      ref={pageRef}
    >
      {handoff !== null ? (
        <div className="supervisor-handoff" aria-hidden="true">
          <Horizon />
        </div>
      ) : null}
      <ConversationTranscript
        className={
          showWelcome
            ? 'supervisor-page__transcript supervisor-page__transcript--welcome'
            : 'supervisor-page__transcript'
        }
        ariaLabel="Supervisor conversation"
        assistantName={SUPERVISOR_COPY.title}
        items={conversation}
        waiting={transcriptWaiting}
        activityStartedAt={turnStartedAt}
        turnClock
        liveActivity={{
          key: `${state?.conversationId ?? ''}:${latestUserRecord?.turnId ?? ''}`,
          state: activityState,
        }}
        lastActivityAt={records.at(-1)?.createdAt}
        idleLabel="Working through your message"
        margin={margin}
        marginEcho={marginEcho}
        busy={turnActive && !waitingOnRequest && !requestPending}
        pinToBottomToken={pinToBottom}
        trailing={trailing}
        anchorPrepend
        restore={reading.restore}
        onPositionChange={(position) => {
          reading.onPositionChange(position);
          setFollowing(position.follow);
          if (position.follow) setNewActivity(false);
        }}
        onReaderMove={reading.onReaderMove}
        onNewActivityBelow={() => setNewActivity(true)}
        skipLink={
          showWelcome ? undefined : { label: SUPERVISOR_COPY.skipToEnd, onActivate: skipToEnd }
        }
        disclosures={reading.disclosures}
        onDisclosureChange={reading.onDisclosureChange}
        onNearTop={hasMoreBefore ? () => void loadEarlier(false) : undefined}
        emptyState={
          showWelcome ? (
            <SupervisorWelcome
              overview={overview}
              greeting={welcome.greeting}
              daypart={welcome.daypart}
              prompt={chosen ? WELCOME_QUESTION : setupCue.text}
              setupCue={!chosen}
            />
          ) : null
        }
        top={
          earlierStatus === 'loading' ? (
            <p
              className="conversation__notice conversation__earlier"
              data-tone="neutral"
              data-state="loading"
              role="status"
            >
              <span className="conversation__notice-mark" aria-hidden="true">
                •
              </span>
              <span className="conversation__notice-text">{SUPERVISOR_COPY.loadingEarlier}</span>
            </p>
          ) : earlierStatus === 'failed' ? (
            <p
              className="conversation__notice conversation__earlier"
              data-tone="failed"
              data-state="failed"
              role="status"
            >
              <span className="conversation__notice-mark" aria-hidden="true">
                ✕
              </span>
              <span className="conversation__notice-text">
                {reading.restoreFailed ? READING_COPY.earlierFailed : SUPERVISOR_COPY.earlierFailed}
              </span>
              <button
                type="button"
                className="conversation__notice-toggle"
                onClick={() => void loadEarlier(true)}
              >
                {SUPERVISOR_COPY.retry}
              </button>
            </p>
          ) : null
        }
        status={
          <>
            {state === null ? <p role="status">Loading the supervisor…</p> : null}
            {state !== null && !historyReady && transcriptError === null ? (
              <p role="status" className="supervisor-page__history-status">
                {SUPERVISOR_COPY.loadingHistory}
              </p>
            ) : null}
            {historyReady && transcriptError !== null ? (
              <p className="supervisor-page__history-status" data-tone="stale">
                {SUPERVISOR_COPY.historyStale}
              </p>
            ) : null}
            {transcriptError !== null ? (
              <ErrorSurface
                error={transcriptError}
                variant="compact"
                localAction={retryAction(() => void load(false))}
              />
            ) : null}
          </>
        }
      />
      <div className="supervisor-page__dock">
        {reading.landing !== null ? (
          <p className="conversation__notice" data-tone="neutral" role="status">
            <span className="conversation__notice-mark" aria-hidden="true">
              •
            </span>
            <span className="conversation__notice-text">{READING_COPY[reading.landing]}</span>
            <button
              type="button"
              className="conversation__notice-toggle"
              onClick={reading.dismissLanding}
            >
              {SUPERVISOR_COPY.dismiss}
            </button>
          </p>
        ) : null}
        {decisionReturn !== null ? (
          <p className="supervisor-return">
            <button type="button" className="supervisor-return__link" onClick={returnFromDecision}>
              {SUPERVISOR_COPY.backToReading}
            </button>
          </p>
        ) : null}
        {decisionNote !== null ? (
          <p className="supervisor-composer__blocked" role="status">
            {decisionNote}
          </p>
        ) : null}
        {state?.pendingChange !== undefined ? (
          <div className="supervisor-pending-tray" role="status">
            <span>
              {state.pendingChange.kind === 'harness'
                ? `Switch to ${harnessLabel(state.pendingChange.target.harness)} pending`
                : state.pendingChange.kind === 'model'
                  ? 'Model change pending'
                  : 'Effort change pending'}{' '}
              — applies when{' '}
              {lifecycle === 'starting' ? 'the supervisor is ready' : 'this turn ends'}
            </span>
            <strong>
              {state.pendingChange.kind === 'harness'
                ? `${harnessLabel(state.pendingChange.target.harness)} · ${state.pendingChange.target.model}`
                : state.pendingChange.kind === 'model'
                  ? state.pendingChange.target.model
                  : state.pendingChange.target.effort || 'Default'}
            </strong>
            <button type="button" onClick={() => void stop()}>
              Stop turn &amp; apply
            </button>
            <button
              type="button"
              onClick={() =>
                void window.agentico
                  .cancelSupervisorPendingChange({ requestId: state.pendingChange!.requestId })
                  .then(setState)
                  .catch((error) => setInlineError(parseIpcError(error)))
              }
            >
              Cancel
            </button>
          </div>
        ) : null}
        {deliveryState.notice !== null ? (
          <p className="conversation__notice" data-tone="neutral" role="status">
            <span className="conversation__notice-mark" aria-hidden="true">
              •
            </span>
            <span className="conversation__notice-text">
              {deliveryState.notice.kind === 'task-finished'
                ? `${JSON.stringify(deliveryState.notice.title)} had already finished, so its stop request was skipped.`
                : `${SUPERVISOR_COPY.stopFailed} ${deliveryState.notice.error.summary}`}
            </span>
            <button
              type="button"
              className="conversation__notice-toggle"
              onClick={() => delivery.dismissNotice(serverKey, deliveryState.notice!.id)}
            >
              {SUPERVISOR_COPY.dismiss}
            </button>
          </p>
        ) : null}
        {editRefusal !== null ? (
          <p className="supervisor-composer__blocked" role="status">
            {EDIT_REFUSALS[editRefusal]}
          </p>
        ) : null}
        <SupervisorQueueStrip
          queue={queue}
          harness={settings.harness}
          turnActive={turnActive}
          sendNowBlocked={sendNowBlocked}
          stopFirst={deliveryState.stopFirst}
          note={sendNowNote ?? queueHeldNote}
          onResumeQueue={resumeQueue}
          onEmptied={() => composerRef.current?.focus()}
          unconfirmed={
            entry.inFlight?.status === 'unconfirmed' &&
            entry.inFlight.conversationId === entry.conversationId
              ? entry.inFlight.message
              : null
          }
          onEdit={editQueued}
          onSendNow={sendQueuedNow}
          onRemove={removeQueued}
          onRetryUnconfirmed={() => drafts.retryUnconfirmed(serverKey)}
          onRemoveUnconfirmed={() => drafts.removeUnconfirmed(serverKey)}
        />
        <SupervisorOrphanedStrip
          messages={entry.orphaned}
          onCopy={copyOrphaned}
          onRemove={(id) => drafts.removeOrphaned(serverKey, id)}
        />
        {failure !== null ? (
          <ErrorSurface
            error={
              failure.attemptedSettings !== undefined &&
              failure.attemptedSettings.harness !== settings.harness
                ? {
                    ...failure,
                    summary: `Couldn't switch to ${harnessLabel(failure.attemptedSettings.harness)} — still using ${harnessLabel(settings.harness)}`,
                  }
                : failure
            }
            variant="compact"
            localAction={
              draft.trim() === ''
                ? { label: SUPERVISOR_COPY.retry, disabledReason: SUPERVISOR_COPY.retryNeedsText }
                : {
                    label: SUPERVISOR_COPY.retry,
                    onAction: () =>
                      void (failure.attemptedSettings !== undefined &&
                      failure.attemptedSettings.harness !== settings.harness
                        ? retrySwitch(failure.attemptedSettings)
                        : send()),
                  }
            }
          />
        ) : null}
        {state?.persistFailure !== undefined ? (
          // Independent of lifecycle: a later successful turn does not
          // restore the unsaved history, so only Dismiss or a new
          // conversation removes it.
          <ErrorSurface
            error={state.persistFailure}
            variant="compact"
            localAction={{
              label: SUPERVISOR_COPY.dismiss,
              onAction: () =>
                void window.agentico
                  .dismissSupervisorPersistFailure()
                  .then(setState)
                  .catch((error) => setInlineError(parseIpcError(error))),
            }}
          />
        ) : null}
        {shownInlineError !== null ? (
          <ErrorSurface error={shownInlineError} variant="compact" />
        ) : null}
        {shownSendFailure !== null &&
        !(failure !== null && shownSendFailure.code === failure.code) ? (
          <ErrorSurface error={shownSendFailure} variant="compact" />
        ) : null}
        {entry.alternate !== null ? (
          <section className="supervisor-alternate" aria-label={SUPERVISOR_COPY.alternateLabel}>
            <div className="supervisor-alternate__body">
              <span className="supervisor-alternate__title">
                {entry.alternate.failure === null
                  ? SUPERVISOR_COPY.alternateHeld
                  : SUPERVISOR_COPY.alternateFailed}
              </span>
              <span className="supervisor-alternate__preview" title={entry.alternate.text}>
                {draftPreview(entry.alternate.text, entry.alternate.items)}
              </span>
              {entry.alternate.failure !== null ? (
                <span className="supervisor-alternate__error">
                  {entry.alternate.failure.uncertain
                    ? UNCERTAIN_SEND_SUMMARY
                    : entry.alternate.failure.error.summary}
                </span>
              ) : null}
            </div>
            <div className="supervisor-alternate__actions">
              <button type="button" onClick={swapDrafts}>
                {SUPERVISOR_COPY.swapDrafts}
              </button>
              <button type="button" onClick={() => drafts.discardAlternate(serverKey)}>
                {SUPERVISOR_COPY.discardAlternate}
              </button>
            </div>
          </section>
        ) : null}
        {!following && !showWelcome ? (
          <div className="supervisor-jump">
            <button
              ref={jumpRef}
              type="button"
              className="supervisor-jump__button"
              onClick={jumpToLatest}
            >
              <ChevronDownIcon />
              {SUPERVISOR_COPY.jumpToLatest}
            </button>
            <span className="supervisor-jump__status" role="status">
              {newActivity ? (
                <span className="supervisor-jump__cue">{SUPERVISOR_COPY.newActivity}</span>
              ) : null}
            </span>
          </div>
        ) : null}
        <div className="supervisor-composer">
          <DescriptionComposer
            id="supervisor-composer"
            label={SUPERVISOR_COPY.composerLabel}
            hideLabel
            placeholder={SUPERVISOR_COPY.placeholder}
            placeholderOverride={placeholderOverride}
            value={draft}
            rows={2}
            maxLength={SUPERVISOR_MESSAGE_MAX_CHARS}
            composerRef={composerRef}
            allowUploads
            compactAttachments
            attachmentTargetNoun="message"
            searchRepositories={NO_REPOSITORIES}
            images={draftItems.images}
            attachments={draftItems.attachments}
            imageUploads={draftItems.imageUploads}
            attachmentUploads={draftItems.attachmentUploads}
            repositoryFiles={NO_FILES}
            onValueChange={(value) => {
              drafts.setText(serverKey, value);
              if (value.trim() === '') drafts.setErrorReference(serverKey, null);
            }}
            onImagesChange={(update) => drafts.updateItems(serverKey, 'images', update)}
            onAttachmentsChange={(update) => drafts.updateItems(serverKey, 'attachments', update)}
            onImageUploadsChange={(update) => drafts.updateItems(serverKey, 'imageUploads', update)}
            onAttachmentUploadsChange={(update) =>
              drafts.updateItems(serverKey, 'attachmentUploads', update)
            }
            onRepositoryFilesChange={ignoreUpdate}
            onError={setInlineError}
            onSubmit={() => void send()}
            slashCommands={slashCommands}
            submitDisabled={!canSend}
            footer={
              <>
                {/* Its own line above the controls, so a long reason never
                    squeezes the model chip or the status. */}
                {blockedNote !== null ? (
                  <p
                    id="supervisor-submit-blocked"
                    className="supervisor-composer__blocked"
                    role="status"
                  >
                    {blockedNote}
                  </p>
                ) : null}
                <div className="supervisor-composer__footer">
                  <SupervisorModelChip
                    triggerRef={chipTriggerRef}
                    settings={settings}
                    catalogue={catalogue}
                    onCommit={commitSettings}
                    onSwitch={chooseSwitch}
                    openSection={openSection}
                  />
                  {state !== null ? <SupervisorContextRing usage={state.contextUsage} /> : null}
                  <p
                    className="supervisor-status"
                    role="status"
                    data-testid="supervisor-status"
                    data-lifecycle={lifecycle}
                    data-tone={paused ? 'paused' : undefined}
                  >
                    <span className="supervisor-status__lamp" aria-hidden="true" />
                    <span className="supervisor-status__text">
                      {statusLine}
                      {/* Announced here; the background chip shows it. */}
                      {backgroundWorkSummary(state?.backgroundTasks) === '' ? null : (
                        <span className="sr-only">
                          {` · ${backgroundWorkSummary(state?.backgroundTasks)}`}
                        </span>
                      )}
                    </span>
                  </p>
                  <SupervisorBackgroundWork
                    tasks={state?.backgroundTasks}
                    stopBlockedReason={askToStopBlocked}
                    onStop={askToStop}
                  />
                  {decisionWaiting ? (
                    <button
                      type="button"
                      className="supervisor-composer__decision"
                      onClick={jumpToDecision}
                    >
                      <HandoffMark kind="waiting" />
                      {pendingRequests.length > 1
                        ? `${SUPERVISOR_COPY.goToRequests} (${String(pendingRequests.length)})`
                        : SUPERVISOR_COPY.goToRequest}
                    </button>
                  ) : null}
                  {turnActive ? (
                    // Its own control, never Send's slot: an activation that
                    // spans a state change cannot turn Send or Queue into Stop.
                    <button
                      type="button"
                      className="supervisor-composer__stop"
                      disabled={stopping}
                      onClick={() => void stop()}
                    >
                      <StopIcon className="supervisor-composer__stop-icon" />
                      {SUPERVISOR_COPY.stop}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="supervisor-composer__send"
                    data-action={queues ? 'queue' : 'send'}
                    disabled={!canSend}
                    aria-describedby={
                      blockedNote === null ? undefined : 'supervisor-submit-blocked'
                    }
                    onClick={() => void send({ fromButton: true })}
                  >
                    {queues ? SUPERVISOR_COPY.queue : SUPERVISOR_COPY.send}
                    <span aria-hidden="true"> ↵</span>
                  </button>
                </div>
              </>
            }
          />
        </div>
        {showWelcome ? (
          <div className="starters" role="group" aria-label="Draft a message">
            {STARTERS.map(({ title, icon: Icon, text }) => (
              <button
                key={title}
                className="starter"
                type="button"
                disabled={draft !== ''}
                title={draft ? 'Clear your draft to use a suggestion' : text}
                onClick={() => {
                  drafts.setText(serverKey, text);
                  setFocusToken((token) => token + 1);
                }}
              >
                <Icon />
                {title}
                <ArrowUpRightIcon />
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {resetConfirm !== null ? (
        <SupervisorResetDialog
          impact={resetImpact}
          onCancel={cancelReset}
          onConfirm={confirmReset}
        />
      ) : null}
      {switchChoice !== null ? (
        <SupervisorSwitchDialog
          key={`${switchChoice.harness}:${switchChoice.model ?? ''}`}
          choice={switchChoice}
          catalogue={catalogue}
          lifecycle={lifecycle}
          queued={queue.length}
          onCancel={() => setSwitchChoice(null)}
          onSwitch={async (request) => {
            await commitSettings(request);
            setSwitchChoice(null);
          }}
        />
      ) : null}
    </section>
  );
}

/** A pending request's heading: the amber notch and who has the next move. */
function RequestHeading({
  kind,
  headingRef,
}: {
  kind: SupervisorPendingRequest['kind'];
  headingRef?: (node: HTMLElement | null) => void;
}) {
  return (
    <h3 className="supervisor-request__heading" tabIndex={-1} ref={headingRef}>
      <HandoffMark kind="waiting" />
      {kind === 'permission' ? SUPERVISOR_COPY.waitingPermission : SUPERVISOR_COPY.waitingAnswer}
    </h3>
  );
}
