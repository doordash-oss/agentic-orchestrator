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
 * A review-surface world for tests: the agentico mock with one pending
 * review, an owner-only draft file stand-in whose calls can be held open or
 * failed, a fresh session-memory store and navigation store, and helpers to
 * mount the surface and type into its (mocked) editor. Test files still
 * declare `vi.mock('monaco-editor', …)` with `mockMonacoEditor`.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type {
  ConnectionState,
  LocalReviewDraft,
  ReviewDraftKey,
  ReviewSession,
} from '../../../shared/ipc';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';
import { ReviewSurface } from '../features/ReviewSurface';
import { ReviewEditsContext } from '../features/reviewDraft/reviewEditSession';
import { ReviewEditStore } from '../features/reviewDraft/reviewEditStore';
import { installAgenticoMock } from './agenticoMock';
import { editors, type MockEditor } from './mockMonacoEditor';

export const FEATURE_ID = 'abcd1234ef567890';
export const REVIEW_LOOKUP = {
  runtimeId: 'server-a',
  featureId: FEATURE_ID,
  reviewId: 'phase-plan',
};

export const reviewSession: ReviewSession = {
  featureId: FEATURE_ID,
  reviewId: 'phase-plan',
  reviewMode: 'phase_plan',
  targetPhase: 'Plan',
  runNumber: 5,
  artifactId: 'phase-plan.md',
  text: '# Plan',
  draftRevision: 'rev-1',
  sourceRevision: 'source-current',
  canIterate: true,
};

type Fn = ReturnType<typeof vi.fn>;
export interface ReviewApi {
  openReview: Fn;
  readReview: Fn;
  validateReview: Fn;
  loadLocalReviewDraft: Fn;
  saveLocalReviewDraft: Fn;
  discardLocalReviewDraft: Fn;
  saveReview: Fn;
  decideReview: Fn;
  getConnectionStatus: Fn;
  writeClipboardText: Fn;
}

export function diskId(key: ReviewDraftKey): string {
  return [key.runtimeId, key.featureId, key.reviewId, key.baseDraftRevision].join('|');
}

export type FakeDisk = ReturnType<typeof installDisk>;

function installDisk(api: ReviewApi) {
  const files = new Map<string, LocalReviewDraft>();
  const calls: string[] = [];
  const held: (() => void)[] = [];
  let holdNext = 0;
  const failures: unknown[] = [];
  let clock = 0;
  const gate = async () => {
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    if (holdNext > 0) {
      holdNext -= 1;
      await new Promise<void>((resolve) => held.push(resolve));
    }
  };
  api.saveLocalReviewDraft.mockImplementation(
    async (request: ReviewDraftKey & { text: string }) => {
      calls.push(`save:${request.baseDraftRevision}:${request.text}`);
      await gate();
      clock += 1;
      const savedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString();
      const draft = { ...request, savedAt };
      files.set(diskId(request), draft);
      return draft;
    },
  );
  api.discardLocalReviewDraft.mockImplementation(async (key: ReviewDraftKey) => {
    calls.push(`discard:${key.baseDraftRevision}`);
    await gate();
    return files.delete(diskId(key));
  });
  api.loadLocalReviewDraft.mockImplementation(
    async (lookup: Omit<ReviewDraftKey, 'baseDraftRevision'>) =>
      [...files.values()]
        .filter(
          (draft) =>
            draft.runtimeId === lookup.runtimeId &&
            draft.featureId === lookup.featureId &&
            draft.reviewId === lookup.reviewId,
        )
        .sort((a, b) => b.savedAt.localeCompare(a.savedAt))[0] ?? null,
  );
  return {
    files,
    calls,
    text(revision = 'rev-1', runtimeId = 'server-a') {
      return files.get(diskId({ ...REVIEW_LOOKUP, runtimeId, baseDraftRevision: revision }))?.text;
    },
    seed(text: string, revision = 'rev-1') {
      const key = { ...REVIEW_LOOKUP, baseDraftRevision: revision };
      files.set(diskId(key), { ...key, text, savedAt: '2026-01-01T00:00:00.000Z' });
    },
    holdNext() {
      holdNext += 1;
    },
    releaseAll() {
      for (const resolve of held.splice(0)) resolve();
    },
    failNext(...errors: unknown[]) {
      failures.push(...errors);
    },
  };
}

export function connectionFor(serverKey: string): ConnectionState {
  return {
    status: 'resolving-runtime',
    stage: 'resolve-runtime',
    detail: 'Resolving the selected runtime.',
    ownership: 'none',
    serverKey,
  };
}

export function newReviewEditStore(): ReviewEditStore {
  return new ReviewEditStore({
    save: (request) => window.agentico.saveLocalReviewDraft(request),
    discard: (key) => window.agentico.discardLocalReviewDraft(key),
  });
}

export interface ReviewWorld {
  api: ReviewApi;
  disk: FakeDisk;
  store: ReviewEditStore;
  navigation: SessionNavigation;
  /** What the surface calls once a decision is recorded. */
  onResolved: ReturnType<typeof vi.fn<() => Promise<void>>>;
  surface(store?: ReviewEditStore): React.ReactElement;
  open(
    store?: ReviewEditStore,
    notice?: string,
  ): Promise<ReturnType<typeof render> & { editor: MockEditor }>;
}

let documentWidth = 0;
let widthStubbed = false;

/**
 * Lays the review document's body out `width` CSS px wide (jsdom has no
 * layout) and announces it as a window resize, as a real resize or zoom would.
 */
export function setDocumentWidth(width: number): void {
  documentWidth = width;
  if (!widthStubbed) {
    widthStubbed = true;
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (
        this.classList.contains('review-doc__body') ||
        this.classList.contains('review-doc__compare')
      ) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: documentWidth,
          bottom: 600,
          width: documentWidth,
          height: 600,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return original.call(this);
    };
  }
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

export function createReviewWorld(): ReviewWorld {
  editors.length = 0;
  documentWidth = 0;
  const api = installAgenticoMock({ connection: connectionFor('server-a') })
    .api as unknown as ReviewApi;
  api.openReview.mockResolvedValue(reviewSession);
  api.readReview.mockResolvedValue(reviewSession);
  api.validateReview.mockResolvedValue({
    applicable: true,
    valid: true,
    revision: reviewSession.draftRevision,
    findings: [],
  });
  const world: ReviewWorld = {
    api,
    disk: installDisk(api),
    store: newReviewEditStore(),
    navigation: new SessionNavigation(),
    onResolved: vi.fn(() => Promise.resolve()),
    surface(store = world.store) {
      return (
        <SessionNavigationContext.Provider value={world.navigation}>
          <ReviewEditsContext.Provider value={store}>
            <ReviewSurface featureId={FEATURE_ID} onResolved={() => world.onResolved()} />
          </ReviewEditsContext.Provider>
        </SessionNavigationContext.Provider>
      );
    },
    async open(store = world.store, notice = 'Server draft loaded.') {
      const before = editors.length;
      const view = render(world.surface(store));
      await screen.findByText(notice);
      // A saved document opens in Preview: editing is an explicit choice.
      const edit = screen.queryByRole('button', { name: 'Edit' });
      if (edit !== null && edit.getAttribute('aria-pressed') !== 'true') {
        act(() => edit.click());
      }
      await waitFor(() => expect(editors.length).toBeGreaterThan(before));
      return { ...view, editor: editors[editors.length - 1]! };
    },
  };
  return world;
}

/** Types `text` as the whole buffer inside act. */
export function typeInto(editor: MockEditor, text: string): void {
  act(() => editor.type(text));
}
