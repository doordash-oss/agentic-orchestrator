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

/** The review document's shared state shapes and small session-memory helpers. */
import type {
  CanonicalError,
  ReviewDraftKey,
  ReviewSession,
  ReviewViewSnapshot,
} from '../../../../shared/ipc';
import type { ComparisonChoice } from './ReviewComparison';
import type { PreviewPosition } from './ReviewPreview';

export interface NoticeFailure {
  error: CanonicalError;
  caption?: string;
  action?: { label: string; onAction(): void };
}

export type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'failed'; error: CanonicalError; closed: boolean };

/**
 * A newer server draft than the one the local text was written against.
 * While it stands, Save, its shortcut, Iterate and Approve stay blocked.
 */
export interface Conflict {
  current: ReviewSession;
  localKey: ReviewDraftKey;
  /** The original base, or why it cannot be shown. */
  base: { text: string } | { unavailable: string };
}

/** A read-only comparison with no write behind it. */
export interface Reading {
  title: string;
  eyebrow: string;
  intro: string;
  leftLabel: string;
  rightLabel: string;
  left: string;
  right: string;
  choices: ComparisonChoice[];
}

export type Decision = 'proceed' | 'iterate';

export type DecisionState =
  | null
  | { kind: 'pending'; decision: Decision }
  /** The reply was lost and the review's state is not known yet. */
  | { kind: 'unverified'; decision: Decision }
  /** The review is still waiting after a lost reply: sending again needs a warning. */
  | { kind: 'resend'; decision: Decision }
  | { kind: 'accepted'; message: string; refreshFailed: boolean };

export type Confirmation =
  | { kind: 'discard'; fingerprint: string; lostText: string }
  | { kind: 'take-server'; fingerprint: string; lostText: string }
  | { kind: 'replace'; fingerprint: string; lostText: string; snapshot: string }
  | { kind: 'overwrite'; fingerprint: string; lostText: string }
  | { kind: 'resend'; fingerprint: string; decision: Decision };

export interface ViewMemory {
  selection?: ReviewViewSnapshot['selection'];
  topLine?: number;
  scrollTop?: number;
  preview?: PreviewPosition;
}

export type RefreshState =
  { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed'; error: CanonicalError };

export function reviewKey(
  runtimeId: string,
  session: ReviewSession,
  baseDraftRevision = session.draftRevision,
): ReviewDraftKey {
  return { runtimeId, featureId: session.featureId, reviewId: session.reviewId, baseDraftRevision };
}

/** Identifies the texts a confirmation was given for. */
export function fingerprint(revision: string, text: string): string {
  return `${revision}\u0000${text}`;
}

/**
 * The server text this session last saw for each review, so a reader who
 * comes back to a changed document can compare it with what they read.
 * Memory only, bounded, never persisted or put in a navigation snapshot.
 */
const lastRead = new Map<string, { revision: string; text: string }>();
const LAST_READ_LIMIT = 32;

function readId(runtimeId: string, session: Pick<ReviewSession, 'featureId' | 'reviewId'>): string {
  return [runtimeId, session.featureId, session.reviewId].join('\u0000');
}

export function rememberRead(runtimeId: string, session: ReviewSession): void {
  const id = readId(runtimeId, session);
  lastRead.delete(id);
  lastRead.set(id, { revision: session.draftRevision, text: session.text });
  while (lastRead.size > LAST_READ_LIMIT) {
    const oldest = lastRead.keys().next().value;
    if (oldest === undefined) break;
    lastRead.delete(oldest);
  }
}

export function recallRead(
  runtimeId: string,
  session: Pick<ReviewSession, 'featureId' | 'reviewId'>,
): { revision: string; text: string } | null {
  return lastRead.get(readId(runtimeId, session)) ?? null;
}

/** True while a modal other than this document's own is open. */
export function blockingOverlayOpen(own: HTMLElement | null): boolean {
  for (const modal of document.querySelectorAll('[aria-modal="true"]')) {
    if (own === null || !own.contains(modal)) return true;
  }
  return false;
}

export const BASE_UNAVAILABLE_RECOVERED =
  'The original base isn’t kept with a recovered draft, so only the server draft and your text are shown.';
export const BASE_UNAVAILABLE =
  'The original base draft isn’t available here, so only the server draft and your text are shown.';
