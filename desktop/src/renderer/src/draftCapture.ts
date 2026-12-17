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
 * The main window's answer when main asks it to capture its last edit
 * (before quitting, closing the window or restarting to update).
 *
 * Capture flushes every pending review recovery write — the 350 ms debounce
 * included — then pushes the session handoff now, then lists every unsent
 * item by kind and server with a fingerprint, never its contents. An item is
 * `carried` only when the handoff main just accepted holds it at the same
 * revision. Nothing is sent, saved remotely or discarded by a capture.
 *
 * A discard request drops exactly one listed draft, and only while its
 * current revision still equals the one the person saw, through its owner's
 * own path; the handoff is then pushed again.
 */
import {
  draftItemsFromSessionDrafts,
  draftRevision,
  toCaptureItem,
  type DraftItem,
} from '../../shared/draftItems';
import type {
  DraftCaptureItem,
  DraftCaptureReport,
  DraftCaptureRequest,
  SessionDrafts,
} from '../../shared/ipc';
import type { AttentionDrafts } from './features/AttentionInbox';
import type { CreationDraftsStore } from './features/creationDrafts';
import { reviewEditId, type ReviewEditStore } from './features/reviewDraft/reviewEditStore';
import type { SupervisorDraftsStore } from './features/supervisor/supervisorDrafts';
import { collectSessionDrafts } from './sessionDrafts';

/** The report schema's bound on items. */
const MAX_CAPTURE_ITEMS = 256;

export interface DraftCaptureOwners {
  supervisor: SupervisorDraftsStore;
  creation: CreationDraftsStore;
  reviewEdits: ReviewEditStore;
  attention(): ReadonlyMap<string, AttentionDrafts>;
  /** Replaces the attention drafts; `attention()` must read it back at once. */
  setAttention(next: ReadonlyMap<string, AttentionDrafts>): void;
  /**
   * Pushes the session handoff now. Resolves the drafts main accepted
   * (undefined when none fit), or null when the push was refused or failed.
   */
  pushHandoff(): Promise<{ drafts: SessionDrafts | undefined } | null>;
}

function currentItems(owners: DraftCaptureOwners): DraftItem[] {
  return draftItemsFromSessionDrafts(
    collectSessionDrafts(
      {
        supervisor: owners.supervisor,
        creation: owners.creation,
        attention: owners.attention(),
      },
      owners.reviewEdits.exportEdits(),
    ),
  );
}

/** Drops one draft through its owner's own path; false when it cannot. */
async function drop(item: DraftItem, owners: DraftCaptureOwners): Promise<boolean> {
  const serverKey = item.serverKey;
  switch (item.kind) {
    case 'supervisor-message':
      if (serverKey === null) return false;
      owners.supervisor.clearComposer(serverKey);
      owners.supervisor.discardAlternate(serverKey);
      return true;
    case 'supervisor-queue': {
      if (serverKey === null) return false;
      // A delivery being sent right now cannot be taken back.
      if (owners.supervisor.entry(serverKey).inFlight?.status === 'sending') return false;
      owners.supervisor.update(serverKey, (entry) => ({
        ...entry,
        queue: [],
        orphaned: [],
        inFlight: null,
      }));
      return true;
    }
    case 'attention-answer': {
      if (serverKey === null) return false;
      const next = new Map(owners.attention());
      next.delete(serverKey);
      owners.setAttention(next);
      return true;
    }
    case 'creation-form':
      if (serverKey === null) return false;
      owners.creation.retire(serverKey);
      return true;
    case 'review-edit':
      if (item.review === undefined) return false;
      // The existing retirement path: memory entry first, then the disk copy.
      await owners.reviewEdits.dismiss(reviewEditId(item.review.key));
      return true;
    case 'configuration-form':
      return false;
  }
}

async function discardOne(
  target: NonNullable<DraftCaptureRequest['discard']>,
  owners: DraftCaptureOwners,
): Promise<boolean> {
  const item = currentItems(owners).find((candidate) => candidate.id === target.itemId);
  if (item === undefined) return false;
  // A newer edit than the one the person saw is never dropped.
  if ((await draftRevision(item)) !== target.revision) return false;
  return drop(item, owners);
}

async function carriedRevisions(
  owners: DraftCaptureOwners,
): Promise<ReadonlyMap<string, string> | null> {
  let pushed: { drafts: SessionDrafts | undefined } | null;
  try {
    pushed = await owners.pushHandoff();
  } catch {
    pushed = null;
  }
  if (pushed === null) return null;
  const carried = new Map<string, string>();
  for (const item of draftItemsFromSessionDrafts(pushed.drafts)) {
    carried.set(item.id, await draftRevision(item));
  }
  return carried;
}

/** Answers one capture (or single-draft discard) request from main. */
export async function answerDraftCapture(
  request: DraftCaptureRequest,
  owners: DraftCaptureOwners,
): Promise<DraftCaptureReport> {
  const discarded =
    request.discard === undefined ? undefined : await discardOne(request.discard, owners);
  // The last keystroke reaches the disk copy before anything is reported.
  await owners.reviewEdits.flushAllSettled();
  const carried = await carriedRevisions(owners);
  const items: DraftCaptureItem[] = [];
  for (const item of currentItems(owners).slice(0, MAX_CAPTURE_ITEMS)) {
    const revision = await draftRevision(item);
    items.push(await toCaptureItem(item, carried?.get(item.id) === revision));
  }
  return {
    requestId: request.requestId,
    items,
    ...(discarded === undefined ? {} : { discarded }),
  };
}
