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
  createFeatureViaForm,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import {
  activateNotification,
  capturedNotifications,
  ensureMainWindowFocus,
  installNotificationCapture,
  waitForNotificationCount,
} from '../helpers/notifications';
import { createRepo, createWorld, destroyWorld, waitFor } from '../helpers/world';

test('packaged attention notifications are private, deduplicated, bounded, passive, and do not steal focus', async ({}, testInfo) => {
  const world = createWorld('background-attention-notifications', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    attentionProvider: true,
  });
  createRepo(world, 'notify-lab', { commit: true });
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'background-notifications' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    await installNotificationCapture(handle);
    // The zero-notification assertion below expects no notifications, which
    // holds only when the main window is focused (shouldNotify returns false).
    // OS focus is an ambient resource the test does not otherwise control, so
    // deterministically focus the window and confirm via the published test
    // hook before any attention item can arrive.
    await ensureMainWindowFocus(handle);

    await createFeatureViaForm(handle, {
      name: 'Background Notification Questions',
      description: 'Fixture-backed attention for notification and question routing.',
      repoPatterns: [/notify-lab/],
      waitForReady: true,
    });
    await ensureMainWindowFocus(handle);
    await handle.page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForAttentionItem(handle, 'perm-allow-once');
    expect(await capturedNotifications(handle)).toHaveLength(0);

    // Answer while still focused, so the answered item can never be the one
    // that notifies: a snapshot push landing between hide and answer would
    // otherwise notify for perm-allow-once as well as perm-stale, and the two
    // no-preview bodies are indistinguishable. Hide only once perm-stale is
    // the sole pending item, then let the background refresh notify for it.
    await answerPermission(handle, 'perm-allow-once', 'allow_once');
    await waitForAttentionItem(handle, 'perm-stale');
    await hideMainWindow(handle);
    await waitForNotificationCount(handle, 1);
    let notifications = await capturedNotifications(handle);
    expect(notifications[0]?.body).toBe('Agentico needs attention.');
    expect(uniqueNotificationIdentities(notifications)).toHaveLength(notifications.length);
    await handle.app.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(await capturedNotifications(handle)).toHaveLength(1);

    await activateNotification(handle, 0);
    // The click lands on the exact request it named after a fresh check: the
    // feature's own request form, not the inbox. On Linux CI the focus event
    // does not reliably follow show(), and an unfocused-but-visible window
    // still satisfies shouldNotify — every later pending item would notify
    // before the preview-enabled setting below is enabled. Pin the focus
    // state through the published test hook instead of assuming it.
    await ensureMainWindowFocus(handle);
    const inbox = handle.page.getByRole('complementary', { name: 'Attention inbox' });
    await expect(inbox).not.toBeVisible();
    const landed = handle.page
      .getByLabel('Feature Background Notification Questions')
      .getByRole('region', { name: 'Agent request' })
      .last();
    await expect(landed.getByRole('heading', { level: 3 })).toBeVisible({ timeout: 30_000 });
    // The request opens in the live preview dialog; a later click waits
    // behind any open dialog, so close it as a reader would.
    const preview = handle.page.getByRole('dialog', { name: 'Live agent preview' });
    if (await preview.isVisible()) {
      await preview.getByRole('button', { name: 'Close live preview' }).click();
      await expect(preview).toHaveCount(0);
    }
    // The sidebar's waiting-lane sub-line still counts the request: the click
    // revealed it and answered nothing.
    await expect(
      handle.page.getByRole('option', { name: /Background Notification Questions/ }),
    ).toContainText('Approve 1 request');

    await answerPermission(handle, 'perm-stale', 'deny');
    await waitForAttentionItem(handle, 'perm-deny');
    await answerPermission(handle, 'perm-deny', 'deny');
    await waitForAttentionItem(handle, 'perm-remember');
    await openPalette(handle);
    const palette = handle.page.getByRole('dialog', { name: 'Command palette' });
    await palette.getByLabel('Search features and commands').fill('settings');
    await expect(palette.getByLabel('Search features and commands')).toBeFocused();
    await answerPermission(handle, 'perm-remember', 'allow_remember');
    await waitForAttentionItem(handle, 'perm-remember-followup');
    await answerPermission(handle, 'perm-remember-followup', 'allow_once');
    await waitForAttentionItem(handle, 'ask-bundle');
    await expect(palette.getByLabel('Search features and commands')).toBeFocused();
    await handle.page.keyboard.press('Escape');
    await expect(palette).not.toBeVisible();
    // ask-bundle is pending from here on: keep the window deterministically
    // focused so it cannot notify before the preview setting lands.
    await ensureMainWindowFocus(handle);

    await handle.page.evaluate(() =>
      window.agentico.updateSettings({ notifications: { previewEnabled: true } }),
    );
    await hideMainWindow(handle);
    await waitForNotificationCount(handle, 2);
    notifications = await capturedNotifications(handle);
    // Exactly the two intended notifications: the hidden-window permission
    // notice and the previewed question. The test focus override prevents
    // other full-suite workers on the shared Linux display from injecting an
    // ambient no-preview notice into this count.
    expect(notifications).toHaveLength(2);
    const askNotification = notifications[1];
    expect(askNotification?.body).toContain('Questions');
    expect(askNotification?.body).toContain('Background Notification Questions');
    expect(askNotification?.body.length ?? 0).toBeLessThanOrEqual(180);

    await activateNotification(handle, 1);
    await expect(inbox).not.toBeVisible();
    // The previewed question bundle is revealed in place, unanswered.
    await expect(landed.getByRole('heading', { level: 3 })).toBeVisible({ timeout: 30_000 });

    persistAppLogs(handle, 'background-notifications-app-server');
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

async function openPalette(handle: AppHandle): Promise<void> {
  await handle.page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  await expect(handle.page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
}

function uniqueNotificationIdentities(
  notifications: Array<{ title: string; body: string }>,
): Array<string> {
  return [
    ...new Set(notifications.map((notification) => `${notification.title}:${notification.body}`)),
  ];
}

async function hideMainWindow(
  handle: AppHandle,
  options: { refreshBackground?: boolean } = {},
): Promise<void> {
  await handle.app.evaluate(({ BrowserWindow }, shouldRefresh) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window === undefined) throw new Error('main window missing');
    window.hide();
    const global = globalThis as typeof globalThis & {
      __agenticoRefreshBackgroundState?: () => void;
    };
    if (shouldRefresh) {
      global.__agenticoRefreshBackgroundState?.();
    }
  }, options.refreshBackground !== false);
}

async function waitForAttentionItem(handle: AppHandle, id: string): Promise<void> {
  await waitFor(
    async () => {
      const snapshot = await handle.page.evaluate(() => window.agentico.getAttention());
      return snapshot.items.some((item) => item.id === id);
    },
    `attention item ${id}`,
    60_000,
  );
}

async function answerPermission(
  handle: AppHandle,
  requestId: string,
  decision: 'allow_once' | 'allow_remember' | 'deny',
): Promise<void> {
  await handle.page.evaluate(
    ({ id, answer }) =>
      window.agentico.answerPermission({
        requestId: id,
        decision: answer,
        ...(answer === 'allow_remember'
          ? { rememberPattern: 'Bash(npm test *)', rememberScope: 'global' }
          : {}),
      }),
    { id: requestId, answer: decision },
  );
}
