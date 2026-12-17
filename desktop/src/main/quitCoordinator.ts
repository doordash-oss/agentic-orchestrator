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

import type { ServerOwnership, SupervisorLifecycle } from '../shared/ipc';
import { holdKindLabel } from '../shared/updateState';
import {
  exitLosses,
  hasLosses,
  lossConsentKeys,
  lossesCoveredBy,
  windowCloseLosses,
  type DraftLossReport,
  type DraftWindow,
} from './draftCapture';

export interface ActiveWorkCheck {
  featureIds: string[];
  /** The supervisor lifecycle is one of {@link SUPERVISOR_BUSY_LIFECYCLES}. */
  supervisorActive: boolean;
  /**
   * The supervisor is parked on the user (`waiting_permission` or
   * `waiting_question`); implies supervisorActive. Such a supervisor still
   * counts for quit and install-now, but no longer holds up an idle install.
   */
  supervisorWaiting: boolean;
  detectionFailed: boolean;
  /**
   * Repository operations the owned server reports (clones, origin checks
   * and the like). They cannot be stopped from here; an unread count is a
   * failed detection, never zero.
   */
  repositoryOperations?: number;
  /** Clones the owned server is running and uploads this process is sending. */
  transfers?: { clones: number; uploads: number };
}

export interface UnresolvedWorkItem {
  kind: 'feature' | 'supervisor' | 'detection';
  id: string;
  label: string;
  reason: string;
}

export interface StopWorkResult {
  unresolved: UnresolvedWorkItem[];
}

export type ActiveWorkDecision = 'keep-running' | 'stop-and-quit' | 'cancel';
export type StopFailureDecision = 'retry' | 'quit-anyway' | 'cancel';
export type DraftLossDecision = 'go-back' | 'retry' | 'accept';
export type WindowCloseDecision = 'keep-editing' | 'check-again' | 'discard';
export type BackgroundBundledDecision = 'stay-open' | 'show-switcher' | 'quit-anyway';
export type InterruptionDecision = 'keep-running' | 'check-again' | 'cancel' | 'quit-anyway';

/** The connected server a stop decision was made against. */
export interface RuntimeIdentity {
  serverKey: string | null;
  generation: number;
}

/**
 * What this process owns at quit, independent of the selected connection:
 * nothing (an external server or no connection, no live bundled child), a
 * bundled child it cannot inspect (connected elsewhere or not ready), or the
 * connected bundled server.
 */
export type RuntimeAssessment =
  | { kind: 'external-only' }
  | { kind: 'background-bundled'; connectedExternal: boolean }
  | { kind: 'owned'; identity: RuntimeIdentity };

export function assessRuntime(input: {
  ready: boolean;
  ownership: ServerOwnership;
  ownsChild: boolean;
  serverKey: string | null;
  generation: number;
}): RuntimeAssessment {
  if (input.ready && input.ownership === 'app-owned') {
    return {
      kind: 'owned',
      identity: { serverKey: input.serverKey, generation: input.generation },
    };
  }
  if (input.ownsChild) {
    return {
      kind: 'background-bundled',
      connectedExternal: input.ready && input.ownership === 'external',
    };
  }
  return { kind: 'external-only' };
}

export type UpdateExitDecision = { approved: true } | { approved: false; reason: string };

export interface QuitDialogOptions {
  type: 'warning' | 'error';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: true;
}

export interface QuitCoordinatorDeps<TParent> {
  detectActiveWork(): Promise<ActiveWorkCheck>;
  stopWork(active: ActiveWorkCheck): Promise<StopWorkResult>;
  showActiveWorkDialog(
    active: ActiveWorkCheck,
    parent: TParent | null,
  ): Promise<ActiveWorkDecision>;
  showStopFailureDialog(
    result: StopWorkResult,
    ownership: ServerOwnership,
    parent: TParent | null,
  ): Promise<StopFailureDecision>;
  confirmQuitAnyway(
    result: StopWorkResult,
    ownership: ServerOwnership,
    parent: TParent | null,
  ): Promise<boolean>;
  /** Keep Running: put the main window away with its work attached. */
  hide(parent: TParent | null): void;
  /** Cancel: bring the work back in front. */
  focusMainWindow(): void;
  runtimeOwnership(): ServerOwnership;
  /**
   * What this process owns right now. Hosts without it fall back to the
   * connection's ownership alone.
   */
  assessRuntime?(): RuntimeAssessment;
  /**
   * Asks every open window to capture its last edit and report unsent work.
   * Hosts without it have no local drafts to account for.
   */
  captureDrafts?(): Promise<DraftLossReport>;
  showDraftLossDialog?(report: DraftLossReport, parent: TParent | null): Promise<DraftLossDecision>;
  showWindowCloseDialog?(
    report: DraftLossReport,
    parent: TParent | null,
  ): Promise<WindowCloseDecision>;
  /** Go Back: the invoking window in front again, shown if hidden, with focus. */
  restoreInvoker?(parent: TParent | null): void;
  showBackgroundBundledDialog?(
    connectedExternal: boolean,
    parent: TParent | null,
  ): Promise<BackgroundBundledDecision>;
  confirmBundledQuitAnyway?(parent: TParent | null): Promise<boolean>;
  /** The way back to the bundled server; never switches by itself. */
  showServerSwitcher?(): void;
  showInterruptionDialog?(
    active: ActiveWorkCheck,
    parent: TParent | null,
  ): Promise<InterruptionDecision>;
  shutdown(options: { quitAnyway: boolean }): Promise<void>;
  quitApplication(): void;
  /**
   * Last resort after quitApplication() failed to end the process within the
   * watchdog window (e.g. a close handler or native teardown that never
   * completes). Optional so hosts without a hard-exit primitive keep working.
   */
  exitApplication?(): void;
  /**
   * Arms a guard that ends the process at deadlineMs without depending on
   * this thread's event loop. The shutdown bound and exit watchdog are
   * main-thread timers: once the main thread stops running callbacks, they
   * never fire, and neither does exitApplication. Optional so hosts without
   * worker threads keep the in-thread bounds only.
   */
  armHardExit?(deadlineMs: number): void;
  log?(line: string): void;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const DEFAULT_EXIT_WATCHDOG_MS = 10_000;
const DEFAULT_HARD_EXIT_MARGIN_MS = 5_000;

interface QuitCoordinatorOptions {
  /** Upper bound on deps.shutdown before quitting regardless. */
  shutdownTimeoutMs?: number;
  /** Delay after quitApplication() before exitApplication() is forced. */
  exitWatchdogMs?: number;
  /** Slack past both in-thread bounds before the off-thread guard fires. */
  hardExitMarginMs?: number;
  /**
   * Hermetic test launches (AGENTICO_E2E_USER_DATA) must never block quit on
   * a native dialog: automation cannot answer it, so every launch would leak
   * a live window. In test mode quit skips detection and dialogs entirely.
   */
  testMode?: boolean;
}

const EMPTY_CONSENT: ReadonlySet<string> = new Set();

/**
 * One quit decision at a time for every entry point (Linux main close,
 * native Quit, menu, shortcut, tray): unsent local work first, then what
 * this process owns, then the bounded shutdown. A desktop update restart
 * has its own stricter path ({@link requestUpdateExit}) that no ordinary
 * override can approve.
 */
export class QuitCoordinator<TParent = unknown> {
  /** The decision in flight; every concurrent ordinary request joins it. */
  private current: Promise<boolean> | null = null;
  private closeInFlight: Promise<boolean> | null = null;
  private forceQuit = false;

  constructor(
    private readonly deps: QuitCoordinatorDeps<TParent>,
    private readonly options: QuitCoordinatorOptions = {},
  ) {}

  shouldAllowClose(): boolean {
    return this.forceQuit;
  }

  /** A quit or update decision is being made or shutdown is underway. */
  isBusy(): boolean {
    return this.forceQuit || this.current !== null;
  }

  /**
   * Runs the full quit decision flow and reports whether an actual quit was
   * initiated (deps.shutdown ran and deps.quitApplication was called) versus
   * the app staying open (kept running, cancelled, gone back). A request
   * made while a decision is already in flight joins it: one decision, one
   * shutdown, the same answer for every caller.
   */
  requestQuitDecision(parent: TParent | null = null): Promise<boolean> {
    if (this.forceQuit) {
      return Promise.resolve(true);
    }
    if (this.current !== null) {
      return this.current;
    }
    const decision = this.runQuit(parent).finally(() => {
      if (this.current === decision) this.current = null;
    });
    this.current = decision;
    return decision;
  }

  /**
   * The desktop update's own exit: no dialogs and no overrides. It is
   * approved only when every window answered with nothing to lose, nothing
   * owned is running or unknown, and no bundled server runs behind another
   * connection. External work is never queried or touched. An ordinary quit
   * already deciding or underway supersedes it: the update stays ready and
   * nothing relaunches.
   */
  async requestUpdateExit(): Promise<UpdateExitDecision> {
    if (this.forceQuit || this.current !== null) {
      return {
        approved: false,
        reason: 'Another quit decision is in progress. The verified update stays ready.',
      };
    }
    const run = this.runUpdateExit();
    const joined = run.then((decision) => decision.approved);
    this.current = joined;
    try {
      return await run;
    } finally {
      if (this.current === joined) this.current = null;
    }
  }

  /**
   * macOS main window close: the app keeps running. Captures the last edit,
   * then closes silently when everything will be there when the window is
   * recreated; otherwise Keep Editing is the default and only an explicit
   * discard of exactly the listed edits lets the window close. Resolves true
   * when the window may close.
   */
  requestMainWindowClose(parent: TParent | null): Promise<boolean> {
    if (this.forceQuit) return Promise.resolve(true);
    // A quit decision owns the windows until it ends.
    if (this.current !== null) return Promise.resolve(false);
    if (this.closeInFlight !== null) return this.closeInFlight;
    const decision = this.runMainWindowClose(parent).finally(() => {
      this.closeInFlight = null;
    });
    this.closeInFlight = decision;
    return decision;
  }

  private async runMainWindowClose(parent: TParent | null): Promise<boolean> {
    if (this.deps.captureDrafts === undefined || this.options.testMode === true) return true;
    for (;;) {
      const losses = windowCloseLosses(await this.captureDrafts());
      if (!hasLosses(losses)) return true;
      const decision = (await this.deps.showWindowCloseDialog?.(losses, parent)) ?? 'keep-editing';
      if (decision === 'check-again') continue;
      if (decision === 'discard') {
        this.log(`window close: ${String(losses.items.length)} edit(s) explicitly discarded`);
        return true;
      }
      this.deps.restoreInvoker?.(parent);
      return false;
    }
  }

  private async runQuit(parent: TParent | null): Promise<boolean> {
    if (this.options.testMode === true) {
      await this.shutdown({ quitAnyway: true });
      return true;
    }
    // Before anything stops: what unsent local work would disappear.
    const consent = await this.draftConsent(parent, null);
    if (consent === null) return false;
    for (;;) {
      const runtime = this.assess();
      if (runtime.kind === 'external-only') {
        // Nothing here is ours to stop: never query or stop that server.
        return this.exit(parent, consent, { quitAnyway: false });
      }
      if (runtime.kind === 'background-bundled') {
        return this.backgroundBundledDecision(parent, consent, runtime.connectedExternal);
      }
      const outcome = await this.ownedDecision(parent, consent, runtime.identity);
      if (outcome !== 'server-changed') return outcome;
      this.log('server changed during the quit decision; deciding again');
    }
  }

  private async runUpdateExit(): Promise<UpdateExitDecision> {
    if (this.options.testMode === true) {
      await this.shutdown({ quitAnyway: false });
      return { approved: true };
    }
    if (this.deps.captureDrafts !== undefined) {
      const losses = exitLosses(await this.captureDrafts());
      if (losses.unchecked.length > 0) {
        return refuse('Agentico could not confirm that no unsent work would be lost.');
      }
      if (losses.items.length > 0) {
        return refuse('Unsent work would be lost by restarting. Send, save or discard it first.');
      }
    }
    const runtime = this.assess();
    if (runtime.kind === 'background-bundled') {
      return refuse(
        'The bundled runtime is still running behind another connection. Switch back to it before installing.',
      );
    }
    if (runtime.kind === 'owned') {
      const active = await this.detect();
      if (identityChanged(runtime.identity, this.assess())) {
        return refuse('The server changed while checking. Choose the install again.');
      }
      if (active.detectionFailed) {
        return refuse('Active work status could not be verified.');
      }
      if (hasActiveWork(active)) {
        return refuse('Work is running again. Choose the install again once it is finished.');
      }
    }
    await this.shutdown({ quitAnyway: false });
    return { approved: true };
  }

  /**
   * Gathers the draft-loss report and asks once when anything would be
   * lost. Returns the consent (the exact drafts and unchecked windows the
   * person accepted), or null when they went back. `prior` consent that
   * already covers every current loss is kept without asking again.
   */
  private async draftConsent(
    parent: TParent | null,
    prior: ReadonlySet<string> | null,
  ): Promise<ReadonlySet<string> | null> {
    if (this.deps.captureDrafts === undefined) return EMPTY_CONSENT;
    for (;;) {
      const losses = exitLosses(await this.captureDrafts());
      if (!hasLosses(losses)) return EMPTY_CONSENT;
      if (prior !== null && lossesCoveredBy(losses, prior)) return prior;
      const decision = (await this.deps.showDraftLossDialog?.(losses, parent)) ?? 'go-back';
      if (decision === 'retry') continue;
      if (decision === 'go-back') {
        this.deps.restoreInvoker?.(parent);
        return null;
      }
      this.log(
        `quit: possible loss accepted (${String(losses.items.length)} item(s), ${String(
          losses.unchecked.length,
        )} unchecked window(s))`,
      );
      return lossConsentKeys(losses);
    }
  }

  /** Rechecks drafts right before exit, renewing consent for new risks, then shuts down. */
  private async exit(
    parent: TParent | null,
    consent: ReadonlySet<string>,
    options: { quitAnyway: boolean },
  ): Promise<boolean> {
    const renewed = await this.draftConsent(parent, consent);
    if (renewed === null) return false;
    await this.shutdown(options);
    return true;
  }

  private async backgroundBundledDecision(
    parent: TParent | null,
    consent: ReadonlySet<string>,
    connectedExternal: boolean,
  ): Promise<boolean> {
    const decision =
      (await this.deps.showBackgroundBundledDialog?.(connectedExternal, parent)) ?? 'stay-open';
    if (decision === 'show-switcher') {
      this.deps.showServerSwitcher?.();
      return false;
    }
    if (decision === 'quit-anyway') {
      const confirmed = (await this.deps.confirmBundledQuitAnyway?.(parent)) ?? false;
      if (confirmed) return this.exit(parent, consent, { quitAnyway: true });
    }
    this.deps.restoreInvoker?.(parent);
    return false;
  }

  /**
   * The owned server is connected. Each pass reads its work fresh and
   * against the same server and connection generation. Unknown, clone,
   * upload or repository work only ever offers Keep Running, Check Again,
   * Cancel or a separately confirmed Quit Anyway. Stops go out only to work
   * the person consented to; anything new or replaced asks again first.
   */
  private async ownedDecision(
    parent: TParent | null,
    consent: ReadonlySet<string>,
    identity: RuntimeIdentity,
  ): Promise<boolean | 'server-changed'> {
    let consented: ActiveWorkCheck | null = null;
    for (;;) {
      const active = await this.detect();
      if (identityChanged(identity, this.assess())) return 'server-changed';
      if (!hasActiveWork(active)) {
        return this.exit(parent, consent, { quitAnyway: false });
      }

      if (!isStoppable(active)) {
        consented = null;
        const decision = (await this.deps.showInterruptionDialog?.(active, parent)) ?? 'cancel';
        if (decision === 'check-again') continue;
        if (decision === 'keep-running') {
          this.deps.hide(parent);
          return false;
        }
        if (decision === 'quit-anyway') {
          const confirmed = await this.deps.confirmQuitAnyway(
            { unresolved: unresolvedFromActive(active) },
            'app-owned',
            parent,
          );
          if (confirmed) return this.exit(parent, consent, { quitAnyway: true });
        }
        this.deps.focusMainWindow();
        return false;
      }

      if (consented === null || !withinConsent(active, consented)) {
        const decision = await this.deps.showActiveWorkDialog(active, parent);
        if (decision === 'keep-running') {
          this.deps.hide(parent);
          return false;
        }
        if (decision === 'cancel') {
          this.deps.focusMainWindow();
          return false;
        }
        // Consent covers this work on this server; revalidate before dispatch.
        consented = active;
        continue;
      }

      const result = await this.deps.stopWork(active);
      if (result.unresolved.length === 0) {
        return this.exit(parent, consent, { quitAnyway: false });
      }
      const ownership = this.deps.runtimeOwnership();
      const decision = await this.deps.showStopFailureDialog(result, ownership, parent);
      // Retry loops back: it checks again before sending anything.
      if (decision === 'retry') continue;
      if (decision === 'quit-anyway') {
        const confirmed = await this.deps.confirmQuitAnyway(result, ownership, parent);
        if (confirmed) return this.exit(parent, consent, { quitAnyway: true });
      }
      this.deps.focusMainWindow();
      return false;
    }
  }

  private assess(): RuntimeAssessment {
    if (this.deps.assessRuntime !== undefined) return this.deps.assessRuntime();
    return this.deps.runtimeOwnership() === 'external'
      ? { kind: 'external-only' }
      : { kind: 'owned', identity: { serverKey: null, generation: 0 } };
  }

  private async detect(): Promise<ActiveWorkCheck> {
    try {
      return await this.deps.detectActiveWork();
    } catch {
      return {
        featureIds: [],
        supervisorActive: false,
        supervisorWaiting: false,
        detectionFailed: true,
      };
    }
  }

  private async captureDrafts(): Promise<DraftLossReport> {
    try {
      return await this.deps.captureDrafts!();
    } catch (error) {
      this.log(`draft capture failed: ${describeError(error)}`);
      const unchecked: DraftWindow[] = ['main'];
      return { items: [], unchecked };
    }
  }

  /**
   * Shutdown is bounded end to end: a wedged shutdown step or a quit that
   * never reaches exit must not leave a process the user cannot close. Each
   * stage logs so a hung quit is diagnosable from the app log alone.
   */
  private async shutdown(options: { quitAnyway: boolean }): Promise<void> {
    this.forceQuit = true;
    const shutdownTimeoutMs = this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.log(`shutdown started (quitAnyway=${String(options.quitAnyway)})`);
    // Before any step runs, while this thread is provably still responsive.
    this.armHardExit(shutdownTimeoutMs);
    try {
      const outcome = await Promise.race([
        this.deps.shutdown(options).then(
          () => 'completed' as const,
          (error: unknown) => {
            this.log(`shutdown step failed: ${describeError(error)}`);
            return 'failed' as const;
          },
        ),
        new Promise<'timed-out'>((resolve) => {
          setTimeout(() => resolve('timed-out'), shutdownTimeoutMs).unref?.();
        }),
      ]);
      if (outcome === 'timed-out') {
        this.log(`shutdown exceeded ${String(shutdownTimeoutMs)}ms; quitting anyway`);
      } else {
        this.log(`shutdown ${outcome}`);
      }
    } finally {
      this.armExitWatchdog();
      this.log('requesting application quit');
      this.deps.quitApplication();
    }
  }

  private armHardExit(shutdownTimeoutMs: number): void {
    const arm = this.deps.armHardExit;
    if (arm === undefined) {
      return;
    }
    const deadlineMs =
      shutdownTimeoutMs +
      (this.options.exitWatchdogMs ?? DEFAULT_EXIT_WATCHDOG_MS) +
      (this.options.hardExitMarginMs ?? DEFAULT_HARD_EXIT_MARGIN_MS);
    try {
      arm(deadlineMs);
      this.log(`hard exit guard armed (${String(deadlineMs)}ms)`);
    } catch (error) {
      this.log(`hard exit guard failed to arm: ${describeError(error)}`);
    }
  }

  private armExitWatchdog(): void {
    const exit = this.deps.exitApplication;
    if (exit === undefined) {
      return;
    }
    const exitWatchdogMs = this.options.exitWatchdogMs ?? DEFAULT_EXIT_WATCHDOG_MS;
    setTimeout(() => {
      this.log(`process still alive ${String(exitWatchdogMs)}ms after quit; forcing exit`);
      exit();
    }, exitWatchdogMs).unref?.();
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }
}

function refuse(reason: string): UpdateExitDecision {
  return { approved: false, reason };
}

function identityChanged(identity: RuntimeIdentity, now: RuntimeAssessment): boolean {
  return (
    now.kind !== 'owned' ||
    now.identity.serverKey !== identity.serverKey ||
    now.identity.generation !== identity.generation
  );
}

/** Every remaining item is known and stoppable from here. */
export function isStoppable(active: ActiveWorkCheck): boolean {
  return (
    !active.detectionFailed &&
    (active.repositoryOperations ?? 0) === 0 &&
    (active.transfers?.clones ?? 0) === 0 &&
    (active.transfers?.uploads ?? 0) === 0
  );
}

/** Nothing in `active` lies outside the work the person agreed to stop. */
function withinConsent(active: ActiveWorkCheck, consented: ActiveWorkCheck): boolean {
  const allowed = new Set(consented.featureIds);
  return (
    active.featureIds.every((featureId) => allowed.has(featureId)) &&
    (!active.supervisorActive || consented.supervisorActive)
  );
}

/** The work a Quit Anyway leaves behind, named safely. */
export function unresolvedFromActive(active: ActiveWorkCheck): UnresolvedWorkItem[] {
  const items: UnresolvedWorkItem[] = [];
  if (active.detectionFailed) {
    items.push({
      kind: 'detection',
      id: 'active-work-detection',
      label: 'Active work check',
      reason: 'Agentico could not verify all background work.',
    });
  }
  for (const featureId of active.featureIds) {
    items.push({
      kind: 'feature',
      id: featureId,
      label: `Feature ${featureId}`,
      reason: 'Running.',
    });
  }
  if (active.supervisorActive) {
    items.push({
      kind: 'supervisor',
      id: SUPERVISOR_UNRESOLVED_ID,
      label: SUPERVISOR_UNRESOLVED_LABEL,
      reason: active.supervisorWaiting ? 'Waiting for your answer.' : 'Working.',
    });
  }
  const operations =
    (active.repositoryOperations ?? 0) +
    (active.transfers?.clones ?? 0) +
    (active.transfers?.uploads ?? 0);
  if (operations > 0) {
    items.push({
      kind: 'detection',
      id: 'repository-operations',
      label: 'Repository operations',
      reason: `${String(operations)} clone, upload or repository operation(s) in progress.`,
    });
  }
  return items;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function hasActiveWork(active: ActiveWorkCheck): boolean {
  return (
    active.detectionFailed ||
    active.featureIds.length > 0 ||
    active.supervisorActive ||
    (active.repositoryOperations ?? 0) > 0 ||
    (active.transfers?.clones ?? 0) > 0 ||
    (active.transfers?.uploads ?? 0) > 0
  );
}

/**
 * The supervisor lifecycles that count as live work for quit, install now and
 * restart-to-update on demand: a process is launching, a turn is running, or
 * a turn is parked on the user. `stopped`, `idle` and `failed` have nothing to
 * interrupt. Install when idle reads {@link supervisorBlocksIdleInstall}.
 */
export const SUPERVISOR_BUSY_LIFECYCLES: ReadonlySet<SupervisorLifecycle> = new Set([
  'starting',
  'running',
  'waiting_permission',
  'waiting_question',
]);

export function isSupervisorBusy(lifecycle: SupervisorLifecycle): boolean {
  return SUPERVISOR_BUSY_LIFECYCLES.has(lifecycle);
}

/** The busy lifecycles in which the supervisor is waiting on the user's answer. */
export function isSupervisorWaiting(lifecycle: SupervisorLifecycle): boolean {
  return lifecycle === 'waiting_permission' || lifecycle === 'waiting_question';
}

/**
 * The supervisor lifecycles that hold up an unattended (install-when-idle)
 * install: a process is launching or a turn is running. A supervisor waiting
 * on the user does not block it; the scheduled install ends it instead.
 */
export function supervisorBlocksIdleInstall(lifecycle: SupervisorLifecycle): boolean {
  return lifecycle === 'starting' || lifecycle === 'running';
}

/** The three grades tray, quit and install surfaces read the lifecycle in. */
export type SupervisorGrade = 'working' | 'waiting' | 'idle';

export function supervisorGrade(lifecycle: SupervisorLifecycle): SupervisorGrade {
  if (supervisorBlocksIdleInstall(lifecycle)) return 'working';
  if (isSupervisorWaiting(lifecycle)) return 'waiting';
  return 'idle';
}

/** The grade an active-work check implies. */
function supervisorGradeOf(active: {
  supervisorActive: boolean;
  supervisorWaiting: boolean;
}): SupervisorGrade {
  if (active.supervisorWaiting) return 'waiting';
  return active.supervisorActive ? 'working' : 'idle';
}

/**
 * The one sentence active-work summaries use for the supervisor, or null when
 * it has nothing to interrupt.
 */
export function supervisorActivitySentence(active: {
  supervisorActive: boolean;
  supervisorWaiting: boolean;
}): string | null {
  const grade = supervisorGradeOf(active);
  if (grade === 'working') return 'The supervisor is working.';
  if (grade === 'waiting') return 'The supervisor is waiting for your answer.';
  return null;
}

/** The reads active-work detection needs; structurally satisfied by the main-process services. */
export interface ActiveWorkSources {
  listFeatures(): Promise<{ features: readonly { id: string }[] }>;
  getFeature(featureId: string): Promise<{
    id: string;
    actions: readonly { id: string; enabled: boolean }[];
    autoResume?: unknown;
  }>;
  getSupervisorState(): Promise<{ lifecycle: SupervisorLifecycle }>;
}

/**
 * Authoritative active-work check: the stoppable features and the supervisor
 * lifecycle, fetched side by side. Any read that fails marks detection failed,
 * which every caller treats as potentially active.
 */
export async function detectActiveWork(sources: ActiveWorkSources): Promise<ActiveWorkCheck> {
  const [featureResult, supervisorResult] = await Promise.all([
    detectStoppableFeatures(sources),
    sources.getSupervisorState().then(
      (state) => ({
        supervisorActive: isSupervisorBusy(state.lifecycle),
        supervisorWaiting: isSupervisorWaiting(state.lifecycle),
        failed: false,
      }),
      () => ({ supervisorActive: false, supervisorWaiting: false, failed: true }),
    ),
  ]);
  return {
    featureIds: featureResult.featureIds,
    supervisorActive: supervisorResult.supervisorActive,
    supervisorWaiting: supervisorResult.supervisorWaiting,
    detectionFailed: featureResult.failed || supervisorResult.failed,
  };
}

async function detectStoppableFeatures(
  sources: ActiveWorkSources,
): Promise<{ featureIds: string[]; failed: boolean }> {
  const featureIds: string[] = [];
  let failed = false;
  try {
    const list = await sources.listFeatures();
    const snapshots = await Promise.allSettled(
      list.features.map((summary) => sources.getFeature(summary.id)),
    );
    for (const result of snapshots) {
      if (result.status === 'rejected') {
        failed = true;
        continue;
      }
      // A pending usage-limit auto-resume enables pause-stop, but nothing is
      // running and the server re-arms it on restart, so quitting must not
      // cancel it.
      if (
        result.value.autoResume === undefined &&
        result.value.actions.some((action) => action.id === 'pause-stop' && action.enabled)
      ) {
        featureIds.push(result.value.id);
      }
    }
  } catch {
    failed = true;
  }
  return { featureIds: [...new Set(featureIds)], failed };
}

export const SUPERVISOR_UNRESOLVED_ID = 'supervisor';
export const SUPERVISOR_UNRESOLVED_LABEL = 'Supervisor';
const QUIT_WORK_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_STOP_POLL_INTERVAL_MS = 250;

export interface StopActiveWorkDeps {
  /** Sends the feature's pause-stop action. */
  stopFeature(featureId: string): Promise<void>;
  /** Ends the supervisor through its existing end route. */
  endSupervisor(): Promise<void>;
  detectActiveWork(): Promise<ActiveWorkCheck>;
  featureLabel(featureId: string): string;
  /** A user-safe one-line reason for a failed stop request. */
  describeStopFailure(error: unknown): string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/**
 * Sends a stop to every active item, then re-polls until the server reports
 * nothing active or the timeout passes. Whatever is still active comes back
 * as unresolved, carrying the stop request's own failure when it had one.
 */
export async function stopActiveWork(
  active: ActiveWorkCheck,
  deps: StopActiveWorkDeps,
): Promise<StopWorkResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const stopFailures = new Map<string, string>();
  const stops = active.featureIds.map(async (featureId) => {
    try {
      await deps.stopFeature(featureId);
    } catch (error) {
      stopFailures.set(`feature:${featureId}`, deps.describeStopFailure(error));
    }
  });
  if (active.supervisorActive) {
    stops.push(
      deps.endSupervisor().catch((error: unknown) => {
        stopFailures.set(SUPERVISOR_UNRESOLVED_ID, deps.describeStopFailure(error));
      }),
    );
  }
  await Promise.all(stops);

  const deadline = now() + (deps.timeoutMs ?? QUIT_WORK_STOP_TIMEOUT_MS);
  let latest = await deps.detectActiveWork();
  while (!latest.detectionFailed && hasActiveWork(latest) && now() < deadline) {
    await sleep(deps.pollIntervalMs ?? DEFAULT_STOP_POLL_INTERVAL_MS);
    latest = await deps.detectActiveWork();
  }
  if (!hasActiveWork(latest)) {
    return { unresolved: [] };
  }

  const unresolved: UnresolvedWorkItem[] = [];
  if (latest.detectionFailed) {
    unresolved.push({
      kind: 'detection',
      id: 'active-work-detection',
      label: 'Active work check',
      reason: 'Agentico could not verify whether all work stopped.',
    });
  }
  for (const featureId of latest.featureIds) {
    unresolved.push({
      kind: 'feature',
      id: featureId,
      label: deps.featureLabel(featureId),
      reason:
        stopFailures.get(`feature:${featureId}`) ??
        'The server did not report a terminal state before the timeout.',
    });
  }
  if (latest.supervisorActive) {
    unresolved.push({
      kind: 'supervisor',
      id: SUPERVISOR_UNRESOLVED_ID,
      label: SUPERVISOR_UNRESOLVED_LABEL,
      reason:
        stopFailures.get(SUPERVISOR_UNRESOLVED_ID) ??
        'The server did not report that the supervisor stopped before the timeout.',
    });
  }
  return { unresolved };
}

export interface EndWaitingSupervisorDeps {
  /** Ends the supervisor through its existing end route. */
  endSupervisor(): Promise<void>;
  detectActiveWork(): Promise<ActiveWorkCheck>;
  /** A user-safe one-line reason for a failed end request. */
  describeStopFailure(error: unknown): string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/**
 * Ends a supervisor that is waiting on the user so a scheduled install can
 * restart without a dialog: one end request, then a re-poll, bounded like
 * {@link stopActiveWork}, until the lifecycle leaves the busy set. Reports
 * why when the end request fails or the supervisor never reports stopped.
 */
export async function endWaitingSupervisor(
  deps: EndWaitingSupervisorDeps,
): Promise<{ ended: true } | { ended: false; reason: string }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  try {
    await deps.endSupervisor();
  } catch (error) {
    return { ended: false, reason: deps.describeStopFailure(error) };
  }
  const deadline = now() + (deps.timeoutMs ?? QUIT_WORK_STOP_TIMEOUT_MS);
  let latest = await deps.detectActiveWork();
  while ((latest.detectionFailed || latest.supervisorActive) && now() < deadline) {
    await sleep(deps.pollIntervalMs ?? DEFAULT_STOP_POLL_INTERVAL_MS);
    latest = await deps.detectActiveWork();
  }
  if (latest.detectionFailed || latest.supervisorActive) {
    return {
      ended: false,
      reason: 'The server did not report that the supervisor stopped before the timeout.',
    };
  }
  return { ended: true };
}

export function shouldRequestQuitOnMainWindowClose(platform: NodeJS.Platform): boolean {
  return platform !== 'darwin';
}

export function activeWorkDialog(active: ActiveWorkCheck): QuitDialogOptions {
  const details = [
    active.detectionFailed
      ? 'Agentico could not verify all background work, so quitting is treated as potentially active.'
      : '',
    active.featureIds.length > 0
      ? `${active.featureIds.length} feature ${active.featureIds.length === 1 ? 'run is' : 'runs are'} stoppable.`
      : '',
    supervisorActivitySentence(active) ?? '',
    active.supervisorWaiting
      ? 'Stopping ends the Supervisor’s open request and any background work it started.'
      : '',
    'Keep Running hides the window and leaves work attached. Stop Work and Quit sends stop requests to exactly this work before shutdown.',
  ].filter((line) => line !== '');

  return {
    type: 'warning',
    title: 'Work is still running',
    message: 'Agentico has background work that may continue without the window.',
    detail: details.join('\n'),
    buttons: ['Keep Running', 'Stop Work and Quit', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

export function stopFailureDialog(
  result: StopWorkResult,
  ownership: ServerOwnership,
): QuitDialogOptions {
  const unresolved = result.unresolved.slice(0, 8).map((item) => `${item.label}: ${item.reason}`);
  const remaining =
    result.unresolved.length > unresolved.length
      ? [`${result.unresolved.length - unresolved.length} more item(s) unresolved.`]
      : [];
  return {
    type: 'error',
    title: 'Some work is still unresolved',
    message: 'Agentico could not confirm that every background item stopped.',
    detail: [
      ...unresolved,
      ...remaining,
      'Retry sends stop requests again after a fresh activity check. Cancel keeps Agentico open.',
      quitAnywayConsequence(ownership),
    ].join('\n'),
    buttons: ['Retry', 'Quit Anyway', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

export function quitAnywayDialog(
  result: StopWorkResult,
  ownership: ServerOwnership,
): QuitDialogOptions {
  return {
    type: 'warning',
    title: 'Quit anyway?',
    message: `${result.unresolved.length} background item ${
      result.unresolved.length === 1 ? 'was' : 'were'
    } not confirmed stopped.`,
    detail: quitAnywayConsequence(ownership),
    buttons: ['Quit Anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

function quitAnywayConsequence(ownership: ServerOwnership): string {
  if (ownership === 'app-owned') {
    return 'Quit Anyway forces the app-owned runtime to terminate; unconfirmed work may be interrupted.';
  }
  if (ownership === 'external') {
    return 'Quit Anyway exits this client only; the external runtime and any remaining work will survive client exit.';
  }
  return 'Quit Anyway exits without confirmed stops; any remaining work state could not be verified.';
}

const WINDOW_NAMES: Record<DraftWindow, string> = {
  main: 'Main window',
  settings: 'Settings window',
};

/**
 * Losses grouped by window, then workspace, naming kinds only: one line per
 * workspace, never a draft's contents. Unchecked windows are named too.
 */
export function draftLossLines(report: DraftLossReport, limit = 10): string[] {
  const groups = new Map<string, string[]>();
  for (const item of report.items) {
    const where = `${WINDOW_NAMES[item.window]} · ${item.workspace}`;
    const kind =
      item.name === null ? holdKindLabel(item.kind) : `${holdKindLabel(item.kind)} (${item.name})`;
    const kinds = groups.get(where) ?? [];
    if (!kinds.includes(kind)) kinds.push(kind);
    groups.set(where, kinds);
  }
  const lines = [...groups.entries()].map(([where, kinds]) => `${where}: ${kinds.join(', ')}`);
  const shown = lines.slice(0, limit);
  if (lines.length > shown.length) {
    shown.push(`${String(lines.length - shown.length)} more workspace(s) with unsent work.`);
  }
  for (const window of report.unchecked) {
    shown.push(`${WINDOW_NAMES[window]}: did not answer in time, so its unsent work is unknown.`);
  }
  return shown;
}

/** Full quit with unsent work: Go Back is the safe default. */
export function draftLossDialog(report: DraftLossReport): QuitDialogOptions {
  const incomplete = report.unchecked.length > 0;
  return {
    type: 'warning',
    title: 'Unsent work will be lost',
    message: incomplete
      ? 'Agentico could not check every window for unsent work.'
      : 'Quitting discards edits that have not been sent or saved.',
    detail: [
      ...draftLossLines(report),
      incomplete
        ? 'Retry checks again. Go Back keeps everything. Discard and Quit accepts that these edits may be lost and continues to quit.'
        : 'Go Back keeps everything. Discard and Quit accepts losing exactly these edits and continues to quit.',
    ].join('\n'),
    buttons: incomplete
      ? ['Go Back', 'Retry', 'Discard and Quit']
      : ['Go Back', 'Discard and Quit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function draftLossDecision(report: DraftLossReport, response: number): DraftLossDecision {
  const buttons = draftLossDialog(report).buttons;
  const label = buttons[response];
  if (label === 'Retry') return 'retry';
  if (label === 'Discard and Quit') return 'accept';
  return 'go-back';
}

/** macOS main window close with edits a recreated window would not have. */
export function windowCloseDialog(report: DraftLossReport): QuitDialogOptions {
  const incomplete = report.unchecked.length > 0;
  return {
    type: 'warning',
    title: 'Close the window and lose edits?',
    message: incomplete
      ? 'Agentico could not confirm that your latest edits will be there when the window reopens.'
      : 'These edits will not be there when the window reopens.',
    detail: [
      ...draftLossLines(report),
      'Agentico keeps running either way. Keep Editing leaves the window open.',
    ].join('\n'),
    buttons: incomplete
      ? ['Keep Editing', 'Check Again', 'Discard Edits and Close']
      : ['Keep Editing', 'Discard Edits and Close'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function windowCloseDecision(
  report: DraftLossReport,
  response: number,
): WindowCloseDecision {
  const label = windowCloseDialog(report).buttons[response];
  if (label === 'Check Again') return 'check-again';
  if (label === 'Discard Edits and Close') return 'discard';
  return 'keep-editing';
}

/** A bundled server runs behind another connection (or cannot be read). */
export function backgroundBundledDialog(connectedExternal: boolean): QuitDialogOptions {
  return {
    type: 'warning',
    title: 'The bundled server is still running',
    message: connectedExternal
      ? 'Agentico is connected to another server, but its bundled server is still running in the background.'
      : 'Agentico’s bundled server is still running but cannot be checked right now.',
    detail: [
      'Any runs or Supervisor work on the bundled server cannot be checked from here and stop when Agentico quits.',
      connectedExternal
        ? 'Work on the connected server continues; quitting only disconnects from it.'
        : '',
      'Stay Open keeps everything running. Show Server Switcher lets you switch back to the bundled server to check its work.',
    ]
      .filter((line) => line !== '')
      .join('\n'),
    buttons: ['Stay Open', 'Show Server Switcher', 'Quit Anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function backgroundBundledDecision(response: number): BackgroundBundledDecision {
  if (response === 1) return 'show-switcher';
  if (response === 2) return 'quit-anyway';
  return 'stay-open';
}

export function bundledQuitAnywayDialog(): QuitDialogOptions {
  return {
    type: 'warning',
    title: 'Quit anyway?',
    message: 'The bundled server and any work on it will stop.',
    detail:
      'Quit Anyway terminates the bundled server without checking its work; unfinished runs and Supervisor turns on it are interrupted. Work on another connected server is not affected.',
    buttons: ['Quit Anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/**
 * Work that cannot be stopped from here or could not be read: no Stop Work
 * and Quit, not even a partial one, until all of it is known and stoppable.
 */
export function interruptionDialog(active: ActiveWorkCheck): QuitDialogOptions {
  const clones = active.transfers?.clones ?? 0;
  const uploads = active.transfers?.uploads ?? 0;
  const repository = active.repositoryOperations ?? 0;
  const lines = [
    active.detectionFailed
      ? 'Agentico could not read all of the bundled server’s activity, so it is not treated as idle.'
      : '',
    clones > 0
      ? `${String(clones)} repository clone${clones === 1 ? ' is' : 's are'} still running.`
      : '',
    uploads > 0
      ? `${String(uploads)} file upload${uploads === 1 ? ' is' : 's are'} still being sent.`
      : '',
    repository > 0
      ? `${String(repository)} repository operation${repository === 1 ? ' is' : 's are'} still running.`
      : '',
    active.featureIds.length > 0
      ? `${String(active.featureIds.length)} feature ${active.featureIds.length === 1 ? 'run is' : 'runs are'} active.`
      : '',
    supervisorActivitySentence(active) ?? '',
    'Quitting now could interrupt them and leave partial results. Keep Running hides the window and lets them finish. Check Again reads the activity again.',
  ].filter((line) => line !== '');
  return {
    type: 'warning',
    title: 'Work could be interrupted',
    message: 'Agentico cannot safely stop all of this work for you.',
    detail: lines.join('\n'),
    buttons: ['Keep Running', 'Check Again', 'Cancel', 'Quit Anyway'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

export function interruptionDecision(response: number): InterruptionDecision {
  if (response === 1) return 'check-again';
  if (response === 2) return 'cancel';
  if (response === 3) return 'quit-anyway';
  return 'keep-running';
}
