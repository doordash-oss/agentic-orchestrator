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
 * Pure rules shared by the inbox, the inline request picker and the answer
 * paths: which rows exist, how each is told apart from its lookalikes, who
 * owns it, and which request comes next after one resolves.
 */

import {
  ERROR_CLASS_LABELS,
  attentionOwnerFeatureId,
  isSubagentAttentionItem,
  isSupervisorAttentionItem,
  isSyntheticHelpItem,
  reviewRequestLabel,
  SUPERVISOR_CONTEXT_LABEL,
  type AttentionItem,
} from '../../../../shared/ipc';

export type InboxItem = Exclude<AttentionItem, { kind: 'recovery' }>;
/** The kinds answered in place: everything else is a jump to its own view. */
export type InlineItem = Extract<AttentionItem, { kind: 'permission' | 'questions' | 'help' }>;

/** Review items carry a `review:` id (main/attention.ts builds them). */
export function isReviewAttentionId(id: string | undefined): id is string {
  return id !== undefined && id.startsWith('review:');
}

/** One occurrence's identity: kind and id together, never id alone. */
export function attentionKey(item: Pick<AttentionItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

/**
 * One request occurrence: a help prompt reuses its feature or session
 * address, so its occurrence also carries when it started waiting and its
 * prompt. A replaced prompt at the same address is a new occurrence with a
 * clean draft, and an old reply is never redirected to it.
 */
export function attentionOccurrenceKey(item: Pick<AttentionItem, 'kind' | 'id'> & object): string {
  const base = attentionKey(item);
  if (item.kind !== 'help') return base;
  const help = item as Extract<AttentionItem, { kind: 'help' }>;
  return `${base}@${help.waitingSince}#${fingerprint(help.prompt)}`;
}

/** A short stable fingerprint (FNV-1a), never the text itself. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** The rows the inbox lists: requests only, never recovery or a coordination wait. */
export function inboxItems(items: readonly AttentionItem[]): InboxItem[] {
  return items.filter(
    (item): item is InboxItem => item.kind !== 'recovery' && !isSyntheticHelpItem(item),
  );
}

export function isInlineItem(item: AttentionItem): item is InlineItem {
  return (
    item.kind === 'permission' ||
    item.kind === 'questions' ||
    (item.kind === 'help' && !isSyntheticHelpItem(item))
  );
}

/**
 * Where a request is answered: the Supervisor conversation, a feature (a
 * child pass is its own owner, reached through its parent) or, without
 * either, the inbox itself.
 */
export type AttentionOwner =
  | { kind: 'supervisor' }
  | { kind: 'feature'; featureId: string; parentFeatureId?: string }
  | { kind: 'ownerless' };

export function attentionOwner(item: AttentionItem): AttentionOwner {
  if (item.kind === 'recovery') return { kind: 'ownerless' };
  if (isSupervisorAttentionItem(item)) return { kind: 'supervisor' };
  if (item.featureId === undefined) return { kind: 'ownerless' };
  const parent = 'parentFeatureId' in item ? item.parentFeatureId : undefined;
  return parent === undefined
    ? { kind: 'feature', featureId: item.featureId }
    : { kind: 'feature', featureId: item.featureId, parentFeatureId: parent };
}

/** The sequence a request belongs to: a child pass and its parent never share one. */
export function ownerSequenceKey(item: AttentionItem): string {
  const owner = attentionOwner(item);
  if (owner.kind === 'feature') return `feature:${owner.featureId}`;
  return owner.kind;
}

/** The inline requests of one owner's sequence, in inbox order. */
export function ownerSequence(items: readonly AttentionItem[], sequenceKey: string): InlineItem[] {
  return items.filter(
    (item): item is InlineItem => isInlineItem(item) && ownerSequenceKey(item) === sequenceKey,
  );
}

/** The kind word a row leads with. */
export function attentionKindLabel(item: AttentionItem): string {
  switch (item.kind) {
    case 'questions':
      return item.questions.length === 1 ? 'Question' : 'Questions';
    case 'help':
      return item.waitingKind === 'coordinating' ? 'Agent waiting' : 'Help request';
    case 'permission':
      return 'Permission';
    case 'review':
      return 'Review';
    case 'recovery':
      return 'Recovery';
    case 'error':
      return ERROR_CLASS_LABELS[item.class];
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

const IDENTITY_LIMIT = 80;

function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find((part) => part !== '') ?? '';
  return line.length > IDENTITY_LIMIT ? `${line.slice(0, IDENTITY_LIMIT - 1).trimEnd()}…` : line;
}

/**
 * The short line that tells two otherwise identical rows apart: the tool, the
 * question's heading, the review kind or the error's catalog title. Raw
 * arguments, whole prompts and replies stay in the detail.
 */
export function attentionIdentifyingLine(item: AttentionItem): string {
  switch (item.kind) {
    case 'permission':
      return item.summary === undefined || item.summary.trim() === ''
        ? item.toolName
        : `${item.toolName} · ${firstLine(item.summary)}`;
    case 'questions': {
      const first = item.questions[0];
      const heading = first === undefined ? '' : firstLine(first.header || first.question);
      return item.questions.length > 1
        ? `${heading} (+${item.questions.length - 1} more)`
        : heading;
    }
    case 'help':
      return firstLine(item.prompt) || 'Reply requested';
    case 'review':
      return reviewRequestLabel(item.reviewKind);
    case 'error':
      return firstLine(item.title);
    case 'recovery':
      return 'Recovery work';
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

/**
 * Provenance that separates lookalikes the identifying line cannot: a short
 * session for repeated tool requests, the error's repository or task, and
 * a review's run.
 */
export function attentionProvenance(item: AttentionItem): string | null {
  if (item.kind === 'error') {
    return item.ref.repository ?? item.ref.taskKey ?? null;
  }
  if ((item.kind === 'permission' || item.kind === 'questions') && item.origin === 'child') {
    return item.childSessionId === undefined ? null : `agent ${shortId(item.childSessionId)}`;
  }
  return null;
}

export function shortId(id: string): string {
  const tail = id.includes('.') ? id.slice(id.lastIndexOf('.') + 1) : id;
  return tail.length > 9 ? `${tail.slice(0, 8)}…` : tail;
}

/** The phase a row names, when one is meaningful. */
export function attentionPhase(item: AttentionItem): string | null {
  if (item.kind === 'recovery' || item.kind === 'error') return null;
  if (isSupervisorAttentionItem(item)) return null;
  return 'phase' in item && item.phase !== undefined && item.phase !== '' ? item.phase : null;
}

export interface OwnerLabels {
  featureLabel(featureId: string | undefined): string;
}

/** Who the row belongs to, naming a child pass through its parent. */
export function attentionOwnerLabel(item: AttentionItem, labels: OwnerLabels): string {
  if (item.kind === 'recovery') return 'Recovery';
  if (isSupervisorAttentionItem(item)) return SUPERVISOR_CONTEXT_LABEL;
  const owner = attentionOwnerFeatureId(item);
  if (owner === undefined) return 'No feature';
  const parentLabel = labels.featureLabel(owner);
  if ('parentFeatureId' in item && item.parentFeatureId !== undefined) {
    const passName = item.kind === 'review' ? item.passName : undefined;
    return `${passName ?? 'Child pass'} in ${parentLabel}`;
  }
  return parentLabel;
}

export function isSubagentItem(item: AttentionItem): boolean {
  return isSubagentAttentionItem(item);
}

/**
 * Where focus goes after one row leaves the list: the row now at its
 * place, wrapping to the top, or null when none remain. `previous` is the
 * order before the removal; ids in neither list are ignored.
 */
export function nextRowAfterRemoval(
  previous: readonly string[],
  current: readonly string[],
  removed: string,
): string | null {
  if (current.length === 0) return null;
  const surviving = new Set(current);
  const start = previous.indexOf(removed);
  if (start < 0) return current[0] ?? null;
  for (let step = 1; step <= previous.length; step += 1) {
    const candidate = previous[(start + step) % previous.length]!;
    if (candidate !== removed && surviving.has(candidate)) return candidate;
  }
  return current[0] ?? null;
}

const KIND_RANK: Record<AttentionItem['kind'], number> = {
  recovery: 0,
  permission: 1,
  questions: 2,
  review: 3,
  error: 4,
  help: 5,
};

/** The inbox order: oldest first, then kind, then id (the main process sorts the same way). */
export function compareAttention(a: AttentionItem, b: AttentionItem): number {
  return (
    a.waitingSince.localeCompare(b.waitingSince) ||
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    a.id.localeCompare(b.id)
  );
}

/**
 * The next request to answer on the same owner after `answered` resolved:
 * continue down the refreshed inbox order from where the answered request
 * stood, wrapping to the top, among that owner's inline requests only.
 */
export function nextInSequence(
  refreshed: readonly AttentionItem[],
  answered: AttentionItem,
  sequenceKey: string,
): InlineItem | null {
  const answeredKey = attentionKey(answered);
  const remaining = ownerSequence(refreshed, sequenceKey).filter(
    (item) => attentionKey(item) !== answeredKey,
  );
  if (remaining.length === 0) return null;
  return remaining.find((item) => compareAttention(item, answered) > 0) ?? remaining[0]!;
}
