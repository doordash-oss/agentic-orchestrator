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
import { noHorizontalOverflow } from './layout-checks';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function inViewport(page: Page, target: Locator, label: string): Promise<Box> {
  const box = await target.boundingBox();
  expect(box, `${label} is laid out`).not.toBeNull();
  const viewport = page.viewportSize()!;
  expect(box!.y, `${label} top`).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height, `${label} bottom`).toBeLessThanOrEqual(viewport.height);
  expect(box!.x + box!.width, `${label} right`).toBeLessThanOrEqual(viewport.width);
  return box!;
}

/** No ancestor of the review frame scrolls: the body is the only scroller. */
async function noOuterScroll(page: Page): Promise<void> {
  const scrolling = await page.evaluate(() => {
    const found: string[] = [];
    for (let node = document.querySelector('.review-doc'); node !== null;) {
      const overflow = getComputedStyle(node).overflowY;
      const scrolls =
        overflow === 'auto' || overflow === 'scroll' || node === document.documentElement;
      if (scrolls && node.scrollHeight > node.clientHeight + 1) {
        found.push(`${node.tagName.toLowerCase()}.${String(node.className)}`);
      }
      node = node.parentElement;
    }
    return found;
  });
  expect(scrolling).toEqual([]);
}

async function openReview(page: Page, size: { width: number; height: number }, theme: string) {
  await page.setViewportSize(size);
  await page.goto(`/?scene=review-document&theme=${theme}`);
  const strip = page.getByRole('region', { name: 'Review decision' });
  await expect(strip.getByText('Ready to decide.')).toBeVisible();
  return strip;
}

async function makeInvalid(page: Page, strip: Locator): Promise<void> {
  const views = page.getByRole('group', { name: 'Review view' });
  await views.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByLabel('Review draft');
  await expect(editor).toBeVisible();
  await editor.click({ force: true });
  await page.keyboard.press('Control+A');
  await page.keyboard.type('# invalid');
  await expect(strip.locator('.review-doc__count')).toHaveText(/^2 issues/);
}

/** The issue count, the first reason and every action show together below the body. */
async function decisionsVisible(page: Page, strip: Locator, body: Box): Promise<void> {
  const reason = strip.locator('.review-doc__blocker > span:not(.review-doc__count)');
  await expect(reason).not.toBeEmpty();
  const targets: [Locator, string][] = [
    [strip.locator('.review-doc__count'), 'issue count'],
    [reason, 'first reason'],
    ...['Save draft', 'Iterate', 'Approve'].map((name): [Locator, string] => [
      strip.getByRole('button', { name }),
      name,
    ]),
  ];
  for (const [target, label] of targets) {
    const box = await inViewport(page, target, label);
    expect(box.y, `${label} sits below the body`).toBeGreaterThanOrEqual(body.y + body.height);
  }
}

test('at 400 × 480 the review fits: the body scrolls and the strip stays pinned', async ({
  page,
}) => {
  const strip = await openReview(page, { width: 400, height: 480 }, 'light');
  const views = page.getByRole('group', { name: 'Review view' });
  await views.getByRole('button', { name: 'Preview' }).click();
  const preview = page.getByLabel('Sanitized Markdown preview');
  await expect(preview).toBeVisible();

  await noOuterScroll(page);
  await noHorizontalOverflow(page);
  const body = await inViewport(page, page.locator('.review-doc__body'), 'document body');
  expect(body.height).toBeGreaterThanOrEqual(120);
  // The long plan scrolls inside the body, not in the frame around it.
  expect(
    await page
      .locator('.review-doc__preview')
      .evaluate((element) => element.scrollHeight > element.clientHeight),
  ).toBe(true);
  // Navigation, view controls and decisions share the window.
  await inViewport(page, page.getByRole('button', { name: 'Inspector' }), 'Inspector');
  await inViewport(page, views, 'view controls');
  for (const name of ['Save draft', 'Iterate', 'Approve']) {
    await inViewport(page, strip.getByRole('button', { name }), name);
  }

  await makeInvalid(page, strip);
  await noOuterScroll(page);
  const editBody = await inViewport(page, page.locator('.review-doc__body'), 'editor body');
  expect(editBody.height).toBeGreaterThanOrEqual(120);
  await decisionsVisible(page, strip, editBody);
  await inViewport(page, strip.locator('.review-doc__save-state'), 'save state');
  await inViewport(page, strip.getByRole('button', { name: 'Details' }), 'Details');
});

test('at 1080 × 720 the review keeps the full feature context', async ({ page }) => {
  const strip = await openReview(page, { width: 1080, height: 720 }, 'dark');
  await expect(page.locator('.cockpit__repo-line')).toBeVisible();
  await expect(page.getByRole('status', { name: 'Current feature status' })).toBeVisible();
  await makeInvalid(page, strip);
  await noOuterScroll(page);
  const body = await inViewport(page, page.locator('.review-doc__body'), 'editor body');
  expect(body.height).toBeGreaterThanOrEqual(240);
  await decisionsVisible(page, strip, body);
});
