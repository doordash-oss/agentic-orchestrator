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
import { expect, test, type Page } from '@playwright/test';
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
  activateNotification,
  capturedNotifications,
  ensureMainWindowFocus,
  hideMainWindowAndRefresh,
  installNotificationCapture,
  mainWindowVisible,
  refreshBackground,
  resetNotificationDelivery,
  waitForNotificationCount,
} from '../helpers/notifications';
import { supervisorComposer, supervisorPage, supervisorRow } from '../helpers/supervisor';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  type JourneyWorld,
  waitFor,
} from '../helpers/world';

type AttentionItems = Awaited<ReturnType<Window['agentico']['getAttention']>>['items'];

const IS_MAC = process.platform === 'darwin';
const BACK_KEY = IS_MAC ? 'Meta+BracketLeft' : 'Alt+ArrowLeft';
const DRAFT_LINES = ['Compare the two rollout plans', 'and keep this sentence selected'];
const GENERIC_BODY = 'Agentico needs attention.';

interface ComposerState {
  value: string;
  start: number;
  end: number;
  focused: boolean;
}

/**
 * A request notification is followed, deliberately, to the exact request it
 * named: from a hidden window, through two indistinguishable generic
 * alerts, without touching the draft the person left — and one Back
 * returns to it. An answered request's old alert explains itself, and a
 * dirty creation form keeps the window until it is finished.
 */
test('a notification click lands on its exact request, Back restores the draft, and forms keep the window', async ({}, testInfo) => {
  test.setTimeout(480_000);
  const transcript = new Transcript(
    'notification-landing',
    'Follow a desktop notification to its exact request and back',
  );
  const world = createWorld('notification-landing', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    concurrentAttentionProvider: true,
  });
  createRepo(world, 'landing-lab', { commit: true });
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'notification-landing' });
    const page = handle.page;
    await expect(page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    await ensureMainWindowFocus(handle);

    transcript.section('Two features raise four look-alike requests');
    await createFeatureViaForm(handle, {
      name: 'Triple Decisions',
      description: 'triple-decisions: three permission requests at once.',
      repoPatterns: [/landing-lab/],
      waitForReady: true,
    });
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await createFeatureViaForm(handle, {
      name: 'Solo Decision',
      description: 'One permission request.',
      repoPatterns: [/landing-lab/],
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
    transcript.step('triple-1..3 and solo-1 are pending');

    transcript.section('Draft in the Supervisor with a selection, then step away');
    await supervisorRow(page).click();
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    const composer = supervisorComposer(page);
    await composer.click();
    for (const [index, line] of DRAFT_LINES.entries()) {
      if (index > 0) await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line);
    }
    for (let step = 0; step < 'selected'.length; step += 1) {
      await page.keyboard.press('Shift+ArrowLeft');
    }
    const drafted = await composerState(page);
    expect(drafted.focused).toBe(true);
    expect(drafted.end - drafted.start).toBe('selected'.length);
    await evidenceShot(handle, 'landing-draft-before');

    await installNotificationCapture(handle);
    await resetNotificationDelivery(handle);
    await hideMainWindowAndRefresh(handle);
    await waitForNotificationCount(handle, 4);
    const notifications = await capturedNotifications(handle);
    expect(notifications).toHaveLength(4);
    // Every alert is the same private generic line: the click alone knows its request.
    expect(new Set(notifications.map((notice) => `${notice.title}|${notice.body}`))).toEqual(
      new Set([`Agentico|${GENERIC_BODY}`]),
    );
    const order = (await actionableItems(page)).map((item) => item.id);
    transcript.json('alert order (snapshot order at issue)', order);
    const alertFor = (id: string): number => {
      const index = order.indexOf(id);
      expect(index, `an alert for ${id}`).toBeGreaterThanOrEqual(0);
      return index;
    };
    // The Supervisor page still holds the draft while hidden: nothing moved.
    expect(await responsesFor(world)).toEqual({});
    transcript.step('four identical generic alerts; nothing answered');

    transcript.section('Activate the alert for the second request of Triple Decisions');
    await activateNotification(handle, alertFor('triple-2'));
    await waitFor(() => mainWindowVisible(handle!), 'the main window to be raised', 10_000);
    const cockpit = page.getByLabel('Feature Triple Decisions');
    const request = cockpit.getByRole('region', { name: 'Agent request' }).last();
    const heading = request.getByRole('heading', { level: 3 });
    await expect(heading).toContainText('printf triple-2', { timeout: 30_000 });
    await expect(heading).toBeFocused();
    await expect(request.getByRole('navigation', { name: 'Waiting requests' })).toContainText(
      '2 of 3',
    );
    await expect(page.getByRole('complementary', { name: 'Attention inbox' })).toHaveCount(0);
    await ensureMainWindowFocus(handle);
    await evidenceShot(handle, 'landing-exact-request');
    expect(await responsesFor(world)).toEqual({});
    transcript.step('landed on triple-2 (2 of 3) with its heading focused; nothing answered');

    transcript.section('Answer it by keyboard, then one Back restores the draft');
    await request.getByRole('button', { name: 'Allow once', exact: true }).focus();
    await page.keyboard.press('Enter');
    await waitForProviderLine(world, /"request_id":"triple-2"/);
    await waitForAttention(page, (items) => !items.some((item) => item.id === 'triple-2'));
    // The answer continues within the same owner: the next request leads.
    await expect(heading).toContainText('printf triple-3', { timeout: 30_000 });
    await expect(heading).toBeFocused();
    transcript.step('triple-2 answered once by keyboard; triple-3 followed on the same owner');
    // History holds while the preview dialog is open; closing it frees it.
    const preview = page.getByRole('dialog', { name: 'Live agent preview' });
    if (await preview.isVisible()) {
      await preview.getByRole('button', { name: 'Close live preview' }).click();
      await expect(preview).toHaveCount(0);
    }
    await page.keyboard.press(BACK_KEY);
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await expect(supervisorRow(page)).toHaveAttribute('aria-selected', 'true');
    await waitFor(
      async () => JSON.stringify(await composerState(page)) === JSON.stringify(drafted),
      'the composer to return with its draft, range and focus',
      10_000,
    );
    await evidenceShot(handle, 'landing-back-restored');
    transcript.json('composer after Back', await composerState(page));

    transcript.section('Its old alert now explains that it expired');
    await refreshBackground(handle);
    await ensureMainWindowFocus(handle);
    await activateNotification(handle, alertFor('triple-2'));
    const expired = page
      .getByRole('status')
      .filter({ hasText: 'That request is no longer waiting.' });
    await expect(expired).toBeVisible({ timeout: 30_000 });
    await expect(expired.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await evidenceShot(handle, 'landing-expired');
    await expired.getByRole('button', { name: 'Dismiss' }).click();
    await expect(expired).toHaveCount(0);
    transcript.step('the stale alert explained itself without Retry');

    transcript.section('A dirty creation form keeps the window');
    await supervisorRow(page).click();
    await expect(supervisorPage(page)).toBeVisible();
    await page.getByRole('button', { name: 'New feature' }).click();
    const sheet = page.getByRole('dialog', { name: 'New feature' });
    await expect(sheet).toBeVisible();
    await sheet.getByRole('checkbox', { name: /landing-lab/ }).check();
    await sheet.getByRole('button', { name: 'Next: Describe' }).click();
    const name = page.locator('#feature-name');
    await name.click();
    await page.keyboard.type('Half-typed feature');
    await activateNotification(handle, alertFor('triple-3'));
    await expect(
      sheet.getByText('A request is waiting. Find it in the inbox when you finish here.'),
    ).toBeVisible({ timeout: 30_000 });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue('Half-typed feature');
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await evidenceShot(handle, 'landing-blocked-by-form');
    transcript.step('the form kept focus, value and its single dialog; the note sits inside it');

    await page.keyboard.press('Escape');
    const discard = page.getByRole('dialog', { name: 'Discard feature draft' });
    await expect(discard).toBeVisible();
    await discard.getByRole('button', { name: 'Discard draft' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // No redirect after the form closes.
    await expect(supervisorRow(page)).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorPage(page)).toBeVisible();
    await expect(cockpit).toHaveCount(0);
    transcript.step('closing the form never replayed the click');

    await page.getByRole('button', { name: /Attention inbox, \d+ pending/ }).click();
    const inbox = page.getByRole('complementary', { name: 'Attention inbox' });
    await inbox.getByRole('button', { name: /printf triple-3/ }).click();
    await expect(heading).toContainText('printf triple-3', { timeout: 30_000 });
    transcript.step('the request was chosen manually from the inbox');

    const responses = await responsesFor(world);
    expect(responses).toEqual({ 'triple-2': 1 });
    transcript.json('provider responses', responses);
    persistAppLogs(handle, 'notification-landing-app-server');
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
    destroyWorld(world);
  }
});

async function composerState(page: Page): Promise<ComposerState> {
  return supervisorComposer(page).evaluate((node) => {
    const field = node as HTMLTextAreaElement;
    return {
      value: field.value,
      start: field.selectionStart,
      end: field.selectionEnd,
      focused: document.activeElement === field,
    };
  });
}

async function actionableItems(page: Page): Promise<AttentionItems> {
  const snapshot = await page.evaluate(() => window.agentico.getAttention());
  return snapshot.items.filter(
    (item) =>
      item.kind !== 'recovery' && !(item.kind === 'help' && item.waitingKind === 'coordinating'),
  );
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

/** Provider responses per request id: the only record of what was answered. */
async function responsesFor(world: JourneyWorld): Promise<Record<string, number>> {
  if (!fs.existsSync(world.providerInvocationLog)) return {};
  const counts: Record<string, number> = {};
  for (const line of fs.readFileSync(world.providerInvocationLog, 'utf8').split('\n')) {
    if (!line.startsWith('response:')) continue;
    const match = /"request_id":"([^"]+)"/.exec(line);
    if (match !== null) counts[match[1]!] = (counts[match[1]!] ?? 0) + 1;
  }
  return counts;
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
