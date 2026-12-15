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
 * Where keyboard focus lands when Enter opens a feature with no remembered
 * place: the heading of the work that needs the reader, in the first-visit
 * priority order — a blocking failure or scheduled recovery, then an inline
 * request, then a review, then delivery. Only headings move focus; no answer
 * is selected and no command is activated.
 */
const LANDING_HEADINGS = [
  '.auto-resume-card__title',
  '.cockpit__stage-status .error-surface__title',
  '.request-sequence__heading',
  '.question-turn__prompt',
  '.cockpit__surface--document h3',
  '.aftercare-workspace__headline',
] as const;

/** The pane's landing heading, if it has rendered yet. */
export function landingHeading(pane: HTMLElement): HTMLElement | null {
  for (const selector of LANDING_HEADINGS) {
    const element = pane.querySelector<HTMLElement>(selector);
    if (element !== null) return element;
  }
  return null;
}

/**
 * Focuses the landing heading without scrolling; false while none has
 * rendered. A heading that is not focusable becomes programmatically
 * focusable only (never a Tab stop).
 */
export function focusLandingHeading(pane: HTMLElement): boolean {
  const heading = landingHeading(pane);
  if (heading === null) return false;
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  heading.focus({ preventScroll: true });
  return pane.ownerDocument.activeElement === heading;
}
