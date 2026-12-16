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
 * The quit decision as one flow: unsent local work first, then what this
 * process owns, then stops only within consent, with every entry point
 * joining one decision and the update exit kept apart from ordinary quit.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  QuitCoordinator,
  assessRuntime,
  backgroundBundledDialog,
  draftLossDecision,
  draftLossDialog,
  draftLossLines,
  interruptionDialog,
  isStoppable,
  windowCloseDecision,
  windowCloseDialog,
  type ActiveWorkCheck,
  type QuitCoordinatorDeps,
  type RuntimeAssessment,
  type StopWorkResult,
} from '../quitCoordinator';
import type { DraftLossItem, DraftLossReport } from '../draftCapture';

function active(overrides: Partial<ActiveWorkCheck> = {}): ActiveWorkCheck {
  return {
    featureIds: [],
    supervisorActive: false,
    supervisorWaiting: false,
    detectionFailed: false,
    ...overrides,
  };
}

const owned = (generation = 1, serverKey = 'local'): RuntimeAssessment => ({
  kind: 'owned',
  identity: { serverKey, generation },
});

function draft(overrides: Partial<DraftLossItem> = {}): DraftLossItem {
  return {
    id: 'main:local:supervisor-message',
    window: 'main',
    workspace: 'Local runtime',
    name: null,
    kind: 'supervisor-message',
    serverKey: 'local',
    revision: 'a'.repeat(64),
    survivesWindowClose: true,
    survivesExit: false,
    orphan: false,
    ...overrides,
  };
}

const clear: DraftLossReport = { items: [], unchecked: [] };

function makeDeps(
  overrides: Partial<QuitCoordinatorDeps<string>> = {},
): QuitCoordinatorDeps<string> {
  return {
    detectActiveWork: vi.fn().mockResolvedValue(active()),
    stopWork: vi.fn().mockResolvedValue({ unresolved: [] } satisfies StopWorkResult),
    showActiveWorkDialog: vi.fn().mockResolvedValue('cancel'),
    showStopFailureDialog: vi.fn().mockResolvedValue('cancel'),
    confirmQuitAnyway: vi.fn().mockResolvedValue(false),
    hide: vi.fn(),
    focusMainWindow: vi.fn(),
    runtimeOwnership: vi.fn().mockReturnValue('app-owned'),
    assessRuntime: vi.fn().mockReturnValue(owned()),
    captureDrafts: vi.fn().mockResolvedValue(clear),
    showDraftLossDialog: vi.fn().mockResolvedValue('go-back'),
    showWindowCloseDialog: vi.fn().mockResolvedValue('keep-editing'),
    restoreInvoker: vi.fn(),
    showBackgroundBundledDialog: vi.fn().mockResolvedValue('stay-open'),
    confirmBundledQuitAnyway: vi.fn().mockResolvedValue(false),
    showServerSwitcher: vi.fn(),
    showInterruptionDialog: vi.fn().mockResolvedValue('keep-running'),
    shutdown: vi.fn().mockResolvedValue(undefined),
    quitApplication: vi.fn(),
    ...overrides,
  };
}

describe('assessRuntime', () => {
  it('separates external-only, a bundled child behind another connection, and the owned server', () => {
    const base = { serverKey: 'k', generation: 3 };
    expect(
      assessRuntime({ ...base, ready: true, ownership: 'external', ownsChild: false }),
    ).toEqual({ kind: 'external-only' });
    expect(assessRuntime({ ...base, ready: false, ownership: 'none', ownsChild: false })).toEqual({
      kind: 'external-only',
    });
    expect(assessRuntime({ ...base, ready: true, ownership: 'external', ownsChild: true })).toEqual(
      {
        kind: 'background-bundled',
        connectedExternal: true,
      },
    );
    // A live child the selected connection cannot read (not ready) is still ours.
    expect(assessRuntime({ ...base, ready: false, ownership: 'none', ownsChild: true })).toEqual({
      kind: 'background-bundled',
      connectedExternal: false,
    });
    expect(
      assessRuntime({ ...base, ready: true, ownership: 'app-owned', ownsChild: true }),
    ).toEqual({ kind: 'owned', identity: { serverKey: 'k', generation: 3 } });
  });
});

describe('unsent work before quit', () => {
  it('skips the warning when nothing would be lost', async () => {
    const deps = makeDeps();
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(true);
    expect(deps.showDraftLossDialog).not.toHaveBeenCalled();
    expect(deps.shutdown).toHaveBeenCalledWith({ quitAnyway: false });
  });

  it('treats a verified current disk copy as safe and everything else as a loss', async () => {
    const report: DraftLossReport = {
      items: [
        draft({ id: 'r', kind: 'review-edit', survivesExit: true }),
        draft({ id: 'q', kind: 'supervisor-queue' }),
      ],
      unchecked: [],
    };
    const deps = makeDeps({ captureDrafts: vi.fn().mockResolvedValue(report) });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    const shown = vi.mocked(deps.showDraftLossDialog!).mock.calls[0]![0];
    expect(shown.items.map((item) => item.id)).toEqual(['q']);
  });

  it('Go Back is safe: nothing stops, the invoking window comes back', async () => {
    const deps = makeDeps({
      captureDrafts: vi.fn().mockResolvedValue({ items: [draft()], unchecked: [] }),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(deps.restoreInvoker).toHaveBeenCalledWith('w');
    expect(deps.detectActiveWork).not.toHaveBeenCalled();
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it('Retry gathers a fresh report for a window that did not answer', async () => {
    const captureDrafts = vi
      .fn()
      .mockResolvedValueOnce({ items: [], unchecked: ['settings'] })
      .mockResolvedValue(clear);
    const deps = makeDeps({
      captureDrafts,
      showDraftLossDialog: vi.fn().mockResolvedValue('retry'),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(true);
    expect(deps.showDraftLossDialog).toHaveBeenCalledOnce();
    expect(captureDrafts).toHaveBeenCalledTimes(3); // first, retry, recheck at exit
  });

  it('accepting the loss covers those edits through exit without asking twice', async () => {
    const deps = makeDeps({
      captureDrafts: vi.fn().mockResolvedValue({ items: [draft()], unchecked: [] }),
      showDraftLossDialog: vi.fn().mockResolvedValue('accept'),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(true);
    expect(deps.showDraftLossDialog).toHaveBeenCalledOnce();
    expect(deps.shutdown).toHaveBeenCalledOnce();
  });

  it('renews consent when a new risk appears before exit', async () => {
    const newer = draft({ revision: 'b'.repeat(64) });
    const captureDrafts = vi
      .fn()
      .mockResolvedValueOnce({ items: [draft()], unchecked: [] })
      .mockResolvedValue({ items: [newer], unchecked: [] });
    const showDraftLossDialog = vi
      .fn()
      .mockResolvedValueOnce('accept')
      .mockResolvedValueOnce('go-back');
    const deps = makeDeps({ captureDrafts, showDraftLossDialog });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(showDraftLossDialog).toHaveBeenCalledTimes(2);
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it('a capture that throws names the main window unchecked instead of assuming clear', async () => {
    const deps = makeDeps({ captureDrafts: vi.fn().mockRejectedValue(new Error('gone')) });
    await new QuitCoordinator(deps).requestQuitDecision('w');
    expect(vi.mocked(deps.showDraftLossDialog!).mock.calls[0]![0].unchecked).toEqual(['main']);
  });
});

describe('what this process owns', () => {
  it('an external-only client exits without querying or stopping its server', async () => {
    const deps = makeDeps({ assessRuntime: vi.fn().mockReturnValue({ kind: 'external-only' }) });
    await expect(new QuitCoordinator(deps).requestQuitDecision(null)).resolves.toBe(true);
    expect(deps.detectActiveWork).not.toHaveBeenCalled();
    expect(deps.stopWork).not.toHaveBeenCalled();
    expect(deps.shutdown).toHaveBeenCalledWith({ quitAnyway: false });
  });

  it('a verified idle bundled runtime exits without a work prompt', async () => {
    const deps = makeDeps();
    await expect(new QuitCoordinator(deps).requestQuitDecision(null)).resolves.toBe(true);
    expect(deps.showActiveWorkDialog).not.toHaveBeenCalled();
  });

  it('a background bundled runtime defaults to staying open and never switches by itself', async () => {
    const deps = makeDeps({
      assessRuntime: vi
        .fn()
        .mockReturnValue({ kind: 'background-bundled', connectedExternal: true }),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(deps.showBackgroundBundledDialog).toHaveBeenCalledWith(true, 'w');
    expect(deps.showServerSwitcher).not.toHaveBeenCalled();
    expect(deps.detectActiveWork).not.toHaveBeenCalled();
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it('Show Server Switcher is the way back; nothing quits', async () => {
    const deps = makeDeps({
      assessRuntime: vi
        .fn()
        .mockReturnValue({ kind: 'background-bundled', connectedExternal: true }),
      showBackgroundBundledDialog: vi.fn().mockResolvedValue('show-switcher'),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(deps.showServerSwitcher).toHaveBeenCalledOnce();
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it('Quit Anyway for the background runtime needs its own confirmation', async () => {
    const declined = makeDeps({
      assessRuntime: vi
        .fn()
        .mockReturnValue({ kind: 'background-bundled', connectedExternal: true }),
      showBackgroundBundledDialog: vi.fn().mockResolvedValue('quit-anyway'),
    });
    await expect(new QuitCoordinator(declined).requestQuitDecision('w')).resolves.toBe(false);
    expect(declined.shutdown).not.toHaveBeenCalled();

    const confirmed = makeDeps({
      assessRuntime: vi
        .fn()
        .mockReturnValue({ kind: 'background-bundled', connectedExternal: true }),
      showBackgroundBundledDialog: vi.fn().mockResolvedValue('quit-anyway'),
      confirmBundledQuitAnyway: vi.fn().mockResolvedValue(true),
    });
    await expect(new QuitCoordinator(confirmed).requestQuitDecision('w')).resolves.toBe(true);
    expect(confirmed.shutdown).toHaveBeenCalledWith({ quitAnyway: true });
  });

  it('the dialog names the bundled work at risk and that external work continues', () => {
    const dialog = backgroundBundledDialog(true);
    expect(dialog.buttons).toEqual(['Stay Open', 'Show Server Switcher', 'Quit Anyway']);
    expect(dialog.defaultId).toBe(0);
    expect(dialog.detail).toContain('Work on the connected server continues');
  });
});

describe('work that cannot be stopped from here', () => {
  it('a clone, upload, repository operation or unknown check is never stoppable', () => {
    expect(isStoppable(active({ featureIds: ['f'] }))).toBe(true);
    expect(isStoppable(active({ detectionFailed: true }))).toBe(false);
    expect(isStoppable(active({ repositoryOperations: 1 }))).toBe(false);
    expect(isStoppable(active({ transfers: { clones: 1, uploads: 0 } }))).toBe(false);
    expect(isStoppable(active({ transfers: { clones: 0, uploads: 2 } }))).toBe(false);
  });

  it('withholds Stop Work and Quit, even partial stops, while a clone runs beside a feature', async () => {
    const work = active({ featureIds: ['f'], transfers: { clones: 1, uploads: 0 } });
    const deps = makeDeps({ detectActiveWork: vi.fn().mockResolvedValue(work) });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(deps.showActiveWorkDialog).not.toHaveBeenCalled();
    expect(deps.stopWork).not.toHaveBeenCalled();
    expect(deps.hide).toHaveBeenCalledWith('w');
    const dialog = interruptionDialog(work);
    expect(dialog.buttons).toEqual(['Keep Running', 'Check Again', 'Cancel', 'Quit Anyway']);
    expect(dialog.defaultId).toBe(0);
    expect(dialog.buttons).not.toContain('Stop Work and Quit');
  });

  it('Check Again reads activity freshly and offers stops once everything is known', async () => {
    const detectActiveWork = vi
      .fn()
      .mockResolvedValueOnce(active({ detectionFailed: true }))
      .mockResolvedValue(active({ featureIds: ['f'] }));
    const deps = makeDeps({
      detectActiveWork,
      showInterruptionDialog: vi.fn().mockResolvedValue('check-again'),
      showActiveWorkDialog: vi.fn().mockResolvedValue('stop-and-quit'),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(true);
    expect(deps.showInterruptionDialog).toHaveBeenCalledOnce();
    expect(deps.stopWork).toHaveBeenCalledWith(active({ featureIds: ['f'] }));
  });

  it('a detection that throws counts as unknown, never idle', async () => {
    const deps = makeDeps({ detectActiveWork: vi.fn().mockRejectedValue(new Error('down')) });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(deps.showInterruptionDialog).toHaveBeenCalledOnce();
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it('a separately confirmed Quit Anyway exits; Cancel refocuses the work', async () => {
    const work = active({ repositoryOperations: 1 });
    const cancel = makeDeps({
      detectActiveWork: vi.fn().mockResolvedValue(work),
      showInterruptionDialog: vi.fn().mockResolvedValue('cancel'),
    });
    await expect(new QuitCoordinator(cancel).requestQuitDecision('w')).resolves.toBe(false);
    expect(cancel.focusMainWindow).toHaveBeenCalledOnce();

    const force = makeDeps({
      detectActiveWork: vi.fn().mockResolvedValue(work),
      showInterruptionDialog: vi.fn().mockResolvedValue('quit-anyway'),
      confirmQuitAnyway: vi.fn().mockResolvedValue(true),
    });
    await expect(new QuitCoordinator(force).requestQuitDecision('w')).resolves.toBe(true);
    expect(force.shutdown).toHaveBeenCalledWith({ quitAnyway: true });
  });
});

describe('stops stay within consent', () => {
  it('new work after consent asks again before any stop goes out', async () => {
    const detectActiveWork = vi
      .fn()
      .mockResolvedValueOnce(active({ featureIds: ['a'] }))
      .mockResolvedValue(active({ featureIds: ['a', 'b'] }));
    const showActiveWorkDialog = vi
      .fn()
      .mockResolvedValueOnce('stop-and-quit')
      .mockResolvedValueOnce('cancel');
    const deps = makeDeps({ detectActiveWork, showActiveWorkDialog });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    expect(showActiveWorkDialog).toHaveBeenCalledTimes(2);
    expect(deps.stopWork).not.toHaveBeenCalled();
  });

  it('Retry after a partial failure targets only the remaining confirmed work', async () => {
    const detectActiveWork = vi
      .fn()
      .mockResolvedValueOnce(active({ featureIds: ['a', 'b'] }))
      .mockResolvedValueOnce(active({ featureIds: ['a', 'b'] }))
      .mockResolvedValue(active({ featureIds: ['b'] }));
    const stopWork = vi
      .fn()
      .mockResolvedValueOnce({
        unresolved: [{ kind: 'feature', id: 'b', label: 'B', reason: 'Timed out.' }],
      })
      .mockResolvedValue({ unresolved: [] });
    const deps = makeDeps({
      detectActiveWork,
      stopWork,
      showActiveWorkDialog: vi.fn().mockResolvedValue('stop-and-quit'),
      showStopFailureDialog: vi.fn().mockResolvedValue('retry'),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(true);
    expect(stopWork).toHaveBeenLastCalledWith(active({ featureIds: ['b'] }));
    expect(deps.showActiveWorkDialog).toHaveBeenCalledOnce();
  });

  it('a change of server between consent and dispatch invalidates the decision', async () => {
    const assess = vi
      .fn()
      .mockReturnValueOnce(owned(1))
      .mockReturnValueOnce(owned(1))
      .mockReturnValueOnce(owned(2))
      .mockReturnValue(owned(2));
    const deps = makeDeps({
      assessRuntime: assess,
      detectActiveWork: vi.fn().mockResolvedValue(active({ featureIds: ['a'] })),
      showActiveWorkDialog: vi
        .fn()
        .mockResolvedValueOnce('stop-and-quit')
        .mockResolvedValueOnce('cancel'),
    });
    await expect(new QuitCoordinator(deps).requestQuitDecision('w')).resolves.toBe(false);
    // Asked again on the new server; nothing went to either server.
    expect(deps.showActiveWorkDialog).toHaveBeenCalledTimes(2);
    expect(deps.stopWork).not.toHaveBeenCalled();
  });

  it('Keep Running hides the window and schedules no later exit', async () => {
    vi.useFakeTimers();
    try {
      const deps = makeDeps({
        detectActiveWork: vi.fn().mockResolvedValue(active({ featureIds: ['a'] })),
        showActiveWorkDialog: vi.fn().mockResolvedValue('keep-running'),
      });
      const coordinator = new QuitCoordinator(deps);
      await expect(coordinator.requestQuitDecision('w')).resolves.toBe(false);
      expect(deps.hide).toHaveBeenCalledWith('w');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(deps.shutdown).not.toHaveBeenCalled();
      expect(coordinator.isBusy()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('macOS main window close', () => {
  it('closes silently when everything will be there in the recreated window', async () => {
    const deps = makeDeps({
      captureDrafts: vi.fn().mockResolvedValue({
        items: [draft({ survivesWindowClose: true }), draft({ id: 's', window: 'settings' })],
        unchecked: [],
      }),
    });
    await expect(new QuitCoordinator(deps).requestMainWindowClose('w')).resolves.toBe(true);
    expect(deps.showWindowCloseDialog).not.toHaveBeenCalled();
  });

  it('defaults to Keep Editing for an edit that would be lost', async () => {
    const deps = makeDeps({
      captureDrafts: vi.fn().mockResolvedValue({
        items: [draft({ id: 'r', kind: 'review-edit', survivesWindowClose: false })],
        unchecked: [],
      }),
    });
    await expect(new QuitCoordinator(deps).requestMainWindowClose('w')).resolves.toBe(false);
    const shown = vi.mocked(deps.showWindowCloseDialog!).mock.calls[0]![0];
    expect(shown.items.map((item) => item.id)).toEqual(['r']);
    expect(deps.restoreInvoker).toHaveBeenCalledWith('w');
  });

  it('an explicit discard of exactly the listed edits lets the window close', async () => {
    const deps = makeDeps({
      captureDrafts: vi.fn().mockResolvedValue({
        items: [draft({ survivesWindowClose: false })],
        unchecked: [],
      }),
      showWindowCloseDialog: vi.fn().mockResolvedValue('discard'),
    });
    await expect(new QuitCoordinator(deps).requestMainWindowClose('w')).resolves.toBe(true);
    expect(deps.shutdown).not.toHaveBeenCalled();
  });

  it('a close during a quit decision never closes underneath it', async () => {
    let release!: () => void;
    const deps = makeDeps({
      captureDrafts: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<DraftLossReport>((resolve) => {
              release = () => resolve(clear);
            }),
        )
        .mockResolvedValue(clear),
    });
    const coordinator = new QuitCoordinator(deps);
    const quit = coordinator.requestQuitDecision('w');
    await expect(coordinator.requestMainWindowClose('w')).resolves.toBe(false);
    release();
    await expect(quit).resolves.toBe(true);
  });
});

describe('desktop update exit', () => {
  it('approves only when nothing is lost, owned or unknown', async () => {
    const deps = makeDeps();
    await expect(new QuitCoordinator(deps).requestUpdateExit()).resolves.toEqual({
      approved: true,
    });
    expect(deps.shutdown).toHaveBeenCalledWith({ quitAnyway: false });
  });

  it('an ordinary quit override can never approve it', async () => {
    const cases: Partial<QuitCoordinatorDeps<string>>[] = [
      { captureDrafts: vi.fn().mockResolvedValue({ items: [draft()], unchecked: [] }) },
      { captureDrafts: vi.fn().mockResolvedValue({ items: [], unchecked: ['settings'] }) },
      {
        assessRuntime: vi
          .fn()
          .mockReturnValue({ kind: 'background-bundled', connectedExternal: true }),
      },
      { detectActiveWork: vi.fn().mockResolvedValue(active({ detectionFailed: true })) },
      { detectActiveWork: vi.fn().mockResolvedValue(active({ repositoryOperations: 1 })) },
      { detectActiveWork: vi.fn().mockResolvedValue(active({ featureIds: ['a'] })) },
    ];
    for (const overrides of cases) {
      const deps = makeDeps({
        ...overrides,
        // Even a person who would accept every ordinary prompt.
        showDraftLossDialog: vi.fn().mockResolvedValue('accept'),
        showInterruptionDialog: vi.fn().mockResolvedValue('quit-anyway'),
        confirmQuitAnyway: vi.fn().mockResolvedValue(true),
        confirmBundledQuitAnyway: vi.fn().mockResolvedValue(true),
      });
      const decision = await new QuitCoordinator(deps).requestUpdateExit();
      expect(decision.approved).toBe(false);
      expect(deps.shutdown).not.toHaveBeenCalled();
      expect(deps.showDraftLossDialog).not.toHaveBeenCalled();
    }
  });

  it('leaves external work untouched', async () => {
    const deps = makeDeps({ assessRuntime: vi.fn().mockReturnValue({ kind: 'external-only' }) });
    await expect(new QuitCoordinator(deps).requestUpdateExit()).resolves.toEqual({
      approved: true,
    });
    expect(deps.detectActiveWork).not.toHaveBeenCalled();
  });

  it('is superseded by an ordinary quit already deciding', async () => {
    let release!: () => void;
    const deps = makeDeps({
      captureDrafts: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<DraftLossReport>((resolve) => {
              release = () => resolve(clear);
            }),
        )
        .mockResolvedValue(clear),
    });
    const coordinator = new QuitCoordinator(deps);
    const quit = coordinator.requestQuitDecision('w');
    const update = await coordinator.requestUpdateExit();
    expect(update.approved).toBe(false);
    release();
    await quit;
    expect(deps.shutdown).toHaveBeenCalledOnce();
  });
});

describe('draft dialogs', () => {
  const report: DraftLossReport = {
    items: [
      draft(),
      draft({ id: 'q', kind: 'supervisor-queue' }),
      draft({ id: 'r', kind: 'review-edit', name: 'Plan review' }),
      draft({
        id: 's',
        window: 'settings',
        workspace: 'Workspace defaults',
        kind: 'configuration-form',
      }),
    ],
    unchecked: [],
  };

  it('groups by window and workspace, naming kinds only', () => {
    const lines = draftLossLines(report);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Main window · Local runtime: /);
    expect(lines[1]).toMatch(/^Settings window · Workspace defaults: /);
    expect(lines.join('\n')).toContain('Plan review');
  });

  it('Go Back is the default; an incomplete report offers Retry and names the window', () => {
    expect(draftLossDialog(report).buttons).toEqual(['Go Back', 'Discard and Quit']);
    const incomplete = draftLossDialog({ items: [], unchecked: ['settings'] });
    expect(incomplete.buttons).toEqual(['Go Back', 'Retry', 'Discard and Quit']);
    expect(incomplete.defaultId).toBe(0);
    expect(incomplete.cancelId).toBe(0);
    expect(incomplete.detail).toContain('Settings window: did not answer in time');
    expect(draftLossDecision({ items: [], unchecked: ['settings'] }, 1)).toBe('retry');
    expect(draftLossDecision(report, 1)).toBe('accept');
    expect(draftLossDecision(report, 0)).toBe('go-back');
  });

  it('window close keeps editing by default', () => {
    const dialog = windowCloseDialog(report);
    expect(dialog.buttons[dialog.defaultId]).toBe('Keep Editing');
    expect(windowCloseDecision(report, 1)).toBe('discard');
    expect(windowCloseDecision({ items: [], unchecked: ['main'] }, 1)).toBe('check-again');
  });
});
