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
 * In-memory delivery memory for this app session, keyed by server, feature
 * and run so nothing can carry into another owner or run:
 *
 * - **Confirmed steps** — what a delivery command was confirmed to do, kept
 *   so a completed step stays inspectable as a read-only record. On relaunch
 *   it is gone, and the record falls back to facts the server still reports.
 * - **Publish drafts** — the unfinished title, body and selection left after
 *   a partial publish, restored when the reader returns to the same run.
 *
 * Neither is persisted. Text lives only in renderer memory.
 */
import type { DeliveryVerb } from './deliveryRepos';

function keyOf(serverKey: string, featureId: string, run: number): string {
  return `${serverKey}\u0000${featureId}\u0000${run}`;
}

// --- Confirmed steps ----------------------------------------------------------

export type ConfirmedRepoOutcome =
  | { repo: string; outcome: 'published'; prUrl?: string; kind: 'new' | 'update' }
  | { repo: string; outcome: 'merged' }
  | { repo: string; outcome: 'failed'; code: string; title: string }
  | { repo: string; outcome: 'not-attempted' }
  | { repo: string; outcome: 'unknown' };

export interface ConfirmedStep {
  verb: DeliveryVerb;
  /** "Publish" vs "Publish updates", as the reader confirmed it. */
  label: string;
  /** ISO time the server confirmed the outcome in this session. */
  confirmedAt: string;
  /** Whether the server accepted the command (false: a definitive failure). */
  accepted: boolean;
  repos: readonly ConfirmedRepoOutcome[];
  /** One plain sentence of what is now true. */
  summary: string;
}

const steps = new Map<string, ConfirmedStep[]>();
/** One shared empty list so external-store readers see a stable value. */
const NO_STEPS: readonly ConfirmedStep[] = Object.freeze([]);
const stepListeners = new Set<() => void>();

export function recordConfirmedStep(
  serverKey: string,
  featureId: string,
  run: number,
  step: ConfirmedStep,
): void {
  const key = keyOf(serverKey, featureId, run);
  steps.set(key, [...(steps.get(key) ?? []), step]);
  for (const listener of [...stepListeners]) listener();
}

export function confirmedSteps(
  serverKey: string,
  featureId: string,
  run: number,
): readonly ConfirmedStep[] {
  return steps.get(keyOf(serverKey, featureId, run)) ?? NO_STEPS;
}

export function subscribeConfirmedSteps(listener: () => void): () => void {
  stepListeners.add(listener);
  return () => {
    stepListeners.delete(listener);
  };
}

// --- Publish drafts -----------------------------------------------------------

export interface PublishDraft {
  title: string;
  body: string;
  /** Repositories still selected when the reader closed. */
  selected: readonly string[];
  /** The source revision those choices were made against. */
  reviewedRevision: string;
}

const drafts = new Map<string, PublishDraft>();

export function rememberPublishDraft(
  serverKey: string,
  featureId: string,
  run: number,
  draft: PublishDraft,
): void {
  drafts.set(keyOf(serverKey, featureId, run), draft);
}

export function recallPublishDraft(
  serverKey: string,
  featureId: string,
  run: number,
): PublishDraft | undefined {
  return drafts.get(keyOf(serverKey, featureId, run));
}

export function forgetPublishDraft(serverKey: string, featureId: string, run: number): void {
  drafts.delete(keyOf(serverKey, featureId, run));
}

/** Test seam. */
export function resetDeliverySessionForTests(): void {
  steps.clear();
  drafts.clear();
}
