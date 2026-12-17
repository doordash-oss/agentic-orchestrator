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
 *  - opening is gated on readiness, writes the pane before a cold open so
 *    the new window reads it back, numbers every request so each is applied
 *    once, and only ever opens or focuses the `settings` purpose — the main
 *    window's destination, visibility and history are not involved.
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
  type SettingsWindowRequest,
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
      store.update({ settingsWindow: { ...withoutFocus(store.get().settingsWindow), bounds } });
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

/** Opens or focuses Settings on a pane; also hands cold-open requests over. */
export interface SettingsWindowOpener {
  (pane: SettingsSection | null, focus?: SettingsFocus | null): boolean;
  /**
   * The Settings renderer's one-time take of the newest request it may have
   * missed while loading. Later requests reach it as numbered routes only,
   * so a reload never replays one.
   */
  takeRequest(): SettingsWindowRequest | null;
  /** The Settings window closed: nothing pending carries into the next one. */
  windowClosed(): void;
}

/** The persisted prefs without the legacy one-shot focus intent. */
function withoutFocus(prefs: Settings['settingsWindow']): Settings['settingsWindow'] {
  const { focus: _focus, ...rest } = prefs;
  return rest;
}

/**
 * Raises the one Settings window on `pane`. Before the connection is ready
 * every settings route is a no-op and nothing is remembered for later; a
 * drop after the window is open leaves it open — the panes' own degraded
 * states handle it.
 *
 * Every request is numbered. A cold open persists the pane (a preference)
 * before the window is raised, and keeps the request — with any one-shot
 * focus intent, which is never persisted — for the new renderer to take once.
 * An open window gets the request as a numbered route event and owns the
 * pane preference itself, so main never rewrites it under a decision the
 * window is holding back.
 */
export function createSettingsWindowOpener<W>(deps: SettingsOpenerDeps<W>): SettingsWindowOpener {
  let seq = 0;
  let pending: SettingsWindowRequest | null = null;
  // Whether the current window's renderer already took its request.
  let taken = false;

  const open = (pane: SettingsSection | null, focus: SettingsFocus | null = null): boolean => {
    if (!deps.isReady()) return false;
    const existing = deps.windows.peek('settings');
    const alreadyOpen = existing !== null && !deps.isDestroyed(existing);
    seq += 1;
    const request: SettingsWindowRequest | null =
      pane === null && focus === null ? null : { seq, pane, ...(focus === null ? {} : { focus }) };
    if (!alreadyOpen) {
      taken = false;
      pending = request;
      if (pane !== null) {
        try {
          deps.store.update({
            settingsWindow: { ...withoutFocus(deps.store.get().settingsWindow), pane },
          });
        } catch {
          // A pane preference is never worth failing the open for.
        }
      }
    } else if (request !== null && !taken) {
      pending = request;
    }
    const window = deps.windows.openOrFocus('settings');
    if (alreadyOpen && pane !== null && !deps.isDestroyed(window)) {
      deps.sendRoute(window, {
        target: 'settings',
        settingsSection: pane,
        ...(focus === null ? {} : { settingsFocus: focus }),
        settingsRequest: seq,
      });
    }
    return true;
  };

  return Object.assign(open, {
    takeRequest(): SettingsWindowRequest | null {
      const request = pending;
      pending = null;
      taken = true;
      return request;
    },
    windowClosed(): void {
      pending = null;
      taken = false;
    },
  });
}
