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
 * Settings › Updates against an external server, by keyboard. The server is
 * real (attached, never owned); its update endpoints answer from a
 * journey-controlled fixture through the normal renderer → IPC → main path,
 * so policy, window, cancellation, replacement and draining are exercised
 * without a release service or a real install:
 *
 *  - desktop and server are separate targets; a desktop restart is described
 *    as leaving the external server running;
 *  - Install when idle sends the reviewed version through the version option;
 *  - an ordinary cancel is direct and reconciled by a fresh read;
 *  - under automatic policy a cancel confirms the possible skip first, and
 *    Escape sends nothing;
 *  - moving a scheduled idle wait to now confirms the lost schedule, then
 *    cancels, re-reads and requests the same version;
 *  - draining offers nothing.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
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
import { bundledServerBinary, packagedExecutable } from '../helpers/packaged';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  minimalEnv,
  readDiscovery,
  waitFor,
} from '../helpers/world';

interface FixtureCall {
  method: string;
  path: string;
  body?: unknown;
}

const IDLE_WORK = {
  feature_count: 0,
  supervisor_active: false,
  supervisor_waiting: false,
  clone_count: 0,
  upload_count: 0,
  origin_check_count: 0,
  pending_admissions: 0,
  parked_count: 0,
  detection_failed: false,
};

function snapshot(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    status: 'available',
    policy: 'notify',
    channel: 'stable',
    strategy: 'idle',
    current_version: '0.9.0',
    latest_version: '1.0.0',
    installation: 'tarball',
    signature: 'unverified',
    check_interval_seconds: 21600,
    scheduled_for: null,
    last_check_at: '2026-12-16T09:00:00Z',
    next_check_at: '2026-12-16T15:00:00Z',
    active_work_summary: IDLE_WORK,
    ...overrides,
  };
}

async function setFixture(handle: AppHandle, update: Record<string, unknown>): Promise<void> {
  await handle.app.evaluate((_electron, next) => {
    const global = globalThis as typeof globalThis & {
      __agenticoServerUpdateFixture?: { update: Record<string, unknown>; calls: unknown[] };
    };
    global.__agenticoServerUpdateFixture = { update: next, calls: [] };
  }, update);
}

async function fixtureCalls(handle: AppHandle): Promise<FixtureCall[]> {
  return handle.app.evaluate(() => {
    const global = globalThis as typeof globalThis & {
      __agenticoServerUpdateFixture?: { calls: FixtureCall[] };
    };
    return global.__agenticoServerUpdateFixture?.calls ?? [];
  });
}

/** Focuses a control by keyboard order and activates it with Enter. */
async function pressButton(page: Page, scope: ReturnType<Page['getByRole']>, name: string) {
  const button = scope.getByRole('button', { name, exact: true });
  await button.focus();
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
}

/** Re-reads the server target the way a resync would. */
async function resync(settings: Page): Promise<void> {
  await settings.evaluate(() => window.agentico.getServerUpdate());
  await selectSettingsPane(settings, 'Notifications');
  await selectSettingsPane(settings, 'Updates');
}

test('external server updates: bound choices, direct and confirmed cancels, move to now, draining', async ({}, testInfo) => {
  const transcript = new Transcript(
    'server-update',
    'Settings › Updates against an external server',
  );
  const world = createWorld('server-update', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });
  let external: ChildProcess | null = null;
  let handle: AppHandle | null = null;
  try {
    const serverBinary = bundledServerBinary(packagedExecutable());
    external = spawn(
      serverBinary,
      ['server', '--config', world.configPath, '--state-dir', world.stateDir],
      { env: minimalEnv(world), stdio: 'ignore' },
    );
    await waitFor(() => readDiscovery(world) !== null, 'external server discovery record', 30_000);

    handle = await launchApp(world, testInfo, { traceName: 'server-update' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const connection = await handle.page.evaluate(() => window.agentico.getConnectionStatus());
    expect(connection.ownership).toBe('external');
    await setFixture(handle, snapshot({}));

    transcript.section('Two independent targets');
    const settings = await openSettings(handle);
    await selectSettingsPane(settings, 'Updates');
    const desktop = settings.getByRole('region', { name: 'Desktop app' });
    const server = settings.getByRole('region', { name: 'Server updates' });
    await expect(desktop).toBeVisible();
    await expect(server.getByRole('heading', { name: /^Server: .*\(v0\.9\.0\)$/ })).toBeVisible();
    await expect(server).toContainText('Available');
    await expect(server).toContainText('1.0.0');
    await evidenceShot(handle, 'server-update-available', settings);
    transcript.step('desktop and server render as separate targets with their own status');

    transcript.section('Install when idle carries the reviewed version');
    await pressButton(settings, server, 'Install when idle');
    await expect(server).toContainText('Waiting for idle');
    await expect(server).toContainText(/no deadline/i);
    let calls = await fixtureCalls(handle);
    expect(calls.map((call) => call.method)).toEqual(['GET', 'GET', 'POST']);
    expect(calls.at(-1)?.body).toEqual({ consent: true, when: 'idle', version: '1.0.0' });
    transcript.json('install-when-idle requests', calls);

    transcript.section('Ordinary cancel is direct and reconciled');
    await pressButton(settings, server, 'Cancel install');
    await expect(server).toContainText('Available');
    calls = await fixtureCalls(handle);
    expect(calls.slice(-3).map((call) => call.method)).toEqual(['GET', 'DELETE', 'GET']);
    expect(settings.getByRole('dialog')).toHaveCount(0);

    transcript.section('Automatic policy: cancelling may skip, so it is confirmed');
    await setFixture(
      handle,
      snapshot({
        policy: 'auto',
        status: 'scheduled',
        method: 'idle',
        target_version: '1.0.0',
        scheduled_for: '2026-12-17T02:00:00Z',
      }),
    );
    await resync(settings);
    await expect(server).toContainText('Waiting for window');
    await pressButton(settings, server, 'Cancel install');
    const skip = settings.getByRole('dialog', { name: 'Cancel server update confirmation' });
    await expect(skip).toContainText(/may skip 1\.0\.0 until a newer release/);
    await expect(skip.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await evidenceShot(handle, 'server-update-cancel-skip', settings);
    await settings.keyboard.press('Escape');
    await expect(skip).toHaveCount(0);
    expect((await fixtureCalls(handle)).some((call) => call.method === 'DELETE')).toBe(false);
    transcript.step('Escape closed the confirmation without cancelling');

    transcript.section('Move a scheduled idle wait to now');
    await pressButton(settings, server, 'Install now instead');
    const move = settings.getByRole('dialog', {
      name: 'Install scheduled server update now confirmation',
    });
    await expect(move).toContainText(/maintenance window for 1\.0\.0/);
    await expect(move).toContainText(/may skip this release/);
    await expect(move.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await move.getByRole('button', { name: 'Install now instead' }).focus();
    await settings.keyboard.press('Enter');
    await expect(server).toContainText('Verified');
    calls = await fixtureCalls(handle);
    const tail = calls.slice(-4);
    expect(tail.map((call) => call.method)).toEqual(['GET', 'DELETE', 'GET', 'POST']);
    expect(tail.at(-1)?.body).toEqual({ consent: true, when: 'now', version: '1.0.0' });
    transcript.json('move-to-now requests', tail);

    transcript.section('Draining offers nothing');
    await setFixture(
      handle,
      snapshot({ status: 'draining', method: 'now', target_version: '1.0.0' }),
    );
    await resync(settings);
    await expect(server).toContainText('Stopping work');
    for (const name of ['Cancel install', 'Install now', 'Install when idle', 'Check now']) {
      await expect(server.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await evidenceShot(handle, 'server-update-draining', settings);

    persistAppLogs(handle, 'server-update');
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    if (external !== null && external.exitCode === null && external.signalCode === null) {
      external.kill('SIGKILL');
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
