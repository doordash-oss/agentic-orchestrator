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

/**
 * The first feature view's header and work tabs: identity, the effect-named
 * Retry with its stated increase, the scheduled auto-resume, and the tab
 * reasons — in both themes, at the three reference sizes.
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

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`budget failure names the retry by its effect (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=cockpit-first-view&view=budget&theme=${theme}`);
      const identity = page.getByRole('group', { name: 'Repository and branch' });
      await expect(identity).toBeVisible();
      await expect(identity.getByRole('button', { name: '+2 repositories' })).toBeVisible();
      const card = page.getByRole('alert').filter({ hasText: 'iteration_budget_exhausted' });
      await expect(card.getByRole('button', { name: 'Retry with more iterations' })).toBeVisible();
      await expect(card.getByText('Adds 10 more iterations.')).toBeVisible();
      const retry = page
        .getByRole('group', { name: 'Feature actions' })
        .getByRole('button', { name: 'Retry with more iterations' });
      await expect(retry).toBeVisible();
      const box = await retry.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(24);
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`first-view-budget-${tag}.png`) });

      // The full repository list is one keyboard press away.
      await identity.getByRole('button', { name: '+2 repositories' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('list', { name: 'All repositories' })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`first-view-repos-${tag}.png`) });
    });

    test(`scheduled auto-resume keeps Retry secondary (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(
        `http://localhost:9871/?scene=cockpit-first-view&view=autoresume&theme=${theme}`,
      );
      await expect(page.getByRole('button', { name: /Cancel auto-resume/ })).toBeVisible();
      const actions = page.getByRole('group', { name: 'Feature actions' });
      await expect(actions.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
      await actions.getByLabel('More actions').click();
      await expect(
        page.getByText('Retries now instead of waiting for the scheduled resume.'),
      ).toBeVisible();
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`first-view-autoresume-${tag}.png`) });
    });

    test(`a run finishing under the reader keeps the passage (${tag})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(
        `http://localhost:9871/?scene=cockpit-first-view&view=finished&theme=${theme}`,
      );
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
      if (size.width === 400) {
        // Compact: the phase and its position lead; the track waits behind Phases.
        await expect(page.locator('.phase-rail__summary')).toBeVisible();
        await expect(page.getByRole('group', { name: 'Run phases' })).toBeHidden();
        await page.getByRole('button', { name: 'Phases' }).click();
        await expect(page.getByRole('group', { name: 'Run phases' })).toBeVisible();
      } else {
        await expect(page.locator('.phase-rail__summary')).toBeHidden();
      }
      await noHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`first-view-finished-${tag}.png`) });

      await route.click();
      await expect(page.getByRole('region', { name: 'Feature aftercare' })).toBeVisible();
      await expect(page.locator('.aftercare-workspace__headline')).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath(`first-view-delivery-${tag}.png`) });
    });

    test(`unavailable tabs say why on focus (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await page.goto(`http://localhost:9871/?scene=cockpit-first-view&view=budget&theme=${theme}`);
      const tablist = page.getByRole('tablist', { name: 'Stage view' });
      await expect(tablist.getByRole('tab')).toHaveCount(4);
      await tablist.getByRole('tab', { selected: true }).focus();
      await page.keyboard.press('Home');
      // Browse to the first unavailable tab without switching.
      const tabs = await tablist.getByRole('tab').all();
      let reasonShown = false;
      for (const tab of tabs) {
        if ((await tab.getAttribute('aria-disabled')) === 'true') {
          await tab.focus();
          const reasonId = await tab.getAttribute('aria-describedby');
          const reason = page.locator(`#${reasonId}`);
          await expect(reason).toBeVisible();
          const reasonBox = await reason.boundingBox();
          expect(reasonBox!.x).toBeGreaterThanOrEqual(0);
          expect(reasonBox!.x + reasonBox!.width).toBeLessThanOrEqual(size.width);
          reasonShown = true;
          break;
        }
        await page.keyboard.press('ArrowRight');
      }
      expect(reasonShown).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`first-view-tabs-${tag}.png`) });
    });
  }
}
