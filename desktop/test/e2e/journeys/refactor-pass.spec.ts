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
 * Refactor pass journey: delivery → Plan refactor → What / Pipeline →
 * close mid-form → reopen the session draft on the same step → Review with a
 * shared change that needs consent → Launch child without automatic start.
 * Both saved records carry the reviewed shared setting, exactly one pass
 * exists, it waits for a manual Start, and the parent's lock names it.
 */
import { expect, test } from '@playwright/test';
import { closeApp, createFeatureViaForm, launchApp, type AppHandle } from '../helpers/app';
import { setFeatureStatus } from '../helpers/seed';
import { Transcript } from '../helpers/transcript';
import { createRepo, createWorld, destroyWorld } from '../helpers/world';

test('refactor pass: session draft, shared-change consent, one manual-start pass', async ({}, testInfo) => {
  const transcript = new Transcript(
    'refactor-pass',
    'Refactor launcher draft, parent changes and a single manual-start pass',
  );
  const world = createWorld('refactor-pass', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });
  let handle: AppHandle | null = null;
  try {
    transcript.section('Seed a published parent');
    handle = await launchApp(world, testInfo);
    await createFeatureViaForm(handle, {
      name: 'Refactor parent',
      repoPatterns: [/alpha/],
      waitForReady: true,
    });
    const parentId = (await handle.page.evaluate(() => window.agentico.listFeatures())).features[0]!
      .id;
    await closeApp(handle);
    handle = null;
    setFeatureStatus(world.stateDir, parentId, 'Published');
    handle = await launchApp(world, testInfo);
    const page = handle.page;
    await expect(page.getByRole('option', { name: 'Supervisor', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
      { timeout: 60_000 },
    );
    await page
      .getByRole('option', { name: /Refactor parent/ })
      .first()
      .click();
    const cockpit = page.getByLabel('Feature Refactor parent');
    await expect(cockpit).toBeVisible({ timeout: 60_000 });
    transcript.step('published parent open on its delivery summary');

    transcript.section('Start the form, leave it, and come back to the same step');
    const followUps = cockpit.getByRole('region', { name: 'Follow-up actions' });
    const plan = followUps.getByRole('button', { name: /Plan refactor/ });
    await expect(plan).toBeEnabled({ timeout: 30_000 });
    await plan.click();
    const dialog = page.getByRole('dialog', { name: 'Start refactor' });
    await expect(dialog).toBeVisible();
    const form = dialog.getByRole('form', { name: 'Start refactor' });
    await form.getByLabel('Child name').fill('Extract helpers');
    await form.getByLabel('Brief').fill('Pull the helpers into their own module.');
    await form.getByRole('button', { name: 'Next: Pipeline' }).click();
    await form.getByRole('radio', { name: /Medium/ }).check();
    await form.getByRole('button', { name: 'Next: Review' }).click();
    await expect(form.getByRole('heading', { name: 'Review the run contract' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await plan.click();
    await expect(form.getByText(/unfinished refactor is restored/)).toBeVisible();
    await expect(form.getByRole('heading', { name: 'Review the run contract' })).toBeVisible();
    transcript.step('closing kept the draft; reopening restored the Review step');

    transcript.section('A shared change needs consent before launch');
    const before = await page.evaluate((id) => window.agentico.getFeature(id), parentId);
    const nextRisk = before.riskLevel === 'high' ? 'low' : 'high';
    await form.getByLabel('Risk').selectOption(nextRisk);
    const shared = form.getByRole('region', { name: 'Changes to Refactor parent' });
    await expect(shared.getByRole('row', { name: /Risk/ })).toBeVisible();
    await form.getByRole('checkbox', { name: /Start immediately/ }).uncheck();
    const launch = form.getByRole('button', { name: 'Launch child' });
    await expect(launch).toBeDisabled();
    await shared.getByRole('checkbox', { name: /stays on Refactor parent/ }).check();
    await expect(launch).toBeEnabled();
    await launch.click();
    await expect(dialog).toHaveCount(0, { timeout: 60_000 });
    transcript.step(`launched with Risk ${nextRisk} acknowledged as a parent change`);

    transcript.section('Both records carry the reviewed setting; one pass waits for Start');
    const pass = cockpit.getByRole('region', { name: 'Refactor pass' });
    await expect(pass).toBeVisible({ timeout: 60_000 });
    const parent = await page.evaluate((id) => window.agentico.getFeature(id), parentId);
    const childId = parent.activeChild?.id;
    expect(childId).toBeTruthy();
    const child = await page.evaluate((id) => window.agentico.getFeature(id), childId!);
    expect(child.parentId).toBe(parentId);
    expect(parent.riskLevel).toBe(nextRisk);
    expect(child.riskLevel).toBe(nextRisk);
    expect(child.pipeline).toBe('medium');
    const features = (await page.evaluate(() => window.agentico.listFeatures())).features;
    expect(features).toHaveLength(1);
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.agentico.getFeature(id), childId!)).setup?.status,
        { timeout: 60_000 },
      )
      .toBe('done');
    // Without automatic start the pass stops at Ready for a manual Start.
    await expect(cockpit.getByRole('button', { name: 'Start pass' })).toBeVisible({
      timeout: 30_000,
    });
    const settled = await page.evaluate((id) => window.agentico.getFeature(id), childId!);
    expect(settled.status).toBe('Created');
    transcript.step('one pass, reviewed setting on both records, waiting at Ready');

    transcript.section('The parent summary names the pass and offers the way back');
    await pass.getByRole('button', { name: /Refactor parent summary/ }).click();
    const lock = cockpit.getByRole('region', { name: 'Active pass' });
    await expect(lock).toContainText('Extract helpers');
    await expect(cockpit.getByRole('region', { name: 'Follow-up actions' })).toHaveCount(0);
    await lock.getByRole('button', { name: 'Return to pass' }).click();
    await expect(pass).toBeVisible();
    transcript.step('parent summary locked with Return to pass; no second launch offered');
  } finally {
    if (handle !== null) await closeApp(handle);
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
