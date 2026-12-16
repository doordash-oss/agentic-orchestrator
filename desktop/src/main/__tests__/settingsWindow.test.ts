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

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { defaultSettings, type Settings, type SettingsPatch } from '../../shared/ipc';
import { shouldRequestQuitOnMainWindowClose } from '../quitCoordinator';
import {
  createSettingsWindowOpener,
  settingsWindowChrome,
  settingsWindowCloseHandler,
} from '../settingsWindow';
import { WindowRegistry } from '../windowRegistry';

function memoryStore(initial: Settings = defaultSettings()) {
  let current = initial;
  return {
    get: vi.fn(() => current),
    update: vi.fn((patch: SettingsPatch) => {
      current = { ...current, ...(patch as Partial<Settings>) };
      return current;
    }),
    current: () => current,
  };
}

describe('settingsWindowChrome', () => {
  it('opens at 900 × 640 with a 680 × 460 floor and System Settings restrictions', () => {
    const chrome = settingsWindowChrome('linux', undefined);
    expect(chrome).toMatchObject({
      title: 'Settings',
      width: 900,
      height: 640,
      minWidth: 680,
      minHeight: 460,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
    });
    expect(chrome).not.toHaveProperty('x');
  });

  it('restores saved bounds, never below the minimum', () => {
    expect(settingsWindowChrome('linux', { x: 10, y: 20, width: 1000, height: 700 })).toMatchObject(
      { x: 10, y: 20, width: 1000, height: 700 },
    );
    expect(settingsWindowChrome('linux', { x: 0, y: 0, width: 300, height: 200 })).toMatchObject({
      width: 680,
      height: 460,
    });
  });

  it('uses the inset title bar and drag-strip traffic lights on macOS only', () => {
    expect(settingsWindowChrome('darwin', undefined)).toMatchObject({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 16 },
      vibrancy: 'sidebar',
      visualEffectState: 'active',
    });
    for (const platform of ['linux', 'win32'] as const) {
      const chrome = settingsWindowChrome(platform, undefined);
      // The native frame stays untouched off macOS.
      expect(chrome).not.toHaveProperty('titleBarStyle');
      expect(chrome).not.toHaveProperty('trafficLightPosition');
      expect(chrome).not.toHaveProperty('vibrancy');
    }
  });
});

describe('settingsWindowCloseHandler', () => {
  it('saves geometry beside the last pane and never prevents the close', () => {
    const store = memoryStore({
      ...defaultSettings(),
      settingsWindow: { pane: 'diagnostics' },
    });
    const window = new EventEmitter();
    window.on(
      'close',
      settingsWindowCloseHandler(store, () => ({ x: 1, y: 2, width: 900, height: 640 })),
    );
    const event = { preventDefault: vi.fn() };
    window.emit('close', event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(store.current().settingsWindow).toEqual({
      pane: 'diagnostics',
      bounds: { x: 1, y: 2, width: 900, height: 640 },
    });
    // Only the Settings preferences are written.
    expect(Object.keys(store.update.mock.calls[0]![0])).toEqual(['settingsWindow']);
  });

  it('closes even when the geometry cannot be saved', () => {
    const store = memoryStore();
    store.update.mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() =>
      settingsWindowCloseHandler(store, () => ({ x: 0, y: 0, width: 900, height: 640 }))(),
    ).not.toThrow();
  });

  it('leaves quitting to the main window: only its close asks to quit, and only off macOS', () => {
    expect(shouldRequestQuitOnMainWindowClose('linux')).toBe(true);
    expect(shouldRequestQuitOnMainWindowClose('darwin')).toBe(false);
  });
});

interface FakeWindow {
  id: number;
  destroyed: boolean;
  focused: number;
}

function harness(options: { ready?: boolean } = {}) {
  let ready = options.ready ?? true;
  let nextId = 1;
  const created: { purpose: string; window: FakeWindow }[] = [];
  const registry = new WindowRegistry<FakeWindow>({
    create: (purpose) => {
      const window = { id: nextId++, destroyed: false, focused: 0 };
      created.push({ purpose, window });
      return window;
    },
    focus: (window) => {
      window.focused += 1;
    },
    isDestroyed: (window) => window.destroyed,
    isCrashed: () => false,
    reload: () => undefined,
    webContentsId: (window) => window.id,
  });
  const store = memoryStore();
  const routes: { window: FakeWindow; event: unknown }[] = [];
  const open = createSettingsWindowOpener<FakeWindow>({
    isReady: () => ready,
    store,
    windows: registry,
    isDestroyed: (window) => window.destroyed,
    sendRoute: (window, event) => routes.push({ window, event }),
  });
  return {
    open,
    registry,
    store,
    routes,
    created,
    setReady: (value: boolean) => {
      ready = value;
    },
  };
}

describe('createSettingsWindowOpener', () => {
  it('opens nothing and writes nothing before the connection is ready', () => {
    const h = harness({ ready: false });
    expect(h.open('diagnostics')).toBe(false);
    expect(h.created).toEqual([]);
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it('cold-opens one Settings window on the requested pane without a route event', () => {
    const h = harness();
    expect(h.open('servers', 'add-server')).toBe(true);
    expect(h.store.current().settingsWindow).toEqual({ pane: 'servers', focus: 'add-server' });
    expect(h.created.map((entry) => entry.purpose)).toEqual(['settings']);
    expect(h.routes).toEqual([]);
  });

  it('focuses the existing window and routes it, never creating a second', () => {
    const h = harness();
    h.open(null);
    h.open('updates');
    h.open(null);
    expect(h.created).toHaveLength(1);
    const window = h.created[0]!.window;
    expect(window.focused).toBe(2);
    expect(h.routes).toEqual([
      { window, event: { target: 'settings', settingsSection: 'updates' } },
    ]);
  });

  it('keeps the last pane when opened without one', () => {
    const h = harness();
    h.open('diagnostics');
    h.store.update.mockClear();
    h.open(null);
    expect(h.store.update).not.toHaveBeenCalled();
    expect(h.store.current().settingsWindow.pane).toBe('diagnostics');
  });

  it('never opens, focuses or routes the main window', () => {
    const h = harness();
    const main = h.registry.openOrFocus('main');
    h.open('updates');
    h.open('diagnostics');
    expect(main.focused).toBe(0);
    expect(h.created.filter((entry) => entry.purpose === 'main')).toHaveLength(1);
    expect(h.routes.every((route) => route.window !== main)).toBe(true);
  });

  it('still opens when the pane preference cannot be written', () => {
    const h = harness();
    h.store.update.mockImplementation(() => {
      throw new Error('read-only');
    });
    expect(h.open('updates')).toBe(true);
    expect(h.created).toHaveLength(1);
  });
});
