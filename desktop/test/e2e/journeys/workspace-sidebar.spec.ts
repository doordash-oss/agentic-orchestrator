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
 * Bench sidebar shell mechanics against the packaged app: pointer
 * selection, the roving-tabindex Arrow/Home/End keyboard model (scoped to
 * whatever a group's disclosure currently shows), ⌘2-9 absolute
 * sidebar-position selection (reachable even inside a closed group, unlike
 * Arrow/Home/End) that never counts the pinned Supervisor row (the first
 * row, selected on launch), the sidebar-toggle button and ⌘⌃S collapse
 * paths, and the ~700px auto-collapse breakpoint.
 */
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  setWindowSize,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import { createRepo, createWorld, destroyWorld } from '../helpers/world';

const RUN_NAME = `workspace-sidebar-${
  process.env['AGENTICO_E2E_VARIANT'] ?? (process.platform === 'darwin' ? 'macos' : 'linux')
}`;
// The keys Help shows for Show/Hide Sidebar, and the Playwright chord for them.
const SIDEBAR_KEYS =
  process.platform === 'darwin'
    ? { label: '⌃ ⌘ S', chord: 'Meta+Control+S' }
    : { label: 'Ctrl Shift S', chord: 'Control+Shift+S' };

test('workspace sidebar: pointer, keyboard, ⌘2-9, and collapse against the packaged app', async ({}, testInfo) => {
  const transcript = new Transcript(RUN_NAME, 'Bench sidebar shell-mechanics journey');
  const world = createWorld('workspace-sidebar', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'sidebar-lab', { commit: true });

  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    transcript.section('The pinned Supervisor row is first and selected on launch');
    const listbox = handle.page.getByRole('listbox', { name: 'Features' });
    const rows = listbox.getByRole('option');
    const supervisorRow = rows.nth(0);
    const supervisorPage = handle.page.getByRole('region', { name: 'Supervisor', exact: true });
    await expect(supervisorRow).toHaveAccessibleName('Supervisor');
    await expect(supervisorRow).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorPage).toBeVisible();
    await expect(handle.page.getByRole('option', { name: 'Overview' })).toHaveCount(0);
    // At rest (never started) the row carries no sub-line: just its name.
    await expect(supervisorRow).toHaveText('Supervisor');
    transcript.step('Supervisor is the only pinned row, first and selected, its page mounted');

    transcript.section('Resize the sidebar with pointer and keyboard');
    const divider = handle.page.getByRole('separator', { name: 'Resize sidebar' });
    const sidebar = handle.page.locator('nav.sidebar');
    // hover() runs Playwright's actionability checks (stable layout, the
    // handle is the actual hit target) before the raw pointer gesture; a bare
    // mouse.move to a pre-measured coordinate can land the press on whatever
    // is painted there when the shell is still settling.
    await divider.hover({ position: { x: 1, y: 100 } });
    const grip = await divider.boundingBox();
    if (!grip) throw new Error('Sidebar resize handle has no bounds');
    await handle.page.mouse.down();
    await handle.page.mouse.move(grip.x + 1 + 100, grip.y + 100, { steps: 10 });
    await handle.page.mouse.up();
    await expect(sidebar).toHaveCSS('width', '360px');
    await divider.press('ArrowRight');
    await expect(sidebar).toHaveCSS('width', '370px');
    await divider.press('Home');
    await expect(sidebar).toHaveCSS('width', '200px');
    await divider.press('End');
    await expect(sidebar).toHaveCSS('width', '520px');
    await divider.dblclick();
    await expect(sidebar).toHaveCSS('width', '260px');
    await divider.press('ArrowRight');
    await expect
      .poll(
        async () =>
          (await handle!.page.evaluate(() => window.agentico.getSettings())).shell.sidebarWidth,
      )
      .toBe(270);

    transcript.section('Create three features — they land together in Ready & past');
    const names = ['Sidebar Alpha', 'Sidebar Beta', 'Sidebar Gamma'];
    for (const name of names) {
      // Wait for setup so every feature settles into the stable resting
      // ("At rest") status before the next one is created — otherwise a
      // feature still mid-setup would transiently classify as Running.
      await createFeatureViaForm(handle, {
        name,
        repoPatterns: [/sidebar-lab/],
        waitForReady: true,
      });
      // "New feature" stays in the toolbar on the feature page just opened,
      // so the next creation starts from right here.
      await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible();
    }
    const atRestGroup = handle.page.getByRole('group', { name: 'Ready & past' });
    const atRestHeading = atRestGroup.getByRole('button', { name: /^Ready & past, 3 features/ });
    await expect(atRestHeading).toHaveAttribute('aria-expanded', 'true');
    for (const name of names) {
      await expect(atRestGroup.getByRole('option', { name, exact: true })).toBeVisible();
      await expect(
        atRestGroup.getByRole('option', { name, exact: true }).locator('.sidebar__row-state'),
      ).toHaveText('Created');
    }
    transcript.step('three features created, all grouped under Ready & past as Created');

    transcript.section('Pointer selection switches the mounted content');
    // The pinned Supervisor row + the three created features — no Overview.
    await expect(rows).toHaveCount(4);
    // The row's bare name only — at-rest rows also carry a status sub-line
    // ("Created") in the same option, which a full textContent read
    // would otherwise glue onto the name.
    const rowNames = await listbox.locator('.sidebar__row-name').allTextContents();
    // Visual/DOM order: the pinned Supervisor row, then the three features in
    // group order.
    expect(rowNames[0]).toBe('Supervisor');
    const [, firstName, secondName, thirdName] = rowNames as [string, string, string, string];

    await rows.nth(1).click();
    await expect(handle.page.getByLabel(`Feature ${firstName}`)).toBeVisible({ timeout: 15_000 });
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorRow).toHaveAttribute('aria-selected', 'false');
    await expect(supervisorPage).toHaveCount(0);
    transcript.step(`clicking "${firstName}" mounted its cockpit in place of the Supervisor page`);

    transcript.section('Arrow/Home/End move focus and selection together through visible rows');
    await supervisorRow.click();
    await expect(supervisorRow).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorPage).toBeVisible({ timeout: 15_000 });
    await supervisorRow.focus();

    await handle.page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorRow).toHaveAttribute('aria-selected', 'false');
    await expect(handle.page.getByLabel(`Feature ${firstName}`)).toBeVisible({ timeout: 15_000 });

    await handle.page.keyboard.press('ArrowDown');
    await expect(rows.nth(2)).toBeFocused();
    await expect(rows.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(handle.page.getByLabel(`Feature ${secondName}`)).toBeVisible({ timeout: 15_000 });

    await handle.page.keyboard.press('End');
    await expect(rows.nth(3)).toBeFocused();
    await expect(rows.nth(3)).toHaveAttribute('aria-selected', 'true');
    await expect(handle.page.getByLabel(`Feature ${thirdName}`)).toBeVisible({ timeout: 15_000 });

    await handle.page.keyboard.press('Home');
    await expect(supervisorRow).toBeFocused();
    await expect(supervisorRow).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorPage).toBeVisible({ timeout: 15_000 });

    // ArrowUp from the first row wraps to the last, so the Supervisor row is
    // inside the roving cycle in both directions.
    await handle.page.keyboard.press('ArrowUp');
    await expect(rows.nth(3)).toBeFocused();
    await expect(rows.nth(3)).toHaveAttribute('aria-selected', 'true');
    transcript.step(
      'ArrowDown/End/Home/ArrowUp moved focus and the mounted content together, Supervisor row included',
    );

    transcript.section(
      '⌘2-9 select by absolute sidebar position — reachable even inside a closed group',
    );
    await atRestHeading.click();
    await expect(atRestHeading).toHaveAttribute('aria-expanded', 'false');
    await expect(atRestGroup.getByRole('option')).toHaveCount(0);

    // ⌘2 → the 1st feature in absolute order, ⌘4 → the 3rd — both still
    // inside the now-closed Ready & past. The pinned Supervisor row is not
    // numbered, so it never shifts the feature shortcuts.
    await handle.page.keyboard.press('ControlOrMeta+2');
    await expect(handle.page.getByLabel(`Feature ${firstName}`)).toBeVisible({ timeout: 15_000 });
    await handle.page.keyboard.press('ControlOrMeta+4');
    await expect(handle.page.getByLabel(`Feature ${thirdName}`)).toBeVisible({ timeout: 15_000 });
    // The closed heading names the selection it hides.
    await expect(atRestHeading).toHaveAccessibleName(
      `Ready & past, 3 features, includes selected ${thirdName}`,
    );
    await expect(atRestHeading).toHaveAttribute('aria-expanded', 'false');
    transcript.step(
      `⌘2 and ⌘4 selected "${firstName}" and "${thirdName}" while their group stayed closed`,
    );

    await atRestHeading.click();
    await expect(atRestGroup.getByRole('option')).toHaveCount(3);

    transcript.section('The toolbar sidebar-toggle button collapses and persists the choice');
    // A raw CSS locator, not getByRole: a collapsed sidebar is `display: none`
    // (app.css), which removes it from the accessibility tree entirely — a
    // role-based locator would stop resolving the instant it collapses.
    const nav = handle.page.locator('nav.sidebar');
    await expect(nav).toBeVisible();
    await handle.page.getByRole('button', { name: 'Hide sidebar' }).click();
    await expect(nav).toBeHidden();
    let settings = await handle.page.evaluate(() => window.agentico.getSettings());
    expect(settings.shell.sidebarCollapsed).toBe(true);
    transcript.step('toolbar toggle collapsed the sidebar and persisted shell.sidebarCollapsed');

    await handle.page.getByRole('button', { name: 'Show sidebar' }).click();
    await expect(nav).toBeVisible();
    settings = await handle.page.evaluate(() => window.agentico.getSettings());
    expect(settings.shell.sidebarCollapsed).toBe(false);

    transcript.section('The sidebar shortcut Help lists toggles the same persisted collapse path');
    // Through the palette: synthetic keys never reach the native menu's ⌘/ binding.
    await handle.page.keyboard.press('ControlOrMeta+K');
    await handle.page.getByLabel('Search features and commands').fill('keyboard shortcuts');
    await handle.page.keyboard.press('Enter');
    const help = handle.page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    const sidebarRow = help.locator('dl > div').filter({
      has: handle.page.locator('dt', { hasText: /^Show\/Hide Sidebar$/ }),
    });
    await expect(sidebarRow.locator('kbd')).toHaveText(SIDEBAR_KEYS.label);
    await help.getByRole('button', { name: 'Close' }).click();
    await expect(help).toBeHidden();
    await handle.page.keyboard.press(SIDEBAR_KEYS.chord);
    await expect(nav).toBeHidden();
    settings = await handle.page.evaluate(() => window.agentico.getSettings());
    expect(settings.shell.sidebarCollapsed).toBe(true);
    transcript.step(
      `${SIDEBAR_KEYS.label} (as Help lists it) collapsed the sidebar and persisted shell.sidebarCollapsed, same as the button`,
    );

    transcript.section('The explicit collapse survives a full app restart');
    persistAppLogs(handle, `${RUN_NAME}-first-run`);
    await closeApp(handle);
    handle = await launchApp(world, testInfo, { traceName: `${RUN_NAME}-relaunch` });
    // The toolbar offers "Show sidebar" once the relaunched shell has rendered
    // collapsed; a hidden `nav` alone would also match a shell still loading.
    await expect(handle.page.getByRole('button', { name: 'Show sidebar' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(handle.page.locator('nav.sidebar')).toBeHidden();
    const restoredSettings = await handle.page.evaluate(() => window.agentico.getSettings());
    expect(restoredSettings.shell.sidebarCollapsed).toBe(true);
    expect(restoredSettings.shell.sidebarWidth).toBe(270);
    transcript.step('relaunch against the same state dir restored the explicit collapse');

    // Un-collapse before the narrow-viewport check so the breakpoint's own
    // auto-collapse (not the persisted explicit choice) is what's exercised.
    await handle.page.keyboard.press(SIDEBAR_KEYS.chord);
    await expect(handle.page.locator('nav.sidebar')).toBeVisible();

    transcript.section(
      'Below 700px the list becomes a drawer without touching the persisted setting',
    );
    await setWindowSize(handle, 640, 900);
    await expect(handle.page.locator('nav.sidebar')).toBeHidden();
    const narrowSettings = await handle.page.evaluate(() => window.agentico.getSettings());
    expect(narrowSettings.shell.sidebarCollapsed).toBe(false);
    // The server control moves into the toolbar; nothing floats over the pane.
    const toolbar = handle.page.locator('header.toolbar');
    await expect(toolbar.getByRole('button', { name: /switch server$/ })).toBeVisible();

    transcript.section('The drawer browses without opening, and Escape returns to the work');
    const pageBefore = await handle.page
      .locator('.content-pane > [aria-label]')
      .first()
      .getAttribute('aria-label');
    const showList = handle.page.getByRole('button', { name: 'Show sidebar' });
    await showList.click();
    const drawer = handle.page.getByRole('dialog', { name: 'Feature list' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Close feature list' })).toBeVisible();
    await handle.page.keyboard.press('Home');
    await expect(drawer.getByRole('option', { name: 'Supervisor' })).toBeFocused();
    await handle.page.keyboard.press('ArrowDown');
    await expect(drawer.getByRole('option', { name: firstName, exact: true })).toBeFocused();
    await expect(handle.page.locator('.content-pane > [aria-label]').first()).toHaveAttribute(
      'aria-label',
      pageBefore ?? '',
    );
    await evidenceShot(handle, 'workspace-sidebar-drawer-640');
    // Innermost first: the highlighted row's details, then the drawer.
    for (let attempt = 0; attempt < 2 && (await drawer.isVisible()); attempt += 1) {
      await handle.page.keyboard.press('Escape');
    }
    await expect(drawer).toBeHidden();
    await expect(showList).toBeFocused();
    expect((await handle.page.evaluate(() => window.agentico.getSettings())).shell).toMatchObject({
      sidebarCollapsed: false,
      sidebarWidth: 270,
    });
    transcript.step('drawer highlight moved without opening; Escape restored the toggle focus');

    transcript.section('Enter in the drawer opens the row once and closes the drawer');
    await showList.click();
    await expect(drawer).toBeVisible();
    await handle.page.keyboard.press('Home');
    await handle.page.keyboard.press('ArrowDown');
    await handle.page.keyboard.press('Enter');
    await expect(drawer).toBeHidden();
    await expect(handle.page.getByLabel(`Feature ${firstName}`)).toBeVisible({ timeout: 15_000 });
    transcript.step(`Enter opened "${firstName}" and put the drawer away`);

    await setWindowSize(handle, 1440, 900);
    await expect(handle.page.locator('nav.sidebar')).toBeVisible();
    await expect(handle.page.locator('nav.sidebar')).toHaveCSS('width', '270px');
    transcript.step('widening restored the docked list at the saved width');

    transcript.section('At 700px a 350px preference docks at 300px and comes back on widening');
    const dockDivider = handle.page.getByRole('separator', { name: 'Resize sidebar' });
    await dockDivider.focus();
    await dockDivider.press('Home');
    for (let step = 0; step < 15; step += 1) await dockDivider.press('ArrowRight');
    await expect(handle.page.locator('nav.sidebar')).toHaveCSS('width', '350px');
    await setWindowSize(handle, 700, 900);
    await expect(handle.page.locator('nav.sidebar')).toHaveCSS('width', '300px');
    await expect(dockDivider).toHaveAttribute('aria-valuemax', '300');
    await evidenceShot(handle, 'workspace-sidebar-dock-700');
    await setWindowSize(handle, 1440, 900);
    await expect(handle.page.locator('nav.sidebar')).toHaveCSS('width', '350px');
    expect(
      (await handle.page.evaluate(() => window.agentico.getSettings())).shell.sidebarWidth,
    ).toBe(350);
    transcript.step('the 700px window fitted the list to 300px; widening restored 350px');

    persistAppLogs(handle, RUN_NAME);
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle);
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
