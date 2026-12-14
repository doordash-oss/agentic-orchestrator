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
 * The renderer's one session store of review edits, above every workspace
 * mount so a disconnect, a server switch or readiness loss never loses it,
 * bound to the owner-only local draft bridge. Window teardown starts every
 * pending write. `exportReviewEdits` / `importReviewEdits` are the text
 * handoff a reload in the same process resumes through the main process.
 */
import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import type { ReviewEditsHandoff } from '../../../../shared/ipc';
import { ReviewEditStore } from './reviewEditStore';

let shared: ReviewEditStore | null = null;

function createShared(): ReviewEditStore {
  const store = new ReviewEditStore({
    save: (request) => window.agentico.saveLocalReviewDraft(request),
    discard: (key) => window.agentico.discardLocalReviewDraft(key),
  });
  const flush = (): void => store.flushAll();
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', flush);
  return store;
}

export function sharedReviewEdits(): ReviewEditStore {
  shared ??= createShared();
  return shared;
}

/** The session's review edits for a reload handoff; carries draft text. */
export function exportReviewEdits(): ReviewEditsHandoff {
  return sharedReviewEdits().exportEdits();
}

/** Notified on every handoff-relevant change, each keystroke included. */
export function subscribeReviewEditsHandoff(listener: () => void): () => void {
  return sharedReviewEdits().subscribeHandoff(listener);
}

/** Resumes handed-off review edits; call before the workspace mounts. */
export function importReviewEdits(handoff: unknown): void {
  sharedReviewEdits().importEdits(handoff);
}

/** Lets a test (or an isolated tree) supply its own store. */
export const ReviewEditsContext = createContext<ReviewEditStore | null>(null);

export function useReviewEdits(): ReviewEditStore {
  return useContext(ReviewEditsContext) ?? sharedReviewEdits();
}

/** Re-renders on structural store changes (entries, problems, orphans). */
export function useReviewEditsVersion(store: ReviewEditStore): number {
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const snapshot = useCallback(() => store.snapshot(), [store]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Marks the feature's (or child's) reviews closed once its loaded state no
 * longer waits for review, so their unsaved text becomes a read-only
 * preserved copy instead of lingering unseen.
 */
export function useMarkClosedReviews(
  serverKey: string | null,
  featureId: string,
  reviewOpen: boolean,
): void {
  const store = useReviewEdits();
  useEffect(() => {
    if (serverKey === null || reviewOpen) return;
    store.markReviewsClosed(serverKey, featureId);
  }, [featureId, reviewOpen, serverKey, store]);
}
