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

import { useEffect, useState } from 'react';

/**
 * The feature list's width, kept apart from the space the window has now.
 * The saved preference only changes on a deliberate resize; the docked width
 * is that preference fitted to today's window, and below 700 CSS px the list
 * leaves the layout for a drawer.
 */
export const SIDEBAR_DEFAULT_WIDTH = 260;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 520;
/** Ordinary content keeps at least this much beside a docked list. */
export const WORK_MIN_WIDTH = 400;
/** Windows narrower than this show the list as a drawer. */
export const DOCK_MIN_VIEWPORT = 700;
/** Matches while the window is narrower than `DOCK_MIN_VIEWPORT` CSS px. */
export const DRAWER_MEDIA_QUERY = '(max-width: 699.98px)';

export interface DockBounds {
  min: number;
  max: number;
}

/**
 * The docked list's bounds for a window `viewport` CSS px wide, or null when
 * it must be a drawer: the cap is the smallest of 520 px, half the window and
 * what is left after keeping 400 px of work space, and the list never docks
 * narrower than 200 px.
 */
export function dockBounds(viewport: number): DockBounds | null {
  if (viewport < DOCK_MIN_VIEWPORT) return null;
  const max = Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.floor(viewport / 2),
    Math.floor(viewport - WORK_MIN_WIDTH),
  );
  if (max < SIDEBAR_MIN_WIDTH) return null;
  return { min: SIDEBAR_MIN_WIDTH, max };
}

/** Fits a width into the bounds, rounding to whole pixels. */
export function clampWidth(width: number, bounds: DockBounds): number {
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(width)));
}

/** The width the docked list shows for a preference (default 260 px). */
export function dockedWidth(preferred: number | undefined, bounds: DockBounds): number {
  return clampWidth(preferred ?? SIDEBAR_DEFAULT_WIDTH, bounds);
}

/** The window's width in CSS px, following resizes and zoom. */
export function useViewportWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const update = () => setWidth(window.innerWidth);
    window.addEventListener('resize', update);
    update();
    return () => window.removeEventListener('resize', update);
  }, []);
  return width;
}
