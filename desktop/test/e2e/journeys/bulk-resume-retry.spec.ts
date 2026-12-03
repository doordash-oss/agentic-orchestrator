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
 * Bulk resume/retry journey: fresh preview, sequential dispatch, and the
 * fresh-preview retry against the packaged app and real bundled server.
 *
 * Seeds multiple features in interrupted/failed states so the bulk preview
 * has eligible rows, then runs the sequential queue to completion.
 * Cancel-after-current is covered by BulkPreviewPanel's renderer tests.
 */
import { expect, test, type TestInfo } from '@playwright/test';
import { closeApp, createFeatureViaForm, launchApp, type AppHandle } from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  processAlive,
  readDiscovery,
  waitFor,
} from '../helpers/world';
import { setFeatureStatus, persistAppLogs } from '../helpers/seed';

test('bulk resume/retry: fresh preview, sequential dispatch, cancellation, and safe retry', async ({}, testInfo: TestInfo) => {
  const transcript = new Transcript('bulk-resume-retry', 'Bulk resume and retry journey');
  const world = createWorld('bulk-resume-retry', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  const alpha = createRepo(world, 'alpha', { commit: true });
  transcript.section('World');
  transcript.step(`isolated world at \`${world.root}\``);
  transcript.step(`committed repository: \`${alpha}\``);

  let handle: AppHandle | null = null;
  try {
    transcript.section('Launch and create features');
    handle = await launchApp(world, testInfo, { traceName: 'bulk-resume-retry' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    const featureNames = [
      `BulkResume${Math.random().toString(16).slice(2, 6)}`,
      `BulkRetry${Math.random().toString(16).slice(2, 6)}`,
      `BulkResume2${Math.random().toString(16).slice(2, 6)}`,
    ];

    for (const name of featureNames) {
      await createFeatureViaForm(handle, {
        name,
        repoPatterns: [/alpha/],
      });
      transcript.step(`created feature \`${name}\` through the form`);
      const supervisorOption = handle.page.getByRole('option', { name: 'Supervisor', exact: true });
      await supervisorOption.click();
      await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
        timeout: 10_000,
      });
    }

    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    expect(features.length).toBeGreaterThanOrEqual(3);
    const featureIds = features.slice(0, 3).map((f) => f.id);
    transcript.json('created feature ids', featureIds);

    transcript.section('Quit, seed interrupted/failed states, relaunch');
    const discovery = readDiscovery(world);
    persistAppLogs(handle, 'bulk-resume-retry-first');
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `first app-owned server ${discovery.pid} to be reaped`,
        15_000,
      );
    }

    setFeatureStatus(world.stateDir, featureIds[0]!, 'Interrupted');
    setFeatureStatus(world.stateDir, featureIds[1]!, 'Failed');
    setFeatureStatus(world.stateDir, featureIds[2]!, 'Interrupted');
    transcript.step(
      'seeded 2 Interrupted (resume-eligible) and 1 Failed (retry-eligible) features',
    );

    handle = await launchApp(world, testInfo, { traceName: 'bulk-resume-retry-seeded' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('relaunched against seeded state');

    transcript.section('Bulk preview panel');
    // The palette's Bulk Resume / Retry command (⌘⇧B) opens the Recovery sheet
    // with the bulk preview already loading — no click on Fresh preview.
    await handle.page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
    const palette = handle.page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible({ timeout: 10_000 });
    await palette.getByLabel('Search features and commands').fill('bulk resume / retry');
    await palette
      .getByRole('option')
      .filter({
        has: handle.page.locator('.command-palette__item-label', {
          hasText: /^Bulk Resume \/ Retry$/,
        }),
      })
      .click();
    await expect(palette).toHaveCount(0);
    const recoverySheet = handle.page.getByRole('dialog', { name: 'Recovery', exact: true });
    await expect(recoverySheet).toBeVisible({ timeout: 10_000 });
    const bulkPanel = recoverySheet.getByRole('region', { name: 'Bulk resume and retry' });
    await expect(bulkPanel).toBeVisible({ timeout: 10_000 });
    await expect(bulkPanel.locator('.bulk-preview__eligible')).toBeVisible({ timeout: 15_000 });
    transcript.step('the palette command opened the Recovery sheet with the preview auto-loaded');

    const refreshButton = bulkPanel.getByRole('button', { name: 'Fresh preview' });
    await refreshButton.click();
    await expect(bulkPanel.locator('.bulk-preview__eligible')).toBeVisible({ timeout: 15_000 });
    const eligibleRows = bulkPanel.locator('.bulk-preview__eligible .bulk-preview__row');
    const eligibleCount = await eligibleRows.count();
    expect(eligibleCount).toBeGreaterThanOrEqual(3);
    transcript.step(`fresh preview loaded with ${eligibleCount} eligible feature(s)`);

    transcript.section('Run queue');
    const runButton = bulkPanel.getByRole('button', { name: /^Run / });
    await expect(runButton).toBeEnabled({ timeout: 5_000 });
    await runButton.click();
    const progressSection = bulkPanel.locator('.bulk-preview__progress');
    await expect(progressSection).toBeVisible({ timeout: 15_000 });
    transcript.step('queue dispatch started');

    await expect(progressSection.locator('.bulk-preview__progress-text')).toContainText(
      /Queue complete/,
      {
        timeout: 60_000,
      },
    );
    const finalCounts = await bulkPanel.locator('.bulk-preview__counts').textContent();
    transcript.step(`queue complete — final outcomes: ${finalCounts?.trim() ?? 'none'}`);

    const retryButton = progressSection.getByRole('button', { name: 'Fresh preview' });
    await expect(retryButton).toBeVisible({ timeout: 5_000 });
    transcript.step('fresh-preview retry available after completion');
  } finally {
    if (handle !== null) {
      await closeApp(handle);
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
