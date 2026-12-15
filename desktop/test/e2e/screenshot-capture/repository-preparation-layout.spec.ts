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
 * Repository preparation, deterministic: the folder review before saving,
 * a folder holding several repositories, the initialization confirmation
 * with its temporary parent, an unverified cleanup warning, and Confirm
 * waiting for a clone — in both themes at the main window's reference
 * sizes, plus the Settings workspace pane at the Settings window's sizes.
 */

const MAIN_SIZES = [
  { width: 1440, height: 900 },
  { width: 1080, height: 720 },
  { width: 400, height: 480 },
] as const;
const SETTINGS_SIZES = [
  { width: 900, height: 640 },
  { width: 680, height: 460 },
] as const;

async function openDescribe(page: Page, prep: string, theme: string) {
  await page.goto(`/?scene=overview-lanes&theme=${theme}&prep=${prep}`);
  await page.getByRole('button', { name: 'New feature' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'New feature' });
  await expect(sheet.getByRole('heading', { name: 'Describe the work' })).toBeVisible();
  await sheet.getByRole('textbox', { name: /^Name/ }).fill('Prepare the billing repositories');
  return sheet;
}

async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

/** Visible buttons in the preparation surfaces meet the 24px target. */
async function targetsAtLeast24(page: Page, scope: string) {
  const small = await page.evaluate(
    (selector) =>
      Array.from(document.querySelectorAll<HTMLElement>(`${selector} button`))
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => ({
          text: element.textContent ?? '',
          rect: element.getBoundingClientRect(),
        }))
        .filter(({ rect }) => rect.height < 24 || rect.width < 24)
        .map(({ text, rect }) => `${text.trim().slice(0, 30)} ${rect.width}x${rect.height}`),
    scope,
  );
  expect(small).toEqual([]);
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of MAIN_SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`preparation: folder review and matches in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const sheet = await openDescribe(page, 'folders', theme);
      await sheet.getByRole('button', { name: 'Browse for folder' }).click();
      const review = sheet.getByRole('region', { name: 'Add this folder to the workspace?' });
      await expect(review).toBeVisible();
      await expect(review.getByRole('heading')).toBeFocused();
      await review.scrollIntoViewIfNeeded();
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page, '.folder-review');
      await page.screenshot({ path: testInfo.outputPath(`prep-review-${tag}.png`) });

      await review.getByRole('button', { name: 'Use this folder' }).click();
      const heading = sheet.getByRole('heading', { name: /4 repositories in/ });
      await expect(heading).toBeVisible();
      await expect(sheet.getByRole('checkbox', { name: /^billing-api/ })).not.toBeChecked();
      await heading.scrollIntoViewIfNeeded();
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page, '.folder-matches');
      await page.screenshot({ path: testInfo.outputPath(`prep-matches-${tag}.png`) });
    });

    test(`preparation: initialize and cleanup in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const sheet = await openDescribe(page, 'empty', theme);
      await sheet.getByRole('button', { name: 'Browse for folder' }).click();
      await sheet.getByRole('button', { name: 'Use this folder' }).click();
      const next = sheet.getByRole('region', { name: 'No repository in this folder' });
      await expect(next).toBeVisible();
      await next.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`prep-empty-${tag}.png`) });

      await next.getByRole('button', { name: /Initialize it as a repository/ }).click();
      const consent = page.getByRole('dialog', { name: 'Initialize a new repository?' });
      await expect(consent).toContainText('/Users/sam/code');
      await expect(consent.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page, '.consent-dialog');
      await page.screenshot({ path: testInfo.outputPath(`prep-consent-${tag}.png`) });

      await consent.getByRole('button', { name: 'Initialize repository' }).click();
      await expect(sheet.getByRole('checkbox', { name: /^new-idea/ })).toBeChecked();
      const warning = sheet.getByRole('heading', {
        name: 'A temporary workspace root may still be configured',
      });
      await expect(warning).toBeVisible();
      await warning.scrollIntoViewIfNeeded();
      await targetsAtLeast24(page, '.preparation-warning');
      await page.screenshot({ path: testInfo.outputPath(`prep-cleanup-${tag}.png`) });
    });

    test(`preparation: Confirm waits for a clone in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const sheet = await openDescribe(page, 'clone', theme);
      await sheet.getByRole('checkbox', { name: /signal-lab/ }).check();
      await sheet.getByRole('button', { name: 'Clone a repository…' }).click();
      const clone = page.getByRole('dialog', { name: 'Clone a repository' });
      await clone
        .getByLabel('Repository URL')
        .fill('https://git.example.com/acme/search-indexer.git');
      await clone.getByRole('button', { name: 'Clone repository' }).click();
      await expect(clone.getByText('Cloning', { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`prep-clone-progress-${tag}.png`) });
      await clone.getByRole('button', { name: 'Close' }).click();

      await sheet.getByRole('button', { name: 'Next: Confirm' }).click();
      const pending = sheet.getByRole('region', {
        name: 'Waiting for a clone to join this feature',
      });
      await expect(pending).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Create and start' })).toBeDisabled();
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page, '.pending-clone');
      await page.screenshot({ path: testInfo.outputPath(`prep-confirm-waiting-${tag}.png`) });
    });
  }

  for (const size of SETTINGS_SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;
    test(`preparation: Settings folder review in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`/?scene=settings&theme=${theme}&pane=workspace-roots&prep=folders`);
      const add = page.getByRole('button', { name: 'Add workspace root' });
      await expect(add).toBeVisible();
      await add.click();
      const review = page.getByRole('region', { name: 'Add this folder to the workspace?' });
      await expect(review).toBeVisible();
      await review.scrollIntoViewIfNeeded();
      await noHorizontalOverflow(page);
      await targetsAtLeast24(page, '.folder-review');
      await page.screenshot({ path: testInfo.outputPath(`prep-settings-review-${tag}.png`) });
    });
  }
}
