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
 * The queue keeps moving away from the Supervisor page, against the
 * packaged app, the real bundled server and the Claude stub:
 * - a New conversation confirmation left open while a turn completes
 *   pauses delivery; Cancel gives the /new command back and the kept completion then
 *   releases the queued follow-up, once;
 * - two follow-ups queued behind a gated turn go one per completed turn, in
 *   order, while a feature page is shown, without navigating back,
 *   stealing focus or clearing the Supervisor row's unread dot; and the
 *   transcript on return matches the provider's order.
 *
 * The stub's gated turn holds as running until gate 1 opens, raises a
 * permission request, then holds again until gate 2 opens. Gate files
 * persist, so each gated turn here starts with both closed.
 */
import fs from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import {
  chooseSupervisorModel,
  readProviderLog,
  sendSupervisorMessage,
  supervisorRow,
  waitForProviderLog,
} from '../helpers/supervisor';
import {
  createRepo,
  createWorld,
  destroyWorld,
  openSupervisorGate,
  SUPERVISOR_E2E_MARKERS,
  waitFor,
  type JourneyWorld,
} from '../helpers/world';

const RUN_NAME = 'supervisor-queue-detour';
const DETOUR_FEATURE = 'Queue detour';

function composer(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

function queue(page: Page): Locator {
  return page.getByRole('region', { name: 'Queued messages' });
}

/** The provider log's turn, gate and interrupt lines, in order. */
function turnLog(world: JourneyWorld): string[] {
  return readProviderLog(world)
    .split('\n')
    .filter((line) => /^(turn|interrupted|gated|pending):/.test(line));
}

function closeGates(world: JourneyWorld): void {
  for (const gate of [1, 2]) fs.rmSync(`${world.supervisorGatePath}.${gate}`, { force: true });
}

/** Lets a gated turn raise its request, answers it through the bridge, and lets it finish. */
async function releaseGatedTurn(world: JourneyWorld, page: Page, turn: number): Promise<void> {
  openSupervisorGate(world, 1);
  await waitForProviderLog(world, `pending:supervisor-perm-${turn}`);
  await page.evaluate(
    (requestId) => window.agentico.answerPermission({ requestId, decision: 'allow_once' }),
    `supervisor-perm-${turn}`,
  );
  openSupervisorGate(world, 2);
}

async function supervisorIdle(page: Page): Promise<boolean> {
  const state = await page.evaluate(() => window.agentico.getSupervisorState());
  return state.lifecycle === 'idle' && state.lastTurnOutcome === 'completed';
}

test('supervisor queue detour: a reset confirmation pauses delivery, and follow-ups go while a feature is shown', async ({}, testInfo) => {
  test.setTimeout(300_000);
  const world = createWorld(RUN_NAME, {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    supervisorProvider: true,
  });
  createRepo(world, 'detour-lab', { commit: true });
  const { gatedPermission } = SUPERVISOR_E2E_MARKERS;
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    const page = handle.page;
    await expect(page.getByTestId('supervisor-model-chip')).toBeVisible({ timeout: 60_000 });
    await chooseSupervisorModel(page);

    // A reset confirmation stays open while the turn completes: nothing goes.
    closeGates(world);
    await sendSupervisorMessage(page, `First gate ${gatedPermission}`);
    await waitForProviderLog(world, 'gated:1');
    await composer(page).fill('Kept through the cancelled reset');
    await composer(page).press('Enter');
    await expect(queue(page).getByText('Kept through the cancelled reset')).toBeVisible();
    await composer(page).fill('/new fresh start');
    await composer(page).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Start a new conversation' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog).toContainText('The queued message will be discarded.');
    await releaseGatedTurn(world, page, 1);
    await waitFor(() => supervisorIdle(page), 'the first gated turn to complete', 30_000);
    await page.waitForTimeout(1_500);
    expect(readProviderLog(world)).not.toContain('turn:2');
    await evidenceShot(handle, 'supervisor-queue-reset-paused');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(composer(page)).toHaveValue('/new fresh start');
    // The completion seen while paused releases the follow-up once.
    await waitForProviderLog(world, 'turn:2');
    await expect(queue(page)).toHaveCount(0, { timeout: 30_000 });
    await waitFor(() => supervisorIdle(page), 'the released follow-up to complete', 30_000);
    await page.waitForTimeout(1_000);
    expect(readProviderLog(world)).not.toContain('turn:3');
    await composer(page).fill('');

    // Two follow-ups behind a gated turn go while a feature page is shown.
    closeGates(world);
    await sendSupervisorMessage(page, `Second gate ${gatedPermission}`);
    await waitForProviderLog(world, 'gated:3');
    await composer(page).fill('Detour follow-up one');
    await composer(page).press('Enter');
    await composer(page).fill('Detour follow-up two');
    await composer(page).press('Enter');
    await expect(queue(page).getByRole('listitem')).toHaveCount(2);

    await createFeatureViaForm(handle, { name: DETOUR_FEATURE, repoPatterns: [/detour-lab/] });
    const title = page.locator('.toolbar__title-name');
    await expect(title).toHaveText(DETOUR_FEATURE);
    const row = supervisorRow(page);
    await expect(row).toHaveAttribute('aria-selected', 'false');
    const focusedBefore = await page.evaluate(() => document.activeElement?.outerHTML ?? '');

    await releaseGatedTurn(world, page, 3);
    await waitForProviderLog(world, 'turn:4');
    await waitForProviderLog(world, 'turn:5');
    await waitFor(() => supervisorIdle(page), 'both detour follow-ups to complete', 30_000);
    // Delivery never navigated, focused or marked the conversation read.
    await expect(title).toHaveText(DETOUR_FEATURE);
    await expect(row).toHaveAttribute('aria-selected', 'false');
    expect(await page.evaluate(() => document.activeElement?.outerHTML ?? '')).toBe(focusedBefore);
    await expect(row).toHaveAttribute('data-unread', 'true');
    await page.waitForTimeout(1_000);
    expect(readProviderLog(world)).not.toContain('turn:6');
    expect(readProviderLog(world)).not.toMatch(/interrupted:/);
    const log = turnLog(world);
    expect(log.slice(log.indexOf('gated:3'))).toEqual([
      'gated:3',
      'pending:supervisor-perm-3',
      'turn:4',
      'turn:5',
    ]);
    await evidenceShot(handle, 'supervisor-queue-detour-feature');

    // Back on Supervisor the transcript matches the provider's order.
    await row.click();
    await expect(queue(page)).toHaveCount(0);
    const users = await page
      .getByRole('region', { name: 'Supervisor conversation' })
      .locator('.conversation__message[data-role="user"]')
      .evaluateAll((rows) => rows.map((element) => (element.textContent ?? '').trim()));
    expect(users.slice(-3)).toEqual([
      expect.stringContaining('Second gate'),
      expect.stringContaining('Detour follow-up one'),
      expect.stringContaining('Detour follow-up two'),
    ]);
    expect(users.filter((text) => text.includes('Kept through the cancelled reset'))).toHaveLength(
      1,
    );
    await evidenceShot(handle, 'supervisor-queue-detour-return');
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, RUN_NAME);
      await closeApp(handle);
    }
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
