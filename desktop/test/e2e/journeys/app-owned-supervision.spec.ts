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
  evidenceShot,
  launchApp,
  persistAppLogs,
  setTheme,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import { requireDiscovery, tailText, waitForNewServer } from '../helpers/runtime';
import {
  createRepo,
  createWorld,
  destroyWorld,
  processAlive,
  readDiscovery,
  waitFor,
  type JourneyWorld,
} from '../helpers/world';

test('app-owned transient recovery, crash-loop exhaustion, and manual retry', async ({}, testInfo) => {
  const transcript = new Transcript(
    'app-owned-supervision',
    'App-owned runtime recovery and bounded crash-loop supervision',
  );
  const world = createWorld('app-owned-supervision', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'recovery-lab', { commit: true });
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'app-owned-supervision' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const initial = requireDiscovery(world);
    const initialConnection = await handle.page.evaluate(() =>
      window.agentico.getConnectionStatus(),
    );
    expect(initialConnection.ownership).toBe('app-owned');
    transcript.json('initial app-owned connection', initialConnection);
    const initialUpdate = await fetchUpdateSnapshot(world);
    expect(initialUpdate.status).toBe('disabled');
    expect(initialUpdate.policy).toBe('off');
    transcript.step('app-owned child reported the disabled/off update policy');

    transcript.section('A transient app-owned crash relaunches and adopts a new epoch');
    process.kill(initial.pid, 'SIGKILL');
    await waitFor(() => !processAlive(initial.pid), 'first app-owned server to exit', 15_000);
    const recovered = await waitForNewServer(world, initial.pid);
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const recoveredConnection = await handle.page.evaluate(() =>
      window.agentico.getConnectionStatus(),
    );
    expect(recoveredConnection.status).toBe('ready');
    expect(recoveredConnection.ownership).toBe('app-owned');
    expect(recovered.pid).not.toBe(initial.pid);
    transcript.step(`unexpected exit pid ${initial.pid} recovered as pid ${recovered.pid}`);
    transcript.json('revalidated connection after transient recovery', recoveredConnection);
    const recoveredUpdate = await fetchUpdateSnapshot(world);
    expect(recoveredUpdate.status).toBe('disabled');
    expect(recoveredUpdate.policy).toBe('off');
    transcript.step('relaunched app-owned child still reported the disabled/off update policy');
    await evidenceShot(handle, 'supervision-transient-crash-recovered');

    transcript.section('Rapid success/crash cycles consume the rolling restart budget');
    let currentPid = recovered.pid;
    for (let cycle = 2; cycle <= 3; cycle += 1) {
      process.kill(currentPid, 'SIGKILL');
      await waitFor(() => !processAlive(currentPid), `crash cycle ${cycle} server exit`, 15_000);
      const next = await waitForNewServer(world, currentPid);
      transcript.step(`crash cycle ${cycle}: pid ${currentPid} relaunched as ${next.pid}`);
      currentPid = next.pid;
      await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
        timeout: 60_000,
      });
    }

    // The next rapid exit occurs after three automatic relaunches inside the
    // rolling minute. No fourth automatic child may be adopted.
    process.kill(currentPid, 'SIGKILL');
    await waitFor(() => !processAlive(currentPid), 'budget-exhausting server exit', 15_000);
    const shell = handle.page.getByRole('region', { name: 'Agentico connection' });
    await expect(shell.getByRole('status')).toContainText(/Crashed/i, { timeout: 60_000 });
    await expect(shell).toContainText(/E_SERVER_CRASH|crash/i);
    await expect(shell).not.toContainText(/External runtime/i);
    // Main's real budget is shown, and nothing still promises a restart.
    await expect(shell).toContainText('Automatic restart stopped after 3 attempts.');
    await expect(shell).not.toContainText('Restarting automatically');
    // Retry reruns ordinary discovery, and says so before it is used.
    await expect(shell.getByRole('button', { name: 'Retry discovery', exact: true })).toBeVisible();
    await expect(shell).toContainText('Retry discovery looks for running servers again.');
    await evidenceShot(handle, 'supervision-crash-loop-exhausted-shell');
    transcript.step('rolling restart budget exhausted; automation stopped on the connection shell');

    transcript.section('Manual retry begins a fresh validated supervision cycle');
    await shell.getByRole('button', { name: 'Retry discovery', exact: true }).click();
    const manual = await waitForNewServer(world, currentPid);
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const manualConnection = await handle.page.evaluate(() =>
      window.agentico.getConnectionStatus(),
    );
    expect(manualConnection.status).toBe('ready');
    expect(manualConnection.ownership).toBe('app-owned');
    transcript.step(`manual Retry launched and revalidated pid ${manual.pid}`);
    transcript.json('connection after manual retry', manualConnection);
    const manualUpdate = await fetchUpdateSnapshot(world);
    expect(manualUpdate.status).toBe('disabled');
    expect(manualUpdate.policy).toBe('off');
    transcript.step('manual-retry relaunch still reported the disabled/off update policy');
    await setTheme(handle, 'dark');
    await evidenceShot(handle, 'supervision-manual-retry-recovered');
  } finally {
    if (handle !== null) {
      const logs = persistAppLogs(handle, 'app-owned-supervision-app-server');
      const discovery = readDiscovery(world);
      if (discovery?.auth_token) expect(logs).not.toContain(discovery.auth_token);
      transcript.codeBlock('redacted app/server supervision log tail', tailText(logs, 60));
      transcript.write(testInfo);
      await closeApp(handle).catch(() => {});
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

/**
 * Authenticated update-snapshot read against the currently running
 * app-owned bundled server, using the discovery record's bearer token like
 * the other journeys' direct server calls.
 */
async function fetchUpdateSnapshot(
  world: JourneyWorld,
): Promise<{ status: unknown; policy: unknown }> {
  const discovery = readDiscovery(world);
  expect(discovery, 'server discovery record should exist').not.toBeNull();
  const response = await fetch(`${discovery!.base_url}/api/v1/update`, {
    headers: {
      Accept: 'application/json',
      'X-Agentico-Client': 'local',
      ...(discovery!.auth_token === undefined
        ? {}
        : { Authorization: `Bearer ${discovery!.auth_token}` }),
    },
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  const body = JSON.parse(text) as { update?: UpdateSnapshotFields };
  expect(body.update, 'update snapshot should exist').toBeDefined();
  return { status: body.update!.status, policy: body.update!.policy };
}

interface UpdateSnapshotFields {
  status?: unknown;
  policy?: unknown;
}
