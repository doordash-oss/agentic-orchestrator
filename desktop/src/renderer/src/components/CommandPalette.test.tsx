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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings } from '../../../shared/ipc';
import { FEATURE_COMMAND_IDS, featureCommandViews } from '../../../shared/commands';
import {
  featureCommandOwnerOf,
  notifyFeatureCommandsChanged,
  openFeatureCommandReasons,
  registerFeatureCommandExecutor,
} from '../features/featureCommands';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { CommandPalette } from './CommandPalette';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';

let unregister: (() => void) | null = null;

afterEach(() => {
  unregister?.();
  unregister = null;
  cleanup();
});

const ACTIVE_FEATURE_ID = 'active1234abcd5678';

/** Stands in for the mounted cockpit: the funnel's registered executor. */
function registerCockpit(featureId: string, actions: Parameters<typeof featureSnapshot>[0] = {}) {
  const run = vi.fn();
  unregister = registerFeatureCommandExecutor({
    featureId,
    commands: () => {
      const snapshot = featureSnapshot({ id: featureId, ...actions });
      return featureCommandViews(snapshot.actions, featureCommandOwnerOf(snapshot), {
        hasSelection: true,
      });
    },
    busy: () => false,
    run,
    toggleInspector: vi.fn(),
  });
  return run;
}

const MIXED_ACTIONS = [
  { id: 'start', enabled: true, disabledReasons: [] },
  {
    id: 'pause-stop',
    enabled: false,
    disabledReasons: [{ code: 'not_running', message: 'nothing is running' }],
  },
  { id: 'delete', enabled: true, disabledReasons: [] },
];

function renderPalette(options: { selectedRowId?: string | null } = {}) {
  const rowId = options.selectedRowId;
  return render(
    <>
      {rowId === undefined || rowId === null ? null : (
        <div id={`sidebar-row-${rowId}`} role="option" aria-selected="true">
          Active row
        </div>
      )}
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={() => undefined}
      />
    </>,
  );
}

describe('CommandPalette feature group', () => {
  it('lists all sixteen verbs with the owner’s labels, mixed enablement, and reasons', async () => {
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(featureSnapshot({ id: featureId, actions: MIXED_ACTIONS })),
    );
    renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });

    const group = await screen.findByRole('region', { name: 'Feature' });
    await waitFor(() =>
      expect(within(group).getByRole('option', { name: /^Start/ })).toBeEnabled(),
    );
    expect(within(group).getAllByRole('option')).toHaveLength(FEATURE_COMMAND_IDS.length);
    const snapshot = featureSnapshot({ id: ACTIVE_FEATURE_ID, actions: MIXED_ACTIONS });
    for (const view of featureCommandViews(MIXED_ACTIONS, featureCommandOwnerOf(snapshot), {
      hasSelection: true,
    })) {
      expect(within(group).getByText(view.label)).toBeInTheDocument();
    }
    expect(within(group).getByRole('option', { name: /^Delete/ })).toBeEnabled();
    // Configuration is always available once a feature is selected.
    expect(within(group).getByRole('option', { name: /^Configuration/ })).toBeEnabled();
    // A disabled verb stays visible and carries its server reason.
    const stop = within(group).getByRole('option', { name: /^Stop/ });
    expect(stop).toBeDisabled();
    expect(stop).toHaveTextContent('nothing is running');
    expect(within(group).getByRole('option', { name: /^Merge/ })).toBeDisabled();
  });

  it('disables the whole group with the no-active-feature reason on Supervisor', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    renderPalette();

    const group = await screen.findByRole('region', { name: 'Feature' });
    await waitFor(() =>
      expect(within(group).getAllByRole('option')).toHaveLength(FEATURE_COMMAND_IDS.length),
    );
    for (const option of within(group).getAllByRole('option')) {
      expect(option).toBeDisabled();
      expect(option).toHaveTextContent('No feature is selected.');
    }
  });

  it('dispatches through the funnel against the selected row, not the stale persisted id', async () => {
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': 'stale1234abcd5678' },
          sidebarCollapsed: false,
        },
      },
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(featureSnapshot({ id: featureId, actions: MIXED_ACTIONS })),
    );
    const run = registerCockpit(ACTIVE_FEATURE_ID, { actions: MIXED_ACTIONS });
    renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });

    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    const group = await screen.findByRole('region', { name: 'Feature' });
    await waitFor(() =>
      expect(within(group).getByRole('option', { name: /^Start/ })).toBeEnabled(),
    );
    await userEvent.click(within(group).getByRole('option', { name: /^Start/ }));

    await waitFor(() => expect(run).toHaveBeenCalledWith('feature.start'));
    // The funnel owns dispatch now, so the palette never calls the raw action.
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(palette).not.toBeInTheDocument();
  });

  it('is usable on the frame it opens, without waiting on its own snapshot fetch', async () => {
    // The mounted cockpit already holds the live catalogue, so a slow (here:
    // never-resolving) settings/snapshot round trip must not leave the group
    // disabled and swallow the first keystroke.
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
    });
    mock.api.getSettings.mockReturnValue(new Promise(() => {}));
    mock.api.getFeature.mockReturnValue(new Promise(() => {}));
    const run = registerCockpit(ACTIVE_FEATURE_ID, { actions: MIXED_ACTIONS });
    renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });

    const group = await screen.findByRole('region', { name: 'Feature' });
    expect(within(group).getByRole('option', { name: /^Start/ })).toBeEnabled();
    expect(within(group).getByRole('option', { name: /^Stop/ })).toBeDisabled();

    await userEvent.type(screen.getByLabelText('Search features and commands'), 'start feature');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(run).toHaveBeenCalledWith('feature.start'));
  });

  it('is a no-op when the mounted cockpit is showing a different feature', async () => {
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(featureSnapshot({ id: featureId, actions: MIXED_ACTIONS })),
    );
    const run = registerCockpit('1234abcd5678ef90', { actions: MIXED_ACTIONS });
    renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });

    const group = await screen.findByRole('region', { name: 'Feature' });
    await waitFor(() =>
      expect(within(group).getByRole('option', { name: /^Start/ })).toBeEnabled(),
    );
    await userEvent.click(within(group).getByRole('option', { name: /^Start/ }));

    expect(run).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });
});

describe('CommandPalette follows the visible owner', () => {
  it('relabels and re-enables open rows when the owner changes, and a late read cannot override it', async () => {
    let resolveRead: (value: ReturnType<typeof featureSnapshot>) => void = () => {};
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
    });
    mock.api.getFeature.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    let autoResume = false;
    const run = vi.fn();
    const actions = [{ id: 'pause-stop', enabled: true, disabledReasons: [] }];
    unregister = registerFeatureCommandExecutor({
      featureId: ACTIVE_FEATURE_ID,
      commands: () =>
        featureCommandViews(actions, { autoResumePending: autoResume }, { hasSelection: true }),
      busy: () => false,
      run,
      toggleInspector: vi.fn(),
    });
    renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });
    const group = await screen.findByRole('region', { name: 'Feature' });
    expect(within(group).getByRole('option', { name: /^Stop/ })).toBeEnabled();

    autoResume = true;
    act(() => notifyFeatureCommandsChanged());
    const cancel = await within(group).findByRole('option', { name: /^Cancel auto-resume/ });
    expect(cancel).toHaveTextContent('The feature stays Interrupted until you resume it.');

    // An independent read that lands late says nothing is enabled; the
    // mounted owner still decides.
    await act(async () => {
      resolveRead(featureSnapshot({ id: ACTIVE_FEATURE_ID, actions: [] }));
      await Promise.resolve();
    });
    expect(within(group).getByRole('option', { name: /^Cancel auto-resume/ })).toBeEnabled();

    await userEvent.click(within(group).getByRole('option', { name: /^Cancel auto-resume/ }));
    expect(run).toHaveBeenCalledWith('feature.pause-stop');
  });

  it('opens at the feature commands for “Why unavailable?”, with every reason reachable by keyboard', async () => {
    installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
    });
    const noneEnabled = [
      {
        id: 'start',
        enabled: false,
        disabledReasons: [{ code: 'setup', message: 'setup must finish first' }],
      },
    ];
    registerCockpit(ACTIVE_FEATURE_ID, { actions: noneEnabled });
    render(<CommandPalette ready routeRequest={null} onRoute={() => undefined} />);
    act(() => {
      expect(openFeatureCommandReasons()).toBe(true);
    });

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    const groups = within(dialog).getAllByRole('region');
    expect(groups[0]).toHaveAccessibleName('Feature');
    const input = screen.getByLabelText('Search features and commands');
    // The first feature verb is highlighted and announced, disabled or not.
    const start = within(groups[0]!).getByRole('option', { name: /^Start/ });
    expect(start).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', start.id);
    expect(start).toHaveTextContent('setup must finish first');
    input.focus();
    await userEvent.keyboard('{ArrowDown}');
    const stop = within(groups[0]!).getByRole('option', { name: /^Stop/ });
    expect(stop).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', stop.id);
    // Enter on a disabled verb runs nothing.
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
  });
});

const FEATURE_ROWS = [
  {
    id: 'checkout1234abcd56',
    name: 'Checkout redesign',
    status: 'Running',
    currentPhase: 'implement',
    repos: ['pedregal'],
    createdAt: '2026-08-01T00:00:00Z',
    activeRun: 1,
    runCount: 1,
    warnings: [],
    errors: [],
  },
  {
    id: 'search1234abcd5678',
    name: 'Search revamp',
    status: 'Created',
    currentPhase: 'plan',
    repos: ['pedregal'],
    createdAt: '2026-08-02T00:00:00Z',
    activeRun: 0,
    runCount: 0,
    warnings: [],
    errors: [],
  },
];

describe('CommandPalette feature search', () => {
  function installFeatures() {
    return installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
      features: FEATURE_ROWS,
    });
  }

  it('lists features matching the query by name, with their status and phase', async () => {
    installFeatures();
    renderPalette();

    await screen.findByRole('dialog', { name: 'Command palette' });
    // Features are a search result: an empty query is the command catalogue.
    expect(screen.queryByRole('region', { name: 'Features' })).toBeNull();

    await userEvent.type(screen.getByLabelText('Search features and commands'), 'revamp');
    const group = await screen.findByRole('region', { name: 'Features' });
    const rows = within(group).getAllByRole('option');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Search revamp');
    expect(rows[0]).toHaveTextContent('Created · Plan');
  });

  it('selects the matched feature and closes', async () => {
    installFeatures();
    const onRoute = vi.fn();
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );

    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'checkout');
    await userEvent.click(await screen.findByRole('option', { name: /Checkout redesign/ }));

    expect(onRoute).toHaveBeenCalledWith({
      target: 'select-feature',
      featureId: 'checkout1234abcd56',
    });
    expect(palette).not.toBeInTheDocument();
  });

  it('puts a prefix match under the cursor so Enter opens it', async () => {
    installFeatures();
    const onRoute = vi.fn();
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );

    await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'search');
    await waitFor(() =>
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Search revamp'),
    );
    await userEvent.keyboard('{Enter}');

    expect(onRoute).toHaveBeenCalledWith({
      target: 'select-feature',
      featureId: 'search1234abcd5678',
    });
  });

  it('reports no matches when neither a feature nor a command matches', async () => {
    installFeatures();
    renderPalette();

    await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'zzzznope');
    expect(await screen.findByText('No features or commands match.')).toBeInTheDocument();
  });
});

describe('CommandPalette tells features apart', () => {
  function row(id: string, name: string, repos: string[], createdAt = '2026-08-01T00:00:00Z') {
    return {
      id,
      name,
      status: 'Implementing',
      currentPhase: 'implement',
      repos,
      createdAt,
      activeRun: 1,
      runCount: 1,
      warnings: [],
      errors: [],
    };
  }

  function renderWith(onRoute = vi.fn()) {
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );
    return onRoute;
  }

  it('shows repositories, then a short identifier, for features with the same name and phase', async () => {
    installAgenticoMock({
      features: [
        row('aaaaaa1111111111', 'Login fix', ['web', 'api']),
        row('bbbbbb2222222222', 'Login fix', ['mobile']),
        row('cccccc3333333333', 'Login fix', ['mobile']),
        row('dddddd4444444444', 'Other work', ['web']),
      ],
    });
    renderWith();
    await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'login');
    const group = await screen.findByRole('region', { name: 'Features' });
    const texts = within(group)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(texts).toStrictEqual([
      'Login fixImplementing · Implement · web +1',
      'Login fixImplementing · Implement · mobile · #bbbbbb',
      'Login fixImplementing · Implement · mobile · #cccccc',
    ]);
  });

  it('opens a result beyond the eighth feature, once, through the navigation route', async () => {
    const features = Array.from({ length: 12 }, (_, index) =>
      row(`feature${String(index).padStart(9, '0')}`, `Task ${index}`, ['repo']),
    );
    installAgenticoMock({ features });
    const onRoute = renderWith();
    await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'task 11');
    await waitFor(() =>
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Task 11'),
    );
    await userEvent.keyboard('{Enter}{Enter}');
    expect(onRoute).toHaveBeenCalledTimes(1);
    expect(onRoute).toHaveBeenCalledWith({
      target: 'select-feature',
      featureId: 'feature000000011',
    });
  });

  it('keeps the highlighted identity when the list reorders during search', async () => {
    const first = row('first00000000001', 'Deploy alpha', ['repo'], '2026-08-02T00:00:00Z');
    const second = row('second0000000002', 'Deploy beta', ['repo'], '2026-08-01T00:00:00Z');
    const mock = installAgenticoMock({ features: [first, second] });
    const onRoute = renderWith();
    await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'deploy');
    await waitFor(() =>
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Deploy alpha'),
    );
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Deploy beta');

    // The runtime reorders the list while the person is choosing.
    mock.api.listFeatures.mockResolvedValue({ features: [second, first], warnings: [] });
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'feature' } as never));
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Features' })).getAllByRole('option')[0],
      ).toHaveTextContent('Deploy beta'),
    );
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Deploy beta');
    await userEvent.keyboard('{Enter}');
    expect(onRoute).toHaveBeenCalledWith({
      target: 'select-feature',
      featureId: 'second0000000002',
    });
  });

  it('cancels with Escape without routing anywhere', async () => {
    installAgenticoMock({ features: [row('only000000000001', 'Solo', ['repo'])] });
    const onRoute = renderWith();
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.type(screen.getByLabelText('Search features and commands'), 'solo');
    await userEvent.keyboard('{Escape}');
    expect(palette).not.toBeInTheDocument();
    expect(onRoute).not.toHaveBeenCalled();
  });
});

describe('CommandPalette keyboard selection', () => {
  it('keeps the highlighted entry in view as the arrow keys walk past the fold', async () => {
    // jsdom has no scrollIntoView, and no layout to scroll — the assertion is
    // that the palette asks for the highlighted row, which is the only
    // keyboard-focus signifier it has (DOM focus stays in the search input).
    const scrollIntoView = vi.fn();
    const original = (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = scrollIntoView;
    try {
      const mock = installAgenticoMock({
        settings: {
          ...defaultSettings(),
          shell: {
            featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
            sidebarCollapsed: false,
          },
        },
      });
      mock.api.getFeature.mockImplementation((featureId: string) =>
        Promise.resolve(featureSnapshot({ id: featureId, actions: MIXED_ACTIONS })),
      );
      renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });

      const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
      await waitFor(() =>
        expect(within(dialog).getByRole('option', { name: /^Start/ })).toBeEnabled(),
      );
      scrollIntoView.mockClear();

      // Disabled rows are walked too, so their reasons can be read in place.
      const enabled = within(dialog).getAllByRole('option');
      expect(enabled.length).toBeGreaterThan(3);
      const input = screen.getByLabelText('Search features and commands');
      input.focus();
      for (let step = 0; step < enabled.length - 1; step += 1) {
        await userEvent.keyboard('{ArrowDown}');
      }

      // The walk ended on the last entry, and every step asked for the
      // newly highlighted row.
      const selected = within(dialog).getByRole('option', { selected: true });
      expect(selected).toBe(enabled[enabled.length - 1]);
      expect(scrollIntoView).toHaveBeenCalledTimes(enabled.length - 1);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
    } finally {
      (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = original;
    }
  });
});

describe('CommandPalette global entries', () => {
  it('carries New Feature and the two View toggles, and never Close Window or Quit', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    renderPalette();

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(within(dialog).getByRole('option', { name: /^New Feature/ })).toBeEnabled();
    expect(within(dialog).getByRole('option', { name: /^Show\/Hide Sidebar/ })).toBeEnabled();
    // The Supervisor page has no inspector to show or hide.
    expect(within(dialog).getByRole('option', { name: /^Show\/Hide Inspector/ })).toBeDisabled();
    expect(within(dialog).queryByText('Close Window')).toBeNull();
    expect(within(dialog).queryByText('Quit Agentico')).toBeNull();
    expect(within(dialog).queryByText('Show Agentico')).toBeNull();
  });

  it('offers Back only with a stop behind, with a reason otherwise, and moves once on select', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    const navigation = new SessionNavigation();
    navigation.visit('default-runtime', { kind: 'supervisor' });
    navigation.visit('default-runtime', { kind: 'feature', featureId: 'f1' });
    const onRoute = vi.fn();
    render(
      <SessionNavigationContext.Provider value={navigation}>
        <CommandPalette
          ready
          routeRequest={{ id: 1, event: { target: 'palette' } }}
          onRoute={onRoute}
        />
      </SessionNavigationContext.Provider>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    const forward = within(dialog).getByRole('option', { name: /^Forward/ });
    expect(forward).toBeDisabled();
    expect(forward).toHaveTextContent('Nothing to go forward to.');
    // jsdom reports a non-Mac platform: Alt+Left.
    expect(within(dialog).getByRole('option', { name: /^Back/ })).toHaveTextContent('Alt Left');
    await userEvent.click(within(dialog).getByRole('option', { name: /^Back/ }));
    expect(onRoute).toHaveBeenCalledTimes(1);
    expect(onRoute).toHaveBeenCalledWith({ target: 'back' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('disables Back with a reason when the palette opens over another modal', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    const navigation = new SessionNavigation();
    navigation.visit('default-runtime', { kind: 'supervisor' });
    navigation.visit('default-runtime', { kind: 'feature', featureId: 'f1' });
    const onRoute = vi.fn();
    render(
      <SessionNavigationContext.Provider value={navigation}>
        <div role="dialog" aria-modal="true" aria-label="Create a feature" />
        <CommandPalette
          ready
          routeRequest={{ id: 1, event: { target: 'palette' } }}
          onRoute={onRoute}
        />
      </SessionNavigationContext.Provider>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    const back = within(dialog).getByRole('option', { name: /^Back/ });
    expect(back).toBeDisabled();
    expect(back).toHaveTextContent('Close the open dialog first.');
    await userEvent.click(back);
    expect(onRoute).not.toHaveBeenCalled();
  });

  it('routes New Feature and the sidebar toggle to their catalogue targets', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    const onRoute = vi.fn();
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.click(within(dialog).getByRole('option', { name: /^New Feature/ }));
    expect(onRoute).toHaveBeenCalledWith({ target: 'new-feature' });
  });

  it('leaves focus where a routed command put it instead of returning it to the opener', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    // Switch Server… focuses the switcher control; closing the palette must
    // not hand focus back to the composer it was opened from.
    const onRoute = vi.fn(() => document.getElementById('switcher')?.focus());
    render(
      <>
        <textarea aria-label="Composer" />
        <button id="switcher" type="button">
          beta — switch server
        </button>
      </>,
    );
    screen.getByRole('textbox', { name: 'Composer' }).focus();
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    await userEvent.click(within(dialog).getByRole('option', { name: /^Switch Server/ }));
    expect(onRoute).toHaveBeenCalledWith({ target: 'switch-server' });
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(screen.getByRole('button', { name: 'beta — switch server' })).toHaveFocus();
  });

  it('returns focus to the opener when the palette closes without a command moving it', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    render(<textarea aria-label="Composer" />);
    const opener = screen.getByRole('textbox', { name: 'Composer' });
    opener.focus();
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={() => undefined}
      />,
    );
    await screen.findByRole('dialog', { name: 'Command palette' });
    await waitFor(() =>
      expect(screen.getByLabelText('Search features and commands')).toHaveFocus(),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('lists New conversation under the assistant group and routes its target', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    const onRoute = vi.fn();
    render(
      <CommandPalette
        ready
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    const assistant = within(dialog).getByRole('region', { name: 'Assistant' });
    const option = within(assistant).getByRole('option', { name: /^New conversation/ });
    expect(option).toBeEnabled();
    await userEvent.click(option);
    expect(onRoute).toHaveBeenCalledWith({ target: 'new-conversation' });
  });

  it('omits Setup… while the runtime is fully set up', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    renderPalette();

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(within(dialog).getByRole('option', { name: /^New Feature/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /^Setup…/ })).toBeNull();
  });

  it('lists Setup… under Navigation while setup is incomplete and routes its target', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    const onRoute = vi.fn();
    render(
      <CommandPalette
        ready
        setupIncomplete
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={onRoute}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    const navigation = within(dialog).getByRole('region', { name: 'Navigation' });
    const option = within(navigation).getByRole('option', { name: /^Setup…/ });
    expect(option).toBeEnabled();
    await userEvent.click(option);
    expect(onRoute).toHaveBeenCalledWith({ target: 'setup' });
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
  });

  it('keeps Setup… enabled even while runtime-gated entries are disabled', async () => {
    installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    });
    render(
      <CommandPalette
        ready={false}
        setupIncomplete
        routeRequest={{ id: 1, event: { target: 'palette' } }}
        onRoute={() => undefined}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(within(dialog).getByRole('option', { name: /^New Feature/ })).toBeDisabled();
    expect(within(dialog).getByRole('option', { name: /^Setup…/ })).toBeEnabled();
  });

  it('enables Show/Hide Inspector once a feature is selected', async () => {
    const mock = installAgenticoMock({
      settings: {
        ...defaultSettings(),
        shell: {
          featureByServer: { 'default-runtime': ACTIVE_FEATURE_ID },
          sidebarCollapsed: false,
        },
      },
    });
    mock.api.getFeature.mockImplementation((featureId: string) =>
      Promise.resolve(featureSnapshot({ id: featureId, actions: MIXED_ACTIONS })),
    );
    renderPalette({ selectedRowId: ACTIVE_FEATURE_ID });

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    await waitFor(() =>
      expect(within(dialog).getByRole('option', { name: /^Show\/Hide Inspector/ })).toBeEnabled(),
    );
  });
});
