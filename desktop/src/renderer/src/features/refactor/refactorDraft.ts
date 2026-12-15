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
 * An unfinished refactor launch, kept in session memory for one server,
 * parent and run. Closing the form keeps it; a confirmed launch or a
 * deliberate Discard draft retires it. It is never persisted, and consent
 * (the shared-change acknowledgment) is never part of it, so a reopened
 * draft always asks again after fresh checks.
 */
import type { RepositoryFileRef } from '../../../../shared/ipc';
import { interruptUploads, type ComposerUploadItem } from '../stagedItems';
import type { Pipeline } from '../runContract';
import type { SharedSettings } from './refactorShared';

export interface RefactorDraft {
  stepIndex: number;
  name: string;
  description: string;
  images: readonly string[];
  attachments: readonly string[];
  imageUploads: readonly ComposerUploadItem[];
  attachmentUploads: readonly ComposerUploadItem[];
  repositoryFiles: readonly RepositoryFileRef[];
  pipeline: Pipeline;
  /** The reader's shared settings (see refactorShared). */
  values: SharedSettings;
  /** The parent's values when the draft was seeded or last reconciled. */
  baseline: SharedSettings;
  autoStart: boolean;
}

const drafts = new Map<string, RefactorDraft>();

export const UPLOAD_INTERRUPTED_BY_CLOSE = 'Upload was interrupted when the form closed. Retry.';

function keyOf(serverKey: string, parentId: string, run: number): string {
  return `${serverKey}\u0000${parentId}\u0000${run}`;
}

/** The saved draft for exactly this server, parent and run; uploads in flight come back retryable. */
export function recallRefactorDraft(
  serverKey: string,
  parentId: string,
  run: number,
): RefactorDraft | undefined {
  const draft = drafts.get(keyOf(serverKey, parentId, run));
  if (draft === undefined) return undefined;
  return {
    ...draft,
    imageUploads: interruptUploads(draft.imageUploads, UPLOAD_INTERRUPTED_BY_CLOSE),
    attachmentUploads: interruptUploads(draft.attachmentUploads, UPLOAD_INTERRUPTED_BY_CLOSE),
  };
}

export function saveRefactorDraft(
  serverKey: string,
  parentId: string,
  run: number,
  draft: RefactorDraft,
): void {
  drafts.set(keyOf(serverKey, parentId, run), draft);
}

export function retireRefactorDraft(serverKey: string, parentId: string, run: number): void {
  drafts.delete(keyOf(serverKey, parentId, run));
}

export function resetRefactorDraftsForTests(): void {
  drafts.clear();
}
