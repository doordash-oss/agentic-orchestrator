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
 * The Settings window's chrome, geometry persistence and open policy, kept
 * free of Electron so the invariants carry unit coverage:
 *
 *  - 900 × 640 by default, never smaller than 680 × 460, restored bounds win;
 *  - not minimizable, maximizable or full-screenable (System Settings);
 *  - macOS: inset hidden title bar with the traffic lights centred in the
 *    source list's 44 px drag strip, sidebar vibrancy; elsewhere the native
 *    frame is untouched;
 *  - closing saves geometry only — it never prevents the close, never enters
 *    the quit-decision flow and never touches the main window;
 *  - opening is gated on readiness, writes the pane before raising so a cold
 *    open reads it back, and only ever opens or focuses the `settings`
 *    purpose — the main window's destination, visibility and history are not
 *    involved.
 */
import {
  SETTINGS_WINDOW_DEFAULT_HEIGHT,
  SETTINGS_WINDOW_DEFAULT_WIDTH,
  SETTINGS_WINDOW_MIN_HEIGHT,
  SETTINGS_WINDOW_MIN_WIDTH,
  type AppRouteEvent,
  type Settings,
  type SettingsFocus,
  type SettingsPatch,
  type SettingsSection,
  type WindowPurpose,
} from '../shared/ipc';

type Bounds = NonNullable<Settings['settingsWindow']['bounds']>;

/** The Settings window's constructor options apart from web preferences. */
export interface SettingsWindowChrome {
  title: string;
  width: number;
  height: number;
  x?: number;
  y?: number;
  minWidth: number;
  minHeight: number;
  minimizable: false;
  maximizable: false;
  fullscreenable: false;
  show: false;
  titleBarStyle?: 'hiddenInset';
  trafficLightPosition?: { x: number; y: number };
  vibrancy?: 'sidebar';
  visualEffectState?: 'active';
}

export function settingsWindowChrome(
  platform: NodeJS.Platform,
  bounds: Bounds | undefined,
): SettingsWindowChrome {
  return {
    title: 'Settings',
    width: Math.max(bounds?.width ?? SETTINGS_WINDOW_DEFAULT_WIDTH, SETTINGS_WINDOW_MIN_WIDTH),
    height: Math.max(bounds?.height ?? SETTINGS_WINDOW_DEFAULT_HEIGHT, SETTINGS_WINDOW_MIN_HEIGHT),
    ...(bounds === undefined ? {} : { x: bounds.x, y: bounds.y }),
    minWidth: SETTINGS_WINDOW_MIN_WIDTH,
    minHeight: SETTINGS_WINDOW_MIN_HEIGHT,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    ...(platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          // Centred in the pane list's 44px drag strip (a 12px cluster).
          trafficLightPosition: { x: 18, y: 16 },
          vibrancy: 'sidebar',
          visualEffectState: 'active',
        }
      : {}),
  };
}

interface SettingsPrefsStore {
  get(): Settings;
  update(patch: SettingsPatch): Settings;
}

/**
 * The Settings window's `close` listener: persists geometry beside the last
 * pane and nothing else. It deliberately ignores the event, so the close is
 * never prevented and no quit decision starts.
 */
export function settingsWindowCloseHandler(
  store: SettingsPrefsStore,
  getBounds: () => Bounds,
): () => void {
  return () => {
    try {
      const bounds = getBounds();
      store.update({ settingsWindow: { ...store.get().settingsWindow, bounds } });
    } catch {
      // Geometry is a preference; never block closing on persisting it.
    }
  };
}

interface SettingsOpenerDeps<W> {
  /** True when the connection is ready; Settings never opens before that. */
  isReady(): boolean;
  store: SettingsPrefsStore;
  windows: { peek(purpose: WindowPurpose): W | null; openOrFocus(purpose: WindowPurpose): W };
  isDestroyed(window: W): boolean;
  sendRoute(window: W, event: AppRouteEvent): void;
}

/**
 * Raises the one Settings window on `pane`. Before the connection is ready
 * every settings route is a no-op; a drop after the window is open leaves it
 * open — the panes' own degraded states handle it.
 *
 * The pane (and any within-pane focus intent) is persisted before the window
 * is raised so a cold open reads them back, and pushed as a route event so an
 * already open window switches; both paths land on the same pane and intent.
 */
export function createSettingsWindowOpener<W>(
  deps: SettingsOpenerDeps<W>,
): (pane: SettingsSection | null, focus?: SettingsFocus | null) => boolean {
  return (pane, focus = null) => {
    if (!deps.isReady()) return false;
    if (pane !== null) {
      try {
        deps.store.update({
          settingsWindow: {
            ...deps.store.get().settingsWindow,
            pane,
            ...(focus === null ? {} : { focus }),
          },
        });
      } catch {
        // A pane preference is never worth failing the open for.
      }
    }
    const alreadyOpen = deps.windows.peek('settings') !== null;
    const window = deps.windows.openOrFocus('settings');
    if (alreadyOpen && pane !== null && !deps.isDestroyed(window)) {
      deps.sendRoute(window, {
        target: 'settings',
        settingsSection: pane,
        ...(focus === null ? {} : { settingsFocus: focus }),
      });
    }
    return true;
  };
}
