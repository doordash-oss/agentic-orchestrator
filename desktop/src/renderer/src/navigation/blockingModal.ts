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

import { useSyncExternalStore } from 'react';
import { blockingModalOpen } from './sessionNavigation';

/** Why Back or Forward cannot move while a modal owns the window. */
export const HISTORY_BLOCKED_REASON = 'Close the open dialog first';

/**
 * Subscribes to modal dialogs appearing and disappearing anywhere in the
 * document. One observer is shared by every subscriber; its callback runs at
 * most once per mutation batch and only queries the DOM, so a streaming
 * transcript costs one selector match per batch.
 */
const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (observer === null) {
    observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-modal', 'role'],
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = null;
    }
  };
}

/**
 * True while a modal dialog owns the window, re-rendering the caller when
 * that changes, so the menu, the palette and the title controls can show
 * Back and Forward as unavailable instead of only refusing at dispatch.
 */
export function useBlockingModalOpen(): boolean {
  return useSyncExternalStore(subscribe, blockingModalOpen, () => false);
}
