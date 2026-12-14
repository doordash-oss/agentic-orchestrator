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

import { expect, test, type Page } from '@playwright/test';

/*
 * The Supervisor conversation after the welcome, deterministic: the first
 * send in motion, a rejected first send held beside new typing, a waiting
 * permission and a returning conversation with the margin's paired strokes.
 * Each is captured in both themes and checked for the reading column, the
 * 20 px margin and a composer that stays in view.
 */

type Scene = 'sending' | 'reject' | 'waiting' | 'returning';

async function openScene(
  page: Page,
  scene: Scene,
  theme: 'light' | 'dark',
  size = { width: 1080, height: 720 },
): Promise<void> {
  await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
  await page.setViewportSize(size);
  await page.goto(`/?scene=overview-lanes&theme=${theme}&supervisor=${scene}`);
}

function composer(page: Page) {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

async function expectComposerInView(page: Page, height: number): Promise<void> {
  const box = await page.locator('.supervisor-composer').boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

for (const theme of ['light', 'dark'] as const) {
  test(`first send hands the landscape to the margin in ${theme}`, async ({ page }, testInfo) => {
    await openScene(page, 'sending', theme);
    await expect(page.getByRole('heading', { name: 'Good afternoon.' })).toBeVisible();
    await composer(page).fill('Plan the sidebar density release');
    await composer(page).press('Enter');
    const row = page.locator('.conversation__message[data-role="user"]', {
      hasText: 'Plan the sidebar density release',
    });
    await expect(row).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Good afternoon.' })).toHaveCount(0);
    await expect(composer(page)).toBeFocused();
    const mark = row.locator('.handoff-mark');
    await expect(mark).toHaveAttribute('data-kind', 'you');
    // The stroke sits in the 20 px margin, left of the reading column.
    const markBox = (await mark.boundingBox())!;
    const textBox = (await row.locator('p').first().boundingBox())!;
    expect(markBox.width).toBe(20);
    expect(markBox.x + markBox.width).toBeLessThanOrEqual(textBox.x);
    await page.screenshot({ path: testInfo.outputPath(`supervisor-handoff-${theme}.png`) });
    await expectComposerInView(page, 720);
  });

  test(`a rejected first send waits beside new typing in ${theme}`, async ({ page }, testInfo) => {
    await openScene(page, 'reject', theme);
    await composer(page).fill('First message');
    await composer(page).press('Enter');
    await composer(page).fill('Second thought, typed while it was sending');
    await page.evaluate(() =>
      (window as unknown as { __rejectSupervisorSend: () => void }).__rejectSupervisorSend(),
    );
    const held = page.getByRole('region', { name: 'Unsent message' });
    await expect(held).toBeVisible();
    await expect(held.getByText('First message')).toBeVisible();
    await expect(composer(page)).toHaveValue('Second thought, typed while it was sending');
    await expect(composer(page)).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Good afternoon.' })).toHaveCount(0);
    // The handoff played once and left; nothing replays it on rejection.
    await expect(page.locator('.supervisor-handoff')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`supervisor-rejected-${theme}.png`) });

    await held.getByRole('button', { name: 'Swap drafts' }).press('Enter');
    await expect(composer(page)).toHaveValue('First message');
    await expect(held.getByText('Second thought, typed while it was sending')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`supervisor-swapped-${theme}.png`) });
    await expectComposerInView(page, 720);
  });

  test(`a waiting permission shows its notch and label in ${theme}`, async ({ page }, testInfo) => {
    await openScene(page, 'waiting', theme);
    const heading = page.getByRole('heading', { name: 'Waiting for your permission' });
    await expect(heading).toBeVisible();
    await expect(heading.locator('.handoff-mark')).toHaveAttribute('data-kind', 'waiting');
    await page.screenshot({ path: testInfo.outputPath(`supervisor-waiting-${theme}.png`) });
    await expectComposerInView(page, 720);
  });

  for (const size of [
    { width: 1080, height: 720 },
    { width: 1440, height: 900 },
    { width: 400, height: 480 },
  ]) {
    test(`a returning conversation reads as one column in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await openScene(page, 'returning', theme, size);
      await expect(page.getByRole('heading', { name: /^Good / })).toHaveCount(0);
      const marks = page.locator('.conversation__message .handoff-mark');
      await expect(marks).toHaveCount(4);
      await expect(marks.nth(0)).toHaveAttribute('data-kind', 'you');
      await expect(marks.nth(1)).toHaveAttribute('data-kind', 'meet');
      // Every row starts at the same reading edge: no bubbles, no indents.
      const lefts = await page
        .locator('.conversation__message')
        .evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().left)));
      expect(new Set(lefts).size).toBe(1);
      // Wide technical content scrolls inside its block, not the window.
      const code = page.locator('.conversation__markdown pre').first();
      await expect(code).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(
          `supervisor-returning-${theme}-${String(size.width)}x${String(size.height)}.png`,
        ),
      });
      await expectComposerInView(page, size.height);
    });
  }
}
