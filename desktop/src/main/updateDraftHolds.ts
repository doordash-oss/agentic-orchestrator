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
 * Unsent local work a desktop restart would lose, named by workspace and
 * draft kind only. The main window's retained state arrives through the
 * session handoff it already keeps current; the Settings window reports its
 * unsaved configuration forms itself. Contents never leave their window.
 */
import type {
  DraftHoldReport,
  SessionHandoff,
  UpdateDraftHold,
  UpdateDraftHoldKind,
} from '../shared/ipc';

type SessionDrafts = NonNullable<SessionHandoff['drafts']>;
type SupervisorDraft = SessionDrafts['supervisor'][number];
type CreationDraft = SessionDrafts['creation'][number];
type AttentionDraft = SessionDrafts['attention'][number];

function itemsPresent(items: SupervisorDraft['items']): boolean {
  return (
    items.images.length +
      items.attachments.length +
      items.imageUploads.length +
      items.attachmentUploads.length >
    0
  );
}

function supervisorHolds(draft: SupervisorDraft): UpdateDraftHoldKind[] {
  const kinds: UpdateDraftHoldKind[] = [];
  const alternate = draft.alternate;
  if (
    draft.text.trim() !== '' ||
    itemsPresent(draft.items) ||
    draft.failure !== null ||
    (alternate !== null && (alternate.text.trim() !== '' || itemsPresent(alternate.items)))
  ) {
    kinds.push('supervisor-message');
  }
  if (draft.queue.length > 0 || draft.orphaned.length > 0 || draft.inFlight !== null) {
    kinds.push('supervisor-queue');
  }
  return kinds;
}

function creationHolds(draft: CreationDraft): boolean {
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

function attentionHolds(draft: AttentionDraft): boolean {
  return (
    draft.help.some((entry) => entry.text.trim() !== '') ||
    draft.questions.some((question) =>
      question.answers.some(
        (answer) => answer.freeText.trim() !== '' || answer.selected.length > 0,
      ),
    )
  );
}

/**
 * Holds from the main window's retained session state, across every
 * workspace it keeps, active or not. A review edit with a verified local
 * recovery copy does not hold; one without does.
 */
export function draftHoldsFromHandoff(
  handoff: SessionHandoff | null,
  workspaceLabel: (serverKey: string) => string,
): UpdateDraftHold[] {
  const drafts = handoff?.drafts;
  if (drafts === undefined) return [];
  const holds: UpdateDraftHold[] = [];
  const add = (serverKey: string, kind: UpdateDraftHoldKind, suffix = ''): void => {
    holds.push({
      id: `main:${serverKey}:${kind}${suffix}`,
      kind,
      workspace: workspaceLabel(serverKey),
      window: 'main',
    });
  };
  for (const draft of drafts.supervisor) {
    for (const kind of supervisorHolds(draft)) add(draft.serverKey, kind);
  }
  for (const draft of drafts.attention) {
    if (attentionHolds(draft)) add(draft.serverKey, 'attention-answer');
  }
  for (const draft of drafts.creation) {
    if (creationHolds(draft)) add(draft.serverKey, 'creation-form');
  }
  for (const [index, edit] of (drafts.reviewEdits?.edits ?? []).entries()) {
    if (!edit.onDisk) {
      holds.push({
        id: `main:review:${index}:${edit.destinationFeatureId}`,
        kind: 'review-edit',
        workspace: edit.label.slice(0, 200),
        window: 'main',
      });
    }
  }
  return holds;
}

/**
 * The Settings window's latest report of its unsaved configuration forms.
 * A report from a window that has since closed is dropped with it.
 */
export class SettingsDraftHolds {
  private report: { senderId: number; holds: UpdateDraftHold[] } | null = null;

  replace(senderId: number, report: DraftHoldReport): void {
    this.report = {
      senderId,
      holds: report.items.map((item) => ({
        id: `settings:${item.id}`,
        kind: 'configuration-form',
        workspace: item.workspace,
        window: 'settings',
      })),
    };
  }

  /** Current holds; `liveSenderId` is the open Settings window, if any. */
  read(liveSenderId: number | null): UpdateDraftHold[] {
    if (this.report === null || this.report.senderId !== liveSenderId) return [];
    return this.report.holds;
  }
}
