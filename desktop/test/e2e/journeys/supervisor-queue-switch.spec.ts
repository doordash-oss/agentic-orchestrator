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
 * A provider switch never carries the queue across on its own, against the
 * packaged app, the real bundled server, the Claude stub and a Codex CLI
 * whose app-server launch always fails:
 * - two follow-ups queued for Claude behind a gated turn; the switch dialog
 *   names them, and the switch waits for the turn to end;
 * - the turn completes and the switch commits: nothing is delivered, and
 *   each row says it was queued for Claude with Resume queue offered for Codex;
 * - a fresh message to Codex fails to launch and rolls back to Claude: the
 *   draft comes back, and still no queued row goes to Claude as a fallback;
 * - after a reload both rows are still queued and nothing was delivered.
 *
 * Releasing one row to a working second harness is not reachable here (this
 * world's Codex never launches); `supervisorDelivery.test.ts` pins it.
 */
import fs from 'node:fs';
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
  readProviderLog,
  sendSupervisorMessage,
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

const RUN_NAME = 'supervisor-queue-switch';
const FIRST = 'Held for Claude one';
const SECOND = 'Held for Claude two';

function composer(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

function queue(page: Page): Locator {
  return page.getByRole('region', { name: 'Queued messages' });
}

function closeGates(world: JourneyWorld): void {
  for (const gate of [1, 2]) fs.rmSync(`${world.supervisorGatePath}.${gate}`, { force: true });
}

function codexLaunches(world: JourneyWorld): number {
  if (!fs.existsSync(world.codexInvocationLog)) return 0;
  return fs
    .readFileSync(world.codexInvocationLog, 'utf8')
    .split('\n')
    .filter((line) => line.includes('app-server')).length;
}

/** Turns the Claude stub ran after the gated one. */
function laterTurns(world: JourneyWorld): string[] {
  return readProviderLog(world)
    .split('\n')
    .filter((line) => /^turn:([2-9]|\d\d)/.test(line));
}

test('supervisor queue switch: a provider change holds the queue through a failed launch and a reload', async ({}, testInfo) => {
  test.setTimeout(300_000);
  const world = createWorld(RUN_NAME, {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    supervisorProvider: true,
    unlaunchableCodex: true,
  });
  createRepo(world, 'switch-queue-lab', { commit: true });
  const { gatedPermission } = SUPERVISOR_E2E_MARKERS;
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    const page = handle.page;
    const chip = page.getByTestId('supervisor-model-chip');
    await expect(chip).toBeVisible({ timeout: 60_000 });
    await chooseSupervisorModel(page);

    // Two follow-ups queued for Claude behind a gated turn.
    closeGates(world);
    await sendSupervisorMessage(page, `Gated before the switch ${gatedPermission}`);
    await waitForProviderLog(world, 'gated:1');
    for (const text of [FIRST, SECOND]) {
      await composer(page).fill(text);
      await composer(page).press('Enter');
    }
    await expect(queue(page).getByRole('listitem')).toHaveCount(2);
    expect(readProviderLog(world)).not.toMatch(/interrupted:/);

    // The switch names the queued impact and waits for the turn to end.
    await chip.click();
    await page
      .getByRole('region', { name: 'Harness and model' })
      .getByRole('group', { name: 'Codex' })
      .getByRole('button', { name: 'Switch to Codex…' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Switch to Codex' });
    await expect(dialog).toContainText(
      'The 2 queued messages stay and wait until you release them to Codex.',
    );
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Switch', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await evidenceShot(handle, 'supervisor-queue-switch-pending');

    // The turn completes and the switch commits; the queue stays.
    openSupervisorGate(world, 1);
    await waitForProviderLog(world, 'pending:supervisor-perm-1');
    await page.evaluate(
      (requestId) => window.agentico.answerPermission({ requestId, decision: 'allow_once' }),
      'supervisor-perm-1',
    );
    openSupervisorGate(world, 2);
    await expect(chip).toHaveAccessibleName(/^Codex /, { timeout: 30_000 });
    await page.waitForTimeout(1_500);
    expect(laterTurns(world)).toEqual([]);
    expect(codexLaunches(world)).toBe(0);
    const rows = queue(page).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(queue(page)).toContainText(
      'Queued for Claude. The conversation now uses Codex; release it with Send now or Resume queue.',
    );
    await expect(
      queue(page).getByRole('button', { name: 'Resume queue with Codex' }),
    ).toBeVisible();
    await evidenceShot(handle, 'supervisor-queue-switch-held');

    // A fresh message to Codex fails to launch and rolls back: no fallback.
    await sendSupervisorMessage(page, 'Fresh message to Codex');
    await waitFor(() => codexLaunches(world) >= 1, 'the Codex app-server launch');
    await expect(page.getByTestId('supervisor-status')).toHaveAttribute(
      'data-lifecycle',
      'failed',
      { timeout: 45_000 },
    );
    await expect(chip).toHaveAccessibleName(/^Claude /);
    await expect(page.getByRole('alert')).toContainText("Couldn't switch to Codex");
    await expect(composer(page)).toHaveValue('Fresh message to Codex');
    await page.waitForTimeout(2_000);
    expect(laterTurns(world)).toEqual([]);
    await expect(rows).toHaveCount(2);
    await evidenceShot(handle, 'supervisor-queue-switch-rolled-back');

    // A reload keeps both rows queued and still delivers nothing.
    await page.reload();
    await expect(chip).toBeVisible({ timeout: 60_000 });
    await expect(queue(page).getByRole('listitem')).toHaveCount(2, { timeout: 30_000 });
    await expect(queue(page).getByRole('listitem').first()).toContainText(FIRST);
    await expect(queue(page).getByRole('listitem').last()).toContainText(SECOND);
    await page.waitForTimeout(2_000);
    expect(laterTurns(world)).toEqual([]);
    expect(readProviderLog(world)).not.toMatch(/interrupted:/);
    await evidenceShot(handle, 'supervisor-queue-switch-reloaded');
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, RUN_NAME);
      await closeApp(handle);
    }
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
