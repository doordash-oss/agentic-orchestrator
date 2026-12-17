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

import { FEATURE_COMMAND_GATE_REASONS } from '../../../shared/commands';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem, FeatureSnapshot } from '../../../shared/ipc';
import { featureSnapshot, installAgenticoMock, ipcError } from '../test/agenticoMock';
import { dispatchMediaChange, matchMediaState } from '../test/setup';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';
import { emptyAttentionDrafts } from './AttentionInbox';
import { FeatureCockpit } from './FeatureCockpit';
import { runFeatureCommand } from './featureCommands';
import { FEATURE_RUN_VIEW_SLOT } from './featureRunView';
import { currentResult as current } from './attention/attentionRead';

vi.mock('monaco-editor', () => ({
  editor: {
    create: vi.fn(() => ({
      dispose: vi.fn(),
      onDidChangeModelContent: vi.fn(),
      getValue: vi.fn(() => ''),
      setValue: vi.fn(),
    })),
    createModel: vi.fn(() => ({ dispose: vi.fn() })),
    createDiffEditor: vi.fn(() => ({ dispose: vi.fn(), setModel: vi.fn() })),
    setTheme: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  matchMediaState.narrowCockpit = false;
});

const FEATURE_A = 'abcd1234ef567890';
const FEATURE_B = 'bbbb1234ef567890';
const SERVER = 'server-1';

function implementing(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    status: 'Implementing',
    currentPhase: 'Implement',
    activeRun: 2,
    actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
    ...overrides,
  });
}

function installMock(snapshot = implementing()) {
  const mock = installAgenticoMock({ feature: snapshot });
  mock.api.getRun.mockImplementation(({ runNumber }: { runNumber: number }) =>
    Promise.resolve({ runNumber, artifactCount: 0, currentPhase: 'Implement' }),
  );
  mock.api.listRunSessions.mockImplementation(({ runNumber }: { runNumber: number }) =>
    Promise.resolve({ runNumber, sessions: [] }),
  );
  mock.api.listSessions.mockResolvedValue([]);
  return mock;
}

interface MountOptions {
  featureId?: string;
  attentionPreviewRequest?: { requestId: number; attentionId?: string } | null;
  attentionItems?: AttentionItem[];
}

/**
 * The shell's half of the contract: it holds the selected run per server and
 * feature and loses it on remount; the session navigation store outlives it.
 */
function mount(navigation: SessionNavigation, options: MountOptions = {}) {
  const onSelectRun = vi.fn();
  const onUiStateChange = vi.fn();
  let select: (runNumber: number | null) => void = () => {};
  function Shell(props: MountOptions) {
    const [selected, setSelected] = useState<number | null>(null);
    select = setSelected;
    return (
      <SessionNavigationContext.Provider value={navigation}>
        <FeatureCockpit
          featureId={props.featureId ?? FEATURE_A}
          serverKey={SERVER}
          titleHint="Search revamp"
          onClose={vi.fn()}
          onLoadedName={vi.fn()}
          attentionItems={props.attentionItems ?? []}
          refreshAttention={() => Promise.resolve(current([]))}
          attentionDrafts={emptyAttentionDrafts()}
          setAttentionDrafts={vi.fn()}
          attentionPreviewRequest={props.attentionPreviewRequest ?? null}
          selectedRunNumber={selected}
          onSelectRun={(runNumber) => {
            onSelectRun(runNumber);
            setSelected(runNumber);
          }}
          onUiStateChange={onUiStateChange}
        />
      </SessionNavigationContext.Provider>
    );
  }
  const view = render(<Shell {...options} />);
  return {
    onSelectRun,
    onUiStateChange,
    selectRun: (runNumber: number | null) => act(() => select(runNumber)),
    rerender: (next: MountOptions) => view.rerender(<Shell {...options} {...next} />),
    unmount: () => view.unmount(),
  };
}

const cockpit = () => screen.findByRole('region', { name: 'Feature Search revamp' });
const sealedBand = () => screen.queryByText('Sealed run · Read only');

describe('FeatureCockpit return to the right run', () => {
  it('reopens the remembered sealed run and docked inspector, independently per feature', async () => {
    const user = userEvent.setup();
    const navigation = new SessionNavigation();
    const mock = installMock();
    const first = mount(navigation);
    await cockpit();
    await user.click(await screen.findByRole('button', { name: 'Toggle inspector' }));
    expect(screen.getByRole('complementary', { name: 'Feature inspector' })).toBeInTheDocument();
    first.selectRun(1);
    await screen.findAllByText('Sealed run · Read only');
    first.unmount();

    const again = mount(navigation);
    await waitFor(() => expect(again.onSelectRun).toHaveBeenCalledWith(1));
    expect((await screen.findAllByText('Sealed run · Read only')).length).toBeGreaterThan(0);
    expect(mock.api.getRun).toHaveBeenCalledWith({ featureId: FEATURE_A, runNumber: 1 });
    await user.click(await screen.findByRole('button', { name: 'Return to current' }));
    expect(
      await screen.findByRole('complementary', { name: 'Feature inspector' }),
    ).toBeInTheDocument();
    again.unmount();

    const other = mount(navigation, { featureId: FEATURE_B });
    await cockpit();
    expect(other.onSelectRun).not.toHaveBeenCalled();
    expect(sealedBand()).not.toBeInTheDocument();
    expect(
      screen.queryByRole('complementary', { name: 'Feature inspector' }),
    ).not.toBeInTheDocument();
  });

  it('keeps the docked inspector through a narrow width without opening the drawer', async () => {
    const user = userEvent.setup();
    installMock();
    mount(new SessionNavigation());
    await cockpit();
    await user.click(await screen.findByRole('button', { name: 'Toggle inspector' }));

    act(() => dispatchMediaChange('(max-width: 900px)', true));
    expect(screen.queryByRole('dialog', { name: 'Feature inspector' })).not.toBeInTheDocument();
    act(() => dispatchMediaChange('(max-width: 900px)', false));
    expect(
      await screen.findByRole('complementary', { name: 'Feature inspector' }),
    ).toBeInTheDocument();
  });

  it('carries a focused dock into the drawer by measured space, and back on widening', async () => {
    const observers: Array<{
      node: Element | null;
      callback: (entries: Array<{ contentRect: { width: number } }>) => void;
    }> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        record: (typeof observers)[number];
        constructor(callback: (typeof observers)[number]['callback']) {
          this.record = { node: null, callback };
          observers.push(this.record);
        }
        observe(node: Element) {
          this.record.node = node;
        }
        disconnect() {}
        unobserve() {}
      },
    );
    try {
      const user = userEvent.setup();
      installMock(
        implementing({
          repoStatus: [
            { name: 'api', publishable: true, prUrl: 'https://example.test/api/pull/12' },
          ],
        }),
      );
      mount(new SessionNavigation());
      await cockpit();
      const resizeCockpit = (width: number) =>
        act(() => {
          for (const observer of observers) {
            if (observer.node?.classList.contains('cockpit')) {
              observer.callback([{ contentRect: { width } }]);
            }
          }
        });
      resizeCockpit(1200);
      await user.click(await screen.findByRole('button', { name: 'Toggle inspector' }));
      const dock = await screen.findByRole('complementary', { name: 'Feature inspector' });
      const dockControls = within(dock).queryAllByRole('button');
      expect(dockControls.length).toBeGreaterThan(0);
      dockControls[0]!.focus();
      resizeCockpit(600);
      const drawer = await screen.findByRole('dialog', { name: 'Feature inspector' });
      await waitFor(() =>
        expect(
          drawer.querySelector('[data-inspector-body]')?.contains(document.activeElement),
        ).toBe(true),
      );

      resizeCockpit(1200);
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Feature inspector' })).toBeNull(),
      );
      const restored = await screen.findByRole('complementary', { name: 'Feature inspector' });
      await waitFor(() => expect(restored.contains(document.activeElement)).toBe(true));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens no drawer on restore and returns focus to the toggle on dismissal', async () => {
    const user = userEvent.setup();
    matchMediaState.narrowCockpit = true;
    installMock();
    mount(new SessionNavigation());
    await cockpit();
    expect(screen.queryByRole('dialog', { name: 'Feature inspector' })).toBeNull();
    const toggle = await screen.findByRole('button', { name: 'Inspector' });
    await user.click(toggle);
    const drawer = await screen.findByRole('dialog', { name: 'Feature inspector' });
    // Tab wraps inside the one modal boundary.
    const close = within(drawer).getByRole('button', { name: 'Close inspector' });
    close.focus();
    await user.tab({ shift: true });
    expect(drawer.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  it('remembers the stage and preview view through a remount', async () => {
    const user = userEvent.setup();
    const navigation = new SessionNavigation();
    installMock();
    const first = mount(navigation);
    await cockpit();
    await user.click(screen.getByRole('tab', { name: 'Live' }));
    await user.click(await screen.findByRole('button', { name: 'Signal trace' }));
    first.unmount();

    mount(navigation);
    await cockpit();
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('button', { name: 'Signal trace' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('reopens a live run sealed while away read-only, with live actions off everywhere', async () => {
    const user = userEvent.setup();
    const navigation = new SessionNavigation();
    const mock = installMock();
    const first = mount(navigation);
    await cockpit();
    first.unmount();

    mock.api.getFeature.mockResolvedValue(implementing({ activeRun: 3 }));
    const again = mount(navigation);
    expect(
      await screen.findByText('This run was sealed while you were away. Showing it read-only.'),
    ).toBeInTheDocument();
    expect(again.onSelectRun).toHaveBeenCalledWith(2);
    expect(mock.api.getRun).toHaveBeenCalledWith({ featureId: FEATURE_A, runNumber: 2 });
    // Page, palette and menu: no live mutation reaches a sealed run.
    expect(screen.queryByRole('button', { name: /stop/i })).not.toBeInTheDocument();
    expect(runFeatureCommand('feature.pause-stop', { featureId: FEATURE_A })).toBe('not-enabled');
    expect(again.onUiStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ featureId: FEATURE_A }),
    );
    // Every live verb is held with the sealed-run reason; nothing is enabled.
    const sealedCommands = again.onUiStateChange.mock.lastCall![0].commands as {
      id: string;
      enabled: boolean;
      reason?: string;
    }[];
    expect(sealedCommands.every((command) => !command.enabled)).toBe(true);
    expect(sealedCommands.find((command) => command.id === 'feature.start')?.reason).toBe(
      FEATURE_COMMAND_GATE_REASONS.sealed,
    );

    await user.click(screen.getByRole('button', { name: 'Return to current' }));
    await waitFor(() => expect(sealedBand()).not.toBeInTheDocument());
    expect(
      screen.queryByText('This run was sealed while you were away. Showing it read-only.'),
    ).not.toBeInTheDocument();
    expect(runFeatureCommand('feature.pause-stop', { featureId: FEATURE_A })).toBe('executed');
  });

  it('names a remembered run whose evidence is gone and shows current work instead', async () => {
    const navigation = new SessionNavigation();
    navigation.rememberView(
      SERVER,
      { kind: 'feature', featureId: FEATURE_A },
      FEATURE_RUN_VIEW_SLOT,
      { run: 1 },
    );
    const mock = installMock();
    mock.api.getRun.mockImplementation(({ runNumber }: { runNumber: number }) =>
      runNumber === 1
        ? Promise.reject(ipcError('not_found', 'run 1 not found'))
        : Promise.resolve({ runNumber, artifactCount: 0 }),
    );
    const view = mount(navigation);

    expect(
      await screen.findByText('Run 1 is no longer available. Showing the current run.'),
    ).toBeInTheDocument();
    expect(view.onSelectRun).toHaveBeenLastCalledWith(null);
    await waitFor(() => expect(sealedBand()).not.toBeInTheDocument());
    // No other sealed run was substituted.
    expect(view.onSelectRun.mock.calls.map(([run]) => run)).toEqual([1, null]);
  });

  it('lets an explicit jump outrank the remembered run; refreshes and new items never move it', async () => {
    const navigation = new SessionNavigation();
    navigation.rememberView(
      SERVER,
      { kind: 'feature', featureId: FEATURE_A },
      FEATURE_RUN_VIEW_SLOT,
      { run: 1, surface: 'files' },
    );
    const mock = installMock();
    const reading = mount(navigation);
    await waitFor(() => expect(reading.onSelectRun).toHaveBeenCalledWith(1));
    await screen.findAllByText('Sealed run · Read only');
    const focused = document.activeElement;

    const help: AttentionItem = {
      kind: 'help',
      id: `${FEATURE_A}:help-session`,
      featureId: FEATURE_A,
      sessionId: 'help-session',
      waitingSince: '2026-07-15T10:00:00.000Z',
      prompt: 'Feature waiting for guidance.',
    };
    reading.rerender({ attentionItems: [help] });
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'feature', featureId: FEATURE_A }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(sealedBand()).toBeInTheDocument();
    expect(reading.onSelectRun).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(focused);
    reading.unmount();

    const jumped = mount(navigation, {
      attentionPreviewRequest: { requestId: 7, attentionId: help.id },
      attentionItems: [help],
    });
    await cockpit();
    await waitFor(() => expect(sealedBand()).not.toBeInTheDocument());
    expect(jumped.onSelectRun).not.toHaveBeenCalledWith(1);
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveAttribute('aria-selected', 'true');
  });

  it('offers Return to Run N beside the final result after an explicit request, revalidated on use', async () => {
    const user = userEvent.setup();
    const navigation = new SessionNavigation();
    const mock = installMock();
    const reading = mount(navigation);
    await cockpit();
    reading.selectRun(1);
    await screen.findAllByText('Sealed run · Read only');

    const help: AttentionItem = {
      kind: 'help',
      id: `${FEATURE_A}:help-session`,
      featureId: FEATURE_A,
      sessionId: 'help-session',
      waitingSince: '2026-07-15T10:00:00.000Z',
      prompt: 'Feature waiting for guidance.',
    };
    reading.rerender({
      attentionItems: [help],
      attentionPreviewRequest: { requestId: 9, attentionId: help.id },
    });
    await waitFor(() => expect(sealedBand()).not.toBeInTheDocument());
    // Not while the request still waits on the reader.
    expect(screen.queryByRole('button', { name: 'Return to Run 1' })).toBeNull();

    // The request resolves: its result keeps focus, and the way back sits beside it.
    reading.rerender({
      attentionItems: [],
      attentionPreviewRequest: { requestId: 9, attentionId: help.id },
    });
    const back = await screen.findByRole('button', { name: 'Return to Run 1' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // Never jumps back by itself.
    expect(sealedBand()).not.toBeInTheDocument();
    expect(reading.onSelectRun).toHaveBeenLastCalledWith(null);

    mock.api.getRun.mockRejectedValueOnce(ipcError('unavailable', 'offline'));
    await user.click(back);
    expect(await screen.findByText(/Run 1 couldn’t be checked/)).toBeVisible();

    const calls = mock.api.getRun.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Return to Run 1' }));
    await waitFor(() => expect(reading.onSelectRun).toHaveBeenLastCalledWith(1));
    expect(mock.api.getRun.mock.calls.length).toBeGreaterThan(calls);
    expect(mock.api.getRun).toHaveBeenCalledWith({ featureId: FEATURE_A, runNumber: 1 });
    await screen.findAllByText('Sealed run · Read only');
    expect(screen.queryByRole('button', { name: 'Return to Run 1' })).toBeNull();
  });

  it('names a run that is gone when Return to Run N is used', async () => {
    const user = userEvent.setup();
    const mock = installMock();
    const reading = mount(new SessionNavigation());
    await cockpit();
    reading.selectRun(1);
    await screen.findAllByText('Sealed run · Read only');
    const help: AttentionItem = {
      kind: 'help',
      id: `${FEATURE_A}:help-session`,
      featureId: FEATURE_A,
      sessionId: 'help-session',
      waitingSince: '2026-07-15T10:00:00.000Z',
      prompt: 'Feature waiting for guidance.',
    };
    reading.rerender({
      attentionItems: [help],
      attentionPreviewRequest: { requestId: 3, attentionId: help.id },
    });
    await waitFor(() => expect(sealedBand()).not.toBeInTheDocument());
    reading.rerender({
      attentionItems: [],
      attentionPreviewRequest: { requestId: 3, attentionId: help.id },
    });
    mock.api.getRun.mockRejectedValueOnce(ipcError('not_found', 'run 1 not found'));
    await user.click(await screen.findByRole('button', { name: 'Return to Run 1' }));
    expect(await screen.findByText('Run 1 is no longer available.')).toBeVisible();
    expect(reading.onSelectRun).toHaveBeenLastCalledWith(null);
  });

  it('restores the reading position once late content loads, and stops when the reader scrolls', async () => {
    const navigation = new SessionNavigation();
    navigation.rememberView(
      SERVER,
      { kind: 'feature', featureId: FEATURE_A },
      FEATURE_RUN_VIEW_SLOT,
      { run: 1, reading: [{ region: 'archive', top: 300 }] },
    );
    let contentHeight = 0;
    const heights = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(() => contentHeight);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    try {
      installMock();
      mount(navigation);
      await screen.findAllByText('Sealed run · Read only');
      const archive = (await cockpit()).querySelector<HTMLElement>(
        '[data-scroll-region="archive"]',
      )!;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(archive.scrollTop).toBe(0);

      contentHeight = 2000;
      await waitFor(() => expect(archive.scrollTop).toBe(300));

      // Once applied it never fights the reader.
      archive.scrollTop = 40;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(archive.scrollTop).toBe(40);
    } finally {
      heights.mockRestore();
      client.mockRestore();
    }
  });

  it('remembers where the reader scrolled for the next return', async () => {
    const navigation = new SessionNavigation();
    installMock();
    const view = mount(navigation);
    await cockpit();
    view.selectRun(1);
    await screen.findAllByText('Sealed run · Read only');
    const archive = (await cockpit()).querySelector<HTMLElement>('[data-scroll-region="archive"]')!;
    archive.scrollTop = 120;
    archive.dispatchEvent(new Event('scroll'));
    view.unmount();

    expect(
      navigation.recallView(
        SERVER,
        { kind: 'feature', featureId: FEATURE_A },
        FEATURE_RUN_VIEW_SLOT,
      ),
    ).toEqual(expect.objectContaining({ run: 1, reading: [{ region: 'archive', top: 120 }] }));
    expect(within(document.body).queryByText('Sealed run · Read only')).not.toBeInTheDocument();
  });
});

describe('FeatureCockpit rewind landing', () => {
  function rewindable(activeRun: number) {
    return implementing({
      activeRun,
      actions: [
        {
          id: 'rewind',
          enabled: true,
          disabledReasons: [],
          inputs: [{ name: 'target_phase', options: ['plan'] }],
        },
      ],
    });
  }

  async function rewindThroughDialog(activeAfter: number) {
    const user = userEvent.setup();
    const mock = installMock(rewindable(2));
    mock.api.getRewindPreview.mockResolvedValue({
      eligible: true,
      sourceRunNumber: 2,
      sourceRevision: 'rev-2',
      targetPhase: 'plan',
      effectivePhase: 'plan',
      validPhases: [{ phase: 'plan' }],
    });
    mock.api.executeRewind.mockImplementation(() => {
      mock.api.getFeature.mockResolvedValue(rewindable(activeAfter));
      return Promise.resolve({
        featureId: FEATURE_A,
        action: 'rewind',
        result: 'rewound',
        sourceRunNumber: 2,
        newRunNumber: 3,
        warnings: [],
      });
    });
    const shell = mount(new SessionNavigation());
    await cockpit();
    runFeatureCommand('feature.rewind');
    const dialog = await screen.findByRole('dialog', { name: /Rewind/ });
    await user.click(await within(dialog).findByRole('radio', { name: 'Plan' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeEnabled(),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await user.type(within(dialog).getByLabelText(/Type REWIND to confirm/), 'REWIND');
    await user.click(within(dialog).getByRole('button', { name: 'Rewind' }));
    return { user, mock, shell };
  }

  it('opens the sealed predecessor read-only through the switcher and keeps the outcome on return', async () => {
    const { user, shell } = await rewindThroughDialog(3);
    const landing = await screen.findByRole('region', {
      name: 'Rewind complete: Run 3 is current',
    });
    await user.click(within(landing).getByRole('button', { name: 'Open sealed Run 2' }));
    expect(shell.onSelectRun).toHaveBeenLastCalledWith(2);
    await screen.findAllByText('Sealed run · Read only');
    expect(screen.queryByRole('menuitem', { name: 'Rewind feature' })).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Return to current' })[0]!);
    expect(shell.onSelectRun).toHaveBeenLastCalledWith(null);
    expect(
      await screen.findByRole('region', { name: 'Rewind complete: Run 3 is current' }),
    ).toBeVisible();
  });

  it('never labels the created run current once a newer run replaced it', async () => {
    await rewindThroughDialog(5);
    expect(
      await screen.findByRole('heading', {
        name: 'Rewind created Run 3; Run 5 has replaced it since',
      }),
    ).toBeVisible();
  });
});
