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
 * The two-step creation sheet over the workspace, deterministic: Describe
 * with the writing and sources columns, Confirm with the run ledger built
 * from workspace defaults, and Confirm with the run customized in place —
 * in both themes at the main window's three reference sizes.
 */

const SIZES = [
  { width: 1440, height: 900 },
  { width: 1080, height: 720 },
  { width: 400, height: 480 },
] as const;

const LONG_NAME =
  'Rework the notification landing so a dirty creation sheet keeps its window and focus';

async function openDescribe(page: Page, theme: 'light' | 'dark', size: (typeof SIZES)[number]) {
  await page.setViewportSize(size);
  await page.goto(`/?scene=overview-lanes&theme=${theme}`);
  await page.getByRole('button', { name: 'New feature' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'New feature' });
  await expect(sheet.getByRole('heading', { name: 'Describe the work' })).toBeVisible();
  await expect(sheet.getByRole('textbox', { name: /^Name/ })).toBeFocused();
  await sheet.getByRole('textbox', { name: /^Name/ }).fill(LONG_NAME);
  await sheet
    .locator('#feature-description')
    .fill(
      'Keep a half-written feature safe when a notification arrives.\n\nThe sheet keeps focus, its value and its one dialog; the request waits in the inbox.',
    );
  await sheet.getByRole('checkbox', { name: /signal-lab/ }).check();
  return sheet;
}

async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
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

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`creation: Describe in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      const sheet = await openDescribe(page, theme, size);
      const layout = await sheet.getAttribute('data-layout');
      expect(layout).toBe(size.width < 760 ? 'narrow' : 'wide');
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page);
      await page.screenshot({ path: testInfo.outputPath(`creation-describe-${tag}.png`) });
    });

    test(`creation: Confirm in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      const sheet = await openDescribe(page, theme, size);
      await sheet.getByRole('button', { name: 'Next: Confirm' }).click();
      await expect(sheet.getByRole('heading', { name: 'Confirm the run' })).toBeFocused();
      const ledger = sheet.getByLabel('Run summary');
      await expect(ledger).toContainText('From workspace defaults');
      await expect(ledger).toContainText('Pull requests open as drafts (workspace setting).');
      await expect(sheet.getByRole('button', { name: 'Create and start' })).toBeVisible();
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page);
      await page.screenshot({ path: testInfo.outputPath(`creation-confirm-${tag}.png`) });

      await sheet.getByRole('button', { name: 'Customize run' }).click();
      await sheet.getByRole('radio', { name: /Medium/ }).check();
      await sheet.getByLabel('Risk').selectOption('high');
      await expect(ledger.locator('[data-row="depth"]')).toContainText('Medium');
      await sheet.getByRole('button', { name: 'Customize run' }).focus();
      await page.screenshot({ path: testInfo.outputPath(`creation-customized-${tag}.png`) });
    });
  }
}
