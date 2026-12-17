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
import { noHorizontalOverflow, targetAtLeast24 } from './layout-checks';

const LONG_NAME =
  'Rework the notification landing so a dirty creation sheet keeps its window and focus';

async function openDescribe(page: Page) {
  await page.setViewportSize({ width: 400, height: 480 });
  await page.goto('/?scene=overview-lanes&theme=light');
  await page.getByRole('button', { name: 'New feature' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'New feature' });
  await sheet.getByRole('checkbox', { name: /signal-lab/ }).check();
  await sheet.getByRole('button', { name: 'Next: Describe' }).click();
  await expect(sheet.getByRole('heading', { name: 'Describe the work' })).toBeVisible();
  await expect(sheet.getByRole('textbox', { name: /^Name/ })).toBeFocused();
  await sheet.getByRole('textbox', { name: /^Name/ }).fill(LONG_NAME);
  await sheet
    .locator('#feature-description')
    .fill(
      'Keep a half-written feature safe when a notification arrives.\n\nThe sheet keeps focus, its value and its one dialog; the request waits in the inbox.',
    );
  return sheet;
}

/** Every visible interactive control in the sheet meets the 24px target. */
async function targetsAtLeast24(page: Page) {
  const small = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        '.creation-sheet button, .creation-sheet input:not([type="checkbox"]):not([type="radio"]), .creation-sheet select',
      ),
    )
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => ({
        text: element.textContent ?? element.id,
        rect: element.getBoundingClientRect(),
      }))
      .filter(({ rect }) => rect.height < 24 || rect.width < 24)
      .map(({ text, rect }) => `${text.trim().slice(0, 30)} ${rect.width}x${rect.height}`),
  );
  expect(small).toEqual([]);
}

test('creation keeps readable controls and focus through confirmation at minimum size', async ({
  page,
}) => {
  const sheet = await openDescribe(page);
  await expect(sheet).toHaveAttribute('data-layout', 'narrow');
  await noHorizontalOverflow(page);
  await targetsAtLeast24(page);
  await sheet.getByRole('button', { name: 'Next: Depth' }).click();
  await sheet.getByRole('button', { name: 'Next: Contract' }).click();
  await expect(sheet.getByRole('heading', { name: 'Review the run contract' })).toBeFocused();
  const ledger = sheet.getByLabel('Run summary');
  await expect(ledger).toContainText('From workspace defaults');
  await expect(ledger).toContainText('Pull requests open as drafts (workspace setting).');
  await expect(sheet.getByRole('button', { name: 'Create and start' })).toBeVisible();
  await noHorizontalOverflow(page);
  await targetsAtLeast24(page);
});

test('folder review stays reachable at the minimum Settings size', async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 460 });
  await page.goto('/?scene=settings&theme=dark&pane=workspace-roots&prep=folders');
  await page.getByRole('button', { name: 'Add workspace root' }).click();
  const review = page.getByRole('region', { name: 'Add this folder to the workspace?' });
  await expect(review).toBeVisible();
  await review.scrollIntoViewIfNeeded();
  await expect(review).toBeInViewport();
  for (const button of await review.getByRole('button').all()) await targetAtLeast24(button);
  await noHorizontalOverflow(page);
});
