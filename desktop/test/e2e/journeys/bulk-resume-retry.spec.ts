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
 * The held-boundary journey below cancels during a check and during a send;
 * the race matrix lives in the recovery renderer tests (bulkQueue, BulkRecovery).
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
    const bulkPanel = recoverySheet.getByRole('region', { name: 'Bulk resume / retry' });
    await expect(bulkPanel).toBeVisible({ timeout: 10_000 });
    // The bulk route starts on the bulk section and asks for a preview.
    await expect(bulkPanel.getByRole('heading', { name: 'Bulk resume / retry' })).toBeFocused();
    const eligibleList = bulkPanel.getByRole('list', { name: 'Features that can run' });
    await expect(eligibleList).toBeVisible({ timeout: 15_000 });
    transcript.step('the palette command opened Recovery on the bulk section with a preview');

    const refreshButton = bulkPanel.getByRole('button', { name: 'Fresh preview' });
    await refreshButton.click();
    await expect(eligibleList).toBeVisible({ timeout: 15_000 });
    const boxes = eligibleList.getByRole('checkbox');
    const eligibleCount = await boxes.count();
    expect(eligibleCount).toBeGreaterThanOrEqual(3);
    // A fresh preview starts unchecked and a preview alone runs nothing.
    for (const box of await boxes.all()) await expect(box).not.toBeChecked();
    const runButton = bulkPanel.getByRole('button', { name: /^Run \d+ actions?$/ });
    await expect(runButton).toBeDisabled();
    await expect(bulkPanel.getByText('Select at least one feature.')).toBeVisible();
    transcript.step(`fresh preview: ${eligibleCount} eligible feature(s), none selected`);

    transcript.section('Select and run');
    await bulkPanel.getByRole('button', { name: 'Select all eligible' }).click();
    await expect(runButton).toHaveText(`Run ${eligibleCount} actions`);
    await boxes.first().uncheck();
    await expect(runButton).toHaveText(`Run ${eligibleCount - 1} actions`);
    await runButton.click();
    const summary = bulkPanel.getByRole('region', { name: 'Outcome' });
    await expect(summary).toBeVisible({ timeout: 60_000 });
    const tally = summary.getByRole('group', { name: 'Selected features by outcome' });
    await expect(tally).toContainText(`${eligibleCount - 1} selected`);
    await expect(summary).toContainText('Not selected: 1');
    // The unchecked row was never sent.
    await expect(eligibleList.locator('.bulk-row').first()).toContainText('Not selected');
    transcript.step(`queue settled — ${(await tally.textContent())?.trim() ?? ''}`);

    await expect(bulkPanel.getByRole('button', { name: 'Fresh preview' })).toBeEnabled();
    await expect(recoverySheet.getByRole('button', { name: 'Close' })).toBeEnabled();
    transcript.step('dismissal restored and a fresh preview is available after completion');
  } finally {
    if (handle !== null) {
      await closeApp(handle);
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});

/**
 * Installs a deterministic hold on the real IPC handlers in the main process.
 * The renderer, preload, validation and bundled server stay real; the hook
 * only waits (or, for the named feature ids, fails a read or reports an action
 * as disabled) before handing the request to the original handler, and logs
 * every dispatch that actually reached it.
 */
async function installBatchGate(
  handle: AppHandle,
  plan: { failRead: string[]; disable: string[]; holdRead: string[]; holdDispatch: string[] },
): Promise<void> {
  await handle.app.evaluate(({ ipcMain }, gatePlan) => {
    type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers;
    const g = globalThis as unknown as {
      __batchGate?: { released: boolean; release(): void; wait: Promise<void>; sent: string[] };
      __batchOriginals?: Map<string, Handler>;
    };
    // A later install replaces the earlier gate rather than wrapping it.
    g.__batchOriginals ??= new Map(handlers);
    const original = (channel: string): Handler => g.__batchOriginals!.get(channel)!;
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    g.__batchGate = {
      released: false,
      release: () => {
        g.__batchGate!.released = true;
        release();
      },
      wait,
      sent: [],
    };
    const getFeature = original('agentico:features:get');
    handlers.set('agentico:features:get', async (event, ...args) => {
      const featureId = args[0] as string;
      if (gatePlan.holdRead.includes(featureId)) await g.__batchGate!.wait;
      if (gatePlan.failRead.includes(featureId)) {
        // A real server failure: the handler reads a feature that does not
        // exist and replies with its canonical not-found envelope.
        return getFeature(event, `${featureId}-missing`, ...args.slice(1));
      }
      if (gatePlan.disable.includes(featureId)) {
        // The registered handler returns the validated envelope; Electron
        // replies with whatever this wrapper returns.
        const envelope = (await getFeature(event, ...args)) as {
          ok?: boolean;
          value?: { actions?: { id: string; enabled: boolean; disabledReasons: unknown[] }[] };
        };
        for (const action of envelope?.ok === true ? (envelope.value?.actions ?? []) : []) {
          if (action.id === 'resume' || action.id === 'retry') {
            action.enabled = false;
            action.disabledReasons = [{ code: 'e2e', message: 'Changed since the preview.' }];
          }
        }
        return envelope;
      }
      return getFeature(event, ...args);
    });
    const dispatch = original('agentico:features:dispatch-action');
    handlers.set('agentico:features:dispatch-action', async (event, ...args) => {
      const featureId = (args[0] as { featureId: string }).featureId;
      g.__batchGate!.sent.push(featureId);
      if (gatePlan.holdDispatch.includes(featureId)) await g.__batchGate!.wait;
      return dispatch(event, ...args);
    });
  }, plan);
}

async function releaseGate(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(() => {
    (globalThis as unknown as { __batchGate: { release(): void } }).__batchGate.release();
  });
}

async function sentIds(handle: AppHandle): Promise<string[]> {
  return handle.app.evaluate(
    () => (globalThis as unknown as { __batchGate: { sent: string[] } }).__batchGate.sent,
  );
}

test('bulk queue held at a boundary: cancel during a check and during a send', async ({}, testInfo: TestInfo) => {
  const transcript = new Transcript('bulk-resume-retry-held', 'Bulk queue held at a boundary');
  const world = createWorld('bulk-resume-retry-held', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'bulk-held' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    for (let index = 0; index < 6; index += 1) {
      await createFeatureViaForm(handle, {
        name: `Held${index}${Math.random().toString(16).slice(2, 6)}`,
        repoPatterns: [/alpha/],
      });
      await handle.page.getByRole('option', { name: 'Supervisor', exact: true }).click();
    }
    const ids = (await handle.page.evaluate(() => window.agentico.listFeatures())).features.map(
      (feature) => feature.id,
    );
    expect(ids.length).toBe(6);
    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(() => !processAlive(discovery.pid), 'first server to be reaped', 15_000);
    }
    for (const id of ids) setFeatureStatus(world.stateDir, id, 'Interrupted');
    transcript.step('seeded six Interrupted features');

    handle = await launchApp(world, testInfo, { traceName: 'bulk-held-seeded' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    // ⌘⇧B is a native menu accelerator; synthetic keys don't reach the OS
    // menu, so open the same command from the palette.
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
    const sheet = handle.page.getByRole('dialog', { name: 'Recovery', exact: true });
    const bulk = sheet.getByRole('region', { name: 'Bulk resume / retry' });
    const list = bulk.getByRole('list', { name: 'Features that can run' });
    await expect(list).toBeVisible({ timeout: 30_000 });
    const rows = list.locator('.bulk-row');
    await expect(rows).toHaveCount(6);
    // Preview order decides the queue order; the sixth row stays unchecked.
    const order: string[] = [];
    for (const row of await rows.all()) {
      const name = (await row.locator('.bulk-row__name').textContent())!.trim();
      const listed = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
      order.push(listed.find((feature) => feature.name === name)!.id);
    }
    const [first, second, third, fourth, fifth, unchecked] = order as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];

    transcript.section('Cancel during the fourth check');
    await installBatchGate(handle, {
      failRead: [second],
      disable: [third],
      holdRead: [fourth],
      holdDispatch: [],
    });
    for (const row of (await rows.all()).slice(0, 5)) await row.getByRole('checkbox').check();
    await bulk.getByRole('button', { name: 'Run 5 actions' }).click();
    await expect(bulk.getByText(/Checking 4 of 5/)).toBeVisible({ timeout: 30_000 });
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeDisabled();
    await handle.page.keyboard.press('Escape');
    await expect(sheet).toBeVisible();
    await bulk.getByRole('button', { name: 'Cancel after current' }).click();
    await expect(bulk.getByRole('button', { name: 'Cancelling after current…' })).toBeDisabled();
    await releaseGate(handle);
    let summary = bulk.getByRole('region', { name: 'Outcome' });
    await expect(summary).toContainText('Cancelled after the current feature', { timeout: 30_000 });
    const cell = (label: string) =>
      summary.locator('.bulk-summary__cell').filter({ hasText: label });
    await expect(cell('Succeeded')).toContainText('1');
    await expect(cell('Failed')).toContainText('1');
    await expect(cell('Ineligible')).toContainText('1');
    await expect(cell('Not started')).toContainText('2');
    await expect(summary).toContainText('Not selected: 1');
    expect(await sentIds(handle)).toEqual([first]);
    // No writes reached the not-started, unchecked or failed rows.
    const after = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    for (const id of [second, third, fourth, fifth, unchecked]) {
      expect(after.find((feature) => feature.id === id)!.status).toBe('Interrupted');
    }
    transcript.step('1 succeeded, 1 failed, 1 ineligible, 2 not started; only the first was sent');

    transcript.section('Cancel during a send');
    await bulk.getByRole('button', { name: 'Fresh preview' }).click();
    await expect(bulk.getByText(/0 of \d+ selected/)).toBeVisible({ timeout: 30_000 });
    const freshRows = await list.locator('.bulk-row').all();
    const candidates: string[] = [];
    for (const row of freshRows) {
      const name = (await row.locator('.bulk-row__name').textContent())!.trim();
      const listed = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
      candidates.push(listed.find((feature) => feature.name === name)!.id);
    }
    const held = candidates[0]!;
    await installBatchGate(handle, {
      failRead: [],
      disable: [],
      holdRead: [],
      holdDispatch: [held],
    });
    await bulk.getByRole('button', { name: 'Select all eligible' }).click();
    await bulk.getByRole('button', { name: /^Run \d+ actions?$/ }).click();
    await expect(bulk.getByText(/Sending 1 of/)).toBeVisible({ timeout: 30_000 });
    await bulk.getByRole('button', { name: 'Cancel after current' }).click();
    await releaseGate(handle);
    summary = bulk.getByRole('region', { name: 'Outcome' });
    await expect(summary).toContainText('Cancelled after the current feature', { timeout: 30_000 });
    await expect(
      summary.locator('.bulk-summary__cell').filter({ hasText: 'Succeeded' }),
    ).toContainText('1');
    expect(await sentIds(handle)).toEqual([held]);
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeEnabled();
    transcript.step('only the in-flight action finished; nothing after it was sent');
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, 'bulk-resume-retry-held');
      await closeApp(handle).catch(() => {});
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
