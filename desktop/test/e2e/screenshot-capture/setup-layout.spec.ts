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
import { contrast, noHorizontalOverflow, shot, targetAtLeast24 } from './layout-checks';

/**
 * Phase 18 setup layout: a remote host with many providers and a long
 * command, the models step and the sheet over a configuration remedy, in
 * both themes at the wide, mid and narrow sizes. Check again stays reachable
 * above the scrolling content and its busy state is captured; forced colours
 * and 200% zoom close the set.
 */

const SIZES = [
  { width: 1440, height: 900 },
  { width: 1080, height: 720 },
  { width: 700, height: 600 },
  { width: 400, height: 480 },
] as const;

const VARIANTS = ['providers-remote', 'models', 'sheet-config'] as const;

async function openScene(page: Page, theme: string, variant: string): Promise<Locator> {
  await page.goto(`http://localhost:9871/?scene=setup&variant=${variant}&theme=${theme}`);
  const surface =
    variant === 'sheet-config'
      ? page.getByRole('dialog', { name: 'Set up Agentico' })
      : page.getByRole('region', { name: 'First-launch setup' });
  await expect(surface).toBeVisible();
  return surface;
}

/** Check again is on screen and not covered, wherever the content scrolls. */
async function recheckReachable(page: Page, surface: Locator): Promise<Locator> {
  const recheck = surface.getByRole('button', { name: 'Check again' });
  await expect(recheck).toBeInViewport();
  await targetAtLeast24(recheck);
  const box = (await recheck.boundingBox())!;
  const topmost = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent ?? null,
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  expect(topmost).toBe('Check again');
  return recheck;
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    for (const variant of VARIANTS) {
      test(`${variant} in ${theme} at ${size.width}x${size.height}`, async ({ page }, testInfo) => {
        await page.setViewportSize(size);
        const surface = await openScene(page, theme, variant);
        if (variant === 'providers-remote') {
          await expect(surface).toContainText('build-box-eu-west-shared-runners');
          await expect(surface.locator('.provider-list > li')).toHaveCount(4);
        }
        await recheckReachable(page, surface);
        await noHorizontalOverflow(page);
        for (const text of await surface
          .locator('h1, h2, h3, .setup-wizard__where, .setup-wizard__freshness')
          .all()) {
          if (!(await text.isVisible())) continue;
          expect(await contrast(text, 'text')).toBeGreaterThanOrEqual(4.5);
        }
        await shot(page, testInfo, `setup-${variant}-${theme}-${size.width}x${size.height}`);
      });
    }

    test(`check again busy in ${theme} at ${size.width}x${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const surface = await openScene(page, theme, 'providers-remote');
      const recheck = await recheckReachable(page, surface);
      await recheck.click();
      await expect(recheck).toHaveAttribute('aria-busy', 'true');
      // The last result stays identifiable while the newer check runs.
      await expect(surface.locator('.setup-wizard__freshness')).toBeVisible();
      await shot(page, testInfo, `setup-checking-${theme}-${size.width}x${size.height}`);
    });
  }
}

test('forced colors and reduced motion keep setup legible', async ({ page }, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  const surface = await openScene(page, 'light', 'providers-remote');
  // Provider states are words, never colour alone.
  await expect(surface.getByText(/Needs attention/).first()).toBeVisible();
  await recheckReachable(page, surface);
  await shot(page, testInfo, 'setup-providers-remote-forced-colors');
});

// Browser zoom at 200% in a 1440x900 window lays out a 720x450 CSS-pixel
// viewport at device scale 2, which is exactly what this context emulates.
test('200% zoom keeps the setup sheet usable', async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 720, height: 450 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const surface = await openScene(page, 'dark', 'sheet-config');
  await expect(surface.getByRole('button', { name: 'Close' })).toBeInViewport();
  await recheckReachable(page, surface);
  await noHorizontalOverflow(page);
  await shot(page, testInfo, 'setup-sheet-config-zoom-200');
  await context.close();
});
