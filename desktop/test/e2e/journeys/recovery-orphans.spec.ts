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
 * Recovery orphans journey against the packaged app and the real bundled
 * server: seeded live and stopped orphan sessions arrive quietly, Recovery
 * opens and returns focus by keyboard from Supervisor and from a feature,
 * Kill is cancelled and then confirmed against a disposable live process, and
 * an independently seeded stopped session is resumed after a fresh scan.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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
import { persistAppLogs } from '../helpers/seed';

function writePidFile(
  stateDir: string,
  featureId: string,
  pid: number,
  repoName: string,
  phase: string,
): void {
  const dir = path.join(stateDir, featureId);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `session-${repoName}.pid`;
  const content = [
    `pid: ${pid}`,
    `feature: ${featureId}`,
    `phase: ${phase}`,
    `iteration: 1`,
    `repo_name: ${repoName}`,
    `log_path: /tmp/agentico-${featureId}-${repoName}.log`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, fileName), content);
}

test('recovery orphans: quiet arrival, keyboard return, Kill cancel and confirm, seeded Resume', async ({}, testInfo: TestInfo) => {
  const transcript = new Transcript('recovery-orphans', 'Recovery orphans journey');
  const world = createWorld('recovery-orphans', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  const alpha = createRepo(world, 'alpha', { commit: true });
  transcript.section('World');
  transcript.step(`isolated world at \`${world.root}\``);
  transcript.step(`committed repository: \`${alpha}\``);

  let handle: AppHandle | null = null;
  let liveOrphan: ChildProcess | null = null;
  try {
    transcript.section('Launch and create a feature');
    handle = await launchApp(world, testInfo, { traceName: 'recovery-orphans' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    const featureName = `RecoveryJourney${Math.random().toString(16).slice(2, 8)}`;
    await createFeatureViaForm(handle, {
      name: featureName,
      repoPatterns: [/alpha/],
    });
    transcript.step(`created feature \`${featureName}\``);

    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    const featureId = features[0]!.id;
    transcript.json('feature id', featureId);

    transcript.section('Quit, seed orphan PID files, relaunch');
    const discovery = readDiscovery(world);
    persistAppLogs(handle, 'recovery-orphans-first');
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `first app-owned server ${discovery.pid} to be reaped`,
        15_000,
      );
    }

    // detached: true makes the child a new process-group leader so the
    // server's isProcessGroupAlive(PID) check (which expects PGID==PID,
    // matching real session spawns with Setpgid) sees the live process.
    liveOrphan = spawn('sleep', ['300'], { stdio: 'ignore', detached: true });
    const livePid = liveOrphan.pid!;
    transcript.step(`spawned live orphan process (pid ${livePid}, process-group leader)`);

    writePidFile(world.stateDir, featureId, livePid, 'alpha', 'implement');
    writePidFile(world.stateDir, featureId, 999_999_999, 'beta', 'implement');
    transcript.step('seeded 1 live orphan (alpha) and 1 dead orphan (beta) PID file');

    handle = await launchApp(world, testInfo, { traceName: 'recovery-orphans-seeded' });
    const page = handle.page;
    // Recovery lives in its own sheet, opened from the toolbar on any page —
    // including the Supervisor page a relaunch opens on.
    const recoveryButton = page
      .locator('header.toolbar')
      .getByRole('button', { name: 'Recovery', exact: true });
    await expect(recoveryButton).toBeVisible({ timeout: 60_000 });
    transcript.step('relaunched against seeded orphan state');

    transcript.section('Quiet arrival');
    // The readiness scan finds both orphans but stays quiet: no sheet opens
    // on its own and nothing takes focus.
    await page.waitForTimeout(1_500);
    const recoverySheet = page.getByRole('dialog', { name: 'Recovery', exact: true });
    await expect(recoverySheet).toHaveCount(0);
    transcript.step('routine readiness scan opened nothing and moved no focus');

    transcript.section('Keyboard open and return from Supervisor');
    await recoveryButton.focus();
    await page.keyboard.press('Enter');
    await expect(recoverySheet).toBeVisible({ timeout: 10_000 });
    const orphans = recoverySheet.getByRole('region', { name: 'Orphan sessions' });
    await expect(orphans.getByRole('heading', { name: 'Orphan sessions' })).toBeFocused();
    await expect(recoverySheet.getByRole('region', { name: 'Bulk resume / retry' })).toBeVisible();
    const rows = orphans.getByRole('list', { name: 'Orphan session rows' });
    await expect(rows).toBeVisible({ timeout: 30_000 });
    transcript.step('Enter on the toolbar control opened Recovery on Orphan sessions');

    const items = rows.locator('.orphan-row');
    expect(await items.count()).toBeGreaterThanOrEqual(2);
    // Live processes first, named with their PID; the server's process-group
    // probe classifies each orphan.
    const liveRow = items.first();
    await expect(liveRow).toContainText(`Running · PID ${livePid}`);
    await expect(liveRow).toContainText('orphan_session_live');
    await expect(items.filter({ hasText: 'orphan_session_stale' }).first()).toBeVisible();
    await expect(orphans.locator('.recovery-section__counts')).toContainText(/1 running/);
    transcript.step('scan lists the live orphan first with its PID, then the stopped one');

    await page.keyboard.press('Escape');
    await expect(recoverySheet).toHaveCount(0);
    await expect(recoveryButton).toBeFocused();
    transcript.step('Escape closed Recovery and returned focus to the toolbar control');

    transcript.section('Kill: cancel, then confirm');
    await recoveryButton.click();
    await expect(rows).toBeVisible({ timeout: 30_000 });
    const killTrigger = rows.locator('.orphan-row').first().getByRole('button', { name: 'Kill' });
    await killTrigger.click();
    const killDialog = page.getByRole('dialog', { name: 'Confirm Kill' });
    await expect(killDialog).toBeVisible({ timeout: 5_000 });
    await expect(killDialog).toContainText('Kill this running session?');
    await expect(killDialog).toContainText(`PID ${livePid}`);
    await expect(killDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(killDialog).toHaveCount(0);
    await expect(recoverySheet).toBeVisible();
    await expect(killTrigger).toBeFocused();
    expect(processAlive(livePid)).toBe(true);
    transcript.step('Escape cancelled Kill: focus back on its trigger, the process still alive');

    await killTrigger.click();
    await killDialog.getByRole('button', { name: 'Kill session' }).click();
    await expect(killDialog).toHaveCount(0, { timeout: 15_000 });
    await expect(rows.locator('.orphan-row__outcome').first()).toContainText(/Kill accepted/, {
      timeout: 15_000,
    });
    await expect(orphans.locator('.recovery-section__stale')).toContainText(
      /Run Fresh scan before another orphan action/,
    );
    await waitFor(() => !processAlive(livePid), `live orphan ${livePid} to be terminated`, 15_000);
    transcript.step('confirmed Kill terminated the live process; the old list stays, marked stale');

    transcript.section('Resume a freshly seeded stopped session');
    writePidFile(world.stateDir, featureId, 999_999_998, 'gamma', 'implement');
    await orphans.getByRole('button', { name: 'Fresh scan' }).click();
    await expect(orphans.locator('.recovery-section__stale')).toHaveCount(0, { timeout: 30_000 });
    const gammaRow = rows.locator('.orphan-row').filter({ hasText: 'gamma' });
    await expect(gammaRow).toBeVisible({ timeout: 30_000 });
    await gammaRow.getByRole('button', { name: 'Resume' }).click();
    await expect(gammaRow.locator('.orphan-row__outcome')).toContainText(/Resume accepted/, {
      timeout: 15_000,
    });
    transcript.step('Resume on the seeded stopped session was accepted after a fresh scan');

    transcript.section('Keyboard return from a feature');
    await recoverySheet.getByRole('button', { name: 'Close' }).click();
    await expect(recoverySheet).toHaveCount(0);
    await page.getByRole('option', { name: new RegExp(featureName) }).click();
    await expect(page.getByLabel(`Feature ${featureName}`)).toBeVisible({ timeout: 15_000 });
    await recoveryButton.focus();
    await page.keyboard.press('Enter');
    await expect(recoverySheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(recoverySheet).toHaveCount(0);
    await expect(recoveryButton).toBeFocused();
    await expect(page.getByLabel(`Feature ${featureName}`)).toBeVisible();
    transcript.step('Recovery opened over the feature and returned focus without leaving it');
  } finally {
    if (handle !== null) {
      // However the journey ended, the live app's own logs are the only record
      // of what its server was doing; write them before it is torn down.
      persistAppLogs(handle, 'recovery-orphans-last');
      await closeApp(handle).catch(() => {});
    }
    if (liveOrphan !== null) {
      try {
        liveOrphan.kill('SIGKILL');
      } catch {
        // best effort
      }
      try {
        if (liveOrphan.pid !== undefined) {
          process.kill(-liveOrphan.pid, 'SIGKILL');
        }
      } catch {
        // process group may already be reaped
      }
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
