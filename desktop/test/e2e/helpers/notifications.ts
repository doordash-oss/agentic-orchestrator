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
 * Native notification capture for packaged journeys: the real Electron
 * Notification is patched in main so each shown notification is recorded
 * with its real click callback, which the journey can then activate exactly
 * as the OS would.
 */

import type { AppHandle } from './app';
import { waitFor } from './world';

export interface CapturedNotification {
  title: string;
  body: string;
}

export async function installNotificationCapture(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ Notification }) => {
    const global = globalThis as typeof globalThis & {
      __agenticoNotifications?: Array<{ title: string; body: string; click?: () => void }>;
    };
    global.__agenticoNotifications = [];
    Notification.isSupported = () => true;
    Notification.prototype.on = function patchedOn(
      this: { __agenticoClick?: () => void },
      event: string,
      listener: () => void,
    ) {
      if (event === 'click') this.__agenticoClick = listener;
      return this;
    } as typeof Notification.prototype.on;
    Notification.prototype.show = function patchedShow(this: {
      title?: string;
      body?: string;
      __agenticoClick?: () => void;
    }) {
      global.__agenticoNotifications?.push({
        title: this.title ?? '',
        body: this.body ?? '',
        click: this.__agenticoClick,
      });
      return this;
    } as typeof Notification.prototype.show;
  });
}

export async function capturedNotifications(handle: AppHandle): Promise<CapturedNotification[]> {
  return handle.app.evaluate(() => {
    const global = globalThis as typeof globalThis & {
      __agenticoNotifications?: Array<{ title: string; body: string }>;
    };
    return (global.__agenticoNotifications ?? []).map(({ title, body }) => ({ title, body }));
  });
}

/** Runs the notification's real click callback, as the OS would. */
export async function activateNotification(handle: AppHandle, index: number): Promise<void> {
  await handle.app.evaluate((_electron, notificationIndex) => {
    const global = globalThis as typeof globalThis & {
      __agenticoNotifications?: Array<{ click?: () => void }>;
    };
    const notification = global.__agenticoNotifications?.[notificationIndex];
    if (notification?.click === undefined) {
      throw new Error(`notification ${notificationIndex} has no click listener`);
    }
    notification.click();
  }, index);
}

export async function waitForNotificationCount(handle: AppHandle, count: number): Promise<void> {
  await waitFor(
    async () => (await capturedNotifications(handle)).length >= count,
    `${count} captured background notifications`,
    30_000,
  );
}

/** Forgets every delivered alert so the next background read notifies afresh. */
export async function resetNotificationDelivery(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(() => {
    const global = globalThis as typeof globalThis & {
      __agenticoResetAttentionNotificationDelivery?: () => void;
    };
    global.__agenticoResetAttentionNotificationDelivery?.();
  });
}

/** Hides the main window and runs a background read, as a quiet arrival would. */
export async function hideMainWindowAndRefresh(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ BrowserWindow }) => {
    const global = globalThis as typeof globalThis & {
      __agenticoRefreshBackgroundState?: () => void;
      __agenticoSetMainWindowAttentionFocusOverride?: (focused: boolean) => void;
    };
    const window = BrowserWindow.getAllWindows().find(
      (candidate) => !candidate.webContents.getURL().includes('settings'),
    );
    if (window === undefined) throw new Error('main window missing');
    global.__agenticoSetMainWindowAttentionFocusOverride?.(false);
    window.hide();
    global.__agenticoRefreshBackgroundState?.();
  });
}

/** Runs a background read without changing the window. */
export async function refreshBackground(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(() => {
    const global = globalThis as typeof globalThis & {
      __agenticoRefreshBackgroundState?: () => void;
    };
    global.__agenticoRefreshBackgroundState?.();
  });
}

export async function mainWindowVisible(handle: AppHandle): Promise<boolean> {
  return handle.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().some(
      (window) => window.isVisible() && !window.webContents.getURL().includes('settings'),
    ),
  );
}

/** Pins the notification-facing focus signal and focuses the main window. */
export async function ensureMainWindowFocus(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ BrowserWindow, app }) => {
    const global = globalThis as typeof globalThis & {
      __agenticoMainWindowFocusState?: { focused: boolean };
      __agenticoSetMainWindowAttentionFocusOverride?: (focused: boolean) => void;
    };
    global.__agenticoSetMainWindowAttentionFocusOverride?.(true);
    if (global.__agenticoMainWindowFocusState?.focused === true) return;
    const window = BrowserWindow.getAllWindows()[0];
    if (window === undefined) throw new Error('main window missing');
    if (!window.isVisible()) window.show();
    app.focus({ steal: true });
    window.focus();
  });
  await waitFor(
    async () =>
      handle.app.evaluate(() => {
        const global = globalThis as typeof globalThis & {
          __agenticoMainWindowFocusState?: { focused: boolean };
        };
        return global.__agenticoMainWindowFocusState?.focused === true;
      }),
    'main window to report focused',
    5_000,
  );
}
