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

import { createContext, useContext, useId, useLayoutEffect } from 'react';
import { clampWidth, type DockBounds } from './sidebarWidth';

/**
 * Review space: while a document review or a multi-file comparison is open,
 * the feature list steps aside when docking it at its preferred width would
 * leave under 960 CSS px of work. The decision only ever reads the window
 * and the saved preference (never the list's current, possibly hidden or
 * temporarily resized width), so it cannot oscillate as the layout reflows.
 *
 * Everything a reviewer changes about the list meanwhile — a dock toggle, a
 * resize — is a session-only override scoped to one visit. It is dropped
 * when the claim ends or the visit changes, and is never persisted.
 */
export const REVIEW_WORK_MIN_WIDTH = 960;

/** The reviewer's temporary list choices for one visit. */
export interface ReviewSpaceOverride {
  collapsed?: boolean;
  width?: number;
}

export interface ReviewSpaceInput {
  /** The window's width in CSS px. */
  viewport: number;
  /** The dock's bounds for this window, or null in drawer mode. */
  dock: DockBounds | null;
  /** The saved width preference (default applied). */
  preferredWidth: number;
  /** The saved collapse preference. */
  preferenceCollapsed: boolean;
  /** Whether a review surface currently claims the space. */
  claimed: boolean;
  /** This visit's temporary choices, if any. */
  override: ReviewSpaceOverride | null;
}

export interface ReviewSpaceLayout {
  /** The list is automatically tucked: its toggle opens the drawer. */
  tucked: boolean;
  /** Whether the docked list is hidden by choice (saved or temporary). */
  collapsed: boolean;
  /** The width the docked list should show, before fitting to the dock. */
  width: number;
}

/**
 * Whether docking at the preferred width leaves under 960 px of work. Exactly
 * 960 px stays docked: 1220 px with a 260 px preference docks, 1219 tucks.
 */
export function reviewSpaceTucks(
  viewport: number,
  preferredWidth: number,
  dock: DockBounds,
): boolean {
  return viewport - clampWidth(preferredWidth, dock) < REVIEW_WORK_MIN_WIDTH;
}

/** The list's layout while a review may claim the space. */
export function reviewSpaceLayout(input: ReviewSpaceInput): ReviewSpaceLayout {
  const { viewport, dock, preferredWidth, preferenceCollapsed, claimed, override } = input;
  if (!claimed) return { tucked: false, collapsed: preferenceCollapsed, width: preferredWidth };
  return {
    tucked: dock !== null && reviewSpaceTucks(viewport, preferredWidth, dock),
    collapsed: override?.collapsed ?? preferenceCollapsed,
    width: override?.width ?? preferredWidth,
  };
}

/** How a surface tells the shell it needs review space. */
export interface ReviewSpaceRegistry {
  claim(id: string, visitKey: string): void;
  release(id: string): void;
}

export const ReviewSpaceContext = createContext<ReviewSpaceRegistry | null>(null);

/**
 * Claims review space while `active`. `visitKey` names the visit (owner,
 * run, review or surface): a new key starts fresh, dropping the reviewer's
 * temporary list choices. Claims land before paint, so the work never
 * renders beside a list that is about to tuck.
 */
export function useReviewSpace(active: boolean, visitKey: string): void {
  const registry = useContext(ReviewSpaceContext);
  const id = useId();
  useLayoutEffect(() => {
    if (!active || registry === null) return;
    registry.claim(id, visitKey);
    return () => registry.release(id);
  }, [active, id, registry, visitKey]);
}

/** `useReviewSpace` as an element, for surfaces rendered conditionally. */
export function ReviewSpaceClaim({ visitKey }: { visitKey: string }): null {
  useReviewSpace(true, visitKey);
  return null;
}

/** The combined key of every live claim, or null when nothing claims. */
export function claimsKey(claims: ReadonlyMap<string, string>): string | null {
  if (claims.size === 0) return null;
  return [...claims.values()].sort().join('\u0002');
}
