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
 * Directing an active Supervisor turn against the packaged app, the real
 * bundled server and the Claude stub, by keyboard where a person would:
 * follow-ups queue by button and by Enter during a held turn without ever
 * interrupting it (the stub logs every interrupt it reads); Shift+Enter
 * stays a newline; Edit and Remove change only their row; Send now stops
 * the turn once and sends its row first; the rest go one per completed
 * turn, in order; a waiting permission blocks the queue behind a
 * keyboard-reachable jump to the inline decision; and two follow-ups queued
 * behind a gated turn still go, one per completed turn, while the main
 * window is hidden.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  evidenceShot,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import {
  chooseSupervisorModel,
  hideMainWindow,
  mainWindowVisible,
  readProviderLog,
  sendSupervisorMessage,
  waitForProviderLog,
} from '../helpers/supervisor';
import {
  createWorld,
  destroyWorld,
  openSupervisorGate,
  SUPERVISOR_E2E_MARKERS,
} from '../helpers/world';

const RUN_NAME = 'supervisor-queue';

function composer(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

function queue(page: Page): Locator {
  return page.getByRole('region', { name: 'Queued messages' });
}

function conversation(page: Page): Locator {
  return page.getByRole('region', { name: 'Supervisor conversation' });
}

function status(page: Page): Locator {
  return page.getByTestId('supervisor-status');
}

/** The provider log's turn and interrupt lines, in order. */
function turnLog(world: Parameters<typeof readProviderLog>[0]): string[] {
  return readProviderLog(world)
    .split('\n')
    .filter((line) => /^(turn|interrupted|holding|pending):/.test(line));
}

/** The user messages the conversation shows, top to bottom. */
async function userMessages(page: Page): Promise<string[]> {
  return conversation(page)
    .locator('.conversation__message[data-role="user"]')
    .evaluateAll((rows) => rows.map((row) => (row.textContent ?? '').trim()));
}

test('supervisor queue: queue without interrupting, decision jump, Send now first and ordered delivery', async ({}, testInfo) => {
  test.setTimeout(300_000);
  const world = createWorld(RUN_NAME, {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    supervisorProvider: true,
  });
  const { gatedPermission, hold, permission } = SUPERVISOR_E2E_MARKERS;
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    const page = handle.page;
    await expect(page.getByTestId('supervisor-model-chip')).toBeVisible({ timeout: 60_000 });
    await chooseSupervisorModel(page);

    // A held turn: Queue by button and by Enter never stops it.
    await sendSupervisorMessage(page, `Hold the line ${hold}`);
    await waitForProviderLog(world, 'holding:1');
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'running', { timeout: 30_000 });
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    const queueButton = page.getByRole('button', { name: 'Queue', exact: true });
    await expect(stop).toBeVisible();
    await composer(page).fill('Queued by button');
    await queueButton.click();
    await expect(composer(page)).toBeFocused();
    await page.keyboard.type('Queued by Enter');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('second line');
    await expect(composer(page)).toHaveValue('Queued by Enter\nsecond line');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Remove me');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Edit me');
    await page.keyboard.press('Enter');
    await expect(queue(page).getByRole('listitem')).toHaveCount(1);
    await expect(queue(page).getByText('4 queued')).toBeVisible();
    await expect(queue(page).getByText('Send now stops the current turn first.')).toBeVisible();
    await evidenceShot(handle, 'supervisor-queue-collapsed');
    const toggle = queue(page).getByRole('button', { name: 'Show all 4' });
    await toggle.focus();
    await page.keyboard.press('Enter');
    const rows = queue(page).getByRole('listitem');
    await expect(rows).toHaveCount(4);
    await evidenceShot(handle, 'supervisor-queue-expanded');

    // Edit moves only its row into the focused composer; Remove drops only its row.
    await rows.nth(3).getByRole('button', { name: 'Edit' }).focus();
    await page.keyboard.press('Enter');
    await expect(composer(page)).toHaveValue('Edit me');
    await expect(composer(page)).toBeFocused();
    await composer(page).fill('');
    await rows.nth(2).getByRole('button', { name: 'Remove' }).click();
    await expect(rows).toHaveCount(2);
    await expect(queue(page)).not.toContainText('Remove me');
    // Nothing interrupted the held turn and nothing else reached the provider.
    expect(turnLog(world)).toEqual(['turn:1', 'holding:1']);
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'running');

    // Send now on the second row stops the turn once, then sends that row first.
    await rows.nth(1).getByRole('button', { name: 'Send now' }).click();
    await waitForProviderLog(world, 'interrupted:1');
    await waitForProviderLog(world, 'turn:2');
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'idle', { timeout: 30_000 });
    // The interrupted turn held the first row until the Send now turn completed.
    await waitForProviderLog(world, 'turn:3');
    await expect(queue(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'idle', { timeout: 30_000 });
    expect(turnLog(world)).toEqual(['turn:1', 'holding:1', 'interrupted:1', 'turn:2', 'turn:3']);
    const delivered = await userMessages(page);
    expect(delivered.slice(-2)).toEqual([
      expect.stringContaining('Queued by Enter'),
      expect.stringContaining('Queued by button'),
    ]);

    // A waiting permission blocks the queue behind a jump to the decision.
    await sendSupervisorMessage(page, `Ask first ${permission}`);
    await waitForProviderLog(world, 'pending:supervisor-perm-4');
    await composer(page).fill('After the decision');
    await expect(queueButton).toBeDisabled();
    await page.keyboard.press('Enter');
    await expect(composer(page)).toHaveValue('After the decision');
    const jump = page.getByRole('button', { name: 'Go to request' });
    await jump.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Waiting for your permission' })).toBeFocused();
    await evidenceShot(handle, 'supervisor-queue-decision');
    await page.getByRole('button', { name: 'Allow once' }).click();
    await waitForProviderLog(world, 'response:supervisor-perm-4:');
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'idle', { timeout: 30_000 });
    // The draft waited intact; it sends only when asked.
    await expect(composer(page)).toHaveValue('After the decision');
    await composer(page).press('Enter');
    await waitForProviderLog(world, 'turn:5');
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'idle', { timeout: 30_000 });
    // Nothing else was waiting, so nothing else goes.
    await page.waitForTimeout(1_000);
    expect(readProviderLog(world)).not.toContain('turn:6');
    expect(readProviderLog(world)).not.toMatch(/interrupted:[2-5]/);

    // Two follow-ups behind a gated turn go while the window is hidden.
    await sendSupervisorMessage(page, `Gate it ${gatedPermission}`);
    await waitForProviderLog(world, 'gated:6');
    await composer(page).fill('Hidden follow-up one');
    await composer(page).press('Enter');
    await composer(page).fill('Hidden follow-up two');
    await composer(page).press('Enter');
    await expect(queue(page).getByRole('listitem')).toHaveCount(2);
    await hideMainWindow(handle);
    expect(await mainWindowVisible(handle)).toBe(false);
    openSupervisorGate(world, 1);
    await waitForProviderLog(world, 'pending:supervisor-perm-6');
    await page.evaluate(() =>
      window.agentico.answerPermission({
        requestId: 'supervisor-perm-6',
        decision: 'allow_once',
      }),
    );
    openSupervisorGate(world, 2);
    await waitForProviderLog(world, 'turn:8');
    expect(await mainWindowVisible(handle)).toBe(false);
    const hiddenLog = turnLog(world);
    expect(hiddenLog.slice(hiddenLog.indexOf('pending:supervisor-perm-6'))).toEqual([
      'pending:supervisor-perm-6',
      'turn:7',
      'turn:8',
    ]);
    await expect(status(page)).toHaveAttribute('data-lifecycle', 'idle', { timeout: 30_000 });
    await expect(queue(page)).toHaveCount(0);
    const afterHidden = await userMessages(page);
    expect(afterHidden.slice(-2)).toEqual([
      expect.stringContaining('Hidden follow-up one'),
      expect.stringContaining('Hidden follow-up two'),
    ]);
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, RUN_NAME);
      await closeApp(handle);
    }
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
