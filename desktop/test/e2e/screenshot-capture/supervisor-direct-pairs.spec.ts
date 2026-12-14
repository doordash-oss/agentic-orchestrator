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

import { test, type Page } from '@playwright/test';

/*
 * Paired evidence for directing an active turn: the same states reached by
 * the same interactions on the build before and after the change, so the
 * images can be compared side by side. Every step is one both builds
 * support (fill, Enter, the model chip, its "Switch to …" action, `/new`,
 * Tab) and nothing asserts on wording only the newer build has; each state
 * settles with a short wait and is captured as it stands.
 */

const SIZES = [
  { width: 1080, height: 720 },
  { width: 400, height: 480 },
] as const;
const COMPOSER_SIZES = [...SIZES, { width: 1440, height: 900 }] as const;

const FOLLOW_UPS = [
  'Then rerun the lint step on Sidebar density',
  'Summarize what changed for the release notes\nKeep it to three bullets',
  'Ping me when the review comments are resolved',
  'Also check the Release notes delivery plan',
];

async function openScene(
  page: Page,
  supervisor: string,
  theme: 'light' | 'dark',
  size: { width: number; height: number },
  extra = '',
): Promise<void> {
  await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
  await page.setViewportSize(size);
  await page.goto(`/?scene=overview-lanes&theme=${theme}&supervisor=${supervisor}${extra}`);
  await composer(page).waitFor();
  await settle(page);
}

function composer(page: Page) {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(400);
}

async function queueFollowUps(page: Page, count: number): Promise<void> {
  for (const text of FOLLOW_UPS.slice(0, count)) {
    await composer(page).fill(text);
    await composer(page).press('Enter');
    await page.waitForTimeout(120);
  }
}

async function shot(page: Page, name: string, outputPath: (name: string) => string) {
  await settle(page);
  await page.screenshot({ path: outputPath(`${name}.png`) });
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of COMPOSER_SIZES) {
    const tag = `${theme}-${String(size.width)}x${String(size.height)}`;

    test(`pair: composer states in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      const out = (name: string) => testInfo.outputPath(name);
      await openScene(page, 'running', theme, size);
      await composer(page).fill('Then rerun the lint step on Sidebar density');
      await shot(page, `pair-running-draft-${tag}`, out);

      await queueFollowUps(page, 4);
      await composer(page).fill('A fifth thought, still drafting');
      await shot(page, `pair-running-queued-${tag}`, out);

      await openScene(page, 'waiting', theme, size);
      await composer(page).fill('When this passes, open the review');
      await shot(page, `pair-waiting-draft-${tag}`, out);
    });
  }

  for (const size of SIZES) {
    const tag = `${theme}-${String(size.width)}x${String(size.height)}`;

    test(`pair: chip, dialogs, tray and ring in ${theme} at ${size.width} × ${size.height}`, async ({
      page,
    }, testInfo) => {
      const out = (name: string) => testInfo.outputPath(name);
      const chip = page.getByTestId('supervisor-model-chip');

      await openScene(page, 'running', theme, size, '&catalogue=multi');
      await chip.click();
      await page.getByRole('textbox', { name: 'Filter models' }).waitFor({ timeout: 10_000 });
      await shot(page, `pair-chip-open-${tag}`, out);

      await openScene(page, 'running', theme, size, '&catalogue=multi');
      await queueFollowUps(page, 2);
      await chip.click();
      await page.getByRole('button', { name: /Switch to Codex/ }).click({ timeout: 10_000 });
      await shot(page, `pair-switch-dialog-${tag}`, out);

      await openScene(page, 'running', theme, size);
      await queueFollowUps(page, 1);
      // The first Enter picks /new from the slash menu, the second runs it.
      await composer(page).fill('/new');
      await composer(page).press('Enter');
      await page.waitForTimeout(150);
      await composer(page).press('Enter');
      await shot(page, `pair-reset-dialog-${tag}`, out);

      await openScene(page, 'pending-model', theme, size);
      await composer(page).fill('Use the planner for the next step');
      await shot(page, `pair-pending-model-${tag}`, out);

      await openScene(page, 'context-high', theme, size);
      await chip.focus();
      await page.keyboard.press('Tab');
      await shot(page, `pair-ring-focus-${tag}`, out);
    });
  }
}
