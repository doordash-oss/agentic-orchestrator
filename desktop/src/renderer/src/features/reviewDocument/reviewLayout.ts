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

/** How the review document is shown, and which single pane stands in for Split. */
export type ReviewView = 'edit' | 'preview' | 'split';
export type ReviewPane = 'edit' | 'preview';

/**
 * Split is offered only when the document itself — after the feature list,
 * the inspector and any other rail — is wider than this many CSS px.
 */
export const SPLIT_MIN_DOCUMENT_WIDTH = 900;

/** The comparison shows both versions side by side only above the same width. */
export const SIDE_BY_SIDE_MIN_WIDTH = 900;

export function splitAvailable(documentWidth: number | null): boolean {
  return documentWidth !== null && documentWidth > SPLIT_MIN_DOCUMENT_WIDTH;
}

/**
 * What is on screen for a preferred view. A preferred Split without room
 * shows the pane last deliberately focused or scrolled (Edit when unknown)
 * and comes back by itself once the room does.
 */
export function shownView(
  preferred: ReviewView,
  canSplit: boolean,
  lastPane: ReviewPane | null,
): ReviewView {
  if (preferred !== 'split' || canSplit) return preferred;
  return lastPane ?? 'edit';
}

/**
 * The view a review opens in when nothing valid is remembered: the saved
 * document is read first, recovered or unsaved text is edited first.
 */
export function openingView(hasLocalText: boolean): ReviewView {
  return hasLocalText ? 'edit' : 'preview';
}

/**
 * The rendered block that holds a 1-based source line: the last block
 * starting at or before it. `blockLines` are the blocks' start lines in order.
 */
export function blockForLine(blockLines: readonly number[], line: number): number {
  let found = 0;
  for (const [index, start] of blockLines.entries()) {
    if (start > line) break;
    found = index;
  }
  return found;
}

/** The source line a rendered block starts on, or line 1 when there are no blocks. */
export function lineForBlock(blockLines: readonly number[], index: number): number {
  if (blockLines.length === 0) return 1;
  return blockLines[Math.max(0, Math.min(index, blockLines.length - 1))] ?? 1;
}

/** The review's kind in words, from the server's mode (e.g. `phase_plan` → "Phase plan review"). */
export function reviewKindLabel(mode: string): string {
  const words = mode.replace(/[_-]+/g, ' ').trim().replace(/\s+/g, ' ').toLowerCase();
  if (words === '') return 'Review';
  const sentence = words.charAt(0).toUpperCase() + words.slice(1);
  return /\breview$/.test(words) ? sentence : `${sentence} review`;
}

/** A remembered editor selection that still fits the text it would land in. */
export function selectionFits(
  text: string,
  selection: { anchorLine: number; anchorColumn: number; headLine: number; headColumn: number },
): boolean {
  const lines = text.split('\n');
  const fits = (line: number, column: number): boolean =>
    line >= 1 &&
    line <= lines.length &&
    column >= 1 &&
    column <= (lines[line - 1]?.length ?? 0) + 1;
  return (
    fits(selection.anchorLine, selection.anchorColumn) &&
    fits(selection.headLine, selection.headColumn)
  );
}
