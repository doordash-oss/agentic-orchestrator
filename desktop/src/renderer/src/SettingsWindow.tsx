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
 * The Settings window's root: a System Settings-style source list on the
 * sidebar material beside exactly one pane of content at a time.
 *
 * The container is all that is new here — every pane's controls, headings,
 * aria-labels, confirmation dialogs, data fetching, and event subscriptions
 * are the ones the settings surface already had. The list mirrors the main
 * window's sidebar: one single-select listbox with a roving tabindex where
 * arrow keys move focus and selection together.
 *
 * The selected pane is the window's title and is written back to settings on
 * every switch, so reopening the window — or relaunching the app — lands
 * where it was left. The first-ever open lands on Workspace roots.
 *
 * Pane links (Updates, Diagnostics, Servers and Servers › Add) arrive as
 * numbered requests from main — a cold open takes the newest one once, an
 * open window receives routes — and each number is applied once, so a
 * repeated Add Server focuses the paste field once per request and a plain
 * reopen never does. A link that arrives while a confirmation is open never
 * navigates: the decision keeps its pane and focus, and once it is dismissed
 * the newest held-back request is offered once as a manual "Go to" action.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SettingsFocus, SettingsPaneId } from '../../shared/ipc';
import { DEFAULT_RUNTIME_ID, defaultSettingsWindowPrefs } from '../../shared/ipc';
import {
  settingsConfirmationOpen,
  useSettingsConfirmationOpen,
} from './features/SettingsConfirmationDialog';
import { SettingsCloseGuard } from './features/config/SettingsCloseGuard';
import { SettingsPaneHost } from './features/settings/SettingsPaneHost';
import { useSettingsDrafts } from './features/settings/settingsDrafts';
import {
  SETTINGS_PANE_CATALOGUE,
  settingsPaneLabel,
  type PaneFocusIntent,
} from './features/settingsPanes';
import {
  SupervisorStatusProvider,
  createSupervisorStatusStore,
  type SupervisorStatusStore,
} from './features/supervisor/supervisorStatus';
import { useConnectionState, useSystemAccentMirror, useTheme } from './hooks';

/** A pane request from a link: where to go and what to focus there. */
interface PaneRequest {
  pane: SettingsPaneId;
  focus?: SettingsFocus;
}

export default function SettingsWindow() {
  // Mirrors the resolved theme onto <html data-theme> in this window too, and
  // follows the main process's cross-window theme broadcast — the pane's own
  // Appearance radiogroup owns a second instance of the same hook.
  const theme = useTheme();
  useSystemAccentMirror(theme.resolved);
  // The update panes word their copy from the supervisor lifecycle, so this
  // window keeps its own status store fed for the ready server.
  const connection = useConnectionState();
  const unsavedDefaults = useSettingsDrafts().some(
    (entry) => entry.key.editor === 'workspace-defaults',
  );
  const supervisorStatusStore = useRef<SupervisorStatusStore | null>(null);
  if (supervisorStatusStore.current === null) {
    supervisorStatusStore.current = createSupervisorStatusStore();
  }

  // null until the persisted pane is restored, so the window never paints one
  // pane and then jumps to another.
  const [pane, setPane] = useState<SettingsPaneId | null>(null);
  const paneRef = useRef<SettingsPaneId | null>(null);
  paneRef.current = pane;
  const [focusIntent, setFocusIntent] = useState<PaneFocusIntent | null>(null);
  const focusSeq = useRef(0);
  /** Bumped by every navigation; a read started before one is stale. */
  const navigation = useRef(0);
  /** The highest main request number already applied. */
  const appliedRequest = useRef(0);
  /** The newest request held back by an open confirmation. */
  const heldBack = useRef<PaneRequest | null>(null);
  const [offer, setOffer] = useState<PaneRequest | null>(null);
  const persistence = useRef<Promise<void>>(Promise.resolve());

  /**
   * Writes are chained and each reads the latest preferences first, so a
   * slow write can neither land after a newer one nor revert the bounds main
   * saved. Failures never block the switch — the pane is presentation only.
   */
  const persistPane = useCallback((next: SettingsPaneId) => {
    const write = () =>
      window.agentico
        .getSettings()
        .then((settings) => {
          const { focus: _legacyFocus, ...prefs } = settings.settingsWindow;
          return window.agentico.updateSettings({ settingsWindow: { ...prefs, pane: next } });
        })
        .then(() => undefined)
        .catch(() => undefined);
    persistence.current = persistence.current.then(write, write);
  }, []);

  const navigate = useCallback(
    (next: SettingsPaneId, focus: SettingsFocus | null) => {
      navigation.current += 1;
      heldBack.current = null;
      setOffer(null);
      setPane(next);
      // A focus intent belongs to this one request; any other navigation
      // clears it so returning to the pane never repeats it.
      if (focus === null) {
        setFocusIntent(null);
      } else {
        focusSeq.current += 1;
        setFocusIntent({ intent: focus, seq: focusSeq.current });
      }
      persistPane(next);
    },
    [persistPane],
  );

  /** Applies a link's request once, or holds it back behind a decision. */
  const receive = useCallback(
    (request: PaneRequest, seq: number | undefined) => {
      if (seq !== undefined) {
        if (seq <= appliedRequest.current) return;
        appliedRequest.current = seq;
      }
      if (settingsConfirmationOpen()) {
        heldBack.current = request;
        return;
      }
      navigate(request.pane, request.focus ?? null);
    },
    [navigate],
  );

  useEffect(() => {
    let alive = true;
    const startedAt = navigation.current;
    const restore = window.agentico
      .getSettings()
      .then((settings) => settings.settingsWindow.pane)
      .catch(() => defaultSettingsWindowPrefs().pane);
    const take = window.agentico
      .takeSettingsWindowRequest()
      .then((result) => result.request)
      .catch(() => null);
    void Promise.all([restore, take]).then(([restored, request]) => {
      if (!alive) return;
      // A link or a click since this read began is newer than what it read.
      if (navigation.current === startedAt) {
        navigation.current += 1;
        setPane(restored);
      }
      if (request !== null && request.pane !== null) {
        receive(
          { pane: request.pane, ...(request.focus === undefined ? {} : { focus: request.focus }) },
          request.seq,
        );
      }
    });
    return () => {
      alive = false;
    };
  }, [receive]);

  // A link arriving while the window is open switches the pane (and fires its
  // focus intent) unless a confirmation is open.
  useEffect(
    () =>
      window.agentico.onRouteRequest((event) => {
        if (event.target !== 'settings' || event.settingsSection === undefined) return;
        receive(
          {
            pane: event.settingsSection,
            ...(event.settingsFocus === undefined ? {} : { focus: event.settingsFocus }),
          },
          event.settingsRequest,
        );
      }),
    [receive],
  );

  // Once the last confirmation closes, the newest held-back request is
  // offered — never followed — and only if it would change something.
  const confirming = useSettingsConfirmationOpen();
  useEffect(() => {
    if (confirming) return;
    const request = heldBack.current;
    heldBack.current = null;
    if (request === null) return;
    if (request.pane === paneRef.current && request.focus === undefined) return;
    setOffer(request);
  }, [confirming]);

  const selectPane = useCallback((next: SettingsPaneId) => navigate(next, null), [navigate]);

  // The window title tracks the pane, so the Window menu and ⌘-Tab name the
  // pane too. A layout effect writes it before the browser paints, so the
  // selected row, the pane heading and the native title change in one frame.
  // The visible title is the pane's own heading — the inset title bar shows
  // no text.
  useLayoutEffect(() => {
    document.title = pane === null ? 'Settings' : settingsPaneLabel(pane);
  }, [pane]);

  /**
   * Roving tabindex with selection following focus, the same behaviour (and
   * the same key set) the main window's feature sidebar implements.
   */
  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
    if (rows.length === 0) return;
    const current = rows.findIndex((row) => row === document.activeElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % rows.length
            : (Math.max(current, 0) - 1 + rows.length) % rows.length;
    const target = rows[next];
    if (target === undefined) return;
    event.preventDefault();
    target.focus();
    // The rows are rendered straight from the catalogue and no row is ever
    // hidden, so DOM position and catalogue position are the same index.
    const id = SETTINGS_PANE_CATALOGUE[next]?.id;
    if (id !== undefined) selectPane(id);
  };

  if (pane === null) {
    return (
      <div className="settings-window" data-state="restoring">
        <SettingsCloseGuard />
        {/* The empty source-list column keeps the window's two-column
            silhouette, so restoring never paints a different layout. */}
        <div className="settings-window__nav" aria-hidden="true" />
        <p role="status" aria-live="polite" className="settings-window__restoring">
          Restoring settings…
        </p>
      </div>
    );
  }

  return (
    <div className="settings-window" data-state="ready" data-pane={pane}>
      <nav className="settings-window__nav" aria-label="Settings panes">
        <div className="settings-window__nav-header" aria-hidden="true">
          Settings
        </div>
        <div
          className="settings-window__nav-list"
          role="listbox"
          aria-label="Settings panes"
          onKeyDown={onListKeyDown}
        >
          {SETTINGS_PANE_CATALOGUE.map(({ id, label, Icon }) => {
            const selected = id === pane;
            // The mark describes the row; its accessible name stays the label.
            const unsaved = id === 'workspace-defaults' && unsavedDefaults;
            return (
              <div
                key={id}
                id={`settings-pane-${id}`}
                role="option"
                aria-selected={selected}
                {...(unsaved ? { 'aria-describedby': `settings-pane-${id}-unsaved` } : {})}
                tabIndex={selected ? 0 : -1}
                className="settings-window__pane-row"
                data-selected={selected}
                onClick={() => selectPane(id)}
              >
                <Icon className="settings-window__pane-glyph" />
                <span className="settings-window__pane-label">{label}</span>
                {unsaved ? (
                  <span className="settings-window__pane-unsaved" aria-hidden="true" />
                ) : null}
                {unsaved ? (
                  <span id={`settings-pane-${id}-unsaved`} hidden>
                    Unsaved changes
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      </nav>
      <div className="settings-window__pane">
        <div className="settings-window__pane-drag" aria-hidden="true" />
        <div className="settings-window__announcer" role="status" aria-live="polite">
          {offer === null ? null : (
            <div className="settings-window__link-offer">
              <span>A link asked for {settingsPaneLabel(offer.pane)} while you were deciding.</span>
              <button
                type="button"
                className="settings-panel__root-btn"
                onClick={() => navigate(offer.pane, offer.focus ?? null)}
              >
                Go to {settingsPaneLabel(offer.pane)}
              </button>
              <button
                type="button"
                className="settings-panel__root-btn"
                onClick={() => setOffer(null)}
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
        <SupervisorStatusProvider
          store={supervisorStatusStore.current}
          serverKey={
            connection.status === 'ready' ? (connection.serverKey ?? DEFAULT_RUNTIME_ID) : null
          }
        >
          <SettingsPaneHost pane={pane} focusIntent={focusIntent} />
        </SupervisorStatusProvider>
        <SettingsCloseGuard />
      </div>
    </div>
  );
}
