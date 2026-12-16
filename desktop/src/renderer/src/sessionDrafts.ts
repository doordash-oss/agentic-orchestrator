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
 * The draft section of the session handoff: the three per-server draft
 * owners (Supervisor composers, attention answers, creation forms) gathered
 * into one bounded message for the main process, and spread back out on the
 * next load before any surface mounts. Each owner keys its entries by server,
 * so a restore only ever reaches the workspace that wrote them.
 */
import {
  SessionAttentionDraftsSchema,
  type ReviewEditsHandoff,
  type SessionAttentionDrafts,
  type SessionDrafts,
} from '../../shared/ipc';
import { MAX_PAYLOAD_BYTES } from '../../shared/sanitize';
import type { AttentionDrafts } from './features/AttentionInbox';
import type { CreationDraftsStore } from './features/creationDrafts';
import type { SupervisorDraftsStore } from './features/supervisor/supervisorDrafts';
import { exportReviewEdits, importReviewEdits } from './features/reviewDraft/reviewEditSession';

export interface SessionDraftOwners {
  supervisor: SupervisorDraftsStore;
  creation: CreationDraftsStore;
  attention: ReadonlyMap<string, AttentionDrafts>;
}

/**
 * Room left for history and positions: drafts that would push the whole
 * handoff past the IPC payload cap stay behind, so navigation still resumes.
 */
const DRAFTS_BYTE_BUDGET = MAX_PAYLOAD_BYTES - 512 * 1024;

function attentionEntry(serverKey: string, drafts: AttentionDrafts): SessionAttentionDrafts | null {
  const questions = Object.entries(drafts.questions)
    .map(([requestKey, answers]) => ({
      requestKey,
      answers: Object.entries(answers).map(([index, answer]) => ({
        index: Number(index),
        selected: [...answer.selected],
        freeText: answer.freeText,
      })),
    }))
    .filter((entry) => entry.answers.length > 0);
  const help = Object.entries(drafts.help)
    .filter(([, text]) => text !== '')
    .map(([requestKey, text]) => ({ requestKey, text }));
  if (questions.length === 0 && help.length === 0) return null;
  const parsed = SessionAttentionDraftsSchema.safeParse({ serverKey, questions, help });
  return parsed.success ? parsed.data : null;
}

function attentionDrafts(entry: SessionAttentionDrafts): AttentionDrafts {
  const questions: AttentionDrafts['questions'] = {};
  for (const { requestKey, answers } of entry.questions) {
    const byIndex: AttentionDrafts['questions'][string] = {};
    for (const answer of answers) {
      byIndex[answer.index] = { selected: answer.selected, freeText: answer.freeText };
    }
    questions[requestKey] = byIndex;
  }
  const help: AttentionDrafts['help'] = {};
  for (const { requestKey, text } of entry.help) help[requestKey] = text;
  return { questions, help };
}

function attentionEntries(
  attention: ReadonlyMap<string, AttentionDrafts>,
): SessionAttentionDrafts[] {
  const entries: SessionAttentionDrafts[] = [];
  for (const [serverKey, drafts] of attention) {
    const entry = attentionEntry(serverKey, drafts);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/**
 * Every owner's drafts in handoff form, or none when they would not fit.
 * `reviewEdits` defaults to the session's shared review edit store.
 */
export function exportSessionDrafts(
  owners: SessionDraftOwners,
  reviewEdits: ReviewEditsHandoff = exportReviewEdits(),
): SessionDrafts | undefined {
  const drafts: SessionDrafts = {
    supervisor: owners.supervisor.exportHandoff().slice(0, 32),
    attention: attentionEntries(owners.attention).slice(0, 32),
    creation: owners.creation.exportHandoff().slice(0, 32),
  };
  const size = (value: unknown): number =>
    new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const bytes = size(drafts);
  if (bytes > DRAFTS_BYTE_BUDGET) return undefined;
  // Review edits ride along only when they fit; otherwise a reload falls back
  // to the disk recovery copy, which teardown has already flushed.
  if (reviewEdits.edits.length === 0 && reviewEdits.pendingDiscards.length === 0) return drafts;
  return bytes + size(reviewEdits) > DRAFTS_BYTE_BUDGET ? drafts : { ...drafts, reviewEdits };
}

/**
 * Every owner's drafts in handoff form without the handoff's bounds: what
 * this window holds, whether or not a handoff could carry it. Never sent.
 */
export function collectSessionDrafts(
  owners: SessionDraftOwners,
  reviewEdits: ReviewEditsHandoff = exportReviewEdits(),
): SessionDrafts {
  return {
    supervisor: owners.supervisor.exportHandoff(),
    attention: attentionEntries(owners.attention),
    creation: owners.creation.exportHandoff(),
    reviewEdits,
  };
}

/**
 * Restores handed-off drafts into their owners; returns the attention
 * drafts by server for App's state. Pending requests, uploads and
 * deliveries are revalidated by their surfaces, never replayed.
 */
export function importSessionDrafts(
  drafts: SessionDrafts,
  owners: Pick<SessionDraftOwners, 'supervisor' | 'creation'>,
): Map<string, AttentionDrafts> {
  owners.supervisor.importHandoff(drafts.supervisor);
  owners.creation.importHandoff(drafts.creation);
  if (drafts.reviewEdits !== undefined) importReviewEdits(drafts.reviewEdits);
  return new Map(drafts.attention.map((entry) => [entry.serverKey, attentionDrafts(entry)]));
}
