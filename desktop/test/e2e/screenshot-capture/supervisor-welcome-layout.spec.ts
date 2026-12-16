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

async function box(page: Page, selector: string) {
  const found = await page.locator(selector).first().boundingBox();
  expect(found, selector).not.toBeNull();
  return found!;
}

// The short composition and the full panorama have different height rules.
for (const { theme, size } of [
  { theme: 'dark', size: { width: 400, height: 480 } },
  { theme: 'light', size: { width: 1080, height: 720 } },
]) {
  test(`welcome geometry in ${theme} at ${size.width} × ${size.height}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
    await page.setViewportSize(size);
    await page.goto(`/?scene=overview-lanes&theme=${theme}&supervisor=chosen`);
    await expect(page.getByRole('heading', { name: 'Good afternoon.' })).toBeVisible();
    const composer = await box(page, '.supervisor-composer');
    const text = await box(page, '.supervisor-welcome__text');
    const greeting = await box(page, '.supervisor-welcome__greeting');
    // The greeting starts at the composer's own text inset.
    expect(Math.abs(greeting.x - (composer.x + 13))).toBeLessThanOrEqual(1);
    expect(Math.abs(text.width - composer.width)).toBeLessThanOrEqual(1);
    // The greeting and the composer share the window without overlap.
    expect(greeting.y + greeting.height).toBeLessThanOrEqual(composer.y);
    expect(composer.y + composer.height).toBeLessThanOrEqual(size.height);

    const art = page.locator('.supervisor-welcome__art:visible');
    await expect(art).toHaveCount(1);
    const artBox = (await art.boundingBox())!;
    // Full pane width and 24 px clear between the art and the text.
    const pane = await box(page, '.supervisor-page__transcript');
    expect(Math.abs(artBox.width - pane.width)).toBeLessThanOrEqual(1);
    expect(Math.round(text.y - (artBox.y + artBox.height))).toBe(24);
    const short = size.height <= 600;
    if (short) {
      expect(artBox.height).toBeGreaterThanOrEqual(72);
      expect(artBox.height).toBeLessThanOrEqual(96);
    } else {
      expect(artBox.height).toBeGreaterThanOrEqual(180);
      expect(artBox.height).toBeLessThanOrEqual(280);
    }
    // The A's apex and both feet stay inside the visible art.
    const legs = await page
      .locator('.supervisor-welcome__art:visible .welcome-leg')
      .evaluateAll((paths) => paths.map((path) => path.getBoundingClientRect().toJSON()));
    expect(legs).toHaveLength(2);
    for (const leg of legs as DOMRect[]) {
      expect(leg.left).toBeGreaterThanOrEqual(artBox.x);
      expect(leg.right).toBeLessThanOrEqual(artBox.x + artBox.width);
      expect(leg.top).toBeGreaterThanOrEqual(artBox.y - 1);
      expect(leg.bottom).toBeLessThanOrEqual(artBox.y + artBox.height + 1);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
}
