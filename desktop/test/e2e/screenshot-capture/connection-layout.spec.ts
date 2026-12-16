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
import { contrast, noHorizontalOverflow, targetAtLeast24 } from './layout-checks';

async function openFailedSwitch(page: Page): Promise<Locator> {
  await page.goto('/?scene=connection&variant=switch-failed&theme=dark');
  const card = page.getByRole('region', { name: 'Agentico connection' });
  await expect(card).toBeVisible();
  return card;
}

/** The headline, status, identity and every action stay legible and reachable. */
async function cardReadable(page: Page, card: Locator): Promise<void> {
  await noHorizontalOverflow(page);
  for (const selector of [
    '.connection__title',
    '.connection__headline',
    '.connection__status-detail',
    '.connection__identity dt',
    '.connection__identity dd',
  ]) {
    for (const node of await card.locator(selector).all()) {
      expect(await contrast(node, 'text'), selector).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const button of await card.locator('.connection__actions button').all()) {
    await targetAtLeast24(button);
    expect(await contrast(button, 'text')).toBeGreaterThanOrEqual(4.5);
  }
  const toggle = card.getByRole('button', { name: /Connection steps/ });
  await targetAtLeast24(toggle);
}

test('a failed switch leaves a usable server chooser on a narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 480 });
  const card = await openFailedSwitch(page);
  await cardReadable(page, card);
  await card.getByRole('button', { name: 'Choose another server' }).click();
  const list = page.getByRole('listbox');
  await expect(list).toBeVisible();
  await expect(list.getByRole('option')).not.toHaveCount(0);
  for (const option of await list.getByRole('option').all()) {
    await targetAtLeast24(option);
  }
  await noHorizontalOverflow(page);
});

/** Check again is on screen and not covered, wherever the content scrolls. */
async function recheckReachable(page: Page, surface: Locator): Promise<void> {
  const recheck = surface.getByRole('button', { name: 'Check again' });
  await expect(recheck).toBeInViewport();
  await targetAtLeast24(recheck);
  const box = (await recheck.boundingBox())!;
  const topmost = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent ?? null,
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  expect(topmost).toBe('Check again');
}

test.describe('compact setup at 200% zoom', () => {
  test.use({ viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 });

  test('the setup sheet leaves Close and Check again unobstructed', async ({ page }) => {
    await page.goto('/?scene=setup&variant=sheet-config&theme=dark');
    const surface = page.getByRole('dialog', { name: 'Set up Agentico' });
    await expect(surface.getByRole('button', { name: 'Close' })).toBeInViewport();
    await recheckReachable(page, surface);
    await noHorizontalOverflow(page);
  });
});

test('forced colors retain named setup states and an operable retry action', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.goto('/?scene=setup&variant=providers-remote&theme=light');
  const surface = page.getByRole('region', { name: 'First-launch setup' });
  await expect(surface.getByText(/Needs attention/).first()).toBeVisible();
  await recheckReachable(page, surface);
});
