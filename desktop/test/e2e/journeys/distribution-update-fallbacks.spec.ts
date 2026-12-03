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
  launchApp,
  openSettings,
  persistAppLogs,
  selectSettingsPane,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import { createRepo, createWorld, destroyWorld } from '../helpers/world';
import { updatePackageName, writeSignedUpdateFixture } from '../helpers/update-fixtures';

test('read-only AppImage and DEB updates fall back to signed guidance without self-install controls', async ({}, testInfo) => {
  const transcript = new Transcript(
    'distribution-update-fallbacks',
    'Packaged update format fallbacks',
  );
  const world = createWorld('update-deb-guidance', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });
  const fixture = writeSignedUpdateFixture(world.root, {
    packageName: updatePackageName('deb'),
    packageText: 'deb package bytes',
  });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, {
      traceName: 'distribution-update-fallbacks-deb-guidance',
      env: { AGENTICO_UPDATE_FIXTURE: fixture, AGENTICO_UPDATE_PACKAGE_FORMAT: 'deb' },
    });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const state = await handle.page.evaluate(() => window.agentico.checkForUpdates());
    expect(state.status).toBe('available');
    expect(state.signatureStatus).toBe('verified');
    expect(state.packageFormat).toBe('deb');
    transcript.json('deb-guidance', state);

    const settings = await openSettings(handle);
    await selectSettingsPane(settings, 'Updates');
    await expect(settings.getByRole('heading', { name: 'Updates' })).toBeVisible();
    await expect(settings.getByText(/package manager/)).toBeVisible();
    await expect(
      settings.getByRole('button', { name: 'Copy the package-manager command' }),
    ).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Restart to Update' })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Install When Idle' })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Stop Work and Install Now' })).toHaveCount(
      0,
    );
    persistAppLogs(handle, 'distribution-update-fallbacks-deb-guidance');
  } finally {
    if (handle !== null) await closeApp(handle);
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
