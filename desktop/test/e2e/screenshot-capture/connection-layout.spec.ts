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
import {
  contrast,
  noHorizontalOverflow,
  shot,
  targetAtLeast24,
  visibleFocusRing,
} from './layout-checks';

/**
 * Phase 18 connection layout: each attempt and failure state in both themes
 * at the wide, mid and narrow sizes, with the steps open and the chooser
 * open, then forced colours with reduced motion and 200% zoom. Every check
 * reads rendered geometry and colour; PHASE_SCREENSHOT_DIR collects the
 * images for the phase ledger.
 */

const SIZES = [
  { width: 1440, height: 900 },
  { width: 1080, height: 720 },
  { width: 700, height: 600 },
  { width: 400, height: 480 },
] as const;

async function openScene(page: Page, theme: string, variant: string): Promise<Locator> {
  await page.goto(`http://localhost:9871/?scene=connection&variant=${variant}&theme=${theme}`);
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

type Act = (page: Page, card: Locator) => Promise<void>;

const SCENES: ReadonlyArray<{ variant: string; expectText: RegExp; act?: Act }> = [
  {
    variant: 'connecting',
    expectText: /build-box/,
    act: async (_page, card) => {
      await card.getByRole('button', { name: /Connection steps/ }).click();
      const stages = card.locator('.connection__stage');
      await expect(stages).toHaveCount(6);
      await expect(card.locator('.connection__stage[data-state="current"]')).toContainText(
        'Authenticate',
      );
      for (const word of await card.locator('.connection__stage-state').all()) {
        expect(await contrast(word, 'text')).toBeGreaterThanOrEqual(4.5);
      }
    },
  },
  {
    variant: 'choose',
    expectText: /alpha/,
    act: async (_page, card) => {
      // Duplicate local names are told apart by their runtime folder.
      await expect(card.locator('.connection__picker-runtime')).toContainText([
        '/opt/agentico/runtime',
        '/Users/dev/src/agentico/.runtime',
        '/Users/dev/.agentico/alpha',
      ]);
      for (const row of await card.locator('.connection__picker-row').all()) {
        await targetAtLeast24(row);
        expect(await contrast(row, 'border')).toBeGreaterThanOrEqual(3);
      }
    },
  },
  { variant: 'link-failed', expectText: /Retry link/ },
  {
    variant: 'switch-failed',
    expectText: /Back to alpha/,
    act: async (_page, card) => {
      const first = card.locator('.connection__actions button').first();
      await expect(first).toHaveText('Back to alpha');
    },
  },
  { variant: 'crash-scheduled', expectText: /attempt 2 of 3/ },
  { variant: 'remote-lost', expectText: /did not come back/ },
];

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    for (const scene of SCENES) {
      test(`${scene.variant} in ${theme} at ${size.width}x${size.height}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(size);
        const card = await openScene(page, theme, scene.variant);
        await expect(card).toContainText(scene.expectText);
        await scene.act?.(page, card);
        await cardReadable(page, card);
        await shot(
          page,
          testInfo,
          `connection-${scene.variant}-${theme}-${size.width}x${size.height}`,
        );
      });
    }

    test(`chooser open in ${theme} at ${size.width}x${size.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      const card = await openScene(page, theme, 'switch-failed');
      await card.getByRole('button', { name: 'Choose another server' }).click();
      const list = page.getByRole('listbox');
      await expect(list).toBeVisible();
      await expect(list.getByRole('option')).not.toHaveCount(0);
      for (const option of await list.getByRole('option').all()) {
        await targetAtLeast24(option);
      }
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `connection-chooser-${theme}-${size.width}x${size.height}`);
    });
  }

  test(`keyboard focus is visible in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1080, height: 720 });
    const card = await openScene(page, theme, 'switch-failed');
    for (const button of await card.locator('.connection__actions button').all()) {
      await visibleFocusRing(page, button);
    }
    await visibleFocusRing(page, card.getByRole('button', { name: /Connection steps/ }));
  });
}

test('forced colors and reduced motion keep the connection legible', async ({ page }, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  const card = await openScene(page, 'light', 'connecting');
  await card.getByRole('button', { name: /Connection steps/ }).click();
  // Every stage states its outcome in words, never colour alone.
  await expect(card.locator('.connection__stage-state').first()).toBeVisible();
  const animated = await card.evaluate((root) =>
    [...root.querySelectorAll('*')].some((node) => {
      const style = getComputedStyle(node);
      return style.animationName !== 'none' && parseFloat(style.animationDuration) > 0.01;
    }),
  );
  expect(animated).toBe(false);
  await noHorizontalOverflow(page);
  await shot(page, testInfo, 'connection-connecting-forced-colors');
});

// Browser zoom at 200% in a 1440x900 window lays out a 720x450 CSS-pixel
// viewport at device scale 2, which is exactly what this context emulates.
test('200% zoom keeps the failed switch reachable', async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 720, height: 450 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const card = await openScene(page, 'dark', 'switch-failed');
  const first = card.locator('.connection__actions button').first();
  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport();
  await noHorizontalOverflow(page);
  await shot(page, testInfo, 'connection-switch-failed-zoom-200');
  await context.close();
});
