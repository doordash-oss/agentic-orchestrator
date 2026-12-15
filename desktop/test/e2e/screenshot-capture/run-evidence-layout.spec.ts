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

/**
 * Tracing a run to its evidence: the run switcher's pages, the sealed-run
 * outcome with its evidence choices, the named file viewer and the recorded
 * session reader — in both themes, at the three reference sizes.
 */
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1080, height: 720 },
  { width: 400, height: 480 },
] as const;

async function noHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function targetAtLeast24(control: Locator): Promise<void> {
  const box = await control.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(24);
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`sealed outcome leads with why it ended (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=run-evidence&theme=${theme}`);
      const heading = page.getByRole('region', { name: 'Sealed run' });
      await expect(heading).toContainText('Search revamp · Run 7');
      await expect(
        page.getByRole('heading', { name: /^Run 7 ended: sealed by rewind/ }),
      ).toBeVisible();
      for (const name of [/^Sessions: /, /^Artifacts: /, /^Logs: /]) {
        await targetAtLeast24(page.getByRole('button', { name }));
      }
      await targetAtLeast24(heading.getByRole('button', { name: 'Return to current' }));
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`run-evidence-outcome-${tag}.png`) });
    });

    test(`run switcher pins Current and marks the selection (${tag})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=run-evidence&theme=${theme}`);
      const trigger = page.getByRole('button', { name: /^Switch run/ });
      await trigger.focus();
      await page.keyboard.press('ArrowDown');
      const menu = page.getByRole('menu', { name: 'Switch run' });
      await expect(menu.getByRole('menuitemradio', { name: /^Current · Run 8/ })).toBeVisible();
      const selected = menu.getByRole('menuitemradio', { name: /^Run 7 · / });
      await expect(selected).toHaveAttribute('aria-checked', 'true');
      await expect(selected).toBeFocused();
      // The menu scrolls within itself rather than overflowing a short window.
      const box = await menu.boundingBox();
      expect(box!.y + box!.height).toBeLessThanOrEqual(size.height);
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`run-evidence-switcher-${tag}.png`) });
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
    });

    test(`artifact viewer names its source and range (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=run-evidence&theme=${theme}`);
      await page.getByRole('button', { name: /^Artifacts: / }).click();
      const row = page.getByRole('button', { name: /^Open artifact / }).first();
      await row.click();
      const viewer = page.getByRole('region', { name: /^Artifact viewer: / });
      await expect(viewer).toContainText('Run 7');
      await expect(viewer).toContainText(/Bytes 0/);
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`run-evidence-artifact-${tag}.png`) });
      await page.keyboard.press('Escape');
      await expect(viewer).toHaveCount(0);
    });

    test(`recorded session opens near its end (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=run-evidence&theme=${theme}`);
      await page.getByRole('button', { name: /^Sessions: / }).click();
      await page.locator('[data-evidence-row]').first().click();
      await expect(page.getByRole('tablist').first()).toBeVisible();
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`run-evidence-session-${tag}.png`) });
    });

    if (size.width >= 1080) {
      test(`signal source takes the docked inspector's place (${tag})`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(size);
        await page.goto(`http://localhost:9871/?scene=cockpit-first-view&theme=${theme}`);
        const toggle = page.getByRole('button', { name: 'Toggle inspector' });
        if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
        const dock = page.getByRole('complementary', { name: 'Feature inspector' });
        await expect(dock).toBeVisible();
        const facts = dock.getByRole('heading', { level: 2 });
        await expect(facts).toBeVisible();
        await page.getByRole('button', { name: 'Signal trace' }).first().click();
        const opener = page.getByRole('button', { name: /^Inspect raw record / }).last();
        await opener.scrollIntoViewIfNeeded();
        await opener.click();
        const source = dock.getByRole('complementary', { name: 'Validated source' });
        await expect(source).toBeVisible();
        await expect(page.getByRole('complementary', { name: 'Validated source' })).toHaveCount(1);
        await expect(facts).toBeHidden();
        await targetAtLeast24(source.getByRole('button', { name: 'Close validated source' }));
        await noHorizontalOverflow(page);
        await page.screenshot({ path: testInfo.outputPath(`run-evidence-dock-source-${tag}.png`) });
        await source.getByRole('button', { name: 'Close validated source' }).focus();
        await page.keyboard.press('Escape');
        await expect(source).toHaveCount(0);
        await expect(facts).toBeVisible();
        await expect(opener).toBeFocused();
      });
    }

    test(`signal source opens beside the event or as a drawer (${tag})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=run-evidence&theme=${theme}`);
      await page.getByRole('button', { name: /^Sessions: / }).click();
      await page.locator('[data-evidence-row]').first().click();
      const opener = page.getByRole('button', { name: /^Inspect raw record / }).last();
      await opener.scrollIntoViewIfNeeded();
      await opener.click();
      const source = page
        .getByRole('complementary', { name: 'Validated source' })
        .or(page.getByRole('dialog', { name: 'Validated source' }));
      await expect(source).toBeVisible();
      await expect(source).toContainText(/Record\s*\d+/);
      await targetAtLeast24(source.getByRole('button', { name: 'Close validated source' }));
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`run-evidence-source-${tag}.png`) });
      await source.getByRole('button', { name: 'Close validated source' }).focus();
      await page.keyboard.press('Escape');
      await expect(source).toHaveCount(0);
      await expect(opener).toBeFocused();
    });
  }
}
