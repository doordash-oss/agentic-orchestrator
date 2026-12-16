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
import { contrast, noHorizontalOverflow, targetAtLeast24, visibleFocusRing } from './layout-checks';

async function openChanges(page: Page, theme: string): Promise<Locator> {
  await page.goto(`/?scene=changes&variant=patch&theme=${theme}`);
  const changes = page.getByRole('region', { name: 'Changes', exact: true });
  await expect(changes).toBeVisible();
  return changes;
}

async function openFeedback(page: Page, theme: string, kind = 'all'): Promise<Locator> {
  await page.goto(`/?scene=review-feedback&variant=${kind}&theme=${theme}`);
  const workspace = page.getByRole('dialog', { name: 'Address review feedback' });
  await expect(workspace).toBeVisible();
  await expect(workspace.getByRole('main', { name: 'Review feedback' })).toBeVisible();
  return workspace;
}

for (const { width, mode } of [
  { width: 400, mode: 'unified' },
  { width: 1440, mode: 'side-by-side' },
]) {
  test(`Split at ${width} px keeps focus on the chosen control`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const changes = await openChanges(page, 'light');
    await expect(changes.getByRole('region', { name: /^Changes in / })).toBeVisible();
    await changes.getByRole('button', { name: 'Split', exact: true }).click();
    await expect(changes.getByRole('button', { name: 'Split', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await expect(changes).toHaveAttribute('data-mode', mode);
    if (mode === 'unified') {
      await expect(
        changes.getByRole('status').filter({ hasText: 'Split needs more room' }),
      ).toBeVisible();
    }
    await expect(changes.getByRole('button', { name: 'Split', exact: true })).toBeFocused();
    await noHorizontalOverflow(page);
  });
}

test('the feedback drawer keeps the out-of-view selection reachable', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 480 });
  const workspace = await openFeedback(page, 'dark');
  const ledger = workspace.getByRole('group', { name: 'Selection' });
  await expect(ledger).toContainText('selected across all repositories');
  const drawerOpener = workspace.getByRole('button', { name: 'Repositories and filters' });
  await targetAtLeast24(drawerOpener);
  await drawerOpener.click();
  const drawer = page.getByRole('dialog', { name: 'Repositories and filters' });
  await expect(drawer.getByRole('radiogroup', { name: 'Repository scope' })).toBeVisible();
  await drawer.getByRole('radio', { name: /publish-web/ }).check();
  await noHorizontalOverflow(page);

  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(ledger).toContainText('selected outside this view');
  const review = ledger.getByRole('button', { name: /^Review selected/ });
  await targetAtLeast24(review);
  await visibleFocusRing(page, review);
  expect(await contrast(ledger, 'text')).toBeGreaterThanOrEqual(4.5);
  await noHorizontalOverflow(page);
});
test('changes and feedback keep outlines and selection under forced colors and reduced motion', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  const changes = await openChanges(page, 'dark');
  await expect(changes.getByRole('region', { name: /^Changes in / })).toBeVisible();
  await visibleFocusRing(page, changes.getByRole('button', { name: 'Unified', exact: true }));
  const animated = await page.evaluate(
    () =>
      [...document.querySelectorAll('*')].filter((element) => {
        const style = getComputedStyle(element);
        return style.animationName !== 'none' && parseFloat(style.animationDuration) > 0.01;
      }).length,
  );
  expect(animated).toBe(0);

  const workspace = await openFeedback(page, 'dark', 'file');
  await visibleFocusRing(page, workspace.getByRole('button', { name: /^Review selected/ }));
});
