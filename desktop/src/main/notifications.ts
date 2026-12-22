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

import { Notification } from 'electron';
import { attentionClickOccurrence, type ActionableAttentionKind } from '../shared/attentionClick';
import { redactText } from '../shared/errors';
import type { AttentionItem, AttentionSnapshot } from '../shared/ipc';
import {
  attentionOwnerFeatureId,
  ERROR_CLASS_LABELS,
  isSupervisorAttentionItem,
  isSyntheticHelpItem,
  LOOK_REVIEW_KIND,
  PICK_A_LOOK,
  SUPERVISOR_CONTEXT_LABEL,
} from '../shared/ipc';

type ActionableAttentionItem = Exclude<AttentionItem, { kind: 'recovery' }>;

/** The longest notification body any platform is handed. */
export const NOTIFICATION_BODY_LIMIT = 180;
export const GENERIC_ATTENTION_BODY = 'Agentico needs attention.';

export interface NotificationHandle {
  show(): void;
  on(event: 'click', listener: () => void): void;
}

export interface NotificationSink {
  isSupported(): boolean;
  create(options: { title: string; body: string }): NotificationHandle;
}

export const electronNotificationSink: NotificationSink = {
  isSupported: () => Notification.isSupported(),
  create: (options) => new Notification(options),
};

/**
 * What one delivered notification remembers about its request: the server
 * and connection generation it was read on, and the request's kind, id and
 * occurrence fingerprint. Nothing a click carries can be read back into a
 * prompt, answer or argument.
 */
export interface AttentionNotice {
  readonly noticeId: string;
  readonly serverKey: string;
  readonly generation: number;
  readonly kind: ActionableAttentionKind;
  readonly id: string;
  readonly occurrence: string;
}

interface DeliveredNotice extends AttentionNotice {
  /** A review's own feature (the child for a child review); never sent anywhere. */
  readonly reviewFeatureId?: string;
}

interface AttentionNotificationCoordinatorDeps {
  sink: NotificationSink;
  shouldNotify(): boolean;
  /** A notification was clicked; main decides what the click may still do. */
  activate(notice: AttentionNotice): void;
  makeNoticeId(): string;
}

export interface AttentionNotificationRead {
  /** The server and connection generation the snapshot was read from. */
  serverKey: string;
  generation: number;
  previewEnabled: boolean;
  featureLabel(featureId: string): string;
}

/**
 * Snapshot-only native notification coordinator. It never consumes raw
 * stream records or prompt payloads: pending occurrences come from
 * AttentionSnapshot, scoped to the server they were read on.
 *
 * - Each pending occurrence alerts once per server for the app session, so
 *   re-reads, reloads and switching away and back stay quiet.
 * - An occurrence leaves the history only when a complete read of its own
 *   server confirms it gone; that also expires every click on it. A review
 *   whose child detail read failed is inconclusive, not gone.
 * - A suppressed alert (focused window, unsupported platform) is never
 *   recorded, so a later qualifying read can still deliver it.
 */
export class AttentionNotificationCoordinator {
  private readonly delivered = new Map<string, Map<string, DeliveredNotice>>();

  constructor(private readonly deps: AttentionNotificationCoordinatorDeps) {}

  update(snapshot: AttentionSnapshot, read: AttentionNotificationRead): void {
    // Synthetic help items are inline status, not a request — never notify.
    const pending = snapshot.items.filter(
      (item): item is ActionableAttentionItem =>
        item.kind !== 'recovery' && !isSyntheticHelpItem(item),
    );
    const history = this.historyFor(read.serverKey);
    const pendingOccurrences = new Set(pending.map(attentionClickOccurrence));
    const unverified = new Set(snapshot.unverifiedFeatureIds ?? []);
    for (const [occurrence, notice] of history) {
      if (pendingOccurrences.has(occurrence)) continue;
      // A failed child review read cannot prove the review is gone.
      if (notice.reviewFeatureId !== undefined && unverified.has(notice.reviewFeatureId)) continue;
      history.delete(occurrence);
    }

    if (!this.deps.shouldNotify() || !this.deps.sink.isSupported()) {
      return;
    }

    for (const item of pending) {
      const occurrence = attentionClickOccurrence(item);
      if (history.has(occurrence)) continue;
      const notice: AttentionNotice = {
        noticeId: this.deps.makeNoticeId(),
        serverKey: read.serverKey,
        generation: read.generation,
        kind: item.kind,
        id: item.id,
        occurrence,
      };
      history.set(
        occurrence,
        item.kind === 'review' ? { ...notice, reviewFeatureId: item.featureId } : notice,
      );
      const notification = this.deps.sink.create({
        title: 'Agentico',
        body: read.previewEnabled ? previewBody(item, read.featureLabel) : GENERIC_ATTENTION_BODY,
      });
      notification.on('click', () => {
        this.deps.activate(notice);
      });
      notification.show();
    }
  }

  /**
   * True while `notice` is still the delivered alert for a pending
   * occurrence: a confirmed disappearance or a recurrence after one makes
   * every earlier click on it stale.
   */
  isCurrent(notice: Pick<AttentionNotice, 'noticeId' | 'serverKey' | 'occurrence'>): boolean {
    return (
      this.delivered.get(notice.serverKey)?.get(notice.occurrence)?.noticeId === notice.noticeId
    );
  }

  /** Forgets every delivery; test hooks only. */
  reset(): void {
    this.delivered.clear();
  }

  private historyFor(serverKey: string): Map<string, DeliveredNotice> {
    let history = this.delivered.get(serverKey);
    if (history === undefined) {
      history = new Map();
      this.delivered.set(serverKey, history);
    }
    return history;
  }
}

function previewBody(
  item: ActionableAttentionItem,
  featureLabel: (featureId: string) => string,
): string {
  const owner = attentionOwnerFeatureId(item);
  // Supervisor requests have no owning feature; they read as the Supervisor.
  const location = isSupervisorAttentionItem(item)
    ? SUPERVISOR_CONTEXT_LABEL
    : owner === undefined
      ? 'Runtime'
      : featureLabel(owner);
  if (item.kind === 'review' && item.reviewKind === LOOK_REVIEW_KIND) {
    return redactText(`${PICK_A_LOOK} for ${location}`).slice(0, NOTIFICATION_BODY_LIMIT);
  }
  const summary = previewSummary(item);
  // The whole body is redacted before the cap, so a secret split by the
  // cap can never leave a recognisable prefix behind.
  return redactText(`${attentionTypeLabel(item)} · ${location}${summary}`).slice(
    0,
    NOTIFICATION_BODY_LIMIT,
  );
}

function previewSummary(item: ActionableAttentionItem): string {
  switch (item.kind) {
    case 'permission':
      return item.toolName === '' ? '' : ` · ${item.toolName}`;
    case 'questions':
      return item.questions[0]?.header === undefined ? '' : ` · ${item.questions[0].header}`;
    case 'help':
      // Synthetic ('coordinating') items are filtered before notifying.
      return ' · Help request';
    case 'review':
      return ` · ${item.reviewKind} review`;
    case 'error':
      return ` · ${item.title}`;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

function attentionTypeLabel(item: ActionableAttentionItem): string {
  switch (item.kind) {
    case 'permission':
      return 'Permission';
    case 'questions':
      return 'Questions';
    case 'help':
      return 'Help';
    case 'review':
      return 'Review';
    // The error item's type label is its class label, shared with every
    // other presence surface.
    case 'error':
      return ERROR_CLASS_LABELS[item.class];
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}
