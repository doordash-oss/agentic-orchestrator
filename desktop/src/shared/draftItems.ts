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
 * The one reading of "unsent local work" in the main window's session
 * drafts, shared by the renderer (which reports it when main asks for a
 * capture) and main (which reads the retained handoff while no main window
 * is open). Each item names a server and a kind; its `content` and
 * `copyText` never leave the process that derived them except as a
 * fingerprint, and only Copy puts `copyText` on the clipboard.
 */
import type { DraftCaptureItem, ReviewDraftKey, SessionDrafts, UpdateDraftHoldKind } from './ipc';

type SupervisorDraft = SessionDrafts['supervisor'][number];
type CreationDraft = SessionDrafts['creation'][number];
type AttentionDraft = SessionDrafts['attention'][number];
type ReviewEdit = NonNullable<SessionDrafts['reviewEdits']>['edits'][number];

export interface DraftItem {
  /** Stable for the same draft: server and kind, or the review's exact key. */
  id: string;
  kind: UpdateDraftHoldKind;
  serverKey: string | null;
  /** A review edit's name; other kinds are named by their workspace. */
  label: string | null;
  /** What the fingerprint covers; a newer edit changes it. */
  content: unknown;
  /** The text Copy offers, or null when the draft holds none. */
  copyText: string | null;
  orphan: boolean;
  destinationFeatureId?: string;
  review?: { key: ReviewDraftKey; text: string; onDisk: boolean };
}

type DraftItems = SupervisorDraft['items'];

function itemsPresent(items: DraftItems | undefined): boolean {
  if (items === undefined) return false;
  return (
    items.images.length +
      items.attachments.length +
      items.imageUploads.length +
      items.attachmentUploads.length >
    0
  );
}

function nonEmpty(texts: readonly (string | undefined)[]): string | null {
  const kept = texts.filter((text): text is string => text !== undefined && text.trim() !== '');
  return kept.length === 0 ? null : kept.join('\n\n');
}

function supervisorMessage(draft: SupervisorDraft): boolean {
  const alternate = draft.alternate;
  return (
    draft.text.trim() !== '' ||
    itemsPresent(draft.items) ||
    draft.failure !== null ||
    (alternate !== null && (alternate.text.trim() !== '' || itemsPresent(alternate.items)))
  );
}

function supervisorQueue(draft: SupervisorDraft): boolean {
  return draft.queue.length > 0 || draft.orphaned.length > 0 || draft.inFlight !== null;
}

function creationHeld(draft: CreationDraft): boolean {
  const state = draft.state;
  return (
    state.name.trim() !== '' ||
    state.description.trim() !== '' ||
    state.images.length > 0 ||
    state.attachments.length > 0 ||
    state.imageUploads.length > 0 ||
    state.attachmentUploads.length > 0
  );
}

function attentionHeld(draft: AttentionDraft): boolean {
  return (
    draft.help.some((entry) => entry.text.trim() !== '') ||
    draft.questions.some((question) =>
      question.answers.some(
        (answer) => answer.freeText.trim() !== '' || answer.selected.length > 0,
      ),
    )
  );
}

/** The review edit's id: its exact key, so a newer base is a different draft. */
export function reviewDraftItemId(key: ReviewDraftKey | undefined, index: number): string {
  if (key === undefined) return `main:review:${String(index)}`;
  return `main:review:${[key.runtimeId, key.featureId, key.reviewId, key.baseDraftRevision].join(':')}`.slice(
    0,
    300,
  );
}

/** Every piece of unsent work in these session drafts, oldest owner first. */
export function draftItemsFromSessionDrafts(drafts: SessionDrafts | undefined): DraftItem[] {
  if (drafts === undefined) return [];
  const items: DraftItem[] = [];
  const base = (serverKey: string, kind: UpdateDraftHoldKind) => ({
    id: `main:${serverKey}:${kind}`.slice(0, 300),
    kind,
    serverKey,
    label: null,
    orphan: false,
  });
  for (const draft of drafts.supervisor) {
    if (supervisorMessage(draft)) {
      const content = { text: draft.text, items: draft.items, alternate: draft.alternate };
      items.push({
        ...base(draft.serverKey, 'supervisor-message'),
        content,
        copyText: nonEmpty([draft.text, draft.alternate?.text]),
      });
    }
    if (supervisorQueue(draft)) {
      items.push({
        ...base(draft.serverKey, 'supervisor-queue'),
        content: { queue: draft.queue, orphaned: draft.orphaned, inFlight: draft.inFlight },
        copyText: nonEmpty([
          ...draft.queue.map((message) => message.text),
          ...draft.orphaned.map((message) => message.text),
          draft.inFlight?.message.text,
        ]),
      });
    }
  }
  for (const draft of drafts.attention) {
    if (!attentionHeld(draft)) continue;
    items.push({
      ...base(draft.serverKey, 'attention-answer'),
      content: { questions: draft.questions, help: draft.help },
      copyText: nonEmpty([
        ...draft.help.map((entry) => entry.text),
        ...draft.questions.flatMap((question) => question.answers.map((answer) => answer.freeText)),
      ]),
    });
  }
  for (const draft of drafts.creation) {
    if (!creationHeld(draft)) continue;
    items.push({
      ...base(draft.serverKey, 'creation-form'),
      content: draft.state,
      copyText: nonEmpty([draft.state.name, draft.state.description]),
    });
  }
  for (const [index, edit] of (drafts.reviewEdits?.edits ?? []).entries()) {
    items.push(reviewItem(edit, index));
  }
  return items;
}

/**
 * A review edit's fingerprinted content: its exact key and text. Main
 * rebuilds it from the disk copy to verify that copy is the current text.
 */
export function reviewDraftContent(key: ReviewDraftKey | undefined, text: string): unknown {
  return {
    key:
      key === undefined
        ? null
        : [key.runtimeId, key.featureId, key.reviewId, key.baseDraftRevision],
    text,
  };
}

function reviewItem(edit: ReviewEdit, index: number): DraftItem {
  const key = edit.key as ReviewDraftKey | undefined;
  return {
    id: reviewDraftItemId(key, index),
    kind: 'review-edit',
    serverKey: key?.runtimeId ?? null,
    label: edit.label.slice(0, 200),
    content: reviewDraftContent(key, edit.text),
    copyText: nonEmpty([edit.text]),
    orphan: edit.orphan !== null && edit.orphan !== undefined,
    destinationFeatureId: edit.destinationFeatureId,
    ...(key === undefined ? {} : { review: { key, text: edit.text, onDisk: edit.onDisk } }),
  };
}

/** SHA-256 hex of a string, the same in the renderer and main (Web Crypto). */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The fingerprint of one draft's content; contents never travel with it. */
export function draftRevision(item: Pick<DraftItem, 'id' | 'content'>): Promise<string> {
  return sha256Hex(JSON.stringify([item.id, item.content]));
}

/** The content-free report form of one draft. */
export async function toCaptureItem(item: DraftItem, carried: boolean): Promise<DraftCaptureItem> {
  return {
    id: item.id,
    kind: item.kind,
    serverKey: item.serverKey === null ? null : item.serverKey.slice(0, 300),
    label: item.label,
    carried,
    revision: await draftRevision(item),
    ...(item.orphan ? { orphan: true } : {}),
    ...(item.destinationFeatureId === undefined
      ? {}
      : { destinationFeatureId: item.destinationFeatureId }),
    ...(item.review === undefined ? {} : { review: { key: item.review.key } }),
  };
}
