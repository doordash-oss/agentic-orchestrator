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
 * Journey 7 — configuration, workspace, and deferred-restart against the
 * packaged app and real bundled server:
 *
 * create feature → edit feature config in the cockpit through the structured
 * form (model per phase, inquireness, gates) → save through the server →
 * verify persistence → open the Settings window → workspace defaults form with
 * the Utilities model → workspace-root management → advanced path change →
 * restart-pending → inline idle offer → Later → Restart now → close Settings and quit.
 *
 * Everything from "Workspace defaults" on drives the Settings window's own
 * page, one pane at a time, because that window renders exactly one pane.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  closeSettings,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  mockDirectoryPicker,
  openSettings,
  persistAppLogs,
  selectSettingsPane,
  setTheme,
  setWindowSize,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import {
  createPlainFolder,
  createRepo,
  createWorld,
  destroyWorld,
  readDiscovery,
  waitFor,
} from '../helpers/world';

const RUN_NAME = `config-workspace-restart-${
  process.env['AGENTICO_E2E_VARIANT'] ?? (process.platform === 'darwin' ? 'macos' : 'linux')
}`;

test('configuration, workspace, and restart journey against the packaged app', async ({}, testInfo) => {
  const transcript = new Transcript(
    RUN_NAME,
    'Journey 7 — configuration/workspace/restart (packaged app, real bundled server)',
  );
  const world = createWorld('config-restart', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });

  let handle: AppHandle | null = null;
  try {
    transcript.section('Launch and reach the ready workspace');
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    transcript.section('Create a feature');
    await createFeatureViaForm(handle, {
      name: 'Config Journey',
      description: 'Exercise configuration editing in the cockpit.',
      repoPatterns: [/alpha/],
      waitForReady: true,
    });
    transcript.step('feature created and setup complete');

    transcript.section('Structured feature configuration in the cockpit');
    await handle.page.locator('summary[aria-label="More actions"]').click();
    const configToggle = handle.page.getByRole('menuitem', { name: 'Edit configuration…' });
    await expect(configToggle).toBeVisible();
    await configToggle.click();

    const editor = handle.page.locator('[aria-label="Feature configuration editor"]');
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await expect(editor.getByRole('group', { name: 'Models' })).toBeVisible();
    await expect(editor.getByRole('group', { name: 'Behavior' })).toBeVisible();
    const verification = editor.getByRole('checkbox', { name: 'Allow remote verification' });
    await expect(verification).toBeVisible();
    await expect(verification).not.toBeChecked();
    await expect(editor.getByRole('group', { name: 'Gates' })).toBeVisible();
    transcript.step('structured config form visible with Models / Behavior / Gates groups');

    // The feature form has no Utilities row — that model is workspace-scoped.
    await expect(editor.getByLabel('Utilities model')).toHaveCount(0);

    const implementationPicker = editor.getByLabel('Implementation model');
    await expect(implementationPicker).toBeVisible();
    await implementationPicker.click();
    const configuration = handle.page.getByRole('dialog', { name: 'Feature configuration' });
    const filter = configuration.getByRole('combobox', { name: 'Filter Implementation model' });
    await expect(filter).toBeFocused();
    await filter.press('Tab');
    await expect(editor.getByLabel('Implementation effort')).toBeFocused();
    await implementationPicker.click();
    const pickerPanel = configuration.getByRole('listbox', { name: 'Implementation model' });
    await expect(pickerPanel).toBeVisible();
    const defaultOptionLabel = await pickerPanel.getByRole('option').first().textContent();
    expect(defaultOptionLabel).toContain('Default —');
    transcript.step(`implementation picker names the effective default: "${defaultOptionLabel}"`);

    // Pick the first concrete model, flip inquireness and a gate, then save.
    const optionValues = await pickerPanel
      .getByRole('option')
      .evaluateAll((options: Element[]) =>
        options.map((option) => option.getAttribute('data-value') ?? ''),
      );
    const chosenModel = optionValues.find((value) => value !== '') ?? '';
    expect(chosenModel).not.toBe('');
    await filter.fill(chosenModel.toUpperCase());
    const concreteOptions = pickerPanel
      .getByRole('option')
      .and(pickerPanel.locator('[data-value]:not([data-value=""])'));
    await expect(concreteOptions.first()).toHaveAttribute('data-value', chosenModel);
    await concreteOptions.first().click();
    await expect(pickerPanel).toHaveCount(0);
    await expect(implementationPicker).toBeVisible();
    // The fixture's Claude catalog must not inherit Codex/Astra-only effort.
    await expect(
      editor
        .getByLabel('Implementation effort')
        .getByRole('option', { name: 'Ultra', exact: true }),
    ).toHaveCount(0);
    await editor.locator('.config-editor__segment', { hasText: 'High' }).click();
    const researchGate = editor.getByRole('checkbox', { name: /Research review/ });
    const researchGateWasChecked = await researchGate.isChecked();
    await researchGate.click();

    const skipMode = editor.getByRole('radio', { name: 'Dangerously Skip Permissions' });
    await skipMode.scrollIntoViewIfNeeded();
    await evidenceShot(handle, 'skip-permissions-feature-choice');
    await skipMode.click();
    const skipDialog = handle.page.getByRole('dialog', { name: 'Dangerously Skip Permissions?' });
    await expect(skipDialog).toBeVisible();
    await expect(skipMode).not.toBeChecked();
    await evidenceShot(handle, 'skip-permissions-feature-confirmation');
    await skipDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(skipMode).not.toBeChecked();
    await skipMode.click();
    await skipDialog.getByRole('button', { name: 'Confirm skip permissions' }).click();
    await expect(skipMode).toBeChecked();

    // Reset, Save and the save status stay pinned below the scrolling editor.
    const saveButton = configuration.getByRole('button', { name: 'Save changes' });
    const featureStatus = configuration.locator('.config-editor__status');
    await expect(featureStatus).toContainText('Unsaved changes');
    await expect(saveButton).toBeEnabled();

    await setWindowSize(handle, 1440, 900);
    await editor.scrollIntoViewIfNeeded();
    await evidenceShot(handle, 'feature-configuration-structured-form-dirty-l-1440x900');
    await setTheme(handle, 'dark');
    await evidenceShot(handle, 'feature-configuration-structured-form-dirty-d-1440x900');
    await setTheme(handle, 'light');

    await saveButton.click();
    await expect(featureStatus).toContainText('Saved', { timeout: 15_000 });
    transcript.step('feature config saved through the server');

    const persisted = await handle.page.evaluate(async () => {
      const list = (await window.agentico.listFeatures()).features;
      const feature = list.find((f) => f.name === 'Config Journey');
      if (!feature) throw new Error('feature not found');
      const snapshot = await window.agentico.getFeatureConfig(feature.id);
      return snapshot.current;
    });
    expect(persisted.models.implementation).toBe(chosenModel);
    expect(persisted.inquireness).toBe('high');
    expect(persisted.allowRemoteVerification).toBe(false);
    expect(persisted.automaticReviewMode).toBe('dangerously_skip_permissions');
    expect(persisted.checkpoints.researchReview).toBe(!researchGateWasChecked);
    transcript.step(
      `server persisted implementation=${persisted.models.implementation}, inquireness=high, researchReview=${String(!researchGateWasChecked)}`,
    );
    const configDialog = handle.page.getByRole('dialog', { name: 'Feature configuration' });
    await configDialog.getByRole('button', { name: 'Close' }).click();

    transcript.section('Workspace defaults in the Settings window');
    const settings = await openSettings(handle);
    await selectSettingsPane(settings, 'Workspace defaults');

    const defaultsEditor = settings.locator('[aria-label="Workspace defaults editor"]');
    await defaultsEditor.scrollIntoViewIfNeeded();
    await expect(defaultsEditor).toBeVisible({ timeout: 15_000 });
    await expect(defaultsEditor.getByLabel('Utilities model')).toBeVisible();
    transcript.step('workspace defaults form visible including the Utilities model row');

    await defaultsEditor.locator('.config-editor__segment', { hasText: 'None' }).click();
    // The pane footer pins Reset, Save and the save status.
    const defaultsPane = settings.getByRole('region', { name: 'Workspace defaults', exact: true });
    const defaultsSave = defaultsPane.getByRole('button', { name: 'Save changes' });
    await expect(defaultsSave).toBeEnabled();
    const workspaceSkip = defaultsEditor.getByRole('radio', {
      name: 'Dangerously Skip Permissions',
    });
    await workspaceSkip.scrollIntoViewIfNeeded();
    await evidenceShot(handle, 'skip-permissions-workspace-choice', settings);
    await workspaceSkip.click();
    const workspaceConfirmation = settings.getByRole('dialog', {
      name: 'Dangerously Skip Permissions?',
    });
    await expect(workspaceConfirmation).toContainText('all features using the workspace default');
    expect(
      (await settings.evaluate(() => window.agentico.getWorkspaceDefaults()))
        .dangerouslySkipPermissions,
    ).toBe(false);
    await evidenceShot(handle, 'skip-permissions-workspace-confirmation', settings);
    await workspaceConfirmation.getByRole('button', { name: 'Confirm skip permissions' }).click();
    expect(
      (await settings.evaluate(() => window.agentico.getWorkspaceDefaults()))
        .dangerouslySkipPermissions,
    ).toBe(false);
    await defaultsSave.click();
    await expect(defaultsPane.locator('.config-editor__status')).toContainText('Saved', {
      timeout: 15_000,
    });

    const workspaceDefaults = await settings.evaluate(() => window.agentico.getWorkspaceDefaults());
    expect(workspaceDefaults.inquireness).toBe('none');
    expect(workspaceDefaults.dangerouslySkipPermissions).toBe(true);
    await workspaceSkip.scrollIntoViewIfNeeded();
    await evidenceShot(handle, 'skip-permissions-workspace-saved', settings);
    transcript.step('workspace default inquireness saved and re-read as none');

    await evidenceShot(handle, 'workspace-defaults-structured-form-saved-l-1440x900', settings);
    await setTheme(handle, 'dark');
    await evidenceShot(handle, 'workspace-defaults-structured-form-saved-d-1440x900', settings);
    await setTheme(handle, 'light');

    transcript.section('Workspace-root management');
    await selectSettingsPane(settings, 'Workspace roots');
    const rootList = settings.locator('.settings-panel__roots');
    await expect(rootList).toContainText(world.workspaceRoot);
    transcript.step('existing workspace root visible in the Workspace roots pane');

    createPlainFolder(world, 'extra-dir');
    await mockDirectoryPicker(handle, `${world.workspaceRoot}/extra-dir`);
    await settings.getByRole('button', { name: 'Add workspace root' }).click();
    // Picking reviews the folder; only the explicit Add saves it.
    const rootReview = settings.getByRole('region', { name: 'Add this folder to the workspace?' });
    await expect(rootReview).toContainText(`${world.workspaceRoot}/extra-dir`);
    await expect(rootReview).toContainText(/stays saved even if you cancel/);
    await expect(rootList).not.toContainText('extra-dir');
    await rootReview.getByRole('button', { name: 'Add this folder' }).click();
    await expect(rootList).toContainText('extra-dir', { timeout: 15_000 });
    // An empty folder offers the next actions instead of implying success.
    await expect(
      settings.getByRole('region', { name: 'No repository in this folder' }),
    ).toBeVisible();
    transcript.step('workspace root reviewed, then added through the native picker');

    // Order: named actions keep focus on the moved folder and announce it;
    // each change is read back from the server.
    const extraPath = `${world.workspaceRoot}/extra-dir`;
    const moveUp = settings.getByRole('button', { name: `Move up ${extraPath}` });
    await moveUp.focus();
    await settings.keyboard.press('Enter');
    await expect(settings.getByText(`Moved ${extraPath} to position 1 of 2.`)).toBeVisible({
      timeout: 15_000,
    });
    const moveDown = settings.getByRole('button', { name: `Move down ${extraPath}` });
    await expect(moveDown).toBeFocused();
    await settings.keyboard.press('Enter');
    await expect(settings.getByText(`Moved ${extraPath} to position 2 of 2.`)).toBeVisible({
      timeout: 15_000,
    });
    expect(
      (await settings.evaluate(() => window.agentico.getReadiness())).workspaceRoots.map(
        (root) => root.path,
      ),
    ).toEqual([world.workspaceRoot, extraPath]);
    transcript.step('folder moved up and back down by keyboard; order verified');

    // Removal reviews in place and Cancel changes nothing.
    await settings.getByRole('button', { name: `Remove ${extraPath}` }).click();
    const removal = settings.getByRole('region', {
      name: new RegExp(`^Remove ${extraPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} from `),
    });
    await expect(removal).toContainText(/files stay on disk and existing features keep working/);
    await removal.getByRole('button', { name: 'Cancel' }).click();
    await expect(removal).toHaveCount(0);
    await expect(rootList).toContainText('extra-dir');
    transcript.step('inline removal review cancelled; folder kept');

    transcript.section('Restart-pending flow: advanced runtime path change');
    await setWindowSize(handle, 1440, 900);
    await selectSettingsPane(settings, 'Advanced');
    const advancedSection = settings.getByRole('region', { name: 'Runtime folder' });
    await expect(advancedSection).toBeVisible();

    createPlainFolder(world, 'alt-runtime');
    // Main compares folders canonically (realpath), so the symlinked macOS
    // temp root no longer matters; the pick stays canonical to keep the
    // connected-path assertion below a plain substring check.
    await mockDirectoryPicker(handle, fs.realpathSync(`${world.workspaceRoot}/alt-runtime`));
    await advancedSection.getByRole('button', { name: 'Change folder…' }).click();
    const pendingBanner = advancedSection.getByRole('group', {
      name: 'Pending runtime folder change',
    });
    await expect(pendingBanner).toBeVisible({ timeout: 10_000 });
    await expect(pendingBanner).toContainText('alt-runtime');
    transcript.step('runtime folder changed; pending change names the new folder');

    // Idle is offered inline once — never as a dialog.
    await expect(pendingBanner.getByRole('button', { name: 'Later' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(pendingBanner).toContainText('The runtime is idle and ready to restart.');
    await expect(settings.getByRole('dialog')).toHaveCount(0);
    transcript.step('idle verified; inline Restart now / Later offer appeared');

    await pendingBanner.getByRole('button', { name: 'Later' }).click();
    await expect(pendingBanner.getByRole('button', { name: 'Later' })).toHaveCount(0);
    transcript.step('chose Later; offer dismissed, pending reminder preserved');

    transcript.section('Restart now: deliberate activation');
    await expect(pendingBanner).toBeVisible();
    const restartNowBtn = pendingBanner.getByRole('button', { name: 'Restart now' });
    await expect(restartNowBtn).toBeVisible({ timeout: 5_000 });
    await restartNowBtn.click();
    transcript.step('clicked Restart now on the pending reminder — main rechecked and restarted');

    await expect(advancedSection).toContainText('Restarted. The bundled runtime now runs from', {
      timeout: 60_000,
    });
    await waitFor(
      () =>
        settings
          .locator('.restart-pending__banner')
          .isHidden()
          .then((v) => v)
          .catch(() => false),
      'restart-pending banner to clear after restart',
      60_000,
    );
    await expect(pendingBanner).toHaveCount(0);
    transcript.step('pending reminder cleared after the verified restart; Settings stayed open');

    // Verify the connected runtime path actually changed to the selected path.
    const postRestartConnection = await handle.page.evaluate(() =>
      window.agentico.getConnectionStatus(),
    );
    const postRestartDir = postRestartConnection.connectedRuntimeDir ?? null;
    expect(postRestartDir).toContain('alt-runtime');
    transcript.step(`connected runtime path changed to ${postRestartDir} after restart`);

    transcript.section('Constrained layout');
    await setWindowSize(handle, 760, 900);
    await evidenceShot(handle, 'config-constrained-light');
    await setWindowSize(handle, 1440, 900);
    transcript.step('captured constrained layout');

    // Settings closes on its own (⌘W), leaving the app and its main window up;
    // the quit below is the main window's business alone.
    await closeSettings(handle);
    // Whatever the main window is showing after the runtime moved to an empty
    // runtime directory, it is still the one window and the app is still up.
    expect(handle.app.windows()).toHaveLength(1);
    expect(handle.appProcess.exitCode).toBeNull();
    transcript.step(
      'Settings closed through File ▸ Close Window; the app and its window stayed up',
    );

    const logText = persistAppLogs(handle, 'config-workspace-app');
    const discovery = readDiscovery(world);
    if (discovery?.auth_token) {
      expect(logText).not.toContain(discovery.auth_token);
    }
    transcript.step('app logs contain no bearer material');

    await closeApp(handle);
    handle = null;
    if (discovery?.pid) {
      await waitFor(
        () => {
          try {
            execFileSync('kill', ['-0', String(discovery.pid)], { stdio: 'ignore' });
            return false;
          } catch {
            return true;
          }
        },
        `server pid ${discovery.pid} to exit`,
        30_000,
      );
    }
    assertNoLeakedProcesses(world);
    transcript.step('app closed; no orphaned server processes remain');

    transcript.write(testInfo);
  } finally {
    if (handle !== null) {
      await closeApp(handle).catch(() => {});
    }
    destroyWorld(world);
  }
});
