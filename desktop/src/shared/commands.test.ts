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
 * The catalogue's own guarantees: palette visibility, the fifteen feature
 * verbs and their order, the shortcut regression (every pre-existing
 * accelerator still bound to its own command), and the single enablement rule
 * the Feature menu and the ⌘K palette share. The menu-side half of parity
 * lives in main/__tests__/menuTemplate.test.ts, next to the builder.
 */
import { describe, expect, it } from 'vitest';
import {
  COMMAND_CATALOGUE,
  FEATURE_COMMAND_IDS,
  NO_ACTIVE_FEATURE_REASON,
  UNAVAILABLE_ACTION_REASON,
  commandAccelerator,
  commandById,
  displayAccelerator,
  featureActionId,
  featureCommandEnablement,
  featureCommandState,
  featureCommandViews,
  FEATURE_COMMAND_GATE_REASONS,
  isFeatureCommandId,
  isSidebarToggleKey,
  type CommandId,
} from './commands';
/** The catalogue ids the palette actually builds an entry for. */
function paletteEntryIds(): string[] {
  return COMMAND_CATALOGUE.filter(
    (command) => command.group === 'feature' || command.paletteVisible === true,
  ).map((command) => command.id);
}

describe('command catalogue parity', () => {
  it('keeps the deliberate menu-only commands out of the palette', () => {
    const entries = new Set(paletteEntryIds());
    for (const id of ['global.show', 'global.quit', 'global.close-window'] as const) {
      expect(entries.has(id)).toBe(false);
    }
  });

  it('lists exactly the sixteen feature verbs in catalogue order', () => {
    expect(FEATURE_COMMAND_IDS).toEqual([
      'feature.start',
      'feature.pause-stop',
      'feature.resume',
      'feature.retry',
      'feature.setup',
      'feature.publish',
      'feature.merge',
      'feature.mark-done',
      'feature.cleanup',
      'feature.rebase',
      'feature.refactor',
      'feature.review-feedback',
      'feature.configuration',
      'feature.restart',
      'feature.rewind',
      'feature.delete',
    ]);
    expect(FEATURE_COMMAND_IDS.map((id) => commandById(id).label)).toEqual([
      'Start',
      'Stop',
      'Resume',
      'Retry',
      'Retry setup',
      'Publish',
      'Merge',
      'Mark done',
      'Clean up',
      'Rebase',
      'Refactor',
      'Address review feedback',
      'Configuration',
      'Restart',
      'Rewind',
      'Delete',
    ]);
  });

  it('labels the ⌘1 home command "Supervisor", keeping its id, accelerator and home target', () => {
    expect(commandById('global.home')).toEqual({
      id: 'global.home',
      label: 'Supervisor',
      group: 'navigation',
      accelerator: 'CommandOrControl+1',
      target: 'home',
      paletteVisible: true,
    });
  });

  it('offers Recovery as a palette-visible navigation command with no accelerator', () => {
    const recovery = commandById('global.recovery');
    expect(recovery).toEqual({
      id: 'global.recovery',
      label: 'Recovery',
      group: 'navigation',
      target: 'recovery',
      paletteVisible: true,
    });
    // ⌘⇧B keeps opening the same sheet through the bulk route.
    expect(commandById('global.bulk').target).toBe('bulk');
  });

  it('offers New conversation as a palette-visible assistant command with no accelerator', () => {
    expect(commandById('global.new-conversation')).toEqual({
      id: 'global.new-conversation',
      label: 'New conversation',
      group: 'assistant',
      target: 'new-conversation',
      paletteVisible: true,
    });
  });

  it('offers Setup… as a palette-visible navigation command with no accelerator', () => {
    expect(commandById('global.setup')).toEqual({
      id: 'global.setup',
      label: 'Setup…',
      group: 'navigation',
      target: 'setup',
      paletteVisible: true,
    });
  });

  it('maps every feature command onto its server action, except the local editor', () => {
    expect(featureActionId('feature.pause-stop')).toBe('pause-stop');
    expect(featureActionId('feature.review-feedback')).toBe('review-feedback');
    expect(featureActionId('feature.configuration')).toBeNull();
    expect(isFeatureCommandId('feature.rewind')).toBe(true);
    expect(isFeatureCommandId('global.home')).toBe(false);
  });
});

describe('accelerator regression', () => {
  // Every accelerator that existed before the menu bar grew, plus ⌘N —
  // asserted as binding-to-command, not merely present somewhere.
  const EXPECTED: ReadonlyArray<[CommandId, string]> = [
    ['global.show', 'CommandOrControl+Shift+0'],
    ['global.palette', 'CommandOrControl+K'],
    ['global.help', 'CommandOrControl+/'],
    ['global.home', 'CommandOrControl+1'],
    ['global.settings', 'CommandOrControl+,'],
    ['global.attention', 'CommandOrControl+Shift+A'],
    ['global.message-supervisor', 'CommandOrControl+Shift+M'],
    ['global.bulk', 'CommandOrControl+Shift+B'],
    ['global.quit', 'CommandOrControl+Q'],
    ['global.close-window', 'CommandOrControl+W'],
    ['global.new-feature', 'CommandOrControl+N'],
  ];

  it('keeps every accelerator bound to its own command', () => {
    for (const [id, accelerator] of EXPECTED) {
      expect(commandById(id).accelerator, `${id} lost its accelerator`).toBe(accelerator);
    }
  });

  it('binds no accelerator twice', () => {
    const bound = COMMAND_CATALOGUE.filter((command) => command.accelerator !== undefined).map(
      (command) => command.accelerator,
    );
    expect(new Set(bound).size).toBe(bound.length);
  });

  it('binds no accelerator twice on either platform', () => {
    for (const isMac of [true, false]) {
      const bound = COMMAND_CATALOGUE.map((command) => commandAccelerator(command, isMac)).filter(
        (accelerator) => accelerator !== undefined,
      );
      expect(new Set(bound).size, `duplicate binding with isMac=${isMac}`).toBe(bound.length);
    }
  });

  it('shows the sidebar toggle with keys each platform has', () => {
    const sidebar = commandById('global.toggle-sidebar');
    expect(displayAccelerator(commandAccelerator(sidebar, true)!, 'MacIntel')).toBe('⌃ ⌘ S');
    expect(displayAccelerator(commandAccelerator(sidebar, false)!, 'Linux x86_64')).toBe(
      'Ctrl Shift S',
    );
    // No non-Mac label may name a Command key a Linux keyboard lacks.
    for (const command of COMMAND_CATALOGUE) {
      const accelerator = commandAccelerator(command, false);
      if (accelerator === undefined) continue;
      expect(displayAccelerator(accelerator, 'Linux x86_64'), command.id).not.toMatch(/Command/);
    }
  });

  it('matches the sidebar keystroke per platform', () => {
    const key = { key: 's', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(isSidebarToggleKey({ ...key, metaKey: true, ctrlKey: true }, true)).toBe(true);
    expect(isSidebarToggleKey({ ...key, key: 'S', ctrlKey: true, shiftKey: true }, false)).toBe(
      true,
    );
    expect(isSidebarToggleKey({ ...key, metaKey: true, ctrlKey: true }, false)).toBe(false);
    expect(isSidebarToggleKey({ ...key, ctrlKey: true }, false)).toBe(false);
    expect(
      isSidebarToggleKey({ ...key, ctrlKey: true, shiftKey: true, isComposing: true }, false),
    ).toBe(false);
  });

  it('renders macOS modifiers as symbols and other platforms as words', () => {
    // macOS always shows Control ahead of Command, however the accelerator is written.
    expect(displayAccelerator('Command+Control+S', 'MacIntel')).toBe('⌃ ⌘ S');
    expect(displayAccelerator('Command+Shift+Alt+A', 'MacIntel')).toBe('⌥ ⇧ ⌘ A');
    expect(displayAccelerator('CommandOrControl+N', 'MacIntel')).toBe('⌘ N');
    expect(displayAccelerator('CommandOrControl+N', 'Linux x86_64')).toBe('Ctrl N');
  });
});

describe('featureCommandState', () => {
  const actions = [
    { id: 'start', enabled: true, disabledReasons: [] },
    {
      id: 'pause-stop',
      enabled: false,
      disabledReasons: [{ code: 'not_running', message: 'nothing is running' }],
    },
  ];

  it('disables the whole group with the no-active-feature reason when nothing is selected', () => {
    for (const id of FEATURE_COMMAND_IDS) {
      expect(featureCommandState(id, null, { hasSelection: false })).toEqual({
        enabled: false,
        reason: NO_ACTIVE_FEATURE_REASON,
      });
    }
  });

  it('says the feature is loading while a selected feature has no snapshot yet', () => {
    expect(featureCommandState('feature.start', null, { hasSelection: true })).toEqual({
      enabled: false,
      reason: FEATURE_COMMAND_GATE_REASONS.loading,
    });
  });

  it('holds every live verb with a plain reason while stale, busy or sealed', () => {
    for (const gate of ['stale', 'busy', 'sealed'] as const) {
      expect(featureCommandState('feature.start', actions, { hasSelection: true, gate })).toEqual({
        enabled: false,
        reason: FEATURE_COMMAND_GATE_REASONS[gate],
      });
    }
    // The local editor is only held by a missing snapshot or a sealed run.
    expect(
      featureCommandState('feature.configuration', actions, { hasSelection: true, gate: 'stale' }),
    ).toEqual({ enabled: true });
    expect(
      featureCommandState('feature.configuration', actions, { hasSelection: true, gate: 'busy' }),
    ).toEqual({ enabled: true });
  });

  it('gives the first catalogue reason in friendly copy', () => {
    const reasons = [
      {
        id: 'start',
        enabled: false,
        disabledReasons: [
          { code: 'worktree_state_unknown', message: 'worktree_state_unknown: raw' },
          { code: 'second', message: 'never shown' },
        ],
      },
      {
        id: 'merge',
        enabled: false,
        disabledReasons: [{ code: 'status', message: 'feature must be CodeReady' }],
      },
    ];
    expect(featureCommandState('feature.start', reasons, { hasSelection: true }).reason).toMatch(
      /^Could not read the repository worktrees/,
    );
    expect(featureCommandState('feature.merge', reasons, { hasSelection: true }).reason).toBe(
      'feature must be Code ready',
    );
  });

  it('mirrors the action catalogue and carries its first disabled reason', () => {
    expect(featureCommandState('feature.start', actions, { hasSelection: true })).toEqual({
      enabled: true,
    });
    expect(featureCommandState('feature.pause-stop', actions, { hasSelection: true })).toEqual({
      enabled: false,
      reason: 'nothing is running',
    });
    // A verb the server never offered for this feature is unavailable, not absent.
    expect(featureCommandState('feature.merge', actions, { hasSelection: true })).toEqual({
      enabled: false,
      reason: UNAVAILABLE_ACTION_REASON,
    });
  });

  it('enables Configuration whenever a feature is selected', () => {
    expect(featureCommandState('feature.configuration', actions, { hasSelection: true })).toEqual({
      enabled: true,
    });
    expect(featureCommandState('feature.configuration', null, { hasSelection: true })).toEqual({
      enabled: false,
      reason: FEATURE_COMMAND_GATE_REASONS.loading,
    });
  });

  it('builds the pushed enabled map over every verb', () => {
    const map = featureCommandEnablement(actions, { hasSelection: true });
    expect(Object.keys(map).sort()).toEqual([...FEATURE_COMMAND_IDS].sort());
    expect(map['feature.start']).toBe(true);
    expect(map['feature.pause-stop']).toBe(false);
    expect(map['feature.configuration']).toBe(true);
  });
});

describe('featureCommandViews', () => {
  const actions = [
    { id: 'pause-stop', enabled: true, disabledReasons: [] },
    { id: 'retry', enabled: true, disabledReasons: [] },
    { id: 'restart', enabled: true, disabledReasons: [] },
    { id: 'setup', enabled: false, disabledReasons: [{ code: 'x', message: 'no setup work' }] },
  ];
  const view = (
    owner: Parameters<typeof featureCommandViews>[1],
    id: (typeof FEATURE_COMMAND_IDS)[number],
  ) =>
    featureCommandViews(actions, owner, { hasSelection: true }).find((entry) => entry.id === id)!;

  it('lists every verb in menu order with the catalogue labels by default', () => {
    const views = featureCommandViews(actions, {}, { hasSelection: true });
    expect(views.map((entry) => entry.id)).toEqual(FEATURE_COMMAND_IDS);
    expect(view({}, 'feature.pause-stop')).toMatchObject({
      label: 'Stop',
      effect: 'pause-stop:stop',
    });
    expect(view({}, 'feature.retry')).toMatchObject({ label: 'Retry', effect: 'retry:retry' });
    expect(view({}, 'feature.setup')).toMatchObject({
      label: 'Run setup',
      enabled: false,
      reason: 'no setup work',
    });
  });

  it('names the effect a pending auto-resume gives Stop and Retry', () => {
    expect(view({ autoResumePending: true }, 'feature.pause-stop')).toMatchObject({
      label: 'Cancel auto-resume',
      effect: 'pause-stop:cancel-auto-resume',
      detail: 'The feature stays Interrupted until you resume it.',
    });
    expect(view({ autoResumePending: true }, 'feature.retry')).toMatchObject({
      label: 'Retry',
      effect: 'retry:now',
      detail: 'Retries now instead of waiting for the scheduled resume.',
    });
  });

  it('states the actual budget increase, planning iterations only during Plan', () => {
    expect(view({ iterationBudgetExhausted: true }, 'feature.retry')).toMatchObject({
      label: 'Retry with more iterations',
      effect: 'retry:extend-budget',
      detail: 'Adds 10 more iterations.',
    });
    expect(view({ iterationBudgetExhausted: true, planPhase: true }, 'feature.retry').detail).toBe(
      'Adds 10 more iterations and 2 more planning iterations.',
    );
    expect(view({ iterationBudgetExhausted: true }, 'feature.restart')).toMatchObject({
      label: 'Restart',
      effect: 'restart:extend-budget',
    });
  });

  it('calls a failed setup Retry setup', () => {
    expect(view({ setupFailed: true }, 'feature.setup')).toMatchObject({
      label: 'Retry setup',
      effect: 'setup:retry',
    });
  });

  it('keeps labels steady while a gate holds the verbs', () => {
    const held = view({ autoResumePending: true, gate: 'busy' }, 'feature.pause-stop');
    expect(held).toMatchObject({
      label: 'Cancel auto-resume',
      enabled: false,
      reason: FEATURE_COMMAND_GATE_REASONS.busy,
    });
  });
});
