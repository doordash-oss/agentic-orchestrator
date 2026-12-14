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
 * Directing an active turn under rendering variants: forced colors, reduced
 * motion, a high-density display, browser zoom at 150 % and 200 % (the CSS
 * viewport a 1080 × 720 window gives at that zoom), either side of the
 * 700 px drawer threshold, a 760 × 800 window with a five-line draft and
 * four images, and the shared controls in Settings at its two sizes.
 */

async function openScene(
  page: Page,
  supervisor: string,
  size: { width: number; height: number },
  extra = '',
  theme: 'light' | 'dark' = 'light',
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
  // Every footer control stays whole inside the composer, at least 24 px
  // wide: a docked sidebar must wrap the footer, not clip Queue or crush
  // the model chip.
  const clipped = await page.evaluate(() => {
    const composer = document.querySelector('.supervisor-composer')!.getBoundingClientRect();
    return Array.from(document.querySelectorAll<HTMLElement>('.supervisor-composer__footer button'))
      .filter((node) => node.offsetParent !== null)
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.right > composer.right + 0.5 || rect.left < composer.left - 0.5 || rect.width < 24
        );
      })
      .map((node) => node.getAttribute('aria-label') ?? node.textContent);
  });
  expect(clipped).toEqual([]);
}

async function expandHolds(page: Page): Promise<void> {
  const queue = page.getByRole('region', { name: 'Queued messages' });
  await queue.getByRole('button', { name: 'Show all 4' }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(4);
}

async function queueFour(page: Page): Promise<void> {
  for (const text of [
    'Then rerun the lint step on Sidebar density',
    'Summarize what changed for the release notes',
    'Ping me when the review comments are resolved',
    'Also check the Release notes delivery plan',
  ]) {
    await composer(page).fill(text);
    await composer(page).press('Enter');
  }
  await composer(page).fill('A fifth thought, still drafting');
}

test.describe('forced colors', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`held rows, decision pill and tray keep their boundaries (${theme})`, async ({
      page,
    }, testInfo) => {
      await page.emulateMedia({ forcedColors: 'active' });
      const size = { width: 1080, height: 720 };
      await openScene(page, 'holds', size, '', theme);
      await expandHolds(page);
      const held = page.locator('.supervisor-queue__item[data-held="true"]').first();
      expect(await held.evaluate((node) => getComputedStyle(node).borderInlineStartWidth)).toBe(
        '2px',
      );
      await page.getByRole('button', { name: 'Resume queue with Demo' }).focus();
      await page.screenshot({ path: testInfo.outputPath(`variant-forced-holds-${theme}.png`) });

      await openScene(page, 'waiting', size, '', theme);
      await composer(page).fill('When this passes, open the review');
      await page.screenshot({ path: testInfo.outputPath(`variant-forced-decision-${theme}.png`) });

      await openScene(page, 'pending-harness', size, '&catalogue=multi', theme);
      await page.getByRole('button', { name: 'Stop turn & apply' }).focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await page.screenshot({ path: testInfo.outputPath(`variant-forced-tray-${theme}.png`) });

      await openScene(page, 'context-high', size, '', theme);
      await page.getByTestId('supervisor-model-chip').focus();
      await page.keyboard.press('Tab');
      await page.screenshot({ path: testInfo.outputPath(`variant-forced-ring-${theme}.png`) });
    });
  }
});

test('reduced motion: queued follow-ups during a running turn', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openScene(page, 'running', { width: 1080, height: 720 });
  await queueFour(page);
  await page.screenshot({ path: testInfo.outputPath('variant-reduced-motion-queued.png') });
  await expectLayout(page, 720);
});

test.describe('high density', () => {
  test.use({ deviceScaleFactor: 2 });
  test('held rows at 2x device pixels', async ({ page }, testInfo) => {
    await openScene(page, 'holds', { width: 1080, height: 720 });
    await expandHolds(page);
    await page.screenshot({ path: testInfo.outputPath('variant-dpr2-holds.png') });
    await expectLayout(page, 720);
  });
});

for (const zoom of [
  { name: 'zoom150', size: { width: 720, height: 480 } },
  { name: 'zoom200', size: { width: 540, height: 360 } },
]) {
  test(`browser ${zoom.name}: queued follow-ups and held rows`, async ({ page }, testInfo) => {
    await openScene(page, 'running', zoom.size);
    await queueFour(page);
    await page.screenshot({ path: testInfo.outputPath(`variant-${zoom.name}-queued.png`) });
    await expectLayout(page, zoom.size.height);
    await openScene(page, 'holds', zoom.size);
    await expandHolds(page);
    await page.screenshot({ path: testInfo.outputPath(`variant-${zoom.name}-holds.png`) });
    await expectLayout(page, zoom.size.height);
    await openScene(page, 'pending-harness', zoom.size, '&catalogue=multi');
    await page.screenshot({ path: testInfo.outputPath(`variant-${zoom.name}-tray.png`) });
    await expectLayout(page, zoom.size.height);
  });
}

for (const width of [699, 701]) {
  test(`drawer threshold at ${width} px: queue and decision`, async ({ page }, testInfo) => {
    const size = { width, height: 720 };
    await openScene(page, 'running', size);
    await queueFour(page);
    await page.screenshot({ path: testInfo.outputPath(`variant-w${width}-queued.png`) });
    await expectLayout(page, size.height);
    await openScene(page, 'waiting', size);
    await composer(page).fill('When this passes, open the review');
    await page.screenshot({ path: testInfo.outputPath(`variant-w${width}-decision.png`) });
    await expectLayout(page, size.height);
  });
}

test('760 × 800: four images and a five-line draft keep their space', async ({
  page,
}, testInfo) => {
  const size = { width: 760, height: 800 };
  await openScene(page, 'running', size, '&draft=images');
  await expect(
    page.getByRole('list', { name: 'Attached files' }).getByRole('listitem'),
  ).toHaveCount(4);
  const chipRows = await page
    .locator('.composer__chip')
    .evaluateAll((nodes) => new Set(nodes.map((node) => node.getBoundingClientRect().top)).size);
  expect(chipRows).toBe(1);
  const textarea = composer(page);
  const lines = await textarea.evaluate((node) => {
    const style = getComputedStyle(node);
    return node.clientHeight / parseFloat(style.lineHeight);
  });
  expect(lines).toBeGreaterThanOrEqual(4.9);
  await page.screenshot({ path: testInfo.outputPath('variant-760x800-images.png') });
  await expectLayout(page, size.height);
});

test('stress: long names, a long draft and a decision at 1080 × 720', async ({
  page,
}, testInfo) => {
  await openScene(page, 'waiting', { width: 1080, height: 720 }, '&catalogue=long&draft=long');
  await page.screenshot({ path: testInfo.outputPath('variant-stress-decision.png') });
  await expectLayout(page, 720);
});

for (const size of [
  { width: 680, height: 460 },
  { width: 900, height: 640 },
]) {
  test(`Settings at ${size.width} × ${size.height}: providers, defaults and a confirmation`, async ({
    page,
  }, testInfo) => {
    const tag = `${String(size.width)}x${String(size.height)}`;
    await page.setViewportSize(size);
    for (const pane of ['providers', 'workspace-defaults', 'diagnostics'] as const) {
      await page.goto(`/?scene=settings&theme=light&pane=${pane}&catalogue=multi`);
      await expect(page.getByRole('listbox', { name: 'Settings panes' })).toBeVisible();
      await page.waitForTimeout(500);
      await page.screenshot({ path: testInfo.outputPath(`variant-settings-${pane}-${tag}.png`) });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
    const clear = page.getByRole('button', { name: /Clear/ }).first();
    if (await clear.isVisible().catch(() => false)) {
      await clear.click();
      await page.waitForTimeout(300);
      await page.screenshot({
        path: testInfo.outputPath(`variant-settings-confirm-${tag}.png`),
      });
    }
  });
}
