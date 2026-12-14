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
 * Pure helpers behind the Supervisor page: the copy it shows, how the model
 * catalogue becomes the chip's harness groups, the lifecycle predicates the
 * status line and the Send/Stop morph read, and how durable transcript
 * records plus live deltas become the shared conversation items.
 */
import {
  SUBAGENT_ORIGIN_LABEL,
  type CatalogueModel,
  type EffortLevel,
  type ModelCatalogue,
  type SupervisorLifecycle,
  type SupervisorBackgroundTask,
  type SupervisorMarker,
  type SupervisorRecord,
  type SupervisorSettings,
  type SupervisorState,
  type TranscriptMessage,
} from '../../../../shared/ipc';
import { EFFORT_LABELS } from '../ConfigEditor';
import {
  buildConversation,
  messageKey,
  type ConversationAttachment,
  type ConversationItem,
  type ConversationNoticeTone,
} from '../transcript/conversation';

/** Stable user-visible strings; tests and packaged journeys select by these. */
export const SUPERVISOR_COPY = {
  title: 'Supervisor',
  composerLabel: 'Message the supervisor',
  placeholder: 'Message the supervisor',
  unsetPlaceholder: 'Choose a harness and model to start',
  pendingPlaceholder: 'Respond to the pending request above to continue',
  chipUnset: 'Choose harness and model',
  chipPopover: 'Harness and model',
  chipLocked: 'The harness and model are locked while the supervisor is running.',
  noModels: 'No usable models are available for this harness.',
  noHarnesses: 'No harnesses are available on this server.',
  loadingModels: 'Loading models…',
  effortDefault: 'Default',
  starting: 'Starting supervisor…',
  working: 'Working…',
  waiting: 'Waiting for your response…',
  idle: 'Ready',
  paused: 'Paused — interrupted before restart. Send a message to continue.',
  failed: 'Supervisor failed — Retry',
  retry: 'Retry',
  retryNeedsText: 'Type a message to retry.',
  dismiss: 'Dismiss',
  loadingEarlier: 'Loading earlier messages…',
  loadingHistory: 'Loading the conversation…',
  historyStale: 'Showing the last loaded messages. Newer ones could not be loaded.',
  historyBlocksSend:
    "Sending is paused until this conversation's history loads. Retry above to continue.",
  earlierFailed: "Couldn't load earlier messages",
  interruptedFooter: 'Interrupted',
  interruptedMarker: 'Interrupted before restart',
  launchFailedMarker: 'Supervisor failed to start',
  errorMarker: 'Supervisor error',
  send: 'Send',
  queue: 'Queue',
  stop: 'Stop',
  blockedSetup: 'Choose a harness and model to send.',
  blockedDecision: 'Answer the pending request first. Your draft is kept.',
  queueFull:
    'The queue is full (50 messages). Remove or edit a queued message to make room; this draft is kept.',
  queueTooLarge:
    'This message is too large to keep in the queue with the others. Remove a queued message or shorten this one; it is kept here.',
  askToStopNotRunning:
    'The supervisor is not running. Its background work reports when it restarts.',
  goToRequest: 'Go to request',
  goToRequests: 'Go to requests',
  requestArriving: 'The request details are still arriving. Try again in a moment.',
  backToReading: 'Back to where you were',
  stopFailed: "Couldn't stop the turn. Your draft and queue are kept.",
  queuePaused: 'Queued messages wait while the confirmation is open.',
  queueHeldFailure:
    "Queued messages wait until the supervisor starts. Retry, or use Send now on one when it's ready.",
  queueMissed:
    'A turn may have ended while this window was disconnected, so the queue is waiting. Use Send now to continue.',
  queueHeldStopped:
    "The last turn didn't finish, so the queue is held. Send a message, or use Send now on a queued one.",
  waitingPermission: 'Waiting for your permission',
  waitingAnswer: 'Waiting for your answer',
  alternateLabel: 'Unsent message',
  alternateFailed: 'Not sent',
  alternateHeld: 'Other draft',
  swapDrafts: 'Swap drafts',
  discardAlternate: 'Discard',
  jumpToLatest: 'Jump to latest',
  newActivity: 'New activity below',
  skipToEnd: 'Skip to the end of the conversation',
} as const;

/** "Rebuilding history for <Harness>…" while a launch rebuilds the native session. */
function rebuildingStatus(harness: string): string {
  const label = harnessLabel(harness);
  return label === '' ? 'Rebuilding history…' : `Rebuilding history for ${label}…`;
}

/** The catalogue role whose eligible models a conversation may run on. */
const SUPERVISOR_CATALOGUE_ROLE = 'chat';

const HARNESS_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
};

/** The display name of a harness id: known harnesses by name, others capitalized. */
export function harnessLabel(harness: string): string {
  const known = HARNESS_LABELS[harness.toLocaleLowerCase()];
  if (known !== undefined) return known;
  return harness === '' ? harness : `${harness.charAt(0).toLocaleUpperCase()}${harness.slice(1)}`;
}

interface SupervisorHarnessGroup {
  harness: string;
  label: string;
  /** Chat-eligible models in the server's order; empty means none are usable. */
  models: CatalogueModel[];
}

/**
 * Every detected harness in the catalogue's provider order, each with its
 * chat-eligible models. A harness with nothing eligible stays listed with an
 * empty model list, so the popover can say so instead of hiding it.
 */
export function supervisorHarnessGroups(catalogue: ModelCatalogue): SupervisorHarnessGroup[] {
  const eligibleByHarness = catalogue.phaseProviderModels[SUPERVISOR_CATALOGUE_ROLE] ?? {};
  return catalogue.providerOrder.map((harness) => {
    const known = catalogue.providerModels[harness] ?? [];
    const eligible = eligibleByHarness[harness] ?? [];
    return {
      harness,
      label: harnessLabel(harness),
      models: [...new Set(eligible)].map((id) => known.find((model) => model.id === id) ?? { id }),
    };
  });
}

export function findCatalogueModel(
  catalogue: ModelCatalogue | null,
  harness: string,
  model: string,
): CatalogueModel | undefined {
  return catalogue?.providerModels[harness]?.find(
    (candidate) => candidate.id === model || (candidate.aliases ?? []).includes(model),
  );
}

export function modelLabel(catalogue: ModelCatalogue | null, harness: string, model: string) {
  const displayName = findCatalogueModel(catalogue, harness, model)?.displayName;
  return displayName !== undefined && displayName !== '' ? displayName : model;
}

/** Whether a model filter (case-insensitive substring) matches any of a model's names. */
export function matchesModelFilter(names: readonly string[], filter: string): boolean {
  const needle = filter.trim().toLocaleLowerCase();
  return needle === '' || names.some((name) => name.toLocaleLowerCase().includes(needle));
}

/** An empty effort is the harness default. */
export function effortLabel(effort: string): string {
  if (effort === '') return SUPERVISOR_COPY.effortDefault;
  return EFFORT_LABELS[effort as EffortLevel] ?? effort;
}

export function settingsChosen(settings: SupervisorSettings): boolean {
  return settings.harness !== '' && settings.model !== '';
}

/** "<Harness> <Model> · <Effort>" for committed settings, else the call to choose. */
export function supervisorChipLabel(
  settings: SupervisorSettings,
  catalogue: ModelCatalogue | null,
): string {
  if (!settingsChosen(settings)) return SUPERVISOR_COPY.chipUnset;
  return `${harnessLabel(settings.harness)} ${modelLabel(
    catalogue,
    settings.harness,
    settings.model,
  )} · ${effortLabel(settings.effort)}`;
}

/** A turn is in flight (or launching): Send becomes Stop. */
export function isTurnActive(lifecycle: SupervisorLifecycle): boolean {
  return (
    lifecycle === 'starting' ||
    lifecycle === 'running' ||
    lifecycle === 'waiting_permission' ||
    lifecycle === 'waiting_question'
  );
}

/** A provider process exists: the settings are locked until it ends. */
export function processExists(lifecycle: SupervisorLifecycle): boolean {
  return lifecycle !== 'stopped' && lifecycle !== 'failed';
}

/** The read-model fields the status line and its lamp read. */
export type SupervisorStatusInput = Pick<
  SupervisorState,
  'lifecycle' | 'startingStep' | 'lastTurnOutcome' | 'interruptedBy'
> & { harness: string };

/**
 * True when a server restart cut the last turn and nothing has run since:
 * the conversation is paused, not merely at rest. A turn the person stopped
 * keeps the resting label.
 */
export function isPausedByRestart(status: SupervisorStatusInput): boolean {
  return (
    status.lifecycle === 'stopped' &&
    status.lastTurnOutcome === 'interrupted' &&
    status.interruptedBy === 'shutdown'
  );
}

/** The turn is blocked on the person: a question or permission awaits an answer. */
export function isWaitingOnRequest(lifecycle: SupervisorLifecycle): boolean {
  return lifecycle === 'waiting_permission' || lifecycle === 'waiting_question';
}

/**
 * The status line: rebuilding history outranks starting, which outranks
 * waiting on a pending question or permission (which hides "Working…" while
 * Stop stays live), then working, then a failed launch, then a
 * restart-paused conversation, then the resting label. An in-flight send on
 * a conversation with no process is a launch.
 */
export function supervisorStatusLine(
  status: SupervisorStatusInput,
  sending: boolean,
  requestPending = false,
): string {
  const { lifecycle } = status;
  if (lifecycle === 'starting' && status.startingStep === 'rebuilding') {
    return rebuildingStatus(status.harness);
  }
  if (lifecycle === 'starting' || (sending && !processExists(lifecycle))) {
    return SUPERVISOR_COPY.starting;
  }
  if (isWaitingOnRequest(lifecycle) || (requestPending && isTurnActive(lifecycle))) {
    return SUPERVISOR_COPY.waiting;
  }
  if (isTurnActive(lifecycle) || sending) return SUPERVISOR_COPY.working;
  if (lifecycle === 'failed') return SUPERVISOR_COPY.failed;
  if (isPausedByRestart(status)) return SUPERVISOR_COPY.paused;
  return SUPERVISOR_COPY.idle;
}

/** Streamed text for one assistant message that has not committed yet. */
export interface ProvisionalReply {
  streamMessageId: string;
  generation: number;
  chunks: ReadonlyMap<number, string>;
}

function provisionalText(reply: ProvisionalReply): string {
  return [...reply.chunks.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, text]) => text)
    .join('');
}

/** Adds records to a seq-ordered list, deduplicated by seq (the newest copy wins). */
export function mergeRecords(
  current: readonly SupervisorRecord[],
  incoming: readonly SupervisorRecord[],
): SupervisorRecord[] {
  if (incoming.length === 0) return [...current];
  const bySeq = new Map(current.map((record) => [record.seq, record]));
  for (const record of incoming) bySeq.set(record.seq, record);
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

/**
 * The records a snapshot reload keeps: the fetched page, plus records the
 * stream delivered while the fetch was in flight whose seq lies above the
 * page's head (the page could not have seen them). A streamed record at or
 * below the head is replaced by the fetched copy.
 */
export function mergeSnapshotRecords(
  page: readonly SupervisorRecord[],
  headSeq: number,
  streamed: readonly SupervisorRecord[],
): SupervisorRecord[] {
  return mergeRecords(
    page,
    streamed.filter((record) => record.seq > headSeq),
  );
}

/** Generation-scoped identity of a streamed assistant message. */
export function streamKey(generation: number, streamMessageId: string): string {
  return `${String(generation)}:${streamMessageId}`;
}

function isRequestRecord(record: SupervisorRecord): boolean {
  return record.kind === 'permission' || record.kind === 'question';
}

function verdictText(record: SupervisorRecord, requestedSummary: string | undefined): string {
  const request = record.request!;
  if (request.origin === 'child') return subagentVerdictText(record, requestedSummary);
  // A request the restart cut was never answered: name what it was for.
  if (request.outcome === 'interrupted') {
    return `Interrupted · ${record.kind === 'question' ? 'Question' : request.toolName}`;
  }
  const summary = request.summary ?? requestedSummary;
  const detail = summary !== undefined && summary.trim() !== '' ? ` · ${summary.trim()}` : '';
  if (record.kind === 'question') {
    return detail === '' ? 'Answered the question' : `Answered${detail}`;
  }
  const verb = request.outcome === 'allowed' ? 'Allowed' : 'Denied';
  return `${verb} ${request.toolName}${detail}`;
}

/**
 * A sub-agent's verdict reads as dot-separated facts — what happened, to
 * what, who asked — so the origin sits in the same rhythm as the tool:
 * "Allowed · Bash · Sub-agent · make test".
 */
function subagentVerdictText(
  record: SupervisorRecord,
  requestedSummary: string | undefined,
): string {
  const request = record.request!;
  const subject = record.kind === 'question' ? 'Question' : request.toolName;
  const verb =
    request.outcome === 'interrupted'
      ? 'Interrupted'
      : record.kind === 'question'
        ? 'Answered'
        : request.outcome === 'allowed'
          ? 'Allowed'
          : 'Denied';
  const parts = [verb, subject, SUBAGENT_ORIGIN_LABEL];
  const summary = (request.summary ?? requestedSummary)?.trim();
  if (request.outcome !== 'interrupted' && summary !== undefined && summary !== '') {
    parts.push(summary);
  }
  return parts.join(' · ');
}

function verdictOutcome(
  record: SupervisorRecord,
): 'allowed' | 'denied' | 'answered' | 'interrupted' {
  const outcome = record.request?.outcome;
  if (outcome === 'interrupted') return 'interrupted';
  if (record.kind === 'question') return 'answered';
  return outcome === 'allowed' ? 'allowed' : 'denied';
}

const NOTICE_TONES: Readonly<Record<SupervisorMarker['marker'], ConversationNoticeTone>> = {
  interrupted: 'interrupted',
  error: 'failed',
  history_not_restored: 'caveat',
  permission_restricted: 'caveat',
  settings_changed: 'neutral',
  harness_change: 'neutral',
  settings_reverted: 'caveat',
  compacted: 'neutral',
  transcript_recovered: 'caveat',
};

/** The one-line copy of a marker; the interrupted notice reads the same whatever the server wrote. */
export function markerNoticeText(marker: SupervisorMarker): string {
  const text = marker.text.trim();
  switch (marker.marker) {
    case 'interrupted':
      return SUPERVISOR_COPY.interruptedMarker;
    case 'error':
      // Only launch failures get the launch label; persistence and settings
      // errors already carry operation-specific text from the server.
      if (marker.code !== 'supervisor_launch_failed') {
        return text === '' ? SUPERVISOR_COPY.errorMarker : text;
      }
      return text === ''
        ? SUPERVISOR_COPY.launchFailedMarker
        : `${SUPERVISOR_COPY.launchFailedMarker} · ${text}`;
    case 'compacted':
      return marker.code === 'checkpoint_unavailable'
        ? 'Conversation compacted · history checkpoint unavailable'
        : 'Conversation compacted';
    default:
      return text;
  }
}

/** A record's attachments as transcript chips (display name and kind only). */
function recordAttachmentChips(record: SupervisorRecord): ConversationAttachment[] {
  return (record.attachments ?? []).map((attachment) => ({
    kind: attachment.kind,
    name: attachment.name,
  }));
}

interface SupervisorConversationOptions {
  backgroundTasks?: readonly SupervisorBackgroundTask[];
  /** The just-sent text, shown until its committed record arrives. */
  optimistic?: string | null;
  /** The just-sent message's attachments, chips under the optimistic row. */
  optimisticAttachments?: readonly ConversationAttachment[];
  provisional?: readonly ProvisionalReply[];
  activeTurnId?: string;
}

/** The folded committed history plus the stream ids it already holds. */
interface CommittedConversation {
  items: readonly ConversationItem[];
  itemTurns?: readonly string[];
  itemGenerations?: readonly number[];
  /** The seq of the first record each item was built from, index-aligned with `items`. */
  itemSeqs?: readonly number[];
  /** `streamKey(generation, streamMessageId)` of every committed assistant record. */
  committedStreams: ReadonlySet<string>;
}

/**
 * Projects committed records into the shared conversation items: content
 * records run through the existing builder one turn at a time (so finished
 * turns fold behind its activity labels), resolved permission and question
 * records collapse to one-line verdicts at their place in the stream, and
 * requested-stage records render nothing — a live request is the pending
 * card below the transcript, and its verdict replaces it once answered.
 * Marker records become one-line notices; an interrupted marker also marks
 * the newest assistant message of its turn with an "Interrupted" footer.
 */
function buildCommittedConversation(records: readonly SupervisorRecord[]): CommittedConversation {
  const requestedSummaries = new Map<string, string>();
  for (const record of records) {
    if (record.kind === 'note' || record.kind === 'checkpoint') continue;
    const summary = record.request?.summary;
    if (record.request?.stage === 'requested' && summary !== undefined) {
      requestedSummaries.set(record.request.requestId, summary);
    }
  }

  const items: ConversationItem[] = [];
  // The turn each item belongs to, index-aligned with `items`.
  const itemTurns: string[] = [];
  const itemGenerations: number[] = [];
  const itemSeqs: number[] = [];
  let segmentGeneration = 0;
  let segmentSeq = 0;
  // Permission verdicts split transcript segments. Keep one task group across
  // those seams, updating its original row when the task reports again.
  const tasks = new Map<string, Extract<ConversationItem, { kind: 'tasks' }>['tasks'][number]>();
  const push = (
    turnId: string,
    produced: readonly ConversationItem[],
    seq: number = segmentSeq,
  ): void => {
    for (const item of produced) {
      if (item.kind === 'tasks') {
        item.tasks = item.tasks.filter((task) => {
          const key = `${segmentGeneration}:${task.id}`;
          const previous = tasks.get(key);
          if (previous !== undefined) {
            Object.assign(previous, task);
            return false;
          }
          tasks.set(key, task);
          return true;
        });
        if (item.tasks.length === 0) continue;
      }
      items.push(item);
      itemTurns.push(turnId);
      itemGenerations.push(segmentGeneration);
      itemSeqs.push(seq);
    }
  };
  let segment: TranscriptMessage[] = [];
  let segmentTurn = '';
  // A user message row's key -> its record's attachment chips. The record's
  // text is the visible text only; the chips stand for the attachments.
  const attachmentsByKey = new Map<string, readonly ConversationAttachment[]>();
  // An assistant reply row's key -> the stream identity its record committed.
  const streamByKey = new Map<string, string>();
  const flush = (): void => {
    if (segment.length === 0) return;
    push(
      segmentTurn,
      buildConversation(segment, { mode: 'chat' }).map((item) => {
        if (item.kind !== 'message') return item;
        const attachments = attachmentsByKey.get(item.key);
        const stream = streamByKey.get(item.key);
        return {
          ...item,
          ...(attachments === undefined ? {} : { attachments }),
          ...(stream === undefined ? {} : { streamKey: stream }),
        };
      }),
    );
    segment = [];
  };
  const footInterrupted = (turnId: string): void => {
    if (turnId === '') return;
    for (let index = items.length - 1; index >= 0 && itemTurns[index] === turnId; index -= 1) {
      const item = items[index];
      if (item?.kind === 'message' && item.role === 'assistant') {
        items[index] = { ...item, footer: SUPERVISOR_COPY.interruptedFooter };
        return;
      }
    }
  };
  for (const record of records) {
    if (record.kind === 'note' || record.kind === 'checkpoint') continue;
    if (record.kind === 'marker') {
      flush();
      const marker = record.marker;
      if (marker === undefined) continue;
      if (marker.marker === 'interrupted') footInterrupted(record.turnId);
      const text = markerNoticeText(marker);
      if (text === '') continue;
      push(
        record.turnId,
        [
          {
            kind: 'notice',
            key: `notice-${record.seq}`,
            tone: marker.code === 'checkpoint_unavailable' ? 'caveat' : NOTICE_TONES[marker.marker],
            text,
            ...(marker.marker === 'compacted' &&
            marker.summary !== undefined &&
            marker.summary !== ''
              ? { summary: marker.summary, summaryTruncated: marker.truncated }
              : {}),
          },
        ],
        record.seq,
      );
      continue;
    }
    if (!isRequestRecord(record)) {
      const chips = record.kind === 'user' ? recordAttachmentChips(record) : [];
      if (chips.length > 0) {
        const visible = record.messages.find(
          (message) =>
            message.role.toLocaleLowerCase() === 'user' && (message.text?.trim() ?? '') !== '',
        );
        if (visible === undefined) {
          // An attachments-only message: its row is the chips alone.
          flush();
          push(
            record.turnId,
            [
              {
                kind: 'message',
                key: `message-attachments-${String(record.seq)}`,
                role: 'user',
                text: '',
                attachments: chips,
              },
            ],
            record.seq,
          );
          continue;
        }
        attachmentsByKey.set(`message-${messageKey(visible)}`, chips);
      }
      if (record.streamMessageId !== undefined) {
        const reply = record.messages.find(
          (message) =>
            message.role.toLocaleLowerCase() === 'assistant' && (message.text?.trim() ?? '') !== '',
        );
        if (reply !== undefined) {
          streamByKey.set(
            `message-${messageKey(reply)}`,
            streamKey(record.generation, record.streamMessageId),
          );
        }
      }
      if (record.turnId !== segmentTurn || record.generation !== segmentGeneration) flush();
      if (segment.length === 0) segmentSeq = record.seq;
      segmentGeneration = record.generation;
      segmentTurn = record.turnId;
      segment.push(...record.messages);
      continue;
    }
    const request = record.request;
    if (request === undefined || request.stage !== 'resolved') continue;
    flush();
    push(
      record.turnId,
      [
        {
          kind: 'verdict',
          key: `verdict-${record.seq}`,
          outcome: verdictOutcome(record),
          text: verdictText(record, requestedSummaries.get(request.requestId)),
        },
      ],
      record.seq,
    );
  }
  flush();

  const committedStreams = new Set(
    records.flatMap((record) =>
      record.streamMessageId === undefined
        ? []
        : [streamKey(record.generation, record.streamMessageId)],
    ),
  );
  return { items, itemTurns, itemGenerations, itemSeqs, committedStreams };
}

/**
 * The committed-history builder, called through this object so the page's
 * memoization (rebuild only when the records array changes) is observable.
 */
export const supervisorConversationBuilder = {
  committed: buildCommittedConversation,
};

/**
 * Appends the live tail to a folded committed history: provisional replies
 * (keyed by generation and stream id, hidden once that generation committed
 * the stream) and the optimistic user row. Cheap: a delta recomputes only this.
 */
export function supervisorConversationTail(
  committed: CommittedConversation,
  options: SupervisorConversationOptions = {},
): ConversationItem[] {
  const taskStates = new Map(
    (options.backgroundTasks ?? [])
      .filter((task) => task.kind !== 'scheduled')
      .map((task) => [`${task.generation}:${task.providerId}`, task]),
  );
  const items: ConversationItem[] = committed.items.map((item, index) => {
    if (item.kind !== 'tasks') return item;
    return {
      ...item,
      tasks: item.tasks.map((task) => {
        const background = taskStates.get(`${committed.itemGenerations?.[index]}:${task.id}`);
        if (background !== undefined) {
          const state =
            background.state === 'completed'
              ? 'done'
              : background.state === 'stopped'
                ? 'cancelled'
                : background.state === 'failed'
                  ? 'failed'
                  : background.state === 'interrupted'
                    ? 'unknown'
                    : 'running';
          const settled = state === 'done' || state === 'failed' || state === 'cancelled';
          return {
            ...task,
            kind: background.kind === 'monitor' ? 'monitor' : task.kind,
            state: state as typeof task.state,
            ...(background.startedAt === '' ? {} : { startedAt: background.startedAt }),
            ...(settled && background.updatedAt !== '' ? { finishedAt: background.updatedAt } : {}),
          };
        }
        return task.state === 'running' &&
          options.activeTurnId !== undefined &&
          committed.itemTurns?.[index] !== options.activeTurnId
          ? { ...task, state: 'unknown' as const }
          : task;
      }),
    };
  });
  for (const reply of options.provisional ?? []) {
    if (committed.committedStreams.has(streamKey(reply.generation, reply.streamMessageId))) {
      continue;
    }
    const text = provisionalText(reply);
    if (text.trim() === '') continue;
    items.push({
      kind: 'message',
      key: `provisional-${String(reply.generation)}-${reply.streamMessageId}`,
      role: 'assistant',
      text,
      streamKey: streamKey(reply.generation, reply.streamMessageId),
    });
  }

  const optimistic = options.optimistic?.trim();
  const optimisticAttachments = options.optimisticAttachments ?? [];
  if (optimistic !== undefined && (optimistic !== '' || optimisticAttachments.length > 0)) {
    items.push({
      kind: 'message',
      key: 'optimistic-message',
      role: 'user',
      text: optimistic,
      ...(optimisticAttachments.length === 0 ? {} : { attachments: optimisticAttachments }),
    });
  }
  return items;
}
