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
 * One quit decision through the packaged app: unsent work is named once
 * (never its contents) with Go Back as the safe default, and work Stop Work
 * cannot stop offers Keep Running, Check Again, Cancel or a separately
 * confirmed Quit Anyway — never a partial stop.
 */
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import { createWorld, destroyWorld, processAlive, readDiscovery, waitFor } from '../helpers/world';

interface CapturedDialog {
  title?: string;
  message?: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
}

test('packaged quit names unsent work once; Go Back keeps it; Discard and Quit exits cleanly', async ({}, testInfo) => {
  const world = createWorld('quit-unsent-work', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, {
      traceName: 'quit-unsent-work',
      env: { AGENTICO_E2E_FORCE_QUIT_DIALOGS: '1' },
    });
    const composer = handle.page.getByRole('textbox', { name: 'Message the supervisor' });
    await expect(composer).toBeVisible({ timeout: 60_000 });
    const secret = 'Draft text that must never appear in a dialog';
    await composer.fill(secret);

    // Go Back: nothing stops, the window and the draft are where they were.
    const back = await quitWith(handle, [0]);
    expect(back.captured).toHaveLength(1);
    const warning = back.captured[0]!;
    expect(warning.title).toBe('Unsent work will be lost');
    expect(warning.buttons).toEqual(['Go Back', 'Discard and Quit']);
    expect(warning.defaultId).toBe(0);
    expect(warning.detail).toContain('Main window');
    expect(warning.detail).toMatch(/supervisor message/i);
    expect(JSON.stringify(warning)).not.toContain(secret);
    expect(back.visible).toBe(true);
    await expect(composer).toHaveValue(secret);
    const discovery = readDiscovery(world);
    expect(discovery).not.toBeNull();
    expect(processAlive(discovery!.pid)).toBe(true);

    // Discard and Quit accepts exactly these edits; idle work asks nothing more.
    await quitWith(handle, [1]).catch((error: unknown) => {
      if (!/closed|destroyed/i.test(String(error))) throw error;
    });
    await waitForExit(handle);
    handle.closed = true;
    await waitFor(
      () => {
        const record = readDiscovery(world);
        return record === null || !processAlive(record.pid);
      },
      'owned server exits with the app',
      60_000,
    );
    persistAppLogs(handle, 'quit-unsent-work-app-server');
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

test('packaged quit with a repository operation never offers a partial stop', async ({}, testInfo) => {
  const world = createWorld('quit-interruption', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, {
      traceName: 'quit-interruption',
      env: { AGENTICO_E2E_FORCE_QUIT_DIALOGS: '1' },
    });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    await handle.app.evaluate(() => {
      (
        globalThis as typeof globalThis & {
          __agenticoForcedActiveWork?: Record<string, unknown>;
        }
      ).__agenticoForcedActiveWork = {
        featureIds: ['feature-clone-lab'],
        featureLabels: { 'feature-clone-lab': 'Clone lab' },
        repositoryOperations: 1,
      };
    });

    // Cancel: the work stays in front and nothing is stopped.
    const cancel = await quitWith(handle, [2]);
    const dialog = cancel.captured[0]!;
    expect(dialog.title).toBe('Work could be interrupted');
    expect(dialog.buttons).toEqual(['Keep Running', 'Check Again', 'Cancel', 'Quit Anyway']);
    expect(dialog.defaultId).toBe(0);
    expect(dialog.detail).toMatch(/repository operation/);
    expect(JSON.stringify(cancel.captured)).not.toContain('Stop Work and Quit');
    expect(cancel.visible).toBe(true);

    // Check Again reads again; once the operation is gone, idle work exits
    // without another prompt.
    await handle.app.evaluate(() => {
      delete (globalThis as typeof globalThis & { __agenticoForcedActiveWork?: unknown })
        .__agenticoForcedActiveWork;
    });
    // The app may exit while this evaluate is still settling.
    await quitWith(handle, [1]).catch((error: unknown) => {
      if (!/closed|destroyed/i.test(String(error))) throw error;
    });
    await waitForExit(handle);
    handle.closed = true;
    persistAppLogs(handle, 'quit-interruption-app-server');
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

/** Clicks the native Quit item and answers each dialog in turn. */
async function quitWith(
  handle: AppHandle,
  responses: number[],
): Promise<{ visible: boolean; captured: CapturedDialog[] }> {
  return handle.app.evaluate(async ({ BrowserWindow, Menu, dialog }, answers) => {
    const window = BrowserWindow.getAllWindows().find(
      (candidate) => !candidate.isDestroyed() && candidate.getTitle() === 'Agentico',
    );
    if (window === undefined) throw new Error('main window missing');
    const original = dialog.showMessageBox;
    const captured: unknown[] = [];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      captured.push(args[args.length - 1]);
      return { response: answers[captured.length - 1] ?? 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    const item = Menu.getApplicationMenu()?.getMenuItemById('global.quit');
    if (item === null || item === undefined) throw new Error('global.quit missing');
    item.click(undefined, window, undefined);
    // Every answer given, then a short settle for the decision to land.
    const deadline = Date.now() + 10_000;
    while (captured.length < answers.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    const visible = !window.isDestroyed() && window.isVisible();
    dialog.showMessageBox = original;
    return { visible, captured };
  }, responses) as Promise<{ visible: boolean; captured: CapturedDialog[] }>;
}

async function waitForExit(handle: AppHandle): Promise<void> {
  const appProcess = handle.app.process();
  await waitFor(
    () => appProcess.exitCode !== null || appProcess.signalCode !== null,
    'packaged app process to exit',
    30_000,
  );
}
