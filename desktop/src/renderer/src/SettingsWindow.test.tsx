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

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, type ModelCatalogue, type Settings } from '../../shared/ipc';
import SettingsWindow from './SettingsWindow';
import { discard, markDirty } from './features/settings/settingsDrafts';
import {
  defaultUpdateState,
  installAgenticoMock,
  ipcError,
  readySnapshot,
} from './test/agenticoMock';

afterEach(cleanup);

beforeEach(() => {
  document.title = '';
});

/** The panes, in the order the source list documents. */
const PANE_ORDER = [
  'Workspace roots',
  'Servers',
  'Providers',
  'Appearance',
  'Updates',
  'Notifications',
  'Diagnostics',
  'Advanced',
  'Workspace defaults',
];

/** Each pane's own aria-labelled region inside the content column. */
const PANE_REGION_LABEL: Record<string, string> = {
  'workspace-roots': 'Workspace roots',
  servers: 'Servers',
  providers: 'Provider readiness',
  appearance: 'Appearance',
  updates: 'Updates',
  notifications: 'Notifications',
  diagnostics: 'Diagnostics',
  advanced: 'Runtime folder',
  'workspace-defaults': 'Workspace defaults',
};

const EMPTY_CATALOGUE: ModelCatalogue = {
  providerOrder: [],
  providerModels: {},
  phaseDefaults: {},
  phaseProviderModels: {},
};

function settingsWithPane(pane: Settings['settingsWindow']['pane']): Settings {
  const base = defaultSettings();
  return { ...base, settingsWindow: { ...base.settingsWindow, pane } };
}

/**
 * The Settings window is its own renderer root, so its mock is the settings
 * window's own: the readiness snapshot and update state every pane reads.
 */
function installSettingsWindowMock(overrides: { settings?: Settings } = {}) {
  const mock = installAgenticoMock({
    windowPurpose: 'settings',
    connection: {
      status: 'ready',
      stage: 'ready',
      detail: 'Connected.',
      ownership: 'external',
      kind: 'local',
      serverKey: 'a'.repeat(32),
    },
    readiness: readySnapshot(),
    updates: defaultUpdateState(),
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  // Reached only by the Workspace defaults pane; the shared mock rejects both.
  mock.api.getWorkspaceDefaults.mockResolvedValue({
    models: {},
    effort: {},
    inquireness: 'medium',
    checkpoints: {
      inquiryReview: false,
      researchReview: false,
      designReview: false,
      roadmapReview: true,
      phasePlanReview: true,
      manualPublish: true,
      draftPublish: false,
    },
    pipeline: 'large',
    muteFeatureInput: false,
    automaticReviewEnabled: false,
  });
  mock.api.getModelCatalogue.mockResolvedValue(EMPTY_CATALOGUE);
  return mock;
}

/** Asserts exactly one pane's region is mounted. */
function expectOnlyPaneRendered(paneId: string): void {
  for (const [id, label] of Object.entries(PANE_REGION_LABEL)) {
    const region = screen.queryByRole('region', { name: label });
    if (id === paneId) {
      expect(region).toBeInTheDocument();
    } else {
      expect(region).not.toBeInTheDocument();
    }
  }
}

describe('SettingsWindow pane list', () => {
  it('lists the panes in order with single-select listbox semantics and a roving tabindex', async () => {
    installSettingsWindowMock();
    render(<SettingsWindow />);

    const list = await screen.findByRole('listbox', { name: 'Settings panes' });
    expect(screen.getByRole('navigation', { name: 'Settings panes' })).toContainElement(list);

    const rows = within(list).getAllByRole('option');
    expect(rows.map((row) => row.textContent)).toEqual(PANE_ORDER);

    // The first-ever open lands on Workspace roots, selected and the only
    // row in the tab order.
    expect(rows.filter((row) => row.getAttribute('aria-selected') === 'true')).toHaveLength(1);
    expect(rows[0]).toHaveAttribute('aria-selected', 'true');
    expect(rows[0]).toHaveAttribute('tabindex', '0');
    for (const row of rows.slice(1)) {
      expect(row).toHaveAttribute('tabindex', '-1');
    }
    // Settings carries no session history of its own: no Back or Forward.
    expect(screen.queryByRole('group', { name: 'History' })).toBeNull();
  });

  it('switches the pane on click, persists it, and titles the window with the pane label', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock();
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Workspace roots' });
    await waitFor(() => expect(document.title).toBe('Workspace roots'));

    await user.click(screen.getByRole('option', { name: 'Notifications' }));

    expect(await screen.findByRole('region', { name: 'Notifications' })).toBeVisible();
    expectOnlyPaneRendered('notifications');
    expect(screen.getByRole('option', { name: 'Notifications' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('option', { name: 'Workspace roots' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    await waitFor(() => expect(document.title).toBe('Notifications'));
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        settingsWindow: { pane: 'notifications' },
      }),
    );
  });

  it('marks Workspace defaults while a defaults draft is unsaved, keeping its name', async () => {
    installSettingsWindowMock();
    render(<SettingsWindow />);
    const list = await screen.findByRole('listbox', { name: 'Settings panes' });
    const row = within(list).getByRole('option', { name: 'Workspace defaults' });
    expect(row).not.toHaveAccessibleDescription();
    act(() => markDirty({ serverKey: 'srv-a', editor: 'workspace-defaults' }, {}));
    expect(row).toHaveAccessibleDescription('Unsaved changes');
    expect(within(list).getByRole('option', { name: 'Workspace defaults' })).toBe(row);
    act(() => discard({ serverKey: 'srv-a', editor: 'workspace-defaults' }));
    expect(row).not.toHaveAccessibleDescription();
  });

  it('keeps the persisted window bounds while writing a new pane', async () => {
    const user = userEvent.setup();
    const base = defaultSettings();
    const mock = installSettingsWindowMock({
      settings: {
        ...base,
        settingsWindow: {
          pane: 'workspace-roots',
          bounds: { x: 20, y: 30, width: 900, height: 640 },
        },
      },
    });
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Workspace roots' });
    await user.click(screen.getByRole('option', { name: 'Advanced' }));

    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenCalledWith({
        settingsWindow: {
          pane: 'advanced',
          bounds: { x: 20, y: 30, width: 900, height: 640 },
        },
      }),
    );
  });
});

describe('SettingsWindow keyboard navigation', () => {
  it('moves focus and selection together with ArrowDown, ArrowUp, Home, and End', async () => {
    installSettingsWindowMock();
    render(<SettingsWindow />);

    const first = await screen.findByRole('option', { name: 'Workspace roots' });
    const second = screen.getByRole('option', { name: 'Servers' });
    const last = screen.getByRole('option', { name: 'Workspace defaults' });

    first.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveAttribute('aria-selected', 'false');
    expect(await screen.findByRole('region', { name: 'Servers' })).toBeVisible();

    await userEvent.keyboard('{ArrowUp}');
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'Workspace roots' })).toBeVisible();

    await userEvent.keyboard('{End}');
    expect(last).toHaveFocus();
    expect(last).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'Workspace defaults' })).toBeVisible();

    await userEvent.keyboard('{Home}');
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'Workspace roots' })).toBeVisible();
  });

  it('wraps from the first row to the last with ArrowUp', async () => {
    installSettingsWindowMock();
    render(<SettingsWindow />);

    const first = await screen.findByRole('option', { name: 'Workspace roots' });
    first.focus();
    await userEvent.keyboard('{ArrowUp}');

    const last = screen.getByRole('option', { name: 'Workspace defaults' });
    expect(last).toHaveFocus();
    expect(last).toHaveAttribute('aria-selected', 'true');
  });
});

describe('SettingsWindow pane restoration', () => {
  it('restores the last-viewed pane from settings', async () => {
    installSettingsWindowMock({ settings: settingsWithPane('diagnostics') });
    render(<SettingsWindow />);

    expect(await screen.findByRole('region', { name: 'Diagnostics' })).toBeVisible();
    expectOnlyPaneRendered('diagnostics');
    expect(screen.getByRole('option', { name: 'Diagnostics' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(document.title).toBe('Diagnostics'));
  });

  it('shows a restoring status until the persisted pane arrives, never a wrong pane first', async () => {
    const mock = installSettingsWindowMock();
    let release: ((settings: Settings) => void) | undefined;
    mock.api.getSettings.mockReturnValue(
      new Promise<Settings>((resolve) => {
        release = resolve;
      }),
    );
    render(<SettingsWindow />);

    expect(screen.getByRole('status')).toHaveTextContent('Restoring settings…');
    expect(screen.queryByRole('listbox', { name: 'Settings panes' })).not.toBeInTheDocument();
    for (const label of Object.values(PANE_REGION_LABEL)) {
      expect(screen.queryByRole('region', { name: label })).not.toBeInTheDocument();
    }

    await act(async () => {
      release!(settingsWithPane('appearance'));
      await Promise.resolve();
    });

    expect(await screen.findByRole('region', { name: 'Appearance' })).toBeVisible();
    expectOnlyPaneRendered('appearance');
  });

  it('falls back to Workspace roots when the settings read fails', async () => {
    const mock = installSettingsWindowMock();
    mock.api.getSettings.mockRejectedValue(ipcError('E_INTERNAL', 'unreadable'));
    render(<SettingsWindow />);

    expect(await screen.findByRole('option', { name: 'Workspace roots' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});

describe('SettingsWindow deep links', () => {
  it('switches to the pane a settings route names', async () => {
    const mock = installSettingsWindowMock();
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Workspace roots' });
    act(() => mock.emitRouteRequest({ target: 'settings', settingsSection: 'updates' }));

    expect(await screen.findByRole('region', { name: 'Updates' })).toBeVisible();
    expectOnlyPaneRendered('updates');
    expect(screen.getByRole('option', { name: 'Updates' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(document.title).toBe('Updates'));
  });

  it('focuses the Servers pane add field for a route carrying the add-server intent', async () => {
    const mock = installSettingsWindowMock();
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Workspace roots' });
    act(() =>
      mock.emitRouteRequest({
        target: 'settings',
        settingsSection: 'servers',
        settingsFocus: 'add-server',
      }),
    );

    await screen.findByRole('region', { name: 'Servers' });
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /add a remote server/i })).toHaveFocus(),
    );
  });

  it('takes a cold-open request from main and focuses the add field without persisting it', async () => {
    const mock = installSettingsWindowMock({ settings: settingsWithPane('servers') });
    mock.api.takeSettingsWindowRequest.mockResolvedValue({
      request: { seq: 4, pane: 'servers', focus: 'add-server' },
    });
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Servers' });
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /add a remote server/i })).toHaveFocus(),
    );
    expect(mock.api.takeSettingsWindowRequest).toHaveBeenCalledTimes(1);
    for (const [patch] of mock.api.updateSettings.mock.calls as [Settings][]) {
      expect(JSON.stringify(patch)).not.toContain('add-server');
    }
  });

  it('never re-focuses the add field on a plain reopen, even with a legacy persisted intent', async () => {
    const base = defaultSettings();
    installSettingsWindowMock({
      settings: { ...base, settingsWindow: { pane: 'servers', focus: 'add-server' } },
    });
    render(<SettingsWindow />);
    const field = await screen.findByRole('textbox', { name: /add a remote server/i });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(field).not.toHaveFocus();
  });

  it('ignores a settings route with no section, and any other route target', async () => {
    const mock = installSettingsWindowMock({ settings: settingsWithPane('notifications') });
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Notifications' });
    act(() => mock.emitRouteRequest({ target: 'settings' }));
    act(() => mock.emitRouteRequest({ target: 'home' }));

    expect(screen.getByRole('region', { name: 'Notifications' })).toBeVisible();
    expectOnlyPaneRendered('notifications');
  });
});

describe('SettingsWindow panes in their new home', () => {
  it('keeps the Appearance theme radiogroup present and functional', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock({ settings: settingsWithPane('appearance') });
    render(<SettingsWindow />);

    const group = await screen.findByRole('radiogroup', { name: /theme/i });
    for (const name of [/^light$/i, /^dark$/i, /^system$/i]) {
      expect(within(group).getByRole('radio', { name })).toBeInTheDocument();
    }
    expect(within(group).getByRole('radio', { name: /^system$/i })).toBeChecked();

    await user.click(within(group).getByRole('radio', { name: /^light$/i }));

    expect(mock.api.setThemePreference).toHaveBeenCalledWith('light');
    await waitFor(() =>
      expect(within(group).getByRole('radio', { name: /^light$/i })).toBeChecked(),
    );
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('light'));
  });

  it('renders the Diagnostics pane controls and retention summary', async () => {
    installSettingsWindowMock({ settings: settingsWithPane('diagnostics') });
    render(<SettingsWindow />);

    const diagnostics = await screen.findByRole('region', { name: 'Diagnostics' });
    expect(within(diagnostics).getByRole('button', { name: 'Reveal Folder' })).toBeEnabled();
    expect(within(diagnostics).getByRole('button', { name: 'Clear Diagnostics' })).toBeEnabled();
    // The snapshot arrives a hop after the pane mounts.
    await waitFor(() => expect(within(diagnostics).getByText('2 local records')).toBeVisible());
    expect(within(diagnostics).getByText('Kept 7 days')).toBeVisible();
    expect(within(diagnostics).getByText('2 KiB of 25.0 MiB')).toBeVisible();
    expect(within(diagnostics).getByText('Agentico desktop process started.')).toBeVisible();
  });
});

describe('SettingsWindow keyboard reach', () => {
  it('wraps from the last row to the first with ArrowDown', async () => {
    installSettingsWindowMock({ settings: settingsWithPane('workspace-defaults') });
    render(<SettingsWindow />);

    const last = await screen.findByRole('option', { name: 'Workspace defaults' });
    last.focus();
    await userEvent.keyboard('{ArrowDown}');

    const first = screen.getByRole('option', { name: 'Workspace roots' });
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'Workspace roots' })).toBeVisible();
  });

  it('Tab moves from the selected row into the active pane', async () => {
    const user = userEvent.setup();
    installSettingsWindowMock({ settings: settingsWithPane('appearance') });
    render(<SettingsWindow />);

    const row = await screen.findByRole('option', { name: 'Appearance' });
    row.focus();
    await user.tab();

    const pane = screen.getByRole('region', { name: 'Appearance' });
    expect(pane).toContainElement(document.activeElement as HTMLElement);
    expect(within(pane).getByRole('radio', { name: /^system$/i })).toHaveFocus();
  });
});

describe('SettingsWindow first paint', () => {
  it('writes the restored pane as the title in the same commit as the row and heading', async () => {
    const titles: string[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'title')!;
    Object.defineProperty(document, 'title', {
      configurable: true,
      get: () => descriptor.get!.call(document) as string,
      set: (value: string) => {
        titles.push(value);
        descriptor.set!.call(document, value);
      },
    });
    try {
      installSettingsWindowMock({ settings: settingsWithPane('diagnostics') });
      render(<SettingsWindow />);
      const row = await screen.findByRole('option', { name: 'Diagnostics' });
      // No waiting: the title is written before the browser paints this commit.
      expect(document.title).toBe('Diagnostics');
      expect(row).toHaveAttribute('aria-selected', 'true');
      expect(
        screen.getByRole('heading', { level: 1, name: 'Diagnostics' }).closest('.settings-pane'),
      ).not.toBeNull();
      // The first-open default never shows before the restored pane.
      expect(titles).toEqual(['Settings', 'Diagnostics']);
    } finally {
      delete (document as unknown as Record<string, unknown>)['title'];
    }
  });

  it('switches row, heading and title together on a route', async () => {
    const mock = installSettingsWindowMock();
    render(<SettingsWindow />);
    await screen.findByRole('region', { name: 'Workspace roots' });

    act(() => mock.emitRouteRequest({ target: 'settings', settingsSection: 'diagnostics' }));

    expect(document.title).toBe('Diagnostics');
    expect(screen.getByRole('option', { name: 'Diagnostics' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Diagnostics' })).toBeVisible();
  });
});

describe('SettingsWindow pane lifetimes', () => {
  it('unmounts a hidden pane and releases its probes and listeners', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock({ settings: settingsWithPane('servers') });
    render(<SettingsWindow />);

    await screen.findByRole('region', { name: 'Servers' });
    expect(mock.api.probeServers).toHaveBeenCalledWith({ open: true });
    expect(mock.api.onServersChanged).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('option', { name: 'Notifications' }));
    await screen.findByRole('region', { name: 'Notifications' });
    expect(mock.api.probeServers).toHaveBeenLastCalledWith({ open: false });
    expect(screen.queryByRole('region', { name: 'Servers' })).toBeNull();
  });

  it('checks for idle only while Advanced is shown', async () => {
    const user = userEvent.setup();
    const base = defaultSettings();
    const mock = installSettingsWindowMock({
      settings: {
        ...base,
        runtime: { ...base.runtime, selection: '/rt/next' },
        settingsWindow: { pane: 'notifications' },
      },
    });
    render(<SettingsWindow />);
    await screen.findByRole('region', { name: 'Notifications' });
    act(() =>
      mock.emitConnection({
        status: 'ready',
        stage: 'ready',
        detail: 'Connected.',
        ownership: 'app-owned',
        kind: 'local',
        serverKey: 'a'.repeat(32),
        connectedRuntimeDir: '/rt/current',
      }),
    );
    mock.api.getRuntimeFolderStatus.mockResolvedValue({
      configured: { selection: '/rt/next', runtimeDir: '/rt/next' },
      bundled: { serverKey: 'a'.repeat(32), runningRuntimeDir: '/rt/current', appOwned: true },
      connected: {
        serverKey: 'a'.repeat(32),
        kind: 'local',
        runtimeDir: '/rt/current',
        ownership: 'app-owned',
        isBundled: true,
      },
      pendingRuntimeDir: '/rt/next',
      restarting: false,
    });
    mock.api.checkRuntimeRestart.mockResolvedValue({ eligible: true, runtimeDir: '/rt/next' });
    expect(mock.api.checkRuntimeRestart).not.toHaveBeenCalled();

    await user.click(screen.getByRole('option', { name: 'Advanced' }));
    await waitFor(() => expect(mock.api.checkRuntimeRestart).toHaveBeenCalled());

    await user.click(screen.getByRole('option', { name: 'Appearance' }));
    const calls = mock.api.checkRuntimeRestart.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mock.api.checkRuntimeRestart.mock.calls.length).toBe(calls);
    expect(mock.api.listSessions).not.toHaveBeenCalled();
  });
});

/** Counts programmatic focus calls on the Servers paste field. */
function countPasteFocus(): { count(): number; restore(): void } {
  const original = HTMLElement.prototype.focus;
  let calls = 0;
  const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (
    this: HTMLElement,
    options?: FocusOptions,
  ) {
    if (this.id === 'servers-add-string') calls += 1;
    original.call(this, options);
  });
  return { count: () => calls, restore: () => spy.mockRestore() };
}

describe('SettingsWindow pane links', () => {
  it('focuses the add field once per numbered request, even when a request arrives twice', async () => {
    const mock = installSettingsWindowMock({ settings: settingsWithPane('servers') });
    mock.api.takeSettingsWindowRequest.mockResolvedValue({
      request: { seq: 7, pane: 'servers', focus: 'add-server' },
    });
    const focus = countPasteFocus();
    try {
      render(<SettingsWindow />);
      const field = await screen.findByRole('textbox', { name: /add a remote server/i });
      await waitFor(() => expect(field).toHaveFocus());
      const afterCold = focus.count();
      expect(afterCold).toBeGreaterThan(0);

      // The same request also arrived as a route: applied already.
      act(() =>
        mock.emitRouteRequest({
          target: 'settings',
          settingsSection: 'servers',
          settingsFocus: 'add-server',
          settingsRequest: 7,
        }),
      );
      expect(focus.count()).toBe(afterCold);

      // Each new Add Server from the switcher focuses once more.
      act(() => screen.getByRole('option', { name: 'Servers' }).focus());
      act(() =>
        mock.emitRouteRequest({
          target: 'settings',
          settingsSection: 'servers',
          settingsFocus: 'add-server',
          settingsRequest: 8,
        }),
      );
      await waitFor(() => expect(field).toHaveFocus());
      const afterSecond = focus.count();
      expect(afterSecond).toBe(afterCold + 1);
      act(() => screen.getByRole('option', { name: 'Servers' }).focus());
      act(() =>
        mock.emitRouteRequest({
          target: 'settings',
          settingsSection: 'servers',
          settingsFocus: 'add-server',
          settingsRequest: 9,
        }),
      );
      await waitFor(() => expect(field).toHaveFocus());
      expect(focus.count()).toBe(afterSecond + 1);
    } finally {
      focus.restore();
    }
  });

  it('does not repeat the add-field focus when the user leaves Servers and comes back', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock();
    render(<SettingsWindow />);
    await screen.findByRole('region', { name: 'Workspace roots' });
    act(() =>
      mock.emitRouteRequest({
        target: 'settings',
        settingsSection: 'servers',
        settingsFocus: 'add-server',
        settingsRequest: 2,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /add a remote server/i })).toHaveFocus(),
    );
    await user.click(screen.getByRole('option', { name: 'Appearance' }));
    await screen.findByRole('region', { name: 'Appearance' });
    await user.click(screen.getByRole('option', { name: 'Servers' }));
    const field = await screen.findByRole('textbox', { name: /add a remote server/i });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(field).not.toHaveFocus();
    expect(screen.getByRole('option', { name: 'Servers' })).toHaveFocus();
  });

  it('ignores a late preference read that would undo a newer link', async () => {
    const mock = installSettingsWindowMock();
    let release: ((settings: Settings) => void) | undefined;
    mock.api.getSettings.mockReturnValueOnce(
      new Promise<Settings>((resolve) => {
        release = resolve;
      }),
    );
    render(<SettingsWindow />);
    act(() =>
      mock.emitRouteRequest({
        target: 'settings',
        settingsSection: 'diagnostics',
        settingsRequest: 3,
      }),
    );
    expect(await screen.findByRole('region', { name: 'Diagnostics' })).toBeVisible();

    await act(async () => {
      release!(settingsWithPane('appearance'));
      await Promise.resolve();
    });
    expect(screen.getByRole('region', { name: 'Diagnostics' })).toBeVisible();
    expectOnlyPaneRendered('diagnostics');
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenLastCalledWith({
        settingsWindow: { pane: 'diagnostics' },
      }),
    );
  });

  it('writes pane preferences in order so the latest navigation wins', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock();
    render(<SettingsWindow />);
    await screen.findByRole('region', { name: 'Workspace roots' });
    await user.click(screen.getByRole('option', { name: 'Appearance' }));
    act(() =>
      mock.emitRouteRequest({ target: 'settings', settingsSection: 'updates', settingsRequest: 5 }),
    );
    await waitFor(() =>
      expect(mock.api.updateSettings).toHaveBeenLastCalledWith({
        settingsWindow: { pane: 'updates' },
      }),
    );
  });

  it('holds a link back while a confirmation is open, then offers the latest once', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock({ settings: settingsWithPane('diagnostics') });
    render(<SettingsWindow />);
    const pane = await screen.findByRole('region', { name: 'Diagnostics' });
    await waitFor(() => expect(within(pane).getByText('2 local records')).toBeVisible());
    await user.click(within(pane).getByRole('button', { name: 'Clear Diagnostics' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear diagnostics confirmation' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();

    act(() =>
      mock.emitRouteRequest({ target: 'settings', settingsSection: 'updates', settingsRequest: 4 }),
    );
    act(() =>
      mock.emitRouteRequest({
        target: 'settings',
        settingsSection: 'servers',
        settingsFocus: 'add-server',
        settingsRequest: 5,
      }),
    );
    // The decision keeps focus and its pane.
    expect(cancel).toHaveFocus();
    expect(screen.getByRole('dialog', { name: 'Clear diagnostics confirmation' })).toBeVisible();
    expectOnlyPaneRendered('diagnostics');
    expect(screen.queryByRole('button', { name: /^Go to/ })).toBeNull();

    await user.click(cancel);
    expect(mock.api.clearDiagnostics).not.toHaveBeenCalled();
    // Only the latest request is offered, and nothing navigated on its own.
    const go = await screen.findByRole('button', { name: 'Go to Servers' });
    expect(screen.queryByRole('button', { name: 'Go to Updates' })).toBeNull();
    expectOnlyPaneRendered('diagnostics');
    expect(within(pane).getByRole('button', { name: 'Clear Diagnostics' })).toHaveFocus();

    await user.click(go);
    expect(await screen.findByRole('region', { name: 'Servers' })).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /add a remote server/i })).toHaveFocus(),
    );
    expect(screen.queryByRole('button', { name: /^Go to/ })).toBeNull();
  });

  it('drops the offer when dismissed or superseded by the user’s own navigation', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock({ settings: settingsWithPane('diagnostics') });
    render(<SettingsWindow />);
    const pane = await screen.findByRole('region', { name: 'Diagnostics' });
    await user.click(within(pane).getByRole('button', { name: 'Clear Diagnostics' }));
    act(() =>
      mock.emitRouteRequest({ target: 'settings', settingsSection: 'updates', settingsRequest: 6 }),
    );
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('button', { name: 'Go to Updates' })).toBeNull();
    expectOnlyPaneRendered('diagnostics');

    await user.click(within(pane).getByRole('button', { name: 'Clear Diagnostics' }));
    act(() =>
      mock.emitRouteRequest({ target: 'settings', settingsSection: 'updates', settingsRequest: 7 }),
    );
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: 'Go to Updates' })).toBeVisible();
    await user.click(screen.getByRole('option', { name: 'Appearance' }));
    expect(screen.queryByRole('button', { name: 'Go to Updates' })).toBeNull();
  });

  it('offers nothing when the held-back link names the pane already shown', async () => {
    const user = userEvent.setup();
    const mock = installSettingsWindowMock({ settings: settingsWithPane('diagnostics') });
    render(<SettingsWindow />);
    const pane = await screen.findByRole('region', { name: 'Diagnostics' });
    await user.click(within(pane).getByRole('button', { name: 'Clear Diagnostics' }));
    act(() =>
      mock.emitRouteRequest({
        target: 'settings',
        settingsSection: 'diagnostics',
        settingsRequest: 8,
      }),
    );
    await user.keyboard('{Escape}');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.queryByRole('button', { name: /^Go to/ })).toBeNull();
  });
});
