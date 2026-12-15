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

import { afterEach, describe, expect, it } from 'vitest';
import { focusLandingHeading, landingHeading } from './landingFocus';

function pane(html: string): HTMLElement {
  const element = document.createElement('div');
  element.innerHTML = html;
  document.body.append(element);
  return element;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the Enter landing heading', () => {
  it('prefers a blocking failure over a request, a review and delivery', () => {
    const root = pane(`
      <h2 class="aftercare-workspace__headline" tabindex="-1">Delivered</h2>
      <div class="cockpit__surface--document"><h3>plan.md</h3></div>
      <h3 class="request-sequence__heading" tabindex="-1">Question 1</h3>
      <div class="cockpit__stage-status"><p class="error-surface__title">Run failed</p></div>
    `);
    expect(landingHeading(root)?.textContent).toBe('Run failed');
  });

  it('puts an inline request ahead of a review', () => {
    const root = pane(`
      <div class="cockpit__surface--document"><h3>plan.md</h3></div>
      <h3 class="request-sequence__heading" tabindex="-1">Question 1</h3>
    `);
    expect(landingHeading(root)?.textContent).toBe('Question 1');
  });

  it('focuses a heading without making it a Tab stop, and reports nothing to land on', () => {
    const empty = pane('<p>Loading…</p>');
    expect(focusLandingHeading(empty)).toBe(false);

    const root = pane('<div class="cockpit__surface--document"><h3>plan.md</h3></div>');
    expect(focusLandingHeading(root)).toBe(true);
    const heading = root.querySelector('h3')!;
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute('tabindex')).toBe('-1');
  });
});
