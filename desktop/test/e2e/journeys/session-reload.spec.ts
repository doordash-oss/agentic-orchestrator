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

/**
 * A window reload resumes the session against the packaged app and the real
 * bundled server: a half-written Supervisor draft with a selected range, then
 * a feature opened, then a reload. The main process hands the session back
 * from memory, so the feature is still current, Back returns to the
 * Supervisor with the draft intact and its selection restored, and Forward
 * reopens the feature. Nothing is sent, and nothing reaches Settings.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { assertNoLeakedProcesses, closeApp, launchApp, type AppHandle } from '../helpers/app';
import { createRepo, createWorld, destroyWorld } from '../helpers/world';

const FEATURE_NAME = 'Reload Anchor';
const DRAFT = 'Reload keeps this draft\nand its second line';

function composer(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

function historyButton(page: Page, name: 'Back' | 'Forward'): Locator {
  return page.getByRole('button', { name, exact: true });
}

test('a reload resumes history and the unsent Supervisor draft', async ({}, testInfo) => {
  const world = createWorld('session-reload', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'reload-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'session-reload' });
    const page = handle.page;
    await expect(page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    await page.evaluate(
      async (name) =>
        window.agentico.createFeature({
          name,
          description: 'Selection anchor for the reload journey.',
          repoKeys: ['reload-lab'],
          useCurrentBranch: false,
        }),
      FEATURE_NAME,
    );
    const featureRow = page.getByRole('option', { name: new RegExp(FEATURE_NAME) });
    await expect(featureRow).toBeVisible({ timeout: 30_000 });

    // Draft on the Supervisor and select "keeps" backwards from its end.
    await page.getByRole('option', { name: 'Supervisor', exact: true }).click();
    await composer(page).fill(DRAFT);
    await composer(page).press('Control+Home');
    for (let step = 0; step < 'Reload keeps'.length; step += 1) {
      await composer(page).press('ArrowRight');
    }
    for (let step = 0; step < 'keeps'.length; step += 1) {
      await composer(page).press('Shift+ArrowLeft');
    }

    await featureRow.click();
    const cockpit = page.getByLabel(`Feature ${FEATURE_NAME}`);
    await expect(cockpit).toBeVisible({ timeout: 30_000 });

    await page.reload();

    // The handed-off history wins over any default: the feature stays current.
    await expect(page.getByLabel(`Feature ${FEATURE_NAME}`)).toBeVisible({ timeout: 60_000 });
    await expect(historyButton(page, 'Back')).toBeEnabled();
    await historyButton(page, 'Back').click();
    await expect(page.getByRole('region', { name: 'Supervisor', exact: true })).toBeVisible();
    await expect(composer(page)).toHaveValue(DRAFT);
    await expect(composer(page)).toBeFocused();
    await expect
      .poll(() =>
        composer(page).evaluate((element) => {
          const area = element as HTMLTextAreaElement;
          return [area.selectionStart, area.selectionEnd];
        }),
      )
      .toEqual(['Reload '.length, 'Reload keeps'.length]);

    await historyButton(page, 'Forward').click();
    await expect(page.getByLabel(`Feature ${FEATURE_NAME}`)).toBeVisible();

    // The draft lived only in memory: Settings never saw it, and nothing was sent.
    const settings = await page.evaluate(() => window.agentico.getSettings());
    expect(JSON.stringify(settings)).not.toContain('Reload keeps this draft');
    const transcript = await page.evaluate(() => window.agentico.getSupervisorTranscript({}));
    expect(JSON.stringify(transcript)).not.toContain('Reload keeps this draft');
  } finally {
    if (handle !== null) await closeApp(handle);
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
