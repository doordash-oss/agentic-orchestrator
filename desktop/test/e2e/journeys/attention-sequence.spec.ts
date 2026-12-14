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

import fs from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  setTheme,
  type AppHandle,
} from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  readDiscovery,
  type JourneyWorld,
  waitFor,
} from '../helpers/world';

type AttentionItems = Awaited<ReturnType<Window['agentico']['getAttention']>>['items'];

/**
 * Several decisions at once: three for one feature and one for another.
 * The reader picks a non-first request from the inbox by keyboard, answers
 * it, continues to the next on the same owner, meets a request another
 * client resolved, and ends on the owner's result while the other feature
 * still waits. Provider logs prove which answers arrived, and how often.
 */
test('several waiting decisions: pick one, answer once, continue on the same owner', async ({}, testInfo) => {
  const transcript = new Transcript(
    'attention-sequence',
    'Simultaneous requests: inbox choice, one form at a time, continue and resolved elsewhere',
  );
  const world = createWorld('attention-sequence', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    concurrentAttentionProvider: true,
  });
  createRepo(world, 'sequence-lab', { commit: true });
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'attention-sequence' });
    const page = handle.page;
    await expect(page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });

    transcript.section('Two features raise four requests between them');
    await createFeatureViaForm(handle, {
      name: 'Triple Decisions',
      description: 'triple-decisions: three permission requests at once.',
      repoPatterns: [/sequence-lab/],
      waitForReady: true,
    });
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await createFeatureViaForm(handle, {
      name: 'Solo Decision',
      description: 'One permission request.',
      repoPatterns: [/sequence-lab/],
      waitForReady: true,
    });
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForAttention(
      page,
      (items) =>
        ['triple-1', 'triple-2', 'triple-3', 'solo-1'].every((id) =>
          items.some((item) => item.kind === 'permission' && item.id === id),
        ),
      90_000,
    );
    const bell = page.getByRole('button', { name: /Attention inbox, \d+ pending/ });
    await expect(bell).toHaveAccessibleName('Attention inbox, 4 pending');
    await expect(
      page.getByRole('option', { name: /Triple Decisions/ }).locator('.sidebar__row-subline'),
    ).toHaveText('Approve 3 requests');
    await expect(
      page.getByRole('option', { name: /Solo Decision/ }).locator('.sidebar__row-subline'),
    ).toHaveText('Approve 1 request');
    transcript.step('four requests counted once each; one sidebar row per feature');

    transcript.section('Choose the second request by keyboard');
    await page.keyboard.press('ControlOrMeta+Shift+A');
    const inbox = page.getByRole('complementary', { name: 'Attention inbox' });
    await expect(inbox).toBeVisible();
    const rows = inbox.getByRole('list', { name: 'Requests, oldest first' }).getByRole('button');
    await expect(rows).toHaveCount(4);
    const triple2 = inbox.getByRole('button', { name: /printf triple-2/ });
    await expect(triple2).toBeVisible();
    // Opening never activates a row; arrows move focus only.
    await expect(rows.first()).toBeFocused();
    await focusRowByArrows(page, rows, triple2);
    await evidenceShot(handle, 'sequence-inbox-four-requests');
    await page.keyboard.press('Enter');
    await expect(inbox).toHaveCount(0);

    const cockpit = page.getByLabel('Feature Triple Decisions');
    const request = cockpit.getByRole('region', { name: 'Agent request' }).last();
    const heading = request.getByRole('heading', { level: 3 });
    await expect(heading).toContainText('printf triple-2', { timeout: 30_000 });
    await expect(heading).toBeFocused();
    const picker = request.getByRole('navigation', { name: 'Waiting requests' });
    await expect(picker).toContainText('2 of 3');
    await evidenceShot(handle, 'sequence-picker-second-of-three');
    await setTheme(handle, 'dark');
    await evidenceShot(handle, 'sequence-picker-second-of-three-dark');
    await setTheme(handle, 'light');
    transcript.step('the chosen non-first request opened with its heading focused');

    transcript.section('Answer it once; continue to the next on the same owner');
    await request.getByRole('button', { name: 'Allow once', exact: true }).click();
    await waitForProviderLine(world, /"request_id":"triple-2"/);
    await expect(heading).toContainText('printf triple-3', { timeout: 30_000 });
    await expect(heading).toBeFocused();
    await expect(picker).toContainText('2 of 2');
    transcript.step('after triple-2 the next request down the order (triple-3) took focus');

    transcript.section('Another client resolves the request on screen');
    const triple3 = await attentionItem(page, 'triple-3');
    await serverPost(world, '/api/v1/permissions/answer', {
      request_id: 'triple-3',
      ...(triple3.kind === 'permission' && triple3.sessionId !== undefined
        ? { session_id: triple3.sessionId }
        : {}),
      decision: 'deny',
    });
    await waitForProviderLine(world, /"request_id":"triple-3"/);
    await waitForAttention(page, (items) => !items.some((item) => item.id === 'triple-3'));
    transcript.step('the server no longer lists triple-3');
    await expect(
      request.getByText(/Resolved elsewhere: Permission: Bash · printf triple-3/),
    ).toBeVisible({ timeout: 30_000 });
    // Nothing is chosen for the reader while another decision remains.
    await expect(request.getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0);
    await evidenceShot(handle, 'sequence-resolved-elsewhere');
    transcript.step('an outside resolution paused at Resolved elsewhere without advancing');

    transcript.section('Finish the owner; the other feature still waits');
    await picker.getByRole('button', { name: /printf triple-1/ }).click();
    await expect(heading).toContainText('printf triple-1');
    await request.getByRole('button', { name: 'Allow once', exact: true }).click();
    await waitForProviderLine(world, /"request_id":"triple-1"/);
    const result = cockpit.getByText(/Nothing else is waiting here/);
    await expect(result).toBeVisible({ timeout: 30_000 });
    await expect(result).toBeFocused();
    await waitForAttention(page, (items) => items.length === 1 && items[0]?.id === 'solo-1').catch(
      async (error: unknown) => {
        const snapshot = await page.evaluate(() => window.agentico.getAttention());
        throw new Error(
          `want only solo-1 waiting, have ${JSON.stringify(snapshot.items.map((item) => [item.kind, item.id, item.title]))}: ${String(error)}`,
        );
      },
    );
    await expect(bell).toHaveAccessibleName('Attention inbox, 1 pending');
    await evidenceShot(handle, 'sequence-owner-done');
    transcript.step('the owner ended on its result; Solo Decision still counted');

    const log = fs.readFileSync(world.providerInvocationLog, 'utf8');
    const responses = (id: string) =>
      log.split('\n').filter((line) => line.startsWith('response:') && line.includes(`"${id}"`))
        .length;
    expect(responses('triple-1')).toBe(1);
    expect(responses('triple-2')).toBe(1);
    expect(responses('triple-3')).toBe(1);
    expect(responses('solo-1')).toBe(0);
    transcript.json('provider responses', {
      'triple-1': responses('triple-1'),
      'triple-2': responses('triple-2'),
      'triple-3': responses('triple-3'),
      'solo-1': responses('solo-1'),
    });
    persistAppLogs(handle, 'attention-sequence-app-server');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await waitFor(
      () => {
        try {
          assertNoLeakedProcesses(world);
          return true;
        } catch {
          return false;
        }
      },
      `no leaked processes for ${world.root}`,
      15_000,
    );
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

async function focusRowByArrows(page: Page, rows: Locator, target: Locator): Promise<void> {
  const count = await rows.count();
  for (let step = 0; step < count; step += 1) {
    if (await target.evaluate((node) => node === document.activeElement)) return;
    await page.keyboard.press('ArrowDown');
  }
  await expect(target).toBeFocused();
}

async function attentionItem(page: Page, id: string): Promise<AttentionItems[number]> {
  const snapshot = await page.evaluate(() => window.agentico.getAttention());
  const item = snapshot.items.find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`attention item ${id} is not pending`);
  return item;
}

async function waitForAttention(
  page: Page,
  predicate: (items: AttentionItems) => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  await waitFor(
    async () => {
      try {
        const snapshot = await page.evaluate(() => window.agentico.getAttention());
        return predicate(snapshot.items);
      } catch {
        return false;
      }
    },
    'attention snapshot',
    timeoutMs,
  );
}

async function waitForProviderLine(world: JourneyWorld, pattern: RegExp): Promise<void> {
  await waitFor(
    () => {
      if (!fs.existsSync(world.providerInvocationLog)) return false;
      return fs
        .readFileSync(world.providerInvocationLog, 'utf8')
        .split('\n')
        .some((line) => line.startsWith('response:') && pattern.test(line));
    },
    `provider response ${pattern}`,
    30_000,
  );
}

async function serverPost(
  world: JourneyWorld,
  apiPath: string,
  body: Record<string, unknown>,
): Promise<void> {
  const discovery = readDiscovery(world);
  expect(discovery, 'server discovery record should exist').not.toBeNull();
  const response = await fetch(`${discovery!.base_url}${apiPath}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Agentico-Client': 'local',
      ...(discovery!.auth_token === undefined
        ? {}
        : { Authorization: `Bearer ${discovery!.auth_token}` }),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
}
