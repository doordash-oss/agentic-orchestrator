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
 * Packaged Electron regression: changing workspace-default inquireness in
 * Settings must not blank the renderer. This exercises the shipped app bundle,
 * real bundled Go server, real IPC bridge, and real persisted runtime config.
 *
 * The editor lives in the Settings window's "Workspace defaults" pane, so the
 * renderer under scrutiny here is that window's — with the main window's
 * liveness asserted alongside it, since both share the origin and the bridge.
 */
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  evidenceShot,
  launchApp,
  openSettings,
  persistAppLogs,
  selectSettingsPane,
  type AppHandle,
} from '../helpers/app';
import { createRepo, createWorld, destroyWorld } from '../helpers/world';

const RUN_NAME = `settings-inquireness-${
  process.env['AGENTICO_E2E_VARIANT'] ?? (process.platform === 'darwin' ? 'macos' : 'linux')
}`;

test('changing Settings workspace inquireness keeps the packaged renderer alive', async ({}, testInfo) => {
  const world = createWorld('settings-inquireness', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });

  let handle: AppHandle | null = null;
  const rendererErrors: string[] = [];
  try {
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    handle.page.on('pageerror', (error) => rendererErrors.push(`pageerror: ${error.message}`));
    handle.page.on('console', (message) => {
      if (message.type() === 'error') rendererErrors.push(`console: ${message.text()}`);
    });

    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });

    const settings = await openSettings(handle);
    settings.on('pageerror', (error) =>
      rendererErrors.push(`settings pageerror: ${error.message}`),
    );
    settings.on('console', (message) => {
      if (message.type() === 'error') rendererErrors.push(`settings console: ${message.text()}`);
    });
    await selectSettingsPane(settings, 'Workspace defaults');

    const defaultsEditor = settings.locator('[aria-label="Workspace defaults editor"]');
    await defaultsEditor.scrollIntoViewIfNeeded();
    await expect(defaultsEditor).toBeVisible({ timeout: 15_000 });
    const before = await settings.evaluate(() => window.agentico.getWorkspaceDefaults());
    const target = before.inquireness === 'high' ? 'none' : 'high';
    const targetLabel = target === 'high' ? /High/ : /None/;

    await defaultsEditor.getByRole('radio', { name: targetLabel }).press('Space');

    await expect(settings.getByRole('heading', { name: 'Workspace defaults' })).toBeVisible();
    await expect(defaultsEditor).toBeVisible();
    // Focusing the segment's hidden radio must not scroll the document: the
    // Settings window is 100vh, so any document scroll paints a blank window
    // while DOM-level visibility assertions still pass.
    expect(await settings.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(0);
    await expect(defaultsEditor.getByRole('radio', { name: targetLabel })).toBeChecked();
    // Reset, Save and the save status are pinned in the pane's footer, outside
    // the scrolling editor body.
    const defaultsPane = settings.getByRole('region', { name: 'Workspace defaults', exact: true });
    const save = defaultsPane.getByRole('button', { name: 'Save changes' });
    await expect(save).toBeEnabled();
    const row = settings.getByRole('option', { name: 'Workspace defaults', exact: true });
    await row.press('ArrowUp');
    await expect(settings.getByRole('option', { name: 'Advanced' })).toBeFocused();
    await expect(row).toHaveAccessibleDescription('Unsaved changes');
    await settings.keyboard.press('Home');
    await expect(settings.getByRole('option', { name: 'Workspace roots' })).toBeFocused();
    await settings.keyboard.press('ArrowUp');
    await expect(defaultsEditor.getByRole('radio', { name: targetLabel })).toBeChecked();
    await save.press('Enter');
    await expect(defaultsPane.locator('.config-editor__status')).toContainText('Saved', {
      timeout: 15_000,
    });

    const workspaceDefaults = await settings.evaluate(() => window.agentico.getWorkspaceDefaults());
    expect(workspaceDefaults.inquireness).toBe(target);
    // The main window must be as alive as the Settings window it spawned.
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible();
    expect(rendererErrors).toEqual([]);
    await evidenceShot(handle, `${RUN_NAME}-workspace-inquireness-high`, settings);
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, RUN_NAME);
      await closeApp(handle);
    }
    destroyWorld(world);
    assertNoLeakedProcesses(world);
  }
});
