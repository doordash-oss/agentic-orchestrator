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
 * The tray's silhouette and attention dot, its quiet updates and its
 * failure path, plus the Dock and window artwork fallbacks.
 */
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const trays: FakeTray[] = [];
const applicationMenus: unknown[] = [];

class FakeTray {
  images: unknown[] = [];
  tips: string[] = [];
  destroyed = false;
  handlers = new Map<string, () => void>();
  constructor(image: unknown) {
    this.images.push(image);
    trays.push(this);
  }
  setImage(image: unknown) {
    this.images.push(image);
  }
  setToolTip(tip: string) {
    this.tips.push(tip);
  }
  setContextMenu() {}
  on(event: string, handler: () => void) {
    this.handlers.set(event, handler);
  }
  destroy() {
    this.destroyed = true;
  }
}

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  Menu: {
    buildFromTemplate: (template: unknown) => template,
    setApplicationMenu: (menu: unknown) => applicationMenus.push(menu),
  },
  Tray: FakeTray,
  nativeImage: {},
}));

const { NativeCommandController } = await import('../nativeCommands');
const { trayDot, trayIconDescriptor } = await import('../trayIcon');
const { appIconPath, dockIconPath, followAppearanceInDock } = await import('../appIcon');

function controller(trayImage: (descriptor: { files: { file: string }[] }) => unknown) {
  const deps = {
    app: { name: 'Agentico', isPackaged: false } as never,
    showWindow: vi.fn(),
    route: vi.fn(),
    quit: vi.fn(),
    startLocalRuntime: vi.fn(),
    trayImage: vi.fn(trayImage) as never,
    platform: 'darwin' as const,
  };
  return { deps, commands: new NativeCommandController(deps) };
}

beforeEach(() => {
  trays.length = 0;
  applicationMenus.length = 0;
});

describe('tray dot', () => {
  it('a confirmed zero has no dot, a current count a solid dot, stale or unknown a ring', () => {
    expect(trayDot({ attentionCount: 0, attentionState: 'current' })).toBe('none');
    expect(trayDot({ attentionCount: 4, attentionState: 'current' })).toBe('solid');
    expect(trayDot({ attentionCount: 0, attentionState: 'stale' })).toBe('ring');
    expect(trayDot({ attentionCount: 4, attentionState: 'stale' })).toBe('ring');
    expect(trayDot({ attentionCount: 0, attentionState: 'unknown' })).toBe('ring');
  });

  it('uses template art on macOS and the haloed silhouette elsewhere, at 1x and 2x', () => {
    const mac = trayIconDescriptor({ attentionCount: 1, attentionState: 'current' }, 'darwin');
    expect(mac).toMatchObject({ style: 'template', template: true, dot: 'solid' });
    expect(mac.files.map((file) => file.file)).toEqual([
      'tray-template-solid.png',
      'tray-template-solid@2x.png',
    ]);
    const linux = trayIconDescriptor({ attentionCount: 0, attentionState: 'unknown' }, 'linux');
    expect(linux).toMatchObject({ style: 'neutral', template: false, dot: 'ring' });
  });
});

describe('NativeCommandController tray', () => {
  it('changes the artwork quietly only when the dot changes', () => {
    const { deps, commands } = controller((descriptor) => descriptor.files[0]!.file);
    commands.install();
    expect(trays).toHaveLength(1);
    expect(trays[0]!.images).toEqual(['tray-template-ring.png']);
    expect(commands.snapshot().trayDot).toBe('ring');

    commands.update({ attentionCount: 2, attentionState: 'current', supervisorGrade: 'idle' });
    commands.update({ attentionCount: 3, attentionState: 'current', supervisorGrade: 'working' });
    expect(trays[0]!.images).toEqual(['tray-template-ring.png', 'tray-template-solid.png']);
    expect(trays[0]!.tips.at(-1)).toBe('Agentico - 3 attention - Supervisor working');
    // Arrivals never raise a window.
    expect(deps.showWindow).not.toHaveBeenCalled();

    commands.update({ attentionCount: 3, attentionState: 'stale', supervisorGrade: 'idle' });
    expect(trays[0]!.images.at(-1)).toBe('tray-template-ring.png');
    expect(trays[0]!.tips.at(-1)).toBe('Agentico - 3 attention (out of date) - Supervisor idle');
  });

  it('a click raises the main window', () => {
    const { deps, commands } = controller(() => 'art');
    commands.install();
    trays[0]!.handlers.get('click')!();
    expect(deps.showWindow).toHaveBeenCalledOnce();
  });

  it('missing artwork leaves the application menu and its keyboard routes in place', () => {
    const { commands } = controller(() => {
      throw new Error('tray art missing');
    });
    commands.install();
    expect(trays).toHaveLength(0);
    expect(applicationMenus).toHaveLength(1);
    expect(commands.snapshot()).toMatchObject({
      trayInstalled: false,
      trayFallbackActive: true,
      trayDot: 'none',
    });
  });

  it('artwork that later fails to load keeps the previous image and still updates the tooltip', () => {
    let fail = false;
    const { commands } = controller((descriptor) => {
      if (fail) throw new Error('gone');
      return descriptor.files[0]!.file;
    });
    commands.install();
    fail = true;
    commands.update({ attentionCount: 1, attentionState: 'current', supervisorGrade: 'idle' });
    expect(trays[0]!.images).toEqual(['tray-template-ring.png']);
    expect(trays[0]!.tips.at(-1)).toBe('Agentico - 1 attention - Supervisor idle');
  });
});

describe('app artwork', () => {
  const location = { isPackaged: true, resourcesPath: '/res', mainDir: '/app/out/main' };
  const icons = (file: string) => path.join('/res/icons', file);

  it('the Dock follows the resolved appearance and falls back to the default artwork', () => {
    const all = (file: string) => file.startsWith('/res/icons/');
    expect(dockIconPath(true, true, all, location)).toBe(icons('icon-dark.png'));
    expect(dockIconPath(false, true, all, location)).toBe(icons('icon-light.png'));
    const noLight = (file: string) => file !== icons('icon-light.png');
    expect(dockIconPath(false, true, noLight, location)).toBe(icons('icon.png'));
    expect(appIconPath(true, () => false, location)).toBeUndefined();
  });

  it('swaps on live appearance changes, ignores repeats, and keeps a usable icon when a variant fails', () => {
    let dark = true;
    let listener: () => void = () => {};
    const installed: string[] = [];
    followAppearanceInDock({
      isPackaged: true,
      location,
      exists: () => true,
      shouldUseDarkColors: () => dark,
      onAppearanceChange: (next) => {
        listener = next;
      },
      // The light variant does not decode.
      setIcon: (file) => {
        if (file === icons('icon-light.png')) return false;
        installed.push(file);
        return true;
      },
    });
    expect(installed).toEqual([icons('icon-dark.png')]);
    listener(); // an accent change: same artwork, Dock untouched
    expect(installed).toEqual([icons('icon-dark.png')]);
    dark = false;
    listener();
    expect(installed).toEqual([icons('icon-dark.png'), icons('icon.png')]);
  });
});
