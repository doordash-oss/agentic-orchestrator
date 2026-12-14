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
 * Directing an active turn, deterministic: follow-ups queued beside a
 * separate Stop, the collapsed and expanded queue, and a waiting decision
 * reached from a filled draft. Each is captured in both themes and checked
 * for a composer that stays in view, at least 24 px targets and no window
 * overflow, at the main sizes and around the short-height collapse.
 */

const SIZES = [
  { width: 1080, height: 720 },
  { width: 1440, height: 900 },
  { width: 400, height: 480 },
] as const;

async function openScene(
  page: Page,
  scene: 'running' | 'waiting',
  theme: 'light' | 'dark',
  size: { width: number; height: number },
): Promise<void> {
  await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
  await page.setViewportSize(size);
  await page.goto(`/?scene=overview-lanes&theme=${theme}&supervisor=${scene}`);
}

function composer(page: Page) {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

async function expectInWindow(page: Page, height: number): Promise<void> {
  const box = await page.locator('.supervisor-composer').boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

async function expectTargets(page: Page, selector: string): Promise<void> {
  const heights = await page
    .locator(selector)
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
  for (const height of heights) expect(height).toBeGreaterThanOrEqual(24);
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${String(size.width)}x${String(size.height)}`;

    test(`follow-ups queue beside Stop in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await openScene(page, 'running', theme, size);
      const stop = page.getByRole('button', { name: 'Stop', exact: true });
      await expect(stop).toBeVisible();
      for (const text of [
        'Then rerun the lint step on Sidebar density',
        'Summarize what changed for the release notes\nKeep it to three bullets',
        'Ping me when the review comments are resolved',
        'Also check the Release notes delivery plan',
      ]) {
        await composer(page).fill(text);
        await composer(page).press('Enter');
      }
      const queue = page.getByRole('region', { name: 'Queued messages' });
      await expect(queue).toBeVisible();
      await expect(queue.getByText('4 queued')).toBeVisible();
      await expect(queue.getByText('Send now stops the current turn first.')).toBeVisible();
      // Queueing never stops the turn and keeps typing where it was.
      await expect(stop).toBeVisible();
      await expect(composer(page)).toBeFocused();
      await composer(page).fill('A fifth thought, still drafting');
      await expect(page.getByRole('button', { name: 'Queue', exact: true })).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath(`supervisor-queue-collapsed-${tag}.png`) });
      await expectInWindow(page, size.height);

      const toggle = queue.getByRole('button', { name: 'Show all 4' });
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(queue.getByRole('listitem')).toHaveCount(4);
      await expectTargets(page, '.supervisor-queue__actions button');
      await page.screenshot({ path: testInfo.outputPath(`supervisor-queue-expanded-${tag}.png`) });
      await expectInWindow(page, size.height);
    });

    test(`a filled draft reaches the waiting decision in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await openScene(page, 'waiting', theme, size);
      await composer(page).fill('When this passes, open the review');
      const jump = page.getByRole('button', { name: 'Go to request' });
      await expect(jump).toBeVisible();
      await expect(
        page.getByText('Answer the pending request first. Your draft is kept.'),
      ).toBeVisible();
      await expectTargets(page, '.supervisor-composer__decision');
      await page.screenshot({ path: testInfo.outputPath(`supervisor-decision-jump-${tag}.png`) });
      await jump.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.getByRole('heading', { name: 'Waiting for your permission' }),
      ).toBeFocused();
      await expect(composer(page)).toHaveValue('When this passes, open the review');
      await page.screenshot({
        path: testInfo.outputPath(`supervisor-decision-reached-${tag}.png`),
      });
      await expectInWindow(page, size.height);
    });
  }
}
