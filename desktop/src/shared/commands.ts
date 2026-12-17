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

import type { AppRouteEvent } from './ipc';

export type CommandGroup =
  'window' | 'file' | 'navigation' | 'view' | 'attention' | 'assistant' | 'feature' | 'bulk';

type GlobalCommandId =
  | 'global.palette'
  | 'global.help'
  | 'global.show'
  | 'global.home'
  | 'global.back'
  | 'global.forward'
  | 'global.settings'
  | 'global.attention'
  | 'global.message-supervisor'
  | 'global.new-conversation'
  | 'global.recovery'
  | 'global.setup'
  | 'global.bulk'
  | 'global.quit'
  | 'global.new-feature'
  | 'global.close-window'
  | 'global.toggle-sidebar'
  | 'global.toggle-inspector'
  | 'global.switch-server';

/**
 * The per-feature action catalogue, in the order the Feature menu and the
 * palette's Feature group list it. Every id but `feature.configuration` maps
 * onto the server action catalogue entry of the same name (drop the prefix);
 * Configuration is a local editor, so it is enabled whenever a feature is
 * selected.
 */
export type FeatureCommandId =
  | 'feature.start'
  | 'feature.pause-stop'
  | 'feature.resume'
  | 'feature.retry'
  | 'feature.setup'
  | 'feature.publish'
  | 'feature.merge'
  | 'feature.mark-done'
  | 'feature.cleanup'
  | 'feature.rebase'
  | 'feature.refactor'
  | 'feature.review-feedback'
  | 'feature.configuration'
  | 'feature.restart'
  | 'feature.rewind'
  | 'feature.delete';

export type CommandId = GlobalCommandId | FeatureCommandId;

export interface CommandDescriptor {
  id: CommandId;
  label: string;
  group: CommandGroup;
  accelerator?: string;
  /**
   * A binding that differs by platform, used instead of `accelerator`: read
   * it through `commandAccelerator`, never directly.
   */
  platformAccelerator?: { mac: string; other: string };
  target?: AppRouteEvent['target'];
  /**
   * Whether the ⌘K palette lists this command. Feature commands are always
   * listed; global commands opt in, so the deliberate menu-only exclusions
   * (Show Agentico, Quit, Close Window) stay out of the palette.
   */
  paletteVisible?: boolean;
  /**
   * True when a renderer listener is also bound to this accelerator and the
   * command is a toggle, where firing twice would cancel itself out. The menu
   * item is built with `registerAccelerator: false`, which on Linux and
   * Windows displays the binding without registering it, leaving the renderer
   * as the single handler. On macOS the flag is ignored — and does not need to
   * apply, because a native menu key equivalent consumes the event, so the
   * renderer listener never sees it. Either way the toggle fires exactly once.
   */
  rendererAccelerator?: boolean;
}

export const COMMAND_CATALOGUE: readonly CommandDescriptor[] = [
  {
    id: 'global.show',
    label: 'Show Agentico',
    group: 'window',
    accelerator: 'CommandOrControl+Shift+0',
  },
  {
    id: 'global.new-feature',
    label: 'New Feature',
    group: 'file',
    accelerator: 'CommandOrControl+N',
    target: 'new-feature',
    paletteVisible: true,
  },
  {
    // The platform `close` role owns the behavior and the ⌘W binding; the
    // catalogue entry exists so the parity guard and the shortcut regression
    // can assert the item, and it is deliberately not a palette entry.
    id: 'global.close-window',
    label: 'Close Window',
    group: 'file',
    accelerator: 'CommandOrControl+W',
  },
  {
    id: 'global.palette',
    label: 'Command Palette',
    group: 'navigation',
    accelerator: 'CommandOrControl+K',
    target: 'palette',
  },
  {
    id: 'global.help',
    label: 'Keyboard shortcuts',
    group: 'navigation',
    accelerator: 'CommandOrControl+/',
    target: 'help',
    paletteVisible: true,
  },
  {
    id: 'global.home',
    // Home is the Supervisor page, the sidebar's pinned first row; the id
    // and route target are untouched so every existing dispatch path (menu,
    // palette, ⌘1) keeps working unchanged.
    label: 'Supervisor',
    group: 'navigation',
    accelerator: 'CommandOrControl+1',
    target: 'home',
    paletteVisible: true,
  },
  {
    // Session history, one stop per distinct Supervisor or feature move. The
    // renderer owns the keys (so a text field, Monaco's ⌘[ outdent and the
    // macOS aliases ⌘{ / ⌘} resolve in one place) and the menu shows the
    // binding without registering it, so one press moves exactly once.
    id: 'global.back',
    label: 'Back',
    group: 'navigation',
    platformAccelerator: { mac: 'Command+[', other: 'Alt+Left' },
    target: 'back',
    paletteVisible: true,
    rendererAccelerator: true,
  },
  {
    id: 'global.forward',
    label: 'Forward',
    group: 'navigation',
    platformAccelerator: { mac: 'Command+]', other: 'Alt+Right' },
    target: 'forward',
    paletteVisible: true,
    rendererAccelerator: true,
  },
  {
    id: 'global.settings',
    label: 'Settings',
    group: 'navigation',
    accelerator: 'CommandOrControl+,',
    target: 'settings',
    paletteVisible: true,
  },
  {
    // Pure route-and-focus: the footer switcher stays the single switcher
    // UI — the menu and palette never enumerate servers themselves.
    id: 'global.switch-server',
    label: 'Switch Server…',
    group: 'navigation',
    target: 'switch-server',
    paletteVisible: true,
  },
  {
    id: 'global.toggle-sidebar',
    label: 'Show/Hide Sidebar',
    group: 'view',
    // ⌘⌃S is the macOS convention; Linux and Windows have no Command key.
    platformAccelerator: { mac: 'Command+Control+S', other: 'CommandOrControl+Shift+S' },
    target: 'toggle-sidebar',
    paletteVisible: true,
    rendererAccelerator: true,
  },
  {
    id: 'global.toggle-inspector',
    label: 'Show/Hide Inspector',
    group: 'view',
    target: 'toggle-inspector',
    paletteVisible: true,
  },
  {
    id: 'global.attention',
    label: 'Attention',
    group: 'attention',
    accelerator: 'CommandOrControl+Shift+A',
    target: 'attention',
    paletteVisible: true,
  },
  {
    // Selects the Supervisor page and focuses its composer.
    id: 'global.message-supervisor',
    label: 'Message the supervisor',
    group: 'assistant',
    accelerator: 'CommandOrControl+Shift+M',
    target: 'supervisor',
    paletteVisible: true,
  },
  {
    // Selects the Supervisor page and asks it to start a new conversation
    // (the same handler as its toolbar button and `/new`). Deliberately no
    // accelerator.
    id: 'global.new-conversation',
    label: 'New conversation',
    group: 'assistant',
    target: 'new-conversation',
    paletteVisible: true,
  },
  {
    // Opens the Recovery sheet: the recovery workspace stacked above the bulk
    // resume/retry panel. No accelerator — ⌘⇧B below opens the same sheet with
    // the bulk preview already loading.
    id: 'global.recovery',
    label: 'Recovery',
    group: 'navigation',
    target: 'recovery',
    paletteVisible: true,
  },
  {
    // Opens the setup wizard as a sheet over the shell. Only meaningful while
    // a runtime with a ready provider is still incomplete: the palette lists
    // it and the Navigate menu enables it only then. No accelerator, so the
    // help overlay never lists it.
    id: 'global.setup',
    label: 'Setup…',
    group: 'navigation',
    target: 'setup',
    paletteVisible: true,
  },
  {
    id: 'global.bulk',
    label: 'Bulk Resume / Retry',
    group: 'bulk',
    accelerator: 'CommandOrControl+Shift+B',
    target: 'bulk',
    paletteVisible: true,
  },
  {
    id: 'global.quit',
    label: 'Quit Agentico',
    group: 'window',
    accelerator: 'CommandOrControl+Q',
  },
  // The sixteen per-feature verbs, in Feature-menu order. Labels are the
  // canonical ones every surface uses: the menu, the palette, and the
  // cockpit's own controls all say the same word for the same action. The
  // consequential verbs (Restart, Rewind, Delete) close the list as their
  // own group, set apart from the everyday ones.
  { id: 'feature.start', label: 'Start', group: 'feature' },
  { id: 'feature.pause-stop', label: 'Stop', group: 'feature' },
  { id: 'feature.resume', label: 'Resume', group: 'feature' },
  { id: 'feature.retry', label: 'Retry', group: 'feature' },
  { id: 'feature.setup', label: 'Retry setup', group: 'feature' },
  { id: 'feature.publish', label: 'Publish', group: 'feature' },
  { id: 'feature.merge', label: 'Merge', group: 'feature' },
  { id: 'feature.mark-done', label: 'Mark done', group: 'feature' },
  { id: 'feature.cleanup', label: 'Clean up', group: 'feature' },
  { id: 'feature.rebase', label: 'Rebase', group: 'feature' },
  { id: 'feature.refactor', label: 'Refactor', group: 'feature' },
  { id: 'feature.review-feedback', label: 'Address review feedback', group: 'feature' },
  { id: 'feature.configuration', label: 'Configuration', group: 'feature' },
  { id: 'feature.restart', label: 'Restart', group: 'feature' },
  { id: 'feature.rewind', label: 'Rewind', group: 'feature' },
  { id: 'feature.delete', label: 'Delete', group: 'feature' },
];

/**
 * Verbs whose effect is hard to undo: they close every menu as their own
 * group, after a separator, so they are never the item next to an everyday one.
 */
export const CONSEQUENTIAL_FEATURE_COMMANDS: ReadonlySet<FeatureCommandId> = new Set([
  'feature.restart',
  'feature.rewind',
  'feature.delete',
]);

/** Every feature command, in Feature-menu order. */
export const FEATURE_COMMANDS: readonly CommandDescriptor[] = COMMAND_CATALOGUE.filter(
  (command) => command.group === 'feature',
);

/** The Feature-menu / palette order as plain ids. */
export const FEATURE_COMMAND_IDS: readonly FeatureCommandId[] = FEATURE_COMMANDS.map(
  (command) => command.id as FeatureCommandId,
);

export function isFeatureCommandId(id: string): id is FeatureCommandId {
  return FEATURE_COMMAND_IDS.includes(id as FeatureCommandId);
}

export function commandById(id: CommandId): CommandDescriptor {
  const command = COMMAND_CATALOGUE.find((entry) => entry.id === id);
  if (command === undefined) {
    throw new Error(`Unknown command: ${id}`);
  }
  return command;
}

/**
 * The server action-catalogue id a feature command dispatches against, or
 * null for Configuration, which is a local editor with no server action.
 */
export function featureActionId(id: FeatureCommandId): string | null {
  return id === 'feature.configuration' ? null : id.slice('feature.'.length);
}

/** The action-catalogue shape both the menu summary and the palette read. */
export interface FeatureActionLike {
  id: string;
  enabled: boolean;
  disabledReasons: ReadonlyArray<{ code: string; message: string }>;
}

interface FeatureCommandState {
  enabled: boolean;
  /** The first reason, in plain language, shown wherever the verb is disabled. */
  reason?: string;
}

export const NO_ACTIVE_FEATURE_REASON = 'No feature is selected.';
export const UNAVAILABLE_ACTION_REASON = 'Action is not available.';

/**
 * Why every live verb of the visible owner is held, ahead of the catalogue:
 * the snapshot has not arrived, the data on screen may be out of date, a
 * command is already running, a sealed run is shown, or an earlier
 * operation's outcome is still being determined.
 */
export type FeatureCommandGate = 'loading' | 'stale' | 'busy' | 'sealed' | 'unresolved';

export const FEATURE_COMMAND_GATE_REASONS: Readonly<Record<FeatureCommandGate, string>> = {
  loading: 'This feature is still loading.',
  stale: 'The feature may have changed since it was last read. Refresh before acting.',
  busy: 'Another action on this feature is still running.',
  sealed: 'A sealed run is read-only. Return to current to act on the feature.',
  unresolved:
    'An earlier change to this feature has an unknown outcome. Check it again before changing it.',
};

const PREFLIGHTED_COMMANDS: ReadonlySet<FeatureCommandId> = new Set([
  'feature.publish',
  'feature.merge',
  'feature.mark-done',
  'feature.cleanup',
]);

/** Friendly copy for catalogue reasons whose server phrasing is machine-shaped. */
const CATALOGUE_REASON_COPY: Readonly<Record<string, string>> = {
  worktree_state_unknown:
    'Could not read the repository worktrees — check that they still exist and are a valid checkout.',
};

const STATUS_TOKEN_COPY: ReadonlyArray<[string, string]> = [
  ['CodeReady', 'Code ready'],
  ['SettingUpWorktrees', 'Setting up worktrees'],
];

/** One catalogue reason as every surface shows it. */
export function catalogueReasonCopy(reason: { code: string; message: string }): string {
  const copy = CATALOGUE_REASON_COPY[reason.code] ?? reason.message;
  return STATUS_TOKEN_COPY.reduce((text, [token, label]) => text.replaceAll(token, label), copy);
}

/**
 * The single enablement rule every surface reads, so the ⌘K palette and the
 * Feature menu can never disagree about a verb: no selection disables the
 * whole group with the no-active-feature reason, a selection whose snapshot
 * has not arrived yet says it is loading, and otherwise the server's action
 * catalogue decides and carries its own first disabled reason.
 */
export function featureCommandState(
  id: FeatureCommandId,
  actions: readonly FeatureActionLike[] | null,
  options: { hasSelection: boolean; gate?: FeatureCommandGate },
): FeatureCommandState {
  if (!options.hasSelection) {
    return { enabled: false, reason: NO_ACTIVE_FEATURE_REASON };
  }
  const gate = options.gate ?? (actions === null ? 'loading' : undefined);
  const actionId = featureActionId(id);
  // Configuration is a local editor: only a missing snapshot or a sealed run
  // holds it; a stale read or a running command does not.
  if (actionId === null) {
    return gate === 'loading' || gate === 'sealed'
      ? { enabled: false, reason: FEATURE_COMMAND_GATE_REASONS[gate] }
      : { enabled: true };
  }
  // The wrap-up verbs open their preflight, which reads fresh state before
  // anything can be dispatched, so a stale read alone does not hold them.
  const preflighted = gate === 'stale' && PREFLIGHTED_COMMANDS.has(id);
  if (gate !== undefined && !preflighted) {
    return { enabled: false, reason: FEATURE_COMMAND_GATE_REASONS[gate] };
  }
  const entry = actions?.find((action) => action.id === actionId);
  if (entry?.enabled === true) {
    return { enabled: true };
  }
  const first = entry?.disabledReasons[0];
  return {
    enabled: false,
    reason: first === undefined ? UNAVAILABLE_ACTION_REASON : catalogueReasonCopy(first),
  };
}

/**
 * What the visible owner implies about a verb's effect. Only facts the
 * server reported belong here: the desktop never guesses a schedule or a
 * budget.
 */
export interface FeatureCommandOwner {
  /** A usage-limit auto-resume is pending: pause-stop cancels it. */
  autoResumePending?: boolean;
  /** The run failed on its iteration budget: Retry (and Restart) extend it. */
  iterationBudgetExhausted?: boolean;
  /** The current phase is Plan, so the extension adds planning iterations too. */
  planPhase?: boolean;
  /** Durable setup failed: setup reruns it rather than running it first. */
  setupFailed?: boolean;
  gate?: FeatureCommandGate;
}

/** A feature verb as every entry point presents and dispatches it. */
export interface FeatureCommandView {
  id: FeatureCommandId;
  label: string;
  /**
   * The effect the label promises. A delayed click carries it, and the funnel
   * refuses to run a verb whose effect changed in between.
   */
  effect: string;
  enabled: boolean;
  reason?: string;
  /** What the effect adds or replaces, beside the label in the palette. */
  detail?: string;
}

export const ITERATION_BUDGET_EXTENSION = { iterations: 10, planIterations: 2 } as const;

/** "Adds 10 iterations" (plus "and 2 planning iterations" during Plan). */
export function iterationBudgetExtensionCopy(planPhase: boolean): string {
  const { iterations, planIterations } = ITERATION_BUDGET_EXTENSION;
  return planPhase
    ? `Adds ${iterations} more iterations and ${planIterations} more planning iterations.`
    : `Adds ${iterations} more iterations.`;
}

function presentation(
  id: FeatureCommandId,
  owner: FeatureCommandOwner,
): { label: string; effect: string; detail?: string } {
  const base = commandById(id).label;
  switch (id) {
    case 'feature.pause-stop':
      return owner.autoResumePending === true
        ? {
            label: 'Cancel auto-resume',
            effect: 'pause-stop:cancel-auto-resume',
            detail: 'The feature stays Interrupted until you resume it.',
          }
        : { label: base, effect: 'pause-stop:stop' };
    case 'feature.restart':
      return owner.iterationBudgetExhausted === true
        ? {
            label: base,
            effect: 'restart:extend-budget',
            detail: iterationBudgetExtensionCopy(owner.planPhase === true),
          }
        : { label: base, effect: 'restart:restart' };
    case 'feature.retry':
      if (owner.iterationBudgetExhausted === true) {
        return {
          label: 'Retry with more iterations',
          effect: 'retry:extend-budget',
          detail: iterationBudgetExtensionCopy(owner.planPhase === true),
        };
      }
      return owner.autoResumePending === true
        ? {
            label: base,
            effect: 'retry:now',
            detail: 'Retries now instead of waiting for the scheduled resume.',
          }
        : { label: base, effect: 'retry:retry' };
    case 'feature.setup':
      return owner.setupFailed === true
        ? { label: base, effect: 'setup:retry' }
        : { label: 'Run setup', effect: 'setup:run' };
    default:
      return { label: base, effect: id.slice('feature.'.length) };
  }
}

/**
 * Every feature verb for the visible owner, in Feature-menu order: the page,
 * the palette and the native menu all render these, so they agree on the
 * label, the eligibility and the first disabled reason.
 */
export function featureCommandViews(
  actions: readonly FeatureActionLike[] | null,
  owner: FeatureCommandOwner,
  options: { hasSelection: boolean },
): FeatureCommandView[] {
  return FEATURE_COMMAND_IDS.map((id) => {
    const state = featureCommandState(id, actions, {
      hasSelection: options.hasSelection,
      ...(owner.gate === undefined ? {} : { gate: owner.gate }),
    });
    const shown = presentation(id, owner);
    return {
      id,
      ...shown,
      enabled: state.enabled,
      ...(state.reason === undefined ? {} : { reason: state.reason }),
    };
  });
}

/** The compact enabled map the renderer pushes to the native menu. */
export function featureCommandEnablement(
  actions: readonly FeatureActionLike[] | null,
  options: { hasSelection: boolean },
): Record<FeatureCommandId, boolean> {
  const entries = FEATURE_COMMAND_IDS.map((id) => [
    id,
    featureCommandState(id, actions, options).enabled,
  ]);
  return Object.fromEntries(entries) as Record<FeatureCommandId, boolean>;
}

const MAC_MODIFIER_SYMBOLS: ReadonlyArray<[string, string]> = [
  ['CommandOrControl', '⌘'],
  ['CmdOrCtrl', '⌘'],
  ['Command', '⌘'],
  ['Control', '⌃'],
  ['Shift', '⇧'],
  ['Alt', '⌥'],
];

/**
 * macOS renders modifiers in a fixed order regardless of how the accelerator
 * was written — ⌃⌥⇧⌘ — so ⌘⌃S displays as "⌃ ⌘ S", the way the native menu and
 * System Settings show it. Anything not in this list is the key itself and
 * sorts last.
 */
const MAC_MODIFIER_ORDER = ['⌃', '⌥', '⇧', '⌘'];

/** The command's binding on this platform, if it has one. */
export function commandAccelerator(
  command: Pick<CommandDescriptor, 'accelerator' | 'platformAccelerator'>,
  isMac: boolean,
): string | undefined {
  if (command.platformAccelerator !== undefined) {
    return isMac ? command.platformAccelerator.mac : command.platformAccelerator.other;
  }
  return command.accelerator;
}

/**
 * True for the Show/Hide Sidebar keystroke on this platform: ⌘⌃S on macOS,
 * Ctrl+Shift+S elsewhere. Mirrors the catalogue's `platformAccelerator`.
 */
export function isSidebarToggleKey(
  event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    isComposing?: boolean;
  },
  isMac: boolean,
): boolean {
  if (event.isComposing === true || event.altKey || event.key.toLowerCase() !== 's') return false;
  return isMac
    ? event.metaKey && event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
}

/** True when `platform` (a `navigator.platform` or `process.platform` value) is macOS. */
export function isMacPlatform(platform: string): boolean {
  const lower = platform.toLowerCase();
  return lower.includes('mac') || lower === 'darwin';
}

export function displayAccelerator(accelerator: string, platform = navigator.platform): string {
  const isMac = isMacPlatform(platform);
  if (!isMac) {
    return accelerator.replace('CommandOrControl', 'Ctrl').replaceAll('+', ' ');
  }
  const rank = (token: string): number => {
    const index = MAC_MODIFIER_ORDER.indexOf(token);
    return index === -1 ? MAC_MODIFIER_ORDER.length : index;
  };
  return accelerator
    .split('+')
    .map((token) => MAC_MODIFIER_SYMBOLS.find(([name]) => name === token)?.[1] ?? token)
    .sort((left, right) => rank(left) - rank(right))
    .join(' ');
}
