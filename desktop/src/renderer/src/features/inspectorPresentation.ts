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

import { useLayoutEffect, useRef, useState } from 'react';
import { useMediaQuery } from '../hooks';

/**
 * The inspector docks beside the work only when both still fit in the space
 * the work actually has — after the sidebar, at the current zoom — and
 * otherwise becomes a dismissible drawer. Measuring the cockpit (CSS pixels,
 * so zoom is already accounted for) rather than the viewport keeps a wide
 * window with a wide sidebar from squeezing prose under 64 characters.
 */
export type InspectorPresentation = 'dock' | 'drawer';

/** Roughly 64 characters of 15 px prose. */
export const READABLE_MAIN_MIN_PX = 480;
/** The dock's own minimum track (see `.cockpit__content--inspector-open`). */
export const DOCK_MIN_PX = 260;
/** Used until the cockpit has been measured, and where it cannot be. */
const FALLBACK_QUERY = '(max-width: 900px)';

export function presentationForWidth(width: number): InspectorPresentation {
  if (width <= 0) return 'dock';
  return width >= READABLE_MAIN_MIN_PX + DOCK_MIN_PX ? 'dock' : 'drawer';
}

/**
 * Tracks the presentation for `root`. `onTransition` runs synchronously in
 * the measurement callback, before the state change re-renders the
 * inspector, so callers can capture focus from the outgoing presentation.
 */
export function useInspectorPresentation(
  root: HTMLElement | null,
  onTransition?: (next: InspectorPresentation) => void,
): InspectorPresentation {
  const fallbackNarrow = useMediaQuery(FALLBACK_QUERY);
  const [measured, setMeasured] = useState<InspectorPresentation | null>(null);
  const measuredRef = useRef<InspectorPresentation | null>(null);
  const transitionRef = useRef(onTransition);
  transitionRef.current = onTransition;

  useLayoutEffect(() => {
    if (root === null || typeof ResizeObserver === 'undefined') return;
    const apply = (width: number): void => {
      if (width <= 0) return;
      const next = presentationForWidth(width);
      const previous = measuredRef.current;
      if (previous === next) return;
      measuredRef.current = next;
      if (previous !== null) transitionRef.current?.(next);
      setMeasured(next);
    };
    apply(root.getBoundingClientRect().width);
    // Border box, like the first measurement above, so padding never flips it.
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) {
        apply(entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width);
      }
    });
    observer.observe(root);
    return () => {
      observer.disconnect();
      measuredRef.current = null;
      setMeasured(null);
    };
  }, [root]);

  return measured ?? (fallbackNarrow ? 'drawer' : 'dock');
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface FocusCarry {
  /** Position of the focused control among the container's focusables. */
  index: number;
  scrollTop: number;
}

/** What to carry from `container` when it holds focus; null otherwise. */
export function captureFocusCarry(container: Element | null): FocusCarry | null {
  if (container === null) return null;
  const active = document.activeElement;
  if (active === null || !container.contains(active)) return null;
  const index = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].indexOf(
    active as HTMLElement,
  );
  return { index: Math.max(0, index), scrollTop: container.scrollTop };
}

/** Focuses the corresponding control in `container`; false when there is none. */
export function restoreFocusCarry(container: Element | null, carry: FocusCarry): boolean {
  if (container === null) return false;
  const focusables = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const target = focusables[Math.min(carry.index, focusables.length - 1)];
  if (target === undefined) return false;
  container.scrollTop = carry.scrollTop;
  target.focus({ preventScroll: true });
  return true;
}
