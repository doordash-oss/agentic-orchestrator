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
 * The single renderer funnel every feature command flows through, whatever
 * invoked it: the ⌘K palette, the native Feature menu, or a routed menu
 * click. The mounted cockpit registers itself as the executor for the feature
 * it is showing, so a funnel invocation runs *exactly* the cockpit's own flow
 * — the same confirmation dialogs, completion preflight modals, launchers,
 * and editors its buttons open — instead of a second, drifting copy of it.
 *
 * Every invocation re-validates against the live registration and its live
 * action catalogue, so a command that raced a selection change or is no
 * longer enabled is a safe no-op rather than a mis-targeted dispatch. Exactly
 * one cockpit is mounted at a time (the shell renders one content pane), so a
 * module-level registration is the whole registry.
 */
import type {
  FeatureCommandId,
  FeatureCommandOwner,
  FeatureCommandView,
} from '../../../shared/commands';
import type { FeatureSnapshot } from '../../../shared/ipc';

/**
 * The owner a displayed command belongs to: server, feature, run, visible
 * pass and any automatic-resume schedule. A surface that showed a command
 * hands this back on activation; a different value means the owner changed
 * under the click and the command is refused, never retargeted.
 */
export function featureCommandContextOf(
  serverKey: string,
  snapshot: Pick<FeatureSnapshot, 'id' | 'activeRun' | 'activeChild' | 'autoResume'>,
): string {
  return [
    serverKey,
    snapshot.id,
    `run:${snapshot.activeRun}`,
    `pass:${snapshot.activeChild?.id ?? ''}`,
    `resume:${snapshot.autoResume?.scheduledAt ?? ''}`,
  ].join('|');
}

/** The effect-shaping facts a feature snapshot reports about its verbs. */
export function featureCommandOwnerOf(
  snapshot: Pick<FeatureSnapshot, 'autoResume' | 'failure' | 'currentPhase' | 'setup'>,
): FeatureCommandOwner {
  return {
    autoResumePending: snapshot.autoResume !== undefined,
    iterationBudgetExhausted: snapshot.failure?.code === 'iteration_budget_exhausted',
    planPhase: snapshot.currentPhase === 'Plan',
    setupFailed: snapshot.setup?.status === 'failed',
  };
}

interface FeatureCommandExecutor {
  /** The feature this executor acts on; a mismatched target is a no-op. */
  featureId: string;
  /**
   * The visible owner's verbs — label, effect, eligibility and first reason —
   * read at invocation time, never captured: staleness is the whole risk.
   * Null until the owner's snapshot has loaded.
   */
  commands(): readonly FeatureCommandView[] | null;
  /** The owner context those verbs belong to (`featureCommandContextOf`); null until loaded. */
  context?(): string | null;
  /**
   * True while a command is dispatching, a confirmation is open or the owner
   * is otherwise not ready for another one: a second invocation is refused.
   */
  busy(): boolean;
  /** Runs the cockpit's own flow for the command. */
  run(id: FeatureCommandId): void;
  /**
   * A deliberate invocation aimed at this owner did not run: the owner says
   * so beside its own status, with why, instead of failing silently.
   */
  refused?(id: FeatureCommandId, outcome: 'not-enabled' | 'changed'): void;
  /** Flips the cockpit's inspector (wide split-view pane or narrow drawer). */
  toggleInspector(): void;
}

let executor: FeatureCommandExecutor | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Registers the mounted cockpit; the returned function unregisters it. */
export function registerFeatureCommandExecutor(next: FeatureCommandExecutor): () => void {
  executor = next;
  notify();
  return () => {
    if (executor === next) {
      executor = null;
      notify();
    }
  };
}

/**
 * The mounted cockpit announces that its verbs changed (a refresh, a gate, a
 * new label), so an open palette re-reads them from the visible owner.
 */
export function notifyFeatureCommandsChanged(): void {
  notify();
}

/** Subscribes to registration and verb changes; returns the unsubscribe. */
export function subscribeFeatureCommandTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

type FeatureCommandOutcome = 'executed' | 'no-target' | 'not-enabled' | 'changed' | 'busy';

/**
 * Runs `id` against the live registration. `featureId`, when supplied, must
 * match it — that is how a menu click that raced a selection change resolves
 * to a no-op instead of acting on the feature the user just left. `effect`,
 * when supplied, is the effect the invoking surface displayed: a verb whose
 * effect changed since (Stop became Cancel auto-resume, Restart began
 * extending the budget) is refused rather than silently retargeted, and so is
 * one whose owner `context` (server, run, pass, schedule) changed.
 */
export function runFeatureCommand(
  id: FeatureCommandId,
  options: { featureId?: string; effect?: string; context?: string } = {},
): FeatureCommandOutcome {
  const target = executor;
  if (target === null) return 'no-target';
  if (options.featureId !== undefined && options.featureId !== target.featureId) {
    return 'no-target';
  }
  const refuse = (outcome: 'not-enabled' | 'changed'): FeatureCommandOutcome => {
    // Only a click aimed at this very feature is explained here.
    if (options.featureId !== undefined) target.refused?.(id, outcome);
    return outcome;
  };
  if (options.context !== undefined && options.context !== (target.context?.() ?? null)) {
    return refuse('changed');
  }
  const command = target.commands()?.find((entry) => entry.id === id);
  if (command === undefined) return refuse('not-enabled');
  if (options.effect !== undefined && options.effect !== command.effect) return refuse('changed');
  if (!command.enabled) return refuse('not-enabled');
  if (target.busy()) return 'busy';
  target.run(id);
  return 'executed';
}

/**
 * The mounted cockpit's feature and its verbs as of right now, or null when
 * none is mounted. The palette reads this when it opens so its Feature group is
 * right on the first frame, rather than a round trip later.
 */
export function activeFeatureCommandTarget(): {
  featureId: string;
  commands: readonly FeatureCommandView[] | null;
  context: string | null;
} | null {
  return executor === null
    ? null
    : {
        featureId: executor.featureId,
        commands: executor.commands(),
        context: executor.context?.() ?? null,
      };
}

/** Flips the mounted cockpit's inspector; a no-op when none is mounted. */
export function toggleActiveInspector(): boolean {
  if (executor === null) return false;
  executor.toggleInspector();
  return true;
}

let paletteOpener: ((scope: 'feature') => void) | null = null;

/** The mounted palette registers how to open itself at a group. */
export function registerFeaturePaletteOpener(open: (scope: 'feature') => void): () => void {
  paletteOpener = open;
  return () => {
    if (paletteOpener === open) paletteOpener = null;
  };
}

/** “Why unavailable?”: opens the palette at the feature commands and their reasons. */
export function openFeatureCommandReasons(): boolean {
  if (paletteOpener === null) return false;
  paletteOpener('feature');
  return true;
}
