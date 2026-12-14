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
 * Directing an active turn, the states a fresh session cannot reach by
 * typing: held queue rows (a failed stop-first, a task to review, a message
 * queued for another harness, a failed delivery), a queue waiting behind a
 * stopped or restart-cut turn, a rolled-back harness switch, a pending
 * harness switch, New conversation with background work running and the
 * context gauge near its limit beside a compaction notice. Each is seeded
 * by the capture mock, captured in both themes and checked for a composer
 * in the window, no horizontal overflow and at least 24 px targets.
 */

const SIZES = [
  { width: 1080, height: 720 },
  { width: 400, height: 480 },
] as const;

async function openScene(
  page: Page,
  supervisor: string,
  theme: 'light' | 'dark',
  size: { width: number; height: number },
  extra = '',
): Promise<void> {
  await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
  await page.setViewportSize(size);
  await page.goto(`/?scene=overview-lanes&theme=${theme}&supervisor=${supervisor}${extra}`);
  await expect(composer(page)).toBeVisible();
}

function composer(page: Page) {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

async function expectLayout(page: Page, height: number): Promise<void> {
  const box = await page.locator('.supervisor-composer').boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

async function expectTargets(page: Page, selector: string): Promise<void> {
  const boxes = await page.locator(selector).evaluateAll((nodes) =>
    nodes.map((node) => ({
      text: node.textContent ?? '',
      height: node.getBoundingClientRect().height,
      width: node.getBoundingClientRect().width,
    })),
  );
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.height, `${box.text} height`).toBeGreaterThanOrEqual(24);
    expect(box.width, `${box.text} width`).toBeGreaterThanOrEqual(24);
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${String(size.width)}x${String(size.height)}`;
    const at = `${theme} at ${size.width} × ${size.height}`;

    test(`held rows name their reason and release in ${at}`, async ({ page }, testInfo) => {
      await openScene(page, 'holds', theme, size);
      const queue = page.getByRole('region', { name: 'Queued messages' });
      await expect(queue.getByText('4 queued')).toBeVisible();
      await expect(queue.getByRole('button', { name: 'Resume queue with Demo' })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`state-holds-collapsed-${tag}.png`) });
      await expectLayout(page, size.height);

      await queue.getByRole('button', { name: 'Show all 4' }).click();
      await expect(queue.getByRole('listitem')).toHaveCount(4);
      await expect(queue.getByText(/Couldn't stop the turn to send this first/)).toBeAttached();
      await expect(queue.getByText(/The task this asks to stop changed/)).toBeAttached();
      await expect(
        queue.getByText(/Queued for Claude\. The conversation now uses Demo/),
      ).toBeAttached();
      await expect(queue.getByRole('button', { name: 'Send now to Demo' })).toBeAttached();
      await expect(queue.getByText('Message not delivered')).toBeAttached();
      await expect(queue.locator('.supervisor-queue__item[data-held="true"]')).toHaveCount(3);
      await expectTargets(
        page,
        '.supervisor-queue__actions button, .supervisor-queue__resume, .supervisor-queue__toggle',
      );
      await page.screenshot({ path: testInfo.outputPath(`state-holds-expanded-${tag}.png`) });
      await expectLayout(page, size.height);

      // The provider hold and the failed delivery sit below the fold of a
      // short window's list; scrolled into view, they read the same.
      await queue.getByRole('button', { name: 'Send now to Demo' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`state-holds-provider-${tag}.png`) });
      await queue.getByText('Message not delivered').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`state-holds-failed-${tag}.png`) });
      await expectLayout(page, size.height);
    });

    test(`a queue behind a stopped or restart-cut turn says why in ${at}`, async ({
      page,
    }, testInfo) => {
      await openScene(page, 'held-stopped', theme, size);
      const queue = page.getByRole('region', { name: 'Queued messages' });
      await expect(queue.getByRole('status')).toBeVisible();
      await expectTargets(page, '.supervisor-queue__actions button');
      await page.screenshot({ path: testInfo.outputPath(`state-held-stopped-${tag}.png`) });
      await expectLayout(page, size.height);

      await openScene(page, 'held-paused', theme, size);
      await expect(page.getByRole('region', { name: 'Queued messages' })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`state-held-paused-${tag}.png`) });
      await expectLayout(page, size.height);
    });

    test(`a rolled-back switch and a pending switch in ${at}`, async ({ page }, testInfo) => {
      await openScene(page, 'switch-failed', theme, size, '&catalogue=multi');
      await expect(page.getByText("Couldn't switch to Codex — still using Demo")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`state-switch-failed-${tag}.png`) });
      await expectLayout(page, size.height);

      await openScene(page, 'pending-harness', theme, size, '&catalogue=multi');
      await expect(page.getByText(/Switch to Codex pending/)).toBeVisible();
      await expect(page.getByRole('button', { name: 'Stop turn & apply' })).toBeVisible();
      await expectTargets(page, '.supervisor-pending-tray button');
      await page.screenshot({ path: testInfo.outputPath(`state-pending-harness-${tag}.png`) });
      await expectLayout(page, size.height);
    });

    test(`New conversation names running background work in ${at}`, async ({ page }, testInfo) => {
      await openScene(page, 'background', theme, size);
      await composer(page).fill('Queued behind the turn');
      await composer(page).press('Enter');
      // The first Enter picks /new from the slash menu, the second runs it.
      await composer(page).fill('/new');
      await composer(page).press('Enter');
      await page.waitForTimeout(150);
      await composer(page).press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Start a new conversation' });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(/2 background tasks will end/)).toBeVisible();
      await expect(dialog.getByText('The queued message will be discarded.')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath(`state-reset-background-${tag}.png`) });
      const box = await dialog.boundingBox();
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(size.height);
    });

    test(`the context gauge warns near its limit in ${at}`, async ({ page }, testInfo) => {
      await openScene(page, 'context-high', theme, size);
      const ring = page.getByRole('img', { name: 'Context usage 82%, near the limit' });
      await expect(ring).toHaveAttribute('data-tone', 'warning');
      await expect(page.getByText('Conversation compacted')).toBeVisible();
      await page.getByTestId('supervisor-model-chip').focus();
      await page.keyboard.press('Tab');
      await expect(ring).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath(`state-context-high-${tag}.png`) });
      await expectLayout(page, size.height);
    });

    test(`twelve long queued rows stay inside their bounds in ${at}`, async ({
      page,
    }, testInfo) => {
      await openScene(page, 'stress', theme, size, '&catalogue=long&draft=long');
      const queue = page.getByRole('region', { name: 'Queued messages' });
      await queue.getByRole('button', { name: 'Show all 12' }).click();
      await expect(queue.getByRole('listitem')).toHaveCount(12);
      const list = queue.locator('.supervisor-queue__list');
      expect(await list.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`state-stress-${tag}.png`) });
      await expectLayout(page, size.height);
    });
  }
}
