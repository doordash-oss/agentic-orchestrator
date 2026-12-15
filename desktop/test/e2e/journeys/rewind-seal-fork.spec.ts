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
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  setTheme,
  setWindowSize,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import { createRepo, createWorld, destroyWorld, seedRunHistory } from '../helpers/world';

test('rewind: full-phase preview, typed confirmation, atomic fork, provenance, warnings, and recovery', async ({}, testInfo) => {
  const transcript = new Transcript(
    'rewind-seal-fork',
    'Full/partial rewind, pipeline upgrade, typed confirmation, provenance, warnings, and crash-recovery journey',
  );
  const world = createWorld('rewind-seal-fork', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'signal-lab', { commit: true });
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'rewind-seal-fork' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });

    transcript.section('Create one isolated feature');
    await createFeatureViaForm(handle, {
      name: 'Rewind Journey',
      description: 'Exercise the rewind seal-and-fork journey.',
      repoPatterns: [/signal-lab/],
      waitForReady: true,
    });

    const featureId = await handle.page.evaluate(async () => {
      const features = (await window.agentico.listFeatures()).features;
      return features.find((feature) => feature.name === 'Rewind Journey')?.id;
    });
    if (!featureId) throw new Error('created rewind feature was not listed');
    transcript.section('Seed an eligible current run and seven sealed predecessors');
    await closeApp(handle);
    handle = null;
    seedRunHistory(world, featureId);
    handle = await launchApp(world, testInfo, { traceName: 'rewind-seal-fork-seeded' });
    await handle.page.getByRole('option', { name: 'Rewind Journey' }).click();

    transcript.section('Open the rewind journey dialog');
    await handle.page.locator('summary[aria-label="More actions"]').click();
    let rewindButton = handle.page.getByRole('menuitem', { name: 'Rewind feature' });
    await expect(rewindButton).toBeVisible();
    await rewindButton.click();

    transcript.section('Verify the rewind dialog opens with nothing chosen');
    const dialog = handle.page.getByRole('dialog', { name: /Rewind/ });
    await expect(dialog).toBeVisible();
    const continueButton = dialog.getByRole('button', { name: 'Continue' });
    await expect(continueButton).toBeDisabled();
    await expect(dialog.locator('input[name="rewind-target-phase"]:checked')).toHaveCount(0);

    transcript.section('Choose Implement; its scope must be chosen explicitly');
    const targetRadio = dialog.locator('input[name="rewind-target-phase"][value="implement"]');
    await targetRadio.check();
    await expect(targetRadio).toBeChecked();
    const scope = dialog.getByRole('radiogroup', { name: 'Implement scope' });
    await expect(scope).toBeVisible();
    await expect(scope.locator('input:checked')).toHaveCount(0);
    await expect(continueButton).toBeDisabled();
    const currentScope = scope.getByRole('radio', { name: 'Phase 2 (current)' });
    await expect(currentScope).toBeEnabled({ timeout: 15_000 });
    await currentScope.check();

    transcript.section('Wait for the consequence preview to load');
    await expect(dialog.locator('.rewind-sheet__consequences')).toBeVisible({ timeout: 15_000 });
    // Only an eligible preview for exactly these choices enables Continue.
    await expect(continueButton).toBeEnabled();
    await dialog.locator('summary.rewind-sheet__advanced-summary').click();
    await expect(
      dialog
        .getByRole('radiogroup', { name: 'Pipeline' })
        .or(dialog.getByText('No pipeline upgrades are available.')),
    ).toBeVisible();

    transcript.section('Continue to confirmation step');
    await continueButton.click();
    const confirmInput = handle.page.locator('#rewind-confirm-input');
    await expect(confirmInput).toBeVisible();
    await expect(dialog.getByText('Sealing cannot be undone', { exact: false })).toBeVisible();
    await expect(dialog.getByText('Implement scope', { exact: true })).toBeVisible();
    await expect(dialog.getByText('From roadmap phase 2', { exact: true })).toBeVisible();

    transcript.section('Capture light-theme rewind confirmation at 1440x900');
    await setWindowSize(handle, 1440, 900);
    await setTheme(handle, 'light');
    await evidenceShot(
      handle,
      'rewind-consequence-confirmation-with-hierarchical-target-advanced-pipeline-upgra-1440x900',
    );

    transcript.section('Capture dark-theme rewind confirmation at 1440x900');
    await setTheme(handle, 'dark');
    await evidenceShot(
      handle,
      'rewind-consequence-confirmation-with-hierarchical-target-advanced-pipeline-upgra-1440x900-371edd9a',
    );

    transcript.section('Verify the destructive action is disabled until REWIND is typed');
    const submitButton = dialog.getByRole('button', { name: 'Rewind', exact: true });
    await expect(submitButton).toBeDisabled();

    transcript.section('Type REWIND to enable submission');
    await confirmInput.fill('rewind');
    await expect(submitButton).toBeDisabled();
    await confirmInput.fill('REWIND');
    await expect(submitButton).toBeEnabled();

    transcript.section('Cancel via Escape performs no mutation');
    await handle.page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();

    transcript.section('Reopen and complete the rewind with the same explicit scope');
    await handle.page.locator('summary[aria-label="More actions"]').click();
    rewindButton = handle.page.getByRole('menuitem', { name: 'Rewind feature' });
    await rewindButton.click();
    await targetRadio.check();
    await expect(currentScope).toBeEnabled({ timeout: 15_000 });
    await currentScope.check();
    await expect(continueButton).toBeEnabled({ timeout: 15_000 });
    await continueButton.click();
    await confirmInput.fill('REWIND');
    await submitButton.click();

    transcript.section('Land directly on the new run with durable provenance');
    const landing = handle.page.getByRole('region', {
      name: /^Rewind complete: Run \d+ is current$/,
    });
    await expect(landing).toBeVisible({ timeout: 30_000 });
    await expect(dialog).not.toBeVisible();
    await expect(landing.getByText(/Run 7 is sealed and stays readable/)).toBeVisible();

    transcript.section('Capture the new-run landing with provenance');
    await setTheme(handle, 'light');
    await setWindowSize(handle, 1440, 900);
    await evidenceShot(
      handle,
      'new-current-fork-showing-sealed-source-link-carried-from-provenance-badges-and-p-1440x900',
    );
    await setTheme(handle, 'dark');
    await evidenceShot(
      handle,
      'new-current-fork-showing-sealed-source-link-carried-from-provenance-badges-and-p-1440x900-bf76e967',
    );

    transcript.section('Open the sealed predecessor read-only and return to current');
    await landing.getByRole('button', { name: 'Open sealed Run 7' }).click();
    await expect(handle.page.locator('.archive-mode__heading')).toContainText('Sealed run');
    await handle.page.getByRole('button', { name: 'Return to current' }).first().click();
    await expect(landing).toBeVisible();

    transcript.section('Journey complete');
  } finally {
    if (handle !== null) {
      transcript.codeBlock(
        'redacted app/server log tail',
        await persistAppLogs(handle, 'rewind-seal-fork'),
      );
      await closeApp(handle);
    }
    await assertNoLeakedProcesses(world);
    transcript.write(testInfo);
    destroyWorld(world);
  }
});
