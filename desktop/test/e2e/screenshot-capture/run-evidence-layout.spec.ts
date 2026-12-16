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

import { expect, test } from '@playwright/test';
import { noHorizontalOverflow, targetAtLeast24 } from './layout-checks';

test('finishing a run preserves the narrow reading view until delivery is requested', async ({
  page,
}) => {
  const size = { width: 400, height: 480 };
  await page.setViewportSize(size);
  await page.goto('/?scene=cockpit-first-view&view=finished&theme=light');
  const live = page.getByRole('tab', { name: 'Live' });
  await expect(live).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => {
    const scene = window as unknown as {
      __firstViewFinished: boolean;
      __agenticoMock: { emitAppEvent(event: unknown): void };
    };
    scene.__firstViewFinished = true;
    scene.__agenticoMock.emitAppEvent({
      type: 'invalidated',
      kind: 'feature.updated',
      featureId: 'abcd1234ef567890',
    });
  });
  const route = page.getByRole('button', { name: 'Open delivery summary' });
  await expect(route).toBeVisible();
  await expect(live).toHaveAttribute('aria-selected', 'true');
  const box = await route.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(24);
  expect(box!.x + box!.width).toBeLessThanOrEqual(size.width);
  // Compact: the phase and its position lead; the track waits behind Phases.
  await expect(page.locator('.phase-rail__summary')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Run phases' })).toBeHidden();
  await page.getByRole('button', { name: 'Phases' }).click();
  await expect(page.getByRole('group', { name: 'Run phases' })).toBeVisible();
  await noHorizontalOverflow(page);

  await route.click();
  await expect(page.getByRole('region', { name: 'Feature aftercare' })).toBeVisible();
  await expect(page.locator('.aftercare-workspace__headline')).toBeFocused();
});

test('the source replaces the docked inspector and Escape restores focus', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?scene=cockpit-first-view&theme=light');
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

  await source.getByRole('button', { name: 'Close validated source' }).focus();
  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await expect(facts).toBeVisible();
  await expect(opener).toBeFocused();
});

test('the source drawer returns focus to the signal on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 480 });
  await page.goto('/?scene=run-evidence&theme=dark');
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

  await source.getByRole('button', { name: 'Close validated source' }).focus();
  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await expect(opener).toBeFocused();
});
