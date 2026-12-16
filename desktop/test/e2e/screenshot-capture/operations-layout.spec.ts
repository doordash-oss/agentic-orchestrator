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

import { expect, test, type Locator, type Page } from '@playwright/test';
import { contrast, noHorizontalOverflow, targetAtLeast24, visibleFocusRing } from './layout-checks';

/** The sheet keeps its title and decisions inside the window at every size. */
async function decisionsReachable(page: Page, dialog: Locator): Promise<void> {
  await expect(dialog).toBeVisible();
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
  const title = dialog.locator('.operation-sheet__title');
  // Below 560 px the identity strip scrolls with the sheet (only the footer
  // stays put). Scroll the title into view before checking the footer.
  await title.scrollIntoViewIfNeeded();
  await expect(title).toBeInViewport();
  for (const button of await dialog.locator('.operation-sheet__footer button').all()) {
    await expect(button).toBeInViewport();
    await targetAtLeast24(button);
  }
  await noHorizontalOverflow(page);
}

// Long names used to pin the header over almost the whole short window.
test('a long Stop sheet scrolls inside the window while both decisions stay visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 400, height: 480 });
  await page.goto('/?scene=operations&theme=dark&variant=stop-many-long');
  const dialog = page.getByRole('dialog', { name: /^Stop Rework/ });
  await expect(dialog).toContainText(/Interrupts 24 live sessions/);
  const body = dialog.locator('.operation-sheet__body');
  await body.scrollIntoViewIfNeeded();
  const footer = dialog.locator('.operation-sheet__footer');
  await expect(footer.getByRole('button')).toHaveCount(2);
  await expect(footer).toBeInViewport();
  await expect(body).toBeInViewport();
  const available = await dialog.evaluate((el) => {
    const content = el.querySelector('.operation-sheet__body')!.getBoundingClientRect();
    const decisions = el.querySelector('.operation-sheet__footer')!.getBoundingClientRect();
    return (
      Math.min(content.bottom, decisions.top) -
      Math.max(content.top, el.getBoundingClientRect().top)
    );
  });
  // Leave room for more than two 24 px rows between the pinned controls.
  expect(available).toBeGreaterThan(48);
  await decisionsReachable(page, dialog);
  await visibleFocusRing(page, footer.getByRole('button').first());
  expect(await contrast(footer.getByRole('button').last(), 'text')).toBeGreaterThanOrEqual(4.5);
});

test.describe('delivery at 200% zoom', () => {
  test.use({ viewport: { width: 540, height: 360 }, deviceScaleFactor: 2 });
  test('merge consent scrolls without moving the decisions off screen', async ({ page }) => {
    await page.goto('/?scene=delivery&variant=merge&theme=light');
    const dialog = page.getByRole('dialog').first();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await decisionsReachable(page, dialog);
    const scrolls = await dialog.evaluate((el) =>
      [el, el.querySelector('.operation-sheet__body')!].some(
        (node) => node.scrollHeight > node.clientHeight,
      ),
    );
    expect(scrolls).toBe(true);
  });
});

test('recovery keeps Cancel focused and the destructive action visible', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 480 });
  await page.goto('/?scene=recovery&variant=kill&theme=dark');
  const sheet = page.getByRole('dialog', { name: 'Recovery', exact: true });
  await sheet.locator('.orphan-row').first().getByRole('button', { name: 'Kill' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm Kill' });
  await expect(dialog).toContainText('PID 48213');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  const verb = dialog.getByRole('button', { name: 'Kill session' });
  await expect(verb).toBeInViewport();
  await targetAtLeast24(verb);
  expect(await contrast(verb, 'text')).toBeGreaterThanOrEqual(4.5);
  expect(await contrast(verb, 'border')).toBeGreaterThanOrEqual(3);
  expect(await contrast(dialog.locator('.operation-sheet__title'), 'text')).toBeGreaterThanOrEqual(
    4.5,
  );
  await noHorizontalOverflow(page);
});

test('the refactor consent and launch controls remain reachable on a short window', async ({
  page,
}) => {
  await page.setViewportSize({ width: 400, height: 480 });
  await page.goto('/?scene=passes&theme=light&variant=launcher-review');
  const dialog = page.getByRole('dialog', { name: 'Start refactor' });
  const form = dialog.getByRole('form', { name: 'Start refactor' });
  await expect(form.getByText(/unfinished refactor is restored/)).toBeVisible();
  const shared = form.getByRole('region', { name: /^Changes to / });
  await expect(shared.getByRole('row')).toHaveCount(4);
  await expect(shared).toContainText('Risk');
  await expect(shared).toContainText('Manual publish');
  const launch = form.getByRole('button', { name: 'Launch and start' });
  // Consent comes before launch while the parent will change.
  await expect(launch).toBeDisabled();
  const ack = shared.getByRole('checkbox', { name: /stay on/ });
  await ack.scrollIntoViewIfNeeded();
  await ack.check();
  await expect(launch).toBeEnabled();
  await targetAtLeast24(launch);
  await targetAtLeast24(form.getByRole('button', { name: 'Discard draft' }));
  await visibleFocusRing(page, form.getByRole('button', { name: 'Discard draft' }));
  await visibleFocusRing(page, launch);
  await expect(launch).toBeInViewport();
  await noHorizontalOverflow(page);
});

/**
 * Reads where keyboard focus landed: a control in the scrolling body must sit
 * fully inside that body, clear of the actions, and be the topmost element at
 * its centre. Returns null once focus has left the dialog.
 */
async function focusedClearOfActions(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    const dialog = document.querySelector('[role="dialog"]')!;
    if (el === null || el === document.body || !dialog.contains(el)) return null;
    const name = `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}"`;
    const r = el.getBoundingClientRect();
    const footer = dialog.querySelector('.creation-wizard__actions')!.getBoundingClientRect();
    const body = dialog.querySelector('.refactor-wizard__body');
    const problems: string[] = [];
    if (body !== null && body.contains(el)) {
      const port = body.getBoundingClientRect();
      if (r.top < port.top - 0.5 || r.bottom > port.bottom + 0.5) problems.push('clipped by body');
      if (r.bottom > footer.top + 0.5 && r.top < footer.bottom - 0.5)
        problems.push('under actions');
    }
    if (r.top < 0 || r.bottom > window.innerHeight + 0.5) problems.push('outside window');
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (hit === null || !(el === hit || el.contains(hit) || hit.contains(el)))
      problems.push(`covered by ${hit?.outerHTML.slice(0, 60) ?? 'nothing'}`);
    return problems.length === 0 ? `ok ${name}` : `${name}: ${problems.join(', ')}`;
  });
}

async function tabThroughLauncher(page: Page, key: 'Tab' | 'Shift+Tab'): Promise<number> {
  let visited = 0;
  for (let step = 0; step < 80; step += 1) {
    await page.keyboard.press(key);
    const state = await focusedClearOfActions(page);
    if (state === null) break;
    expect(state, `${key} step ${step}`).toMatch(/^ok /);
    visited += 1;
  }
  return visited;
}

for (const [theme, width, height] of [
  ['light', 400, 480],
  ['dark', 400, 480],
  ['light', 1080, 720],
] as const) {
  test(`every refactor launcher control stays clear of the actions when tabbing (${theme}, ${width}x${height})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/?scene=passes&theme=${theme}&variant=launcher-review`);
    const dialog = page.getByRole('dialog', { name: 'Start refactor' });
    const form = dialog.getByRole('form', { name: 'Start refactor' });
    await expect(form.getByRole('button', { name: 'Research model' })).toBeAttached();
    // Consent enables Launch, so the walk covers every action as well.
    const ack = form.getByRole('region', { name: /^Changes to / }).getByRole('checkbox');
    await ack.check();
    await dialog.getByRole('button', { name: 'Close' }).focus();
    const forward = await tabThroughLauncher(page, 'Tab');
    expect(forward).toBeGreaterThan(10);
    await form.getByRole('button', { name: 'Launch and start' }).focus();
    const backward = await tabThroughLauncher(page, 'Shift+Tab');
    // Backward starts on Launch and ends on Close, one stop short of forward.
    expect(backward).toBe(forward);
  });
}
