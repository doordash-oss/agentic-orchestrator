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

import type { SessionTaskActivity, TranscriptMessage } from '../../../../shared/ipc';
import { activityKind, type ActivityStep } from './activitySteps';

/** Upper bound on retained rows; keeps the live preview memory-safe. */
export const MAX_TRANSCRIPT_MESSAGES = 200;

/** Row types that are machinery, never shown as conversation. */
const SUPPRESSED_TYPES = ['usage_update', 'success', 'result', 'system', 'prompt', 'tool_result'];

type ConversationMode = 'chat' | 'assistant-only';

type DelegatedTaskState = 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';

export type DelegatedTaskKind = 'agent' | 'command' | 'monitor';

/** Live view of one delegated task, folded from its lifecycle rows. */
export interface DelegatedTask {
  id: string;
  kind: DelegatedTaskKind;
  state: DelegatedTaskState;
  description?: string;
  taskType?: string;
  lastTool?: string;
  lastPath?: string;
  summary?: string;
  toolUses?: number;
  totalTokens?: number;
  durationMs?: number;
  startedAt?: string;
  finishedAt?: string;
}

/** Providers report background shells and monitors as tasks too. */
export function delegatedTaskKind(taskType: string | undefined): DelegatedTaskKind {
  const type = taskType?.toLocaleLowerCase() ?? '';
  if (type.includes('monitor')) return 'monitor';
  if (type.includes('bash') || type.includes('shell')) return 'command';
  return 'agent';
}

/** The tone of a one-line notice row: a cut turn, a failure, or a caveat. */
export type ConversationNoticeTone = 'interrupted' | 'failed' | 'caveat' | 'neutral';

/** A file a user message carried, shown as a chip under its text. */
export interface ConversationAttachment {
  kind: 'image' | 'file';
  name: string;
}

export type ConversationItem =
  | {
      kind: 'message';
      key: string;
      role: 'user' | 'assistant';
      text: string;
      /** A quiet trailing note on the message, e.g. "Interrupted" for a cut reply. */
      footer?: string;
      /** The message's attachments, one chip each under the text. */
      attachments?: readonly ConversationAttachment[];
      /**
       * A streamed reply's generation-scoped stream identity: its provisional
       * preview and the committed record share it, so the row stays one
       * element (reading position, focus) when the commit replaces it.
       */
      streamKey?: string;
    }
  | {
      kind: 'auto-pick';
      key: string;
      text: string;
    }
  | { kind: 'status'; key: string; text: string }
  | {
      kind: 'file-change';
      key: string;
      change: NonNullable<TranscriptMessage['fileChange']>;
    }
  | {
      /** One run of consecutive tools: its visible steps in order. */
      kind: 'activity';
      key: string;
      steps: ActivityStep[];
    }
  | { kind: 'tasks'; key: string; tasks: DelegatedTask[] }
  | {
      /**
       * An answered permission or question collapsed to one line. Never
       * produced by `buildConversation`: surfaces that keep durable request
       * records (the supervisor transcript) interleave these themselves.
       */
      kind: 'verdict';
      key: string;
      outcome: 'allowed' | 'denied' | 'answered' | 'interrupted';
      text: string;
    }
  | {
      /**
       * A display-only notice in the stream (a turn cut by a restart, a
       * launch failure, a caveat about the session). Like `verdict`, never
       * produced by `buildConversation`; the supervisor interleaves these
       * from its durable marker records.
       */
      kind: 'notice';
      key: string;
      tone: ConversationNoticeTone;
      text: string;
      summary?: string;
      summaryTruncated?: boolean;
    };

/** Stable identity for a row, unique across multi-block responses. */
export function messageKey(entry: Pick<TranscriptMessage, 'index' | 'blockIndex'>): string {
  return `${entry.index}:${entry.blockIndex ?? 0}`;
}

/** Merge incoming rows into an existing set, deduped by composite block key. */
export function reconcileMessages(
  messages: readonly TranscriptMessage[],
  incoming: TranscriptMessage | readonly TranscriptMessage[],
): TranscriptMessage[] {
  const byKey = new Map(messages.map((message) => [messageKey(message), message]));
  for (const message of Array.isArray(incoming) ? incoming : [incoming]) {
    byKey.set(messageKey(message), message);
  }
  return [...byKey.values()]
    .sort(
      (left, right) => left.index - right.index || (left.blockIndex ?? 0) - (right.blockIndex ?? 0),
    )
    .slice(-MAX_TRANSCRIPT_MESSAGES);
}

function isOperational(entry: TranscriptMessage): boolean {
  const type = entry.type.toLocaleLowerCase();
  return (
    entry.tool !== undefined ||
    entry.toolCall !== undefined ||
    entry.task !== undefined ||
    type.includes('tool') ||
    type.includes('task')
  );
}

/** Hidden reasoning is never a conversational message; its text stays redacted. */
function isHiddenReasoning(entry: TranscriptMessage): boolean {
  const type = entry.type.toLocaleLowerCase();
  return entry.redacted === true || type.includes('think') || type.includes('reason');
}

/**
 * A friendly, sanitized label for an operational row.
 * Returns `null` to drop the row, `''` for a label-less activity such as
 * hidden reasoning (never surfaces provider chain-of-thought).
 */
export function activityLabel(entry: TranscriptMessage): string | null {
  const type = entry.type.toLocaleLowerCase();
  if (SUPPRESSED_TYPES.includes(type)) return null;

  // Redaction hides row text, not the server-sanitized tool/task metadata —
  // most live tool rows arrive redacted, so label them before blanking.
  const tool = entry.tool ?? entry.task?.lastToolName;
  if (entry.toolCall?.summary?.trim())
    return `${tool ? friendlyToolName(tool) + ' · ' : ''}${entry.toolCall.summary.trim()}`;
  if (tool !== undefined && tool.trim() !== '') return `Using ${friendlyToolName(tool)}`;
  if (entry.task?.description?.trim()) return entry.task.description.trim();
  if (entry.toolCall?.summary?.trim()) return entry.toolCall.summary.trim();
  if (entry.redacted === true || type.includes('think') || type.includes('reason')) return '';
  if (type === 'read') {
    const target = entry.text?.split(/[\\/]/).at(-1)?.trim();
    return target ? `Reading ${target}` : 'Reading workspace files';
  }
  if (type.includes('tool')) return 'Using a workspace tool';
  if (type.includes('task')) return 'Working on a task';
  return null;
}

function stepKind(entry: TranscriptMessage): ActivityStep['kind'] {
  const tool = entry.tool ?? entry.task?.lastToolName;
  if (tool !== undefined && tool.trim() !== '') return activityKind(tool);
  if (entry.task?.description?.trim()) return 'delegate';
  return 'other';
}

export function friendlyToolName(tool: string): string {
  return tool
    .trim()
    .replaceAll('_', ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLocaleLowerCase();
}

export interface BuildConversationOptions {
  /** `assistant-only` suppresses user turns (feature previews have no operator chat). */
  mode?: ConversationMode;
  initialPrompt?: string;
  optimisticMessage?: string | null;
  /** Durable provider-neutral task snapshots; authoritative over bounded transcript rows. */
  taskActivities?: readonly SessionTaskActivity[];
  /** Structured question currently rendered beside the transcript. */
  suppressQuestion?: { prompt: string; optionLabels: string[] };
}

function normalizedQuestionText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function isWordCharacter(value: string | undefined): boolean {
  return value !== undefined && /[\p{L}\p{N}_]/u.test(value);
}

function codePointAt(value: string, index: number): string | undefined {
  const codePoint = value.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function codePointBefore(value: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previousIndex = index - 1;
  const previousCodeUnit = value.charCodeAt(previousIndex);
  const codePointIndex =
    previousCodeUnit >= 0xdc00 && previousCodeUnit <= 0xdfff ? previousIndex - 1 : previousIndex;
  return codePointAt(value, codePointIndex);
}

function hasLabelBoundaries(text: string, start: number, label: string): boolean {
  const end = start + label.length;
  const hasStartBoundary =
    !isWordCharacter(codePointAt(label, 0)) || !isWordCharacter(codePointBefore(text, start));
  const hasEndBoundary =
    !isWordCharacter(codePointBefore(label, label.length)) ||
    !isWordCharacter(codePointAt(text, end));
  return hasStartBoundary && hasEndBoundary;
}

function matchesPendingQuestion(
  text: string,
  question: NonNullable<BuildConversationOptions['suppressQuestion']>,
): boolean {
  const normalizedText = normalizedQuestionText(text);
  const normalizedPrompt = normalizedQuestionText(question.prompt);
  if (normalizedPrompt !== '' && normalizedText.startsWith(normalizedPrompt)) return true;
  if (!normalizedText.includes('[confidence:')) return false;

  const labels = [
    ...new Set(question.optionLabels.map(normalizedQuestionText).filter((label) => label !== '')),
  ];
  const occupiedRanges: Array<{ start: number; end: number }> = [];
  let distinctMatches = 0;
  for (const label of labels.sort((left, right) => right.length - left.length)) {
    let offset = 0;
    while (offset < normalizedText.length) {
      const start = normalizedText.indexOf(label, offset);
      if (start < 0) break;
      const end = start + label.length;
      const overlaps = occupiedRanges.some((range) => start < range.end && end > range.start);
      if (!overlaps && hasLabelBoundaries(normalizedText, start, label)) {
        occupiedRanges.push({ start, end });
        distinctMatches += 1;
        break;
      }
      offset = start + 1;
    }
    if (distinctMatches >= 2) return true;
  }
  return false;
}

/** Reduce a validated row stream into conversational responses and activity groups. */
export function buildConversation(
  messages: readonly TranscriptMessage[],
  options: BuildConversationOptions = {},
): ConversationItem[] {
  const {
    mode = 'chat',
    initialPrompt,
    optimisticMessage,
    taskActivities = [],
    suppressQuestion,
  } = options;
  const includeUser = mode === 'chat';
  const items: ConversationItem[] = [];
  const tasksById = new Map<string, DelegatedTask>();

  const initial = initialPrompt?.trim();
  const visibleUserMessages = messages.filter(
    (entry) => entry.role.toLocaleLowerCase() === 'user' && entry.text?.trim() !== '',
  );
  if (
    includeUser &&
    initial !== undefined &&
    initial !== '' &&
    !visibleUserMessages.some((entry) => entry.text?.trim() === initial)
  ) {
    items.push({ kind: 'message', key: 'initial-prompt', role: 'user', text: initial });
  }

  for (const entry of messages) {
    if (entry.fileChange !== undefined && entry.fileChange.path?.trim()) {
      items.push({
        kind: 'file-change',
        key: `file-change-${messageKey(entry)}`,
        change: entry.fileChange,
      });
      continue;
    }

    const role = entry.role.toLocaleLowerCase();
    const type = entry.type.toLocaleLowerCase();
    const text = entry.text?.trim();
    if (entry.autoPicked === true && role === 'user' && text !== undefined && text !== '') {
      items.push({
        kind: 'auto-pick',
        key: `auto-pick-${messageKey(entry)}`,
        text: `Option ${autoPickOptionNumber(entry.autoPickQuestion, text)}: ${text}`,
      });
      continue;
    }
    if (type === 'status' && text !== undefined && text !== '') {
      items.push({ kind: 'status', key: `status-${messageKey(entry)}`, text });
      continue;
    }
    // Task lifecycle rows fold into a live task group: `task_started` spawns
    // an entry, `task_progress` updates its current tool in place, and
    // `task_notification` settles it as done or failed.
    const taskId = entry.task?.id?.trim();
    if (entry.task !== undefined && taskId !== undefined && taskId !== '') {
      const known = tasksById.get(taskId);
      const task: DelegatedTask = known ?? { id: taskId, kind: 'agent', state: 'running' };
      if (entry.task.description?.trim()) task.description = entry.task.description.trim();
      if (entry.task.taskType?.trim()) task.taskType = entry.task.taskType.trim();
      if (entry.task.lastToolName?.trim()) task.lastTool = entry.task.lastToolName.trim();
      if (entry.task.lastPath?.trim()) task.lastPath = entry.task.lastPath.trim();
      if (entry.task.toolUses !== undefined) task.toolUses = entry.task.toolUses;
      if (entry.task.totalTokens !== undefined) task.totalTokens = entry.task.totalTokens;
      if (entry.task.durationMs !== undefined) task.durationMs = entry.task.durationMs;
      task.kind = delegatedTaskKind(task.taskType);
      if (type === 'task_notification') {
        const status = entry.task.status?.trim().toLocaleLowerCase() ?? '';
        if (status === 'failed' || status === 'error') task.state = 'failed';
        else if (status === 'cancelled' || status === 'canceled') task.state = 'cancelled';
        else task.state = 'done';
        if (entry.task.summary?.trim()) task.summary = entry.task.summary.trim();
      }
      if (known === undefined) {
        tasksById.set(taskId, task);
        const previous = items.at(-1);
        if (previous?.kind === 'tasks') previous.tasks.push(task);
        else items.push({ kind: 'tasks', key: `tasks-${messageKey(entry)}`, tasks: [task] });
      }
      continue;
    }

    const operational = isOperational(entry);
    const isMessage =
      !isHiddenReasoning(entry) &&
      (role === 'user' || (role === 'assistant' && !operational)) &&
      text !== undefined &&
      text !== '';
    if (isMessage) {
      if (role === 'user' && !includeUser) continue;
      if (
        role === 'assistant' &&
        suppressQuestion !== undefined &&
        matchesPendingQuestion(text as string, suppressQuestion)
      ) {
        continue;
      }
      items.push({
        kind: 'message',
        key: `message-${messageKey(entry)}`,
        role: role === 'user' ? 'user' : 'assistant',
        text: text as string,
      });
      continue;
    }

    const label = activityLabel(entry);
    if (label === null) continue;
    // Hidden reasoning contributes no step and no content.
    const step: ActivityStep[] =
      label === ''
        ? []
        : [
            {
              key: messageKey(entry),
              label,
              kind: entry.type.toLocaleLowerCase() === 'read' ? 'read' : stepKind(entry),
            },
          ];
    const previous = items.at(-1);
    if (previous?.kind === 'activity') {
      previous.steps.push(...step);
    } else {
      items.push({ kind: 'activity', key: `activity-${messageKey(entry)}`, steps: step });
    }
  }

  for (const activity of taskActivities) {
    const known = tasksById.get(activity.taskId);
    const task: DelegatedTask = known ?? { id: activity.taskId, kind: 'agent', state: 'running' };
    if (activity.description?.trim()) task.description = activity.description.trim();
    if (activity.taskType?.trim()) task.taskType = activity.taskType.trim();
    if (activity.lastToolName?.trim()) task.lastTool = activity.lastToolName.trim();
    if (activity.lastPath?.trim()) task.lastPath = activity.lastPath.trim();
    if (activity.summary?.trim()) task.summary = activity.summary.trim();
    if (activity.toolUses !== undefined) task.toolUses = activity.toolUses;
    if (activity.totalTokens !== undefined) task.totalTokens = activity.totalTokens;
    if (activity.durationMs !== undefined) task.durationMs = activity.durationMs;
    task.startedAt = activity.startedAt;
    if (activity.finishedAt !== undefined) task.finishedAt = activity.finishedAt;
    task.kind = delegatedTaskKind(task.taskType);
    if (activity.state === 'running') task.state = 'running';
    else if (activity.state === 'failed') task.state = 'failed';
    else if (activity.state === 'cancelled') task.state = 'cancelled';
    else task.state = 'done';
    if (known !== undefined) continue;

    tasksById.set(activity.taskId, task);
    const lastGroup = [...items].reverse().find((item) => item.kind === 'tasks');
    if (lastGroup?.kind === 'tasks') lastGroup.tasks.push(task);
    else items.push({ kind: 'tasks', key: `tasks-registry-${activity.taskId}`, tasks: [task] });
  }

  const optimistic = optimisticMessage?.trim();
  if (
    includeUser &&
    optimistic !== undefined &&
    optimistic !== '' &&
    !items.some(
      (item) => item.kind === 'message' && item.role === 'user' && item.text === optimistic,
    )
  ) {
    items.push({ kind: 'message', key: 'optimistic-message', role: 'user', text: optimistic });
  }
  return items;
}

function autoPickOptionNumber(question: string | undefined, answer: string): number {
  if (question !== undefined) {
    for (const line of question.split('\n')) {
      const match = line.match(/^\s*(\d+)\.\s+(.+)$/);
      if (match === null) continue;
      const option = match[2]?.trim();
      if (option?.startsWith(answer) || answer.startsWith(option ?? '')) {
        return Number(match[1]);
      }
    }
  }
  return 1;
}
