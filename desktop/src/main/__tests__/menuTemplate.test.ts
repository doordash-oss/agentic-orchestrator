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
 * The menu bar's structure and enablement matrix, straight off the pure
 * builder — no Electron runtime involved, the same posture the window registry
 * established.
 */
import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import {
  buildApplicationMenuTemplate,
  inspectorToggleLabel,
  sidebarToggleLabel,
  type MenuTemplateDeps,
} from '../menuTemplate';
import {
  COMMAND_CATALOGUE,
  FEATURE_COMMAND_IDS,
  commandAccelerator,
  commandById,
  featureCommandEnablement,
  type FeatureCommandId,
} from '../../shared/commands';
import {
  disabledMainWindowUiState,
  sameMainWindowUiState,
  type AppRouteEvent,
  type MainWindowUiState,
} from '../../shared/ipc';

const FEATURE_ID = 'abcd1234ef567890';

function deps(
  uiState: MainWindowUiState,
  overrides: Partial<MenuTemplateDeps> = {},
): MenuTemplateDeps {
  return {
    appName: 'Agentico',
    uiState,
    showWindow: () => {},
    quit: () => {},
    route: () => {},
    startLocalRuntime: () => {},
    adjustZoom: () => {},
    setZoom: () => {},
    ...overrides,
  };
}

/** The Feature menu's verbs, without its group separators. */
function featureVerbs(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return submenuOf(template, 'Feature').filter((item) => item.type !== 'separator');
}

function submenuOf(
  template: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions[] {
  const menu = template.find((item) => item.label === label);
  if (menu === undefined) throw new Error(`no ${label} menu`);
  return Array.isArray(menu.submenu) ? menu.submenu : [];
}

function itemById(
  template: MenuItemConstructorOptions[],
  id: string,
): MenuItemConstructorOptions | undefined {
  for (const item of template) {
    if (item.id === id) return item;
    const found = (Array.isArray(item.submenu) ? item.submenu : []).find(
      (child) => child.id === id,
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A summary with a feature selected and an explicit enabled set. */
function selected(
  enabled: readonly string[],
  overrides: Partial<MainWindowUiState> = {},
): MainWindowUiState {
  return {
    ...disabledMainWindowUiState(),
    activeFeatureId: FEATURE_ID,
    runtimeReady: true,
    inspectorAvailable: true,
    featureCommands: featureCommandEnablement(
      enabled.map((id) => ({ id, enabled: true, disabledReasons: [] })),
      { hasSelection: true },
    ),
    ...overrides,
  };
}

describe('application menu structure', () => {
  it('orders the top-level menus with Feature between View and Window', () => {
    const template = buildApplicationMenuTemplate(deps(disabledMainWindowUiState()));
    expect(template.map((item) => item.label ?? item.role)).toEqual([
      'Agentico',
      'File',
      'Navigate',
      'editMenu',
      'View',
      'Feature',
      'windowMenu',
    ]);
  });

  it.each([true, false])('binds every catalogue accelerator (isMac=%s)', (isMac) => {
    const template = buildApplicationMenuTemplate(deps(disabledMainWindowUiState(), { isMac }));
    for (const command of COMMAND_CATALOGUE) {
      const item = itemById(template, command.id);
      expect(item, `${command.id} is missing from the menu bar`).not.toBe(undefined);
      // A platform role (Close Window) brings its own native binding.
      if (item?.role === undefined) {
        expect(item?.accelerator, command.id).toBe(commandAccelerator(command, isMac));
      }
    }
  });

  it('shows Back and Forward with platform bindings, enabled only with a stop in that direction', () => {
    const ready = { ...disabledMainWindowUiState(), runtimeReady: true };
    const mac = buildApplicationMenuTemplate(deps({ ...ready, canGoBack: true }, { isMac: true }));
    expect(itemById(mac, 'global.back')).toMatchObject({
      label: 'Back',
      accelerator: 'Command+[',
      registerAccelerator: false,
      enabled: true,
    });
    expect(itemById(mac, 'global.forward')).toMatchObject({
      accelerator: 'Command+]',
      enabled: false,
    });
    const linux = buildApplicationMenuTemplate(
      deps({ ...ready, canGoForward: true }, { isMac: false }),
    );
    expect(itemById(linux, 'global.back')).toMatchObject({
      accelerator: 'Alt+Left',
      enabled: false,
    });
    expect(itemById(linux, 'global.forward')).toMatchObject({
      accelerator: 'Alt+Right',
      enabled: true,
    });
    // Not ready: both stay dark whatever the history says.
    const down = buildApplicationMenuTemplate(
      deps({ ...disabledMainWindowUiState(), canGoBack: true, canGoForward: true }),
    );
    expect(itemById(down, 'global.back')?.enabled).toBe(false);
    expect(itemById(down, 'global.forward')?.enabled).toBe(false);
  });

  it('routes Back and Forward clicks as their own targets', () => {
    const route = vi.fn();
    const template = buildApplicationMenuTemplate(
      deps({ ...disabledMainWindowUiState(), runtimeReady: true, canGoBack: true }, { route }),
    );
    const click = itemById(template, 'global.back')?.click as (() => void) | undefined;
    click?.();
    expect(route).toHaveBeenCalledWith({ target: 'back' });
  });

  it('carries New Feature above the standard Close Window role in File', () => {
    const file = submenuOf(buildApplicationMenuTemplate(deps(disabledMainWindowUiState())), 'File');
    expect(file.map((item) => [item.id, item.role])).toEqual([
      ['global.new-feature', undefined],
      ['global.close-window', 'close'],
    ]);
  });

  it('carries the two toggles above the zoom trio and full screen in View', () => {
    const view = submenuOf(buildApplicationMenuTemplate(deps(disabledMainWindowUiState())), 'View');
    expect(view.map((item) => item.id ?? item.role ?? item.type)).toEqual([
      'global.toggle-sidebar',
      'global.toggle-inspector',
      'separator',
      'view.reload',
      'view.force-reload',
      'separator',
      'view.zoom-in',
      'view.zoom-out',
      'view.actual-size',
      'separator',
      'togglefullscreen',
    ]);
  });

  it('offers Reload and Force Reload as platform roles, the crashed-renderer escape hatch', () => {
    const template = buildApplicationMenuTemplate(deps(disabledMainWindowUiState()));
    const reload = itemById(template, 'view.reload');
    expect(reload?.role).toBe('reload');
    expect(reload?.accelerator).toBe('CommandOrControl+R');
    const forceReload = itemById(template, 'view.force-reload');
    expect(forceReload?.role).toBe('forceReload');
    expect(forceReload?.accelerator).toBe('CommandOrControl+Shift+R');
  });

  it('leaves the sidebar binding displayed but unregistered, so the renderer toggles exactly once', () => {
    for (const [isMac, accelerator] of [
      [true, 'Command+Control+S'],
      [false, 'CommandOrControl+Shift+S'],
    ] as const) {
      const item = itemById(
        buildApplicationMenuTemplate(deps(disabledMainWindowUiState(), { isMac })),
        'global.toggle-sidebar',
      );
      expect(item?.accelerator).toBe(accelerator);
      expect(item?.registerAccelerator).toBe(false);
    }
  });

  it('lists Recovery in Navigate beside Bulk Resume / Retry', () => {
    const navigate = submenuOf(
      buildApplicationMenuTemplate(deps(disabledMainWindowUiState())),
      'Navigate',
    );
    const ids = navigate.map((item) => item.id);
    expect(ids.indexOf('global.recovery')).toBe(ids.indexOf('global.bulk') - 1);
  });

  it('lists New conversation in Navigate after Message the supervisor, gated on readiness', () => {
    const navigate = submenuOf(
      buildApplicationMenuTemplate(deps(disabledMainWindowUiState())),
      'Navigate',
    );
    const ids = navigate.map((item) => item.id);
    expect(ids.indexOf('global.new-conversation')).toBe(
      ids.indexOf('global.message-supervisor') + 1,
    );
    const item = navigate.find((entry) => entry.id === 'global.new-conversation');
    expect(item?.enabled).toBe(false);
    const ready = submenuOf(buildApplicationMenuTemplate(deps(selected([]))), 'Navigate');
    expect(ready.find((entry) => entry.id === 'global.new-conversation')?.enabled).toBe(true);
  });

  it('lists Setup… in Navigate after Updates, enabled only while setup is incomplete', () => {
    const navigate = submenuOf(
      buildApplicationMenuTemplate(deps(disabledMainWindowUiState())),
      'Navigate',
    );
    const ids = navigate.map((item) => item.id);
    expect(ids.indexOf('global.setup')).toBe(ids.indexOf('global.updates') + 1);
    const item = navigate.find((entry) => entry.id === 'global.setup');
    expect(item?.enabled).toBe(false);

    // A complete runtime has nothing left to set up.
    const complete = submenuOf(buildApplicationMenuTemplate(deps(selected([]))), 'Navigate');
    expect(complete.find((entry) => entry.id === 'global.setup')?.enabled).toBe(false);

    const partial = submenuOf(
      buildApplicationMenuTemplate(deps(selected([], { setupIncomplete: true }))),
      'Navigate',
    );
    expect(partial.find((entry) => entry.id === 'global.setup')?.enabled).toBe(true);

    // The flag alone never lights the item while the runtime itself is down.
    const down = submenuOf(
      buildApplicationMenuTemplate(deps({ ...disabledMainWindowUiState(), setupIncomplete: true })),
      'Navigate',
    );
    expect(down.find((entry) => entry.id === 'global.setup')?.enabled).toBe(false);
  });

  it('lists the sixteen feature verbs in catalogue order', () => {
    const feature = featureVerbs(buildApplicationMenuTemplate(deps(disabledMainWindowUiState())));
    expect(feature.map((item) => item.id)).toEqual([...FEATURE_COMMAND_IDS]);
    expect(feature.map((item) => item.label)).toEqual(
      FEATURE_COMMAND_IDS.map((id) => commandById(id).label),
    );
  });
});

describe('application menu enablement matrix', () => {
  it('disables every feature verb — visible, never hidden — with no selection', () => {
    const feature = featureVerbs(buildApplicationMenuTemplate(deps(disabledMainWindowUiState())));
    expect(feature).toHaveLength(FEATURE_COMMAND_IDS.length);
    expect(feature.every((item) => item.enabled === false)).toBe(true);
  });

  it('disables every feature verb while the runtime is not ready, even with a selection', () => {
    const uiState = selected(['start', 'delete'], { runtimeReady: false });
    const feature = featureVerbs(buildApplicationMenuTemplate(deps(uiState)));
    expect(feature.every((item) => item.enabled === false)).toBe(true);
  });

  it('sets the consequential verbs apart as the last group', () => {
    const feature = submenuOf(buildApplicationMenuTemplate(deps(selected(['start']))), 'Feature');
    const labels = feature.map((item) => (item.type === 'separator' ? '—' : item.label));
    expect(labels.slice(-4)).toEqual(['—', 'Restart', 'Rewind', 'Delete']);
    expect(labels.filter((label) => label === '—')).toHaveLength(1);
  });

  it('mirrors the pushed enabled map verb by verb', () => {
    const uiState = selected(['start', 'delete', 'rebase']);
    const feature = featureVerbs(buildApplicationMenuTemplate(deps(uiState)));
    const enabled = new Map(feature.map((item) => [item.id as FeatureCommandId, item.enabled]));
    expect(enabled.get('feature.start')).toBe(true);
    expect(enabled.get('feature.delete')).toBe(true);
    expect(enabled.get('feature.rebase')).toBe(true);
    // Configuration is a local editor: enabled whenever a feature is selected.
    expect(enabled.get('feature.configuration')).toBe(true);
    expect(enabled.get('feature.pause-stop')).toBe(false);
    expect(enabled.get('feature.merge')).toBe(false);
  });

  it('gates New Feature on readiness alone and the inspector on having a feature', () => {
    const unready = buildApplicationMenuTemplate(deps(disabledMainWindowUiState()));
    expect(itemById(unready, 'global.new-feature')?.enabled).toBe(false);
    expect(itemById(unready, 'global.toggle-sidebar')?.enabled).toBe(false);
    expect(itemById(unready, 'global.toggle-inspector')?.enabled).toBe(false);
    expect(itemById(unready, 'global.switch-server')?.enabled).toBe(false);

    const overview = buildApplicationMenuTemplate(
      deps({ ...disabledMainWindowUiState(), runtimeReady: true }),
    );
    expect(itemById(overview, 'global.new-feature')?.enabled).toBe(true);
    expect(itemById(overview, 'global.toggle-sidebar')?.enabled).toBe(true);
    expect(itemById(overview, 'global.toggle-inspector')?.enabled).toBe(false);
    // The switcher footer exists whenever the workspace does.
    expect(itemById(overview, 'global.switch-server')?.enabled).toBe(true);

    const feature = buildApplicationMenuTemplate(deps(selected(['start'])));
    expect(itemById(feature, 'global.toggle-inspector')?.enabled).toBe(true);
  });

  it('flips the Show/Hide labels with the pushed chrome state', () => {
    const expanded = selected(['start']);
    expect(sidebarToggleLabel(expanded)).toBe('Hide Sidebar');
    expect(inspectorToggleLabel(expanded)).toBe('Show Inspector');
    const collapsed = selected(['start'], { sidebarCollapsed: true, inspectorOpen: true });
    expect(sidebarToggleLabel(collapsed)).toBe('Show Sidebar');
    expect(inspectorToggleLabel(collapsed)).toBe('Hide Inspector');

    const template = buildApplicationMenuTemplate(deps(collapsed));
    expect(itemById(template, 'global.toggle-sidebar')?.label).toBe('Show Sidebar');
    expect(itemById(template, 'global.toggle-inspector')?.label).toBe('Hide Inspector');
  });
});

describe('application menu dispatch', () => {
  it('routes a feature click with the feature it was built for, so a raced click is refused', () => {
    const route = vi.fn<(event: AppRouteEvent) => void>();
    const template = buildApplicationMenuTemplate(deps(selected(['start']), { route }));
    const start = itemById(template, 'feature.start');
    start?.click?.(undefined as never, undefined as never, undefined as never);
    expect(route).toHaveBeenCalledWith({
      target: 'feature-command',
      command: 'feature.start',
      featureId: FEATURE_ID,
    });
  });

  it('shows the visible owner’s label and carries the effect it promised', () => {
    const route = vi.fn<(event: AppRouteEvent) => void>();
    const uiState: MainWindowUiState = {
      ...selected(['pause-stop']),
      featureCommandDetails: {
        'feature.pause-stop': {
          label: 'Cancel auto-resume',
          effect: 'pause-stop:cancel-auto-resume',
        },
      },
    };
    const template = buildApplicationMenuTemplate(deps(uiState, { route }));
    const stop = itemById(template, 'feature.pause-stop');
    expect(stop?.label).toBe('Cancel auto-resume');
    expect(stop?.enabled).toBe(true);
    stop?.click?.(undefined as never, undefined as never, undefined as never);
    expect(route).toHaveBeenCalledWith({
      target: 'feature-command',
      command: 'feature.pause-stop',
      featureId: FEATURE_ID,
      effect: 'pause-stop:cancel-auto-resume',
    });
  });

  it('carries the owner context the item was built for', () => {
    const route = vi.fn<(event: AppRouteEvent) => void>();
    const uiState: MainWindowUiState = {
      ...selected(['resume']),
      featureCommandContext: 'local|feature|run:3|pass:|resume:',
    };
    const template = buildApplicationMenuTemplate(deps(uiState, { route }));
    itemById(template, 'feature.resume')?.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    expect(route).toHaveBeenCalledWith({
      target: 'feature-command',
      command: 'feature.resume',
      featureId: FEATURE_ID,
      context: 'local|feature|run:3|pass:|resume:',
    });
  });

  it('routes the global items to their catalogue targets and keeps Show and Quit direct', () => {
    const route = vi.fn<(event: AppRouteEvent) => void>();
    const showWindow = vi.fn();
    const quit = vi.fn();
    const template = buildApplicationMenuTemplate(
      deps(selected(['start']), { route, showWindow, quit }),
    );
    for (const [id, target] of [
      ['global.new-feature', 'new-feature'],
      ['global.toggle-sidebar', 'toggle-sidebar'],
      ['global.toggle-inspector', 'toggle-inspector'],
      ['global.home', 'home'],
      ['global.switch-server', 'switch-server'],
      ['global.attention', 'attention'],
      ['global.new-conversation', 'new-conversation'],
      ['global.recovery', 'recovery'],
      ['global.bulk', 'bulk'],
      ['global.setup', 'setup'],
    ] as const) {
      route.mockClear();
      itemById(template, id)?.click?.(undefined as never, undefined as never, undefined as never);
      expect(route).toHaveBeenCalledWith({ target });
    }
    itemById(template, 'global.show')?.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    itemById(template, 'global.quit')?.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });
});

describe('application menu start-local escape hatch', () => {
  it('keeps Start bundled runtime enabled even before the runtime is ready', () => {
    const template = buildApplicationMenuTemplate(deps(disabledMainWindowUiState()));
    const item = itemById(template, 'global.start-local-runtime');
    expect(item?.label).toBe('Start bundled runtime');
    // Not gated on readiness: it is the way out of a connection error state.
    expect(item?.enabled).not.toBe(false);
  });

  it('dispatches straight to the main-process action, never through a route', () => {
    const route = vi.fn<(event: AppRouteEvent) => void>();
    const startLocalRuntime = vi.fn();
    const template = buildApplicationMenuTemplate(
      deps(disabledMainWindowUiState(), { route, startLocalRuntime }),
    );
    itemById(template, 'global.start-local-runtime')?.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    expect(startLocalRuntime).toHaveBeenCalledTimes(1);
    expect(route).not.toHaveBeenCalled();
  });
});

describe('sameMainWindowUiState', () => {
  it('treats an identical summary as no change, so nothing rebuilds the menu', () => {
    expect(sameMainWindowUiState(selected(['start']), selected(['start']))).toBe(true);
    expect(sameMainWindowUiState(disabledMainWindowUiState(), disabledMainWindowUiState())).toBe(
      true,
    );
  });

  it('detects every axis the menu reads', () => {
    const base = selected(['start']);
    expect(sameMainWindowUiState(base, selected(['start', 'delete']))).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, activeFeatureId: null })).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, runtimeReady: false })).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, sidebarCollapsed: true })).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, inspectorOpen: true })).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, inspectorAvailable: false })).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, setupIncomplete: true })).toBe(false);
    expect(sameMainWindowUiState(base, { ...base, featureCommandContext: 'local|f|run:2' })).toBe(
      false,
    );
  });
});
