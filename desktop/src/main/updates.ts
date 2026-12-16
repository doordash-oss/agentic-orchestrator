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
 * Main-process desktop update coordinator. Feed access, version comparison,
 * verified-action state, active-work decisions, and native restart control all
 * stay here; the renderer sees only the redacted UpdateState.
 */
import {
  createHash,
  createPublicKey,
  verify as verifyDetachedSignatureBytes,
  type KeyObject,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  UpdateDraftHold,
  UpdateImpact,
  UpdateInstallNowRequest,
  UpdatePackageFormat,
  UpdateRuntime,
  UpdateState,
} from '../shared/ipc';
import { buildCanonicalError, redactText } from '../shared/errors';
import type { DiagnosticsService } from './diagnostics';
import { supervisorActivitySentence } from './quitCoordinator';
import { defined } from '../shared/defined';

const REPO_API = 'https://api.github.com/repos/doordash-oss/agentic-orchestrator/releases';
const RELEASE_NOTES = 'https://github.com/doordash-oss/agentic-orchestrator/releases';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_JITTER_MS = 20 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
const DOWNLOAD_PROGRESS_NOTIFY_MS = 250;
const MAX_RELEASE_BYTES = 1024 * 1024;
const MAX_RELEASE_ENVELOPE_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const TRUSTED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
// Trust root for signed release metadata. The matching private key lives only
// with the release operator (see desktop/scripts/release-sign.mjs); it is
// never committed or handed to CI. Rotating it means shipping a release whose
// app embeds the new public key.
const RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAhuVYcgW0zOV+M0/dJ/b+KjDBUijMv3ieZCwJB7RIhdU=
-----END PUBLIC KEY-----`;

// Public half of the committed test fixture key (test/e2e/helpers/
// update-fixtures.ts). Only trusted when AGENTICO_UPDATE_FIXTURE routes the
// feed to a local fixture — never for real GitHub Releases traffic.
export const FIXTURE_RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAmhM+TNlJSPzGSFwd/DakW3G6MzxCpouletrsW4WAezE=
-----END PUBLIC KEY-----`;

export interface UpdateActiveWork {
  featureCount: number;
  /** The supervisor is starting, running, or waiting on a permission or question. */
  supervisorActive: boolean;
  /** The supervisor is waiting on a permission or question; implies supervisorActive. */
  supervisorWaiting: boolean;
  detectionFailed: boolean;
  /**
   * Which runtime a desktop restart touches; omitted means the connected
   * app-owned runtime. External work is never stopped or waited for.
   */
  runtime?: UpdateRuntime;
  /** Clones, uploads, origin checks and other operations that must finish. */
  protectedOperations?: number;
}

export interface VerifiedUpdatePackage {
  packageFormat: UpdatePackageFormat;
  packagePath: string;
  targetVersion: string;
}

interface UpdateCoordinatorOptions {
  currentVersion: string;
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  packageFormat?: UpdatePackageFormat;
  userDataDir: string;
  diagnostics?: DiagnosticsService;
  fetch?: typeof fetch;
  releasePublicKey?: string | KeyObject;
  canInstallInApp?: boolean;
  now?: () => Date;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  onStateChanged?: (state: UpdateState) => void;
  detectActiveWork(): Promise<UpdateActiveWork>;
  stopActiveWork(active: UpdateActiveWork): Promise<{ stopped: boolean; message?: string }>;
  /**
   * Ends a supervisor that is waiting on the user, for a scheduled install
   * that fires while it waits, and resolves once it reports stopped. A
   * failure postpones the restart; the update stays staged.
   */
  endWaitingSupervisor(): Promise<{ ended: boolean; message?: string }>;
  restart(update: VerifiedUpdatePackage): Promise<void> | void;
  /**
   * Unsent local work a restart would lose, across both windows and retained
   * workspace state. A rejection is an incomplete check and holds the restart.
   */
  detectDraftHolds?(): Promise<UpdateDraftHold[]>;
}

/**
 * Sentinel a `restart` implementation throws to signal that the app is not
 * actually quitting right now — e.g. the user chose Keep Running at the
 * quit-consent dialog — as distinct from a genuine install failure.
 * `restart` must throw this (rather than performing the on-disk swap) before
 * an affirmed quit, so the update stays staged with nothing on disk changed:
 * the swap is only safe to run once quitting is confirmed, since it is the
 * one signal that the process will not be torn down mid-install.
 */
const DEFAULT_POSTPONED_MESSAGE = 'Restart was postponed; the update remains staged.';

export class UpdateRestartPostponedError extends Error {
  /** Why the update exit was refused, when the caller knows; shown to the person. */
  readonly reason: string | null;

  constructor(message = DEFAULT_POSTPONED_MESSAGE) {
    super(message);
    this.name = 'UpdateRestartPostponedError';
    this.reason = message === DEFAULT_POSTPONED_MESSAGE ? null : message;
  }
}

interface ReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

interface ReleaseCandidate {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  html_url: string;
  assets: ReleaseAsset[];
}

interface SelectedAsset {
  packageAsset: ReleaseAsset;
  releaseEnvelopeAsset?: ReleaseAsset;
  signatureAsset?: ReleaseAsset;
}

type FetchHeaders = Record<string, string>;

/** The catalog codes a failed update state can carry, one per failure stage. */
type UpdateFailureCode =
  | 'E_UPDATE_NOT_READY'
  | 'E_UPDATE_CONSENT_REQUIRED'
  | 'E_UPDATE_RELEASE_VERSION_INVALID'
  | 'E_UPDATE_DOWNGRADE_REJECTED'
  | 'E_UPDATE_ASSET_UNAVAILABLE'
  | 'E_UPDATE_CHECK_FAILED'
  | 'E_UPDATE_DOWNLOAD_FAILED'
  | 'E_UPDATE_SIGNATURE_FAILED'
  | 'E_UPDATE_INSTALL_FAILED';

interface VerifiedMetadata {
  packageSha256: string;
  releaseEnvelopeAsset: string;
  releaseEnvelopeSha256: string;
  signatureAsset: string;
}

interface StagedPackageMetadata {
  tag: string;
  package: string;
  releaseEnvelope: string;
  releaseEnvelopeSha256: string;
  signature: string;
  packageSha256: string;
}

interface ReleaseEnvelopeArtifact {
  name: string;
  sha256: string;
  size: number;
}

interface ReleaseEnvelope {
  schema_version: number;
  tag: string;
  version: string;
  commit: string;
  artifacts: ReleaseEnvelopeArtifact[];
}

export class UpdateCoordinator {
  private state: UpdateState;
  private inFlight: Promise<UpdateState> | null = null;
  private scheduledInstallInFlight: Promise<UpdateState> | null = null;
  /** One install decision at a time across both windows and idle callbacks. */
  private dispatchInFlight: Promise<UpdateState> | null = null;
  /**
   * Bumped whenever Install when idle consent is granted or withdrawn. An
   * idle callback that began under an older grant never installs.
   */
  private consentGeneration = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stagedPackage: VerifiedUpdatePackage | null = null;

  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly packageFormat: UpdatePackageFormat;
  private readonly releasePublicKey: string | KeyObject;
  private readonly canInstallInApp: boolean;

  constructor(private readonly options: UpdateCoordinatorOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.setTimer = options.setTimeout ?? setTimeout;
    this.clearTimer = options.clearTimeout ?? clearTimeout;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.packageFormat =
      options.packageFormat ?? detectPackageFormat(this.platform, {}, process.execPath);
    this.releasePublicKey = options.releasePublicKey ?? RELEASE_PUBLIC_KEY;
    this.canInstallInApp = options.canInstallInApp ?? this.packageFormat !== 'deb';
    this.state = {
      status: 'idle',
      currentVersion: stripLeadingV(options.currentVersion),
      packageFormat: this.packageFormat,
      signatureStatus: 'unknown',
      nextCheckAt: this.nextCheckAt(this.nextCheckDelayMs()).toISOString(),
      message: options.isPackaged
        ? 'Update checks will run after the runtime is ready.'
        : 'Development builds are not updated in place.',
      guidance: options.isPackaged
        ? undefined
        : ['Pull the source checkout and rebuild, or install a signed desktop package.'],
    };
  }

  getState(): UpdateState {
    return this.state;
  }

  async refreshActiveWorkSummary(): Promise<UpdateState> {
    if (!isInstallable(this.state)) {
      return this.state;
    }
    const active = await this.readActivity();
    if (!isInstallable(this.state)) return this.state;
    const activeWorkSummary = installSurfaceSummary(active);
    const impact = impactOf(active);
    // Unchanged readings stay quiet: a window refreshing on the change
    // event must not trigger another one.
    if (
      activeWorkSummary === this.state.activeWorkSummary &&
      JSON.stringify(impact) === JSON.stringify(this.state.impact)
    ) {
      return this.state;
    }
    this.state = { ...this.state, activeWorkSummary, impact };
    this.notify();
    return this.state;
  }

  startAutomaticChecks(): void {
    if (!this.options.isPackaged) {
      return;
    }
    if (this.timer !== null) {
      return;
    }
    void this.checkNow();
    this.scheduleNext();
  }

  stopAutomaticChecks(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  checkNow(): Promise<UpdateState> {
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    // Installation already started: a check cannot change its outcome.
    if (this.state.status === 'installing') {
      return Promise.resolve(this.state);
    }
    const scheduled =
      this.state.status === 'scheduled' && this.stagedPackage !== null
        ? { ...this.stagedPackage, consent: this.consentGeneration }
        : null;
    this.inFlight = this.performCheck()
      .then(() => {
        if (scheduled !== null) this.reconcileConsentAfterCheck(scheduled);
        this.notify();
        return this.state;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  installWhenIdle(): Promise<UpdateState> {
    return this.dispatch(() => this.performInstallWhenIdle());
  }

  private async performInstallWhenIdle(): Promise<UpdateState> {
    if (!isInstallable(this.state)) {
      return this.fail('E_UPDATE_NOT_READY');
    }
    if (this.state.status === 'scheduled') {
      return this.state;
    }
    const active = await this.readActivity();
    if (!isInstallable(this.state)) return this.state;
    if (runtimeOf(active) === 'background-bundled') {
      return this.holdReady(active, BACKGROUND_BUNDLED_MESSAGE);
    }
    if (!blocksIdleInstall(active)) {
      const holds = await this.readDraftHolds();
      if (holds !== null && holds.length === 0) {
        return this.applyStagedUpdate({ endWaitingSupervisor: active.supervisorWaiting });
      }
      // Drafts at the moment of choosing: wait for them like busy work.
    }
    this.consentGeneration += 1;
    this.state = {
      ...this.state,
      status: 'scheduled',
      activeWorkSummary: activeSummary(active),
      impact: impactOf(active),
      holds: undefined,
      withdrawn: undefined,
      message: 'Update installation is scheduled for the next idle window.',
    };
    this.options.diagnostics?.record('update', 'info', this.state.message);
    this.notify();
    return this.state;
  }

  reconcileScheduledInstall(): Promise<UpdateState> {
    if (this.state.status !== 'scheduled' || !isInstallable(this.state)) {
      return Promise.resolve(this.state);
    }
    if (this.scheduledInstallInFlight !== null) {
      return this.scheduledInstallInFlight;
    }
    this.scheduledInstallInFlight = this.performScheduledInstallReconciliation().finally(() => {
      this.scheduledInstallInFlight = null;
    });
    return this.scheduledInstallInFlight;
  }

  /**
   * Withdraws Install when idle consent while it is still waiting. The
   * verified download stays ready; once installation has begun the actual
   * state is reported instead.
   */
  cancelScheduledInstall(): Promise<UpdateState> {
    if (this.state.status !== 'scheduled') {
      return Promise.resolve(this.state);
    }
    this.consentGeneration += 1;
    this.state = {
      ...this.state,
      status: 'ready',
      withdrawn: undefined,
      message: 'Install when idle was cancelled. The verified update stays ready.',
    };
    this.options.diagnostics?.record('update', 'info', this.state.message);
    this.notify();
    return Promise.resolve(this.state);
  }

  installNow(request: UpdateInstallNowRequest): Promise<UpdateState> {
    return this.dispatch(() => this.performInstallNow(request));
  }

  private async performInstallNow(request: UpdateInstallNowRequest): Promise<UpdateState> {
    if (!request.consent) {
      return this.fail('E_UPDATE_CONSENT_REQUIRED');
    }
    if (!isInstallable(this.state)) {
      return this.fail('E_UPDATE_NOT_READY');
    }
    const active = await this.readActivity();
    if (runtimeOf(active) === 'background-bundled') {
      return this.holdReady(active, BACKGROUND_BUNDLED_MESSAGE);
    }
    if ((active.protectedOperations ?? 0) > 0 && runtimeOf(active) !== 'external') {
      return this.holdReady(
        active,
        'Repository operations must finish before installing. Install when idle waits for them.',
      );
    }
    const stoppable = blocksImmediateInstall(active);
    if (stoppable && (!request.stopActiveWork || !impactOf(active).verified)) {
      this.state = {
        ...this.state,
        activeWorkSummary: activeSummary(active),
        impact: impactOf(active),
        message: 'Active work must be stopped before installing now.',
      };
      this.options.diagnostics?.record('update', 'warn', this.state.message);
      this.notify();
      return this.state;
    }
    // Drafts are checked before anything is stopped, never after.
    const held = await this.holdForDrafts();
    if (held !== null) return held;
    if (request.stopActiveWork && stoppable) {
      const result = await this.options.stopActiveWork(active);
      if (!result.stopped) {
        this.state = {
          ...this.state,
          status: 'ready',
          activeWorkSummary: activeSummary(active),
          message: result.message ?? 'Active work could not be stopped safely. Retry or cancel.',
        };
        this.options.diagnostics?.record('update', 'warn', this.state.message);
        this.notify();
        return this.state;
      }
    }
    return this.applyStagedUpdate();
  }

  /**
   * Reads the unsent-work holds again after one was returned to, copied or
   * discarded. Never installs: once nothing holds, the package stays ready
   * and the person chooses an install again. No-op while nothing is held.
   */
  refreshDraftHolds(): Promise<UpdateState> {
    if (this.state.holds === undefined || this.state.status !== 'ready') {
      return Promise.resolve(this.state);
    }
    return this.dispatch(async () => {
      if (this.state.holds === undefined || this.state.status !== 'ready') return this.state;
      const holds = await this.readDraftHolds();
      if (holds !== null && holds.length === 0) {
        this.state = {
          ...this.state,
          holds: undefined,
          message: 'Nothing holds the restart now. Choose an install again when you are ready.',
        };
      } else {
        this.state = {
          ...this.state,
          holds: holds ?? this.state.holds,
          message:
            holds === null
              ? 'Agentico could not confirm that no unsent work would be lost. The update stays ready.'
              : 'Unsent work would be lost by restarting. Send, save or discard it, then choose again.',
        };
      }
      this.notify();
      return this.state;
    });
  }

  restartToUpdate(): Promise<UpdateState> {
    if (this.state.status === 'installing') {
      return Promise.resolve(this.state);
    }
    return this.dispatch(() => this.performRestartToUpdate());
  }

  private async performRestartToUpdate(): Promise<UpdateState> {
    if (!isInstallable(this.state)) {
      return this.fail('E_UPDATE_NOT_READY');
    }
    const active = await this.readActivity();
    if (runtimeOf(active) === 'background-bundled') {
      return this.holdReady(active, BACKGROUND_BUNDLED_MESSAGE);
    }
    if (blocksImmediateInstall(active)) {
      return this.holdReady(active, 'Active work must be stopped before installing now.');
    }
    const held = await this.holdForDrafts();
    if (held !== null) return held;
    return this.applyStagedUpdate();
  }

  /** Repeated input from either window joins the decision already running. */
  private dispatch(run: () => Promise<UpdateState>): Promise<UpdateState> {
    if (this.dispatchInFlight !== null) return this.dispatchInFlight;
    this.dispatchInFlight = run().finally(() => {
      this.dispatchInFlight = null;
    });
    return this.dispatchInFlight;
  }

  private async readActivity(): Promise<UpdateActiveWork> {
    try {
      return await this.options.detectActiveWork();
    } catch {
      return UNVERIFIED_ACTIVE_WORK;
    }
  }

  /** Null when the check itself could not complete. */
  private async readDraftHolds(): Promise<UpdateDraftHold[] | null> {
    if (this.options.detectDraftHolds === undefined) return [];
    try {
      return await this.options.detectDraftHolds();
    } catch {
      return null;
    }
  }

  /**
   * Holds an install for unsent work: the package stays ready, any idle
   * consent is withdrawn, and the holds are named without their contents.
   * Returns null when nothing holds the install.
   */
  private async holdForDrafts(): Promise<UpdateState | null> {
    const holds = await this.readDraftHolds();
    if (holds !== null && holds.length === 0) return null;
    const wasScheduled = this.state.status === 'scheduled';
    const message =
      holds === null
        ? 'Agentico could not confirm that no unsent work would be lost. The update stays ready.'
        : 'Unsent work would be lost by restarting. Send, save or discard it, then choose again.';
    if (wasScheduled) this.consentGeneration += 1;
    this.state = {
      ...this.state,
      status: 'ready',
      holds: holds ?? [],
      ...(wasScheduled ? { withdrawn: `Install when idle was withdrawn. ${message}` } : {}),
      message,
    };
    this.options.diagnostics?.record('update', 'info', 'Update restart held for unsent work.');
    this.notify();
    return this.state;
  }

  /** Keeps the verified package ready, withdrawing any idle consent. */
  private holdReady(active: UpdateActiveWork, message: string): UpdateState {
    const wasScheduled = this.state.status === 'scheduled';
    if (wasScheduled) this.consentGeneration += 1;
    this.state = {
      ...this.state,
      status: 'ready',
      activeWorkSummary: activeSummary(active),
      impact: impactOf(active),
      ...(wasScheduled ? { withdrawn: `Install when idle was withdrawn. ${message}` } : {}),
      message,
    };
    this.options.diagnostics?.record('update', 'warn', message);
    this.notify();
    return this.state;
  }

  /**
   * After a check that began while Install when idle was waiting: the same
   * verified package keeps its consent; anything else withdraws it and says
   * why. Consent never moves to a newer package.
   */
  private reconcileConsentAfterCheck(scheduled: VerifiedUpdatePackage & { consent: number }): void {
    if (scheduled.consent !== this.consentGeneration) return;
    const same =
      this.state.status === 'ready' &&
      this.stagedPackage !== null &&
      this.stagedPackage.packagePath === scheduled.packagePath &&
      this.stagedPackage.targetVersion === scheduled.targetVersion;
    if (same) {
      this.state = {
        ...this.state,
        status: 'scheduled',
        message: 'Update installation is scheduled for the next idle window.',
      };
      return;
    }
    this.consentGeneration += 1;
    const reason =
      this.state.status === 'ready' || this.state.status === 'available'
        ? `A newer package (${this.state.targetVersion ?? 'unknown'}) replaced the scheduled one.`
        : this.state.status === 'failed'
          ? 'The update check or verification failed.'
          : 'The scheduled package is no longer the current verified update.';
    this.state = {
      ...this.state,
      withdrawn: `Install when idle was withdrawn. ${reason} Choose again to install.`,
    };
    this.options.diagnostics?.record('update', 'info', 'Scheduled update consent withdrawn.');
  }

  /**
   * Restarts into the staged update. A scheduled install that found the
   * supervisor waiting on the user ends it first, so the restart's quit
   * decision sees nothing to ask about; a failed end postpones the restart.
   */
  private async applyStagedUpdate(
    options: { endWaitingSupervisor?: boolean } = {},
  ): Promise<UpdateState> {
    if (!isInstallable(this.state) || this.stagedPackage === null) {
      return this.fail('E_UPDATE_NOT_READY');
    }
    const readyState = this.state;
    this.state = {
      ...this.state,
      status: 'installing',
      message: 'Restarting to apply the verified update.',
      activeWorkSummary: undefined,
      holds: undefined,
      withdrawn: undefined,
    };
    this.options.diagnostics?.record('update', 'info', this.state.message);
    this.notify();
    try {
      if (options.endWaitingSupervisor === true) {
        const ended = await this.options
          .endWaitingSupervisor()
          .catch((error: unknown) => ({ ended: false, message: safeMessage(error) }));
        if (!ended.ended) {
          this.options.diagnostics?.record(
            'update',
            'warn',
            'The waiting supervisor could not be ended for the scheduled install.',
            ended.message,
          );
          throw new UpdateRestartPostponedError();
        }
      }
      await this.options.restart(this.stagedPackage);
    } catch (error) {
      if (error instanceof UpdateRestartPostponedError) {
        this.state = {
          ...readyState,
          status: 'ready',
          activeWorkSummary: undefined,
          ...(readyState.status === 'scheduled'
            ? { withdrawn: 'Install when idle was postponed. Choose again to install.' }
            : {}),
          message:
            error.reason === null
              ? 'Restart was postponed. The verified update remains staged and ready to install.'
              : `Restart was postponed. ${error.reason} The verified update remains staged and ready to install.`,
        };
        this.consentGeneration += 1;
        this.options.diagnostics?.record('update', 'info', this.state.message);
        this.notify();
        return this.state;
      }
      this.state = { ...readyState, status: 'ready' };
      this.consentGeneration += 1;
      this.fail(
        'E_UPDATE_INSTALL_FAILED',
        {
          guidance: ['Retry the install from the Updates pane, or open the release notes.'],
        },
        {
          underlying: error,
        },
      );
      this.options.diagnostics?.record('update', 'warn', this.state.message, safeMessage(error));
    }
    return this.state;
  }

  private async performCheck(): Promise<UpdateState> {
    // A check is the only path out of a failed state, and the canonical error
    // is present exactly while the status is failed, so it is dropped here
    // and never rides a later non-failed state through a spread.
    if (!this.options.isPackaged) {
      this.state = {
        ...this.state,
        status: 'current',
        checkedAt: this.now().toISOString(),
        message: 'Development builds are not updated in place.',
        guidance: ['Pull the source checkout and rebuild, or install a signed desktop package.'],
        error: undefined,
      };
      return this.state;
    }

    this.state = {
      ...this.state,
      status: 'checking',
      checkedAt: this.now().toISOString(),
      message: 'Checking the stable GitHub Releases feed.',
      error: undefined,
      // A stale verdict from an earlier check must not classify this check's
      // failures: the signature status is re-earned by this check's own
      // verification (and preserved by fail() from the throw site on).
      signatureStatus: 'unknown',
    };
    this.options.diagnostics?.record('update', 'info', this.state.message);

    try {
      const latest = await this.fetchLatestStableRelease();
      const current = parseSemver(this.state.currentVersion);
      const target = parseSemver(latest.tag_name);
      if (target === null || current === null) {
        return this.fail('E_UPDATE_RELEASE_VERSION_INVALID');
      }
      const versionComparison = compareSemver(target, current);
      if (versionComparison < 0) {
        return this.fail('E_UPDATE_DOWNGRADE_REJECTED', { releaseNotesUrl: latest.html_url });
      }
      if (versionComparison === 0) {
        this.stagedPackage = null;
        this.state = {
          ...this.state,
          status: 'current',
          signatureStatus: 'unknown',
          targetVersion: undefined,
          releaseNotesUrl: latest.html_url,
          message: 'Agentico is up to date.',
          guidance: undefined,
        };
        return this.state;
      }

      const selected = selectAsset(
        latest.assets,
        this.arch,
        this.packageFormat,
        stripLeadingV(latest.tag_name),
      );
      if (selected === null) {
        return this.fail('E_UPDATE_ASSET_UNAVAILABLE', {
          targetVersion: stripLeadingV(latest.tag_name),
          releaseNotesUrl: latest.html_url,
          guidance: ['Open the release notes to choose a signed artifact manually.'],
        });
      }
      const metadata = await this.verifyReleaseMetadata(latest, selected);
      if (metadata === null) {
        this.state = {
          ...this.state,
          status: 'available',
          targetVersion: stripLeadingV(latest.tag_name),
          releaseNotesUrl: latest.html_url,
          signatureStatus: 'unknown',
          message: 'An update is available, but the signed release envelope is incomplete.',
          guidance: ['Open the release notes to choose a signed artifact manually.'],
        };
        return this.state;
      }

      if (this.packageFormat === 'deb') {
        this.stagedPackage = null;
        this.state = {
          ...this.state,
          status: 'available',
          targetVersion: stripLeadingV(latest.tag_name),
          releaseNotesUrl: latest.html_url,
          signatureStatus: 'verified',
          message: 'A verified DEB update is available.',
          guidance: [
            'DEB installs are updated by the package manager, not by in-app replacement.',
            `Download the DEB, ${metadata.releaseEnvelopeAsset}, and ${metadata.signatureAsset} from the GitHub release.`,
            `Install with: sudo apt install ./${selected.packageAsset.name}`,
          ],
        };
        return this.state;
      }

      if (!this.canInstallInApp) {
        this.stagedPackage = null;
        const guidance =
          this.packageFormat === 'macos'
            ? [
                'This macOS application location cannot be safely replaced in app.',
                `Download ${selected.packageAsset.name}, ${metadata.releaseEnvelopeAsset}, and ${metadata.signatureAsset} from the GitHub release.`,
                'Verify the signed release envelope before installing the DMG manually.',
              ]
            : [
                'This AppImage location cannot be safely replaced in app.',
                `Download ${selected.packageAsset.name}, ${metadata.releaseEnvelopeAsset}, and ${metadata.signatureAsset} from the GitHub release.`,
                'Verify the signed release envelope before replacing the AppImage manually.',
              ];
        this.state = {
          ...this.state,
          status: 'available',
          targetVersion: stripLeadingV(latest.tag_name),
          releaseNotesUrl: latest.html_url,
          signatureStatus: 'verified',
          message: 'A verified update is available for manual signed installation.',
          guidance,
        };
        return this.state;
      }

      const packagePath =
        (await this.tryResumeStagedPackage(latest, selected, metadata)) ??
        (await this.downloadAndStagePackage(latest, selected, metadata));
      this.stagedPackage = {
        packageFormat: this.packageFormat,
        packagePath,
        targetVersion: stripLeadingV(latest.tag_name),
      };
      this.state = {
        ...this.state,
        status: 'ready',
        targetVersion: stripLeadingV(latest.tag_name),
        releaseNotesUrl: latest.html_url,
        signatureStatus: 'verified',
        progress: undefined,
        message: 'A verified update is downloaded and ready to install.',
        guidance: undefined,
        holds: undefined,
        ...(await this.installSurfaceActivity()),
      };
      return this.state;
    } catch (error) {
      // The throw site left its stage on the state: a failed signature check,
      // a download that died mid-transfer, or the check itself.
      const code: UpdateFailureCode =
        this.state.signatureStatus === 'failed'
          ? 'E_UPDATE_SIGNATURE_FAILED'
          : this.state.status === 'downloading'
            ? 'E_UPDATE_DOWNLOAD_FAILED'
            : 'E_UPDATE_CHECK_FAILED';
      return this.fail(code, {}, { underlying: error });
    } finally {
      this.scheduleNext();
    }
  }

  private async fetchLatestStableRelease(): Promise<ReleaseCandidate> {
    const json = await fetchJson(this.fetchImpl, REPO_API, MAX_RELEASE_BYTES);
    const releases = Array.isArray(json) ? json : [json];
    const candidates = releases
      .map(parseReleaseCandidate)
      .filter((r): r is ReleaseCandidate => r !== null);
    const stable = candidates
      .filter(
        (release) =>
          !release.draft && !release.prerelease && parseSemver(release.tag_name) !== null,
      )
      .sort((a, b) => compareSemver(parseSemver(b.tag_name)!, parseSemver(a.tag_name)!))[0];
    if (stable === undefined) {
      throw new Error('The release feed did not contain a stable SemVer release.');
    }
    return stable;
  }

  private async verifyReleaseMetadata(
    release: ReleaseCandidate,
    selected: SelectedAsset,
  ): Promise<VerifiedMetadata | null> {
    if (selected.releaseEnvelopeAsset === undefined || selected.signatureAsset === undefined) {
      return null;
    }
    const releaseEnvelopeBytes = await fetchBytes(
      this.fetchImpl,
      selected.releaseEnvelopeAsset.browser_download_url,
      MAX_RELEASE_ENVELOPE_BYTES,
      FETCH_TIMEOUT_MS,
    );
    const signatureBytes = await fetchBytes(
      this.fetchImpl,
      selected.signatureAsset.browser_download_url,
      MAX_SIGNATURE_BYTES,
      FETCH_TIMEOUT_MS,
    );
    if (!verifyReleaseSignature(releaseEnvelopeBytes, signatureBytes, this.releasePublicKey)) {
      this.state = { ...this.state, signatureStatus: 'failed' };
      throw new Error('Signed update metadata could not be verified.');
    }
    const envelope = parseReleaseEnvelope(releaseEnvelopeBytes, release.tag_name);
    const artifact = envelope.artifacts.find(({ name }) => name === selected.packageAsset.name);
    if (artifact === undefined || artifact.size !== selected.packageAsset.size) {
      throw new Error('The signed release envelope did not match the selected update package.');
    }
    return {
      packageSha256: artifact.sha256,
      releaseEnvelopeAsset: selected.releaseEnvelopeAsset.name,
      releaseEnvelopeSha256: sha256Buffer(releaseEnvelopeBytes),
      signatureAsset: selected.signatureAsset.name,
    };
  }

  private async downloadAndStagePackage(
    release: ReleaseCandidate,
    selected: SelectedAsset,
    metadata: VerifiedMetadata,
  ): Promise<string> {
    if (selected.packageAsset.size <= 0 || selected.packageAsset.size > MAX_PACKAGE_BYTES) {
      throw new Error('The update package size is outside the allowed bounds.');
    }
    this.state = {
      ...this.state,
      status: 'downloading',
      targetVersion: stripLeadingV(release.tag_name),
      releaseNotesUrl: release.html_url,
      signatureStatus: 'verified',
      progress: { downloadedBytes: 0, totalBytes: selected.packageAsset.size },
      message: 'Downloading the verified update package.',
    };
    this.notify();
    let lastProgressNotifyMs = 0;
    const packageBytes = await fetchBytesStreaming(
      this.fetchImpl,
      selected.packageAsset.browser_download_url,
      MAX_PACKAGE_BYTES,
      DOWNLOAD_IDLE_TIMEOUT_MS,
      { setTimeout: this.setTimer, clearTimeout: this.clearTimer },
      (downloadedBytes) => {
        this.state = {
          ...this.state,
          progress: { downloadedBytes, totalBytes: selected.packageAsset.size },
        };
        const nowMs = this.now().getTime();
        if (nowMs - lastProgressNotifyMs >= DOWNLOAD_PROGRESS_NOTIFY_MS) {
          lastProgressNotifyMs = nowMs;
          this.notify();
        }
      },
    );
    if (packageBytes.byteLength !== selected.packageAsset.size) {
      // An incomplete transfer is a download failure, not a verification
      // failure: the checksum was never computed, so the signature status
      // keeps its verified-from-metadata value.
      throw new Error('The update package download was incomplete.');
    }
    const packageSha256 = sha256Buffer(packageBytes);
    if (packageSha256 !== metadata.packageSha256) {
      this.state = { ...this.state, signatureStatus: 'failed' };
      throw new Error('The update package checksum did not match signed metadata.');
    }
    const stageDir = path.join(this.options.userDataDir, 'updates', release.tag_name);
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const packagePath = path.join(stageDir, safeAssetName(selected.packageAsset.name));
    writeFileAtomic(packagePath, packageBytes, 0o600);
    const metadataPath = path.join(stageDir, 'selected-asset.json');
    writeFileAtomic(
      metadataPath,
      Buffer.from(
        `${JSON.stringify(
          {
            tag: release.tag_name,
            package: selected.packageAsset.name,
            releaseEnvelope: metadata.releaseEnvelopeAsset,
            releaseEnvelopeSha256: metadata.releaseEnvelopeSha256,
            signature: metadata.signatureAsset,
            packageSha256,
          },
          null,
          2,
        )}\n`,
      ),
      0o600,
    );
    this.options.diagnostics?.record(
      'update',
      'info',
      'Verified update package staged.',
      `${release.tag_name} ${selected.packageAsset.name}`,
    );
    return packagePath;
  }

  private async tryResumeStagedPackage(
    release: ReleaseCandidate,
    selected: SelectedAsset,
    metadata: VerifiedMetadata,
  ): Promise<string | null> {
    if (selected.packageAsset.size <= 0 || selected.packageAsset.size > MAX_PACKAGE_BYTES) {
      return null;
    }
    const stageDir = path.join(this.options.userDataDir, 'updates', release.tag_name);
    const metadataPath = path.join(stageDir, 'selected-asset.json');
    let stagedMetadata: StagedPackageMetadata;
    try {
      stagedMetadata = parseStagedPackageMetadata(fs.readFileSync(metadataPath, 'utf8'));
    } catch {
      return null;
    }
    if (
      stagedMetadata.tag !== release.tag_name ||
      stagedMetadata.package !== selected.packageAsset.name ||
      stagedMetadata.releaseEnvelope !== metadata.releaseEnvelopeAsset ||
      stagedMetadata.releaseEnvelopeSha256 !== metadata.releaseEnvelopeSha256 ||
      stagedMetadata.signature !== metadata.signatureAsset ||
      stagedMetadata.packageSha256 !== metadata.packageSha256
    ) {
      return null;
    }
    const packagePath = path.join(stageDir, safeAssetName(selected.packageAsset.name));
    let packageBytes: Buffer;
    try {
      packageBytes = fs.readFileSync(packagePath);
    } catch {
      return null;
    }
    if (
      packageBytes.byteLength !== selected.packageAsset.size ||
      sha256Buffer(packageBytes) !== metadata.packageSha256
    ) {
      return null;
    }
    this.options.diagnostics?.record(
      'update',
      'info',
      'Verified staged update package resumed.',
      `${release.tag_name} ${selected.packageAsset.name}`,
    );
    return packagePath;
  }

  private scheduleNext(): void {
    if (!this.options.isPackaged) {
      return;
    }
    if (this.timer !== null) {
      this.clearTimer(this.timer);
    }
    const delay = this.nextCheckDelayMs();
    this.state = { ...this.state, nextCheckAt: this.nextCheckAt(delay).toISOString() };
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.checkNow();
    }, delay);
  }

  private nextCheckDelayMs(): number {
    return CHECK_INTERVAL_MS + Math.floor(Math.random() * CHECK_JITTER_MS);
  }

  private nextCheckAt(delayMs: number): Date {
    return new Date(this.now().getTime() + delayMs);
  }

  private fail(
    code: UpdateFailureCode,
    patch: Partial<Pick<UpdateState, 'targetVersion' | 'releaseNotesUrl' | 'guidance'>> = {},
    options: { underlying?: unknown } = {},
  ): UpdateState {
    // The failed status carries the canonical error authored from the desktop
    // catalog: the message is the summary, the guidance lines fold into the
    // remediation hint, and any underlying error text rides redacted
    // diagnostics.
    const guidanceHint = patch.guidance?.join(' ');
    const underlyingText =
      options.underlying !== undefined
        ? redactUpdateDiagnostics(safeMessage(options.underlying))
        : undefined;
    const error = buildCanonicalError(code, {
      ...(guidanceHint !== undefined && guidanceHint !== ''
        ? { remediationHint: guidanceHint }
        : {}),
      ...defined('diagnostics', underlyingText),
    });
    this.state = {
      ...this.state,
      ...patch,
      status: 'failed',
      signatureStatus: this.state.signatureStatus,
      message: error.summary,
      error,
    };
    this.options.diagnostics?.record('update', 'warn', error.summary);
    this.notify();
    return this.state;
  }

  private notify(): void {
    this.options.onStateChanged?.(this.state);
  }

  private async installSurfaceActivity(): Promise<
    Pick<UpdateState, 'activeWorkSummary' | 'impact'>
  > {
    const active = await this.readActivity();
    return { activeWorkSummary: installSurfaceSummary(active), impact: impactOf(active) };
  }

  private async performScheduledInstallReconciliation(): Promise<UpdateState> {
    const consent = this.consentGeneration;
    const active = await this.readActivity();
    // Cancelled, replaced or already decided while the read was out.
    if (consent !== this.consentGeneration || this.state.status !== 'scheduled') {
      return this.state;
    }
    if (runtimeOf(active) === 'background-bundled') {
      return this.holdReady(active, BACKGROUND_BUNDLED_MESSAGE);
    }
    if (!blocksIdleInstall(active)) {
      const held = await this.holdForDrafts();
      if (consent !== this.consentGeneration && held === null) return this.state;
      if (held !== null) return held;
      if (consent !== this.consentGeneration || this.state.status !== 'scheduled') {
        return this.state;
      }
      this.options.diagnostics?.record(
        'update',
        'info',
        'Scheduled update consent remained valid after work went idle.',
      );
      return this.applyStagedUpdate({ endWaitingSupervisor: active.supervisorWaiting });
    }
    this.state = {
      ...this.state,
      status: 'scheduled',
      activeWorkSummary: activeSummary(active),
      impact: impactOf(active),
      message: 'Update installation is scheduled for the next idle window.',
    };
    this.notify();
    return this.state;
  }
}

export function detectPackageFormat(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  execPath: string,
): UpdatePackageFormat {
  const forced = env.AGENTICO_UPDATE_PACKAGE_FORMAT;
  if (forced === 'macos' || forced === 'appimage' || forced === 'deb' || forced === 'unknown') {
    return forced;
  }
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') {
    if (env.APPIMAGE !== undefined || execPath.endsWith('.AppImage')) return 'appimage';
    if (execPath.startsWith('/opt/Agentico/') || execPath.startsWith('/usr/')) return 'deb';
    return 'appimage';
  }
  return 'unknown';
}

export function detectCanInstallInApp(
  format: UpdatePackageFormat,
  env: NodeJS.ProcessEnv,
  execPath: string,
  access: (path: string, mode: number) => void = fs.accessSync,
): boolean {
  const forced = env.AGENTICO_UPDATE_INSTALL_MODE;
  if (forced === 'guidance') return false;
  // Packaged journeys launch the linux-unpacked binary (or a mounted DMG
  // copy), which is not a replaceable install location; 'in-app' is the
  // explicit test override that skips the location checks below. DEB and
  // unknown formats are package-manager owned and stay guidance-only.
  if (forced === 'in-app' && (format === 'macos' || format === 'appimage')) return true;
  if (format === 'macos') {
    const resolved = path.resolve(execPath);
    const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
    const markerIndex = resolved.lastIndexOf(marker);
    const appPath = markerIndex < 0 ? '' : resolved.slice(0, markerIndex);
    if (!appPath.endsWith('.app')) return false;
    try {
      access(path.dirname(appPath), fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
  if (format === 'deb' || format === 'unknown') return false;
  const appImagePath = env.APPIMAGE ?? (execPath.endsWith('.AppImage') ? execPath : undefined);
  if (appImagePath === undefined || !path.isAbsolute(appImagePath)) return false;
  try {
    access(appImagePath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function createUpdateFixtureFetch(feedPath: string): typeof fetch {
  const fixtureDir = path.dirname(feedPath);
  const fixtureFetch: typeof fetch = async (input) => {
    const url = requestUrl(input);
    if (url === REPO_API) {
      return fileResponse(feedPath, 'application/vnd.github+json');
    }
    let basename: string;
    try {
      basename = safeAssetName(decodeURIComponent(path.basename(new URL(url).pathname)));
    } catch {
      return new Response('invalid fixture URL', { status: 400 });
    }
    const assetPath = path.join(fixtureDir, basename);
    if (!assetPath.startsWith(`${fixtureDir}${path.sep}`) || !fs.existsSync(assetPath)) {
      return new Response('fixture asset not found', { status: 404 });
    }
    return fileResponse(assetPath, 'application/octet-stream');
  };
  return fixtureFetch;
}

function parseReleaseCandidate(value: unknown): ReleaseCandidate | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.tag_name !== 'string' ||
    typeof v.draft !== 'boolean' ||
    typeof v.prerelease !== 'boolean' ||
    typeof v.html_url !== 'string' ||
    !Array.isArray(v.assets)
  ) {
    return null;
  }
  const assets = v.assets
    .map((asset) => {
      if (typeof asset !== 'object' || asset === null || Array.isArray(asset)) return null;
      const a = asset as Record<string, unknown>;
      return typeof a.name === 'string' &&
        typeof a.size === 'number' &&
        typeof a.browser_download_url === 'string' &&
        a.browser_download_url.startsWith(`${RELEASE_NOTES}/download/`)
        ? {
            name: a.name,
            size: a.size,
            browser_download_url: a.browser_download_url,
          }
        : null;
    })
    .filter((asset): asset is ReleaseAsset => asset !== null);
  return {
    tag_name: v.tag_name,
    draft: v.draft,
    prerelease: v.prerelease,
    html_url: v.html_url,
    assets,
  };
}

function parseStagedPackageMetadata(text: string): StagedPackageMetadata {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('staged update metadata is not an object');
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.tag !== 'string' ||
    typeof candidate.package !== 'string' ||
    typeof candidate.releaseEnvelope !== 'string' ||
    typeof candidate.releaseEnvelopeSha256 !== 'string' ||
    typeof candidate.signature !== 'string' ||
    typeof candidate.packageSha256 !== 'string'
  ) {
    throw new Error('staged update metadata is incomplete');
  }
  return {
    tag: candidate.tag,
    package: candidate.package,
    releaseEnvelope: candidate.releaseEnvelope,
    releaseEnvelopeSha256: candidate.releaseEnvelopeSha256,
    signature: candidate.signature,
    packageSha256: candidate.packageSha256,
  };
}

function selectAsset(
  assets: readonly ReleaseAsset[],
  arch: string,
  format: UpdatePackageFormat,
  version: string,
): SelectedAsset | null {
  const expectedName = expectedDesktopPackageName(arch, format, version);
  if (expectedName === null) return null;
  const packageAssets = assets.filter((asset) => asset.name === expectedName);
  if (packageAssets.length > 1) {
    throw new Error('The release contained ambiguous desktop update assets.');
  }
  const packageAsset = packageAssets[0];
  if (packageAsset === undefined) return null;
  const releaseEnvelopeAssets = assets.filter((asset) => asset.name === 'desktop-release.json');
  const signatureAssets = assets.filter((asset) => asset.name === 'desktop-release.json.sig');
  if (releaseEnvelopeAssets.length > 1 || signatureAssets.length > 1) {
    throw new Error('The release contained ambiguous signed update metadata.');
  }
  const releaseEnvelopeAsset = releaseEnvelopeAssets[0];
  const signatureAsset = signatureAssets[0];
  return { packageAsset, releaseEnvelopeAsset, signatureAsset };
}

function expectedDesktopPackageName(
  arch: string,
  format: UpdatePackageFormat,
  version: string,
): string | null {
  if (format === 'macos') return 'Agentico-mac-universal.dmg';
  if (format === 'appimage') {
    if (arch === 'x64') return 'Agentico-x64.AppImage';
    if (arch === 'arm64') return 'Agentico-arm64.AppImage';
  }
  if (format === 'deb') {
    if (arch === 'x64') return `agentico_${version}_amd64.deb`;
    if (arch === 'arm64') return `agentico_${version}_arm64.deb`;
  }
  return null;
}

function expectedDesktopArtifactNames(version: string): string[] {
  return [
    'Agentico-mac-universal.dmg',
    'Agentico-x64.AppImage',
    'Agentico-arm64.AppImage',
    `agentico_${version}_amd64.deb`,
    `agentico_${version}_arm64.deb`,
  ];
}

function isInstallable(state: UpdateState): boolean {
  return (
    (state.status === 'ready' || state.status === 'scheduled') &&
    state.signatureStatus === 'verified'
  );
}

/** The idle shape a desktop-side reading starts from before ownership fills it in. */
export const UNREAD_DESKTOP_ACTIVITY: UpdateActiveWork = {
  featureCount: 0,
  supervisorActive: false,
  supervisorWaiting: false,
  detectionFailed: true,
};

const UNVERIFIED_ACTIVE_WORK: UpdateActiveWork = {
  featureCount: 0,
  supervisorActive: false,
  supervisorWaiting: false,
  detectionFailed: true,
};

const BACKGROUND_BUNDLED_MESSAGE =
  'The bundled runtime is still running behind the external connection. Switch back to it before installing; the update stays ready.';

function runtimeOf(active: UpdateActiveWork): UpdateRuntime {
  return active.runtime ?? 'app-owned';
}

/** Ownership or activity that could not be read; never taken as idle. */
function unverified(active: UpdateActiveWork): boolean {
  return active.detectionFailed || runtimeOf(active) === 'unknown';
}

export function impactOf(active: UpdateActiveWork): UpdateImpact {
  const external = runtimeOf(active) === 'external';
  return {
    runtime: runtimeOf(active),
    workflows: external ? 0 : active.featureCount,
    supervisor:
      external || !active.supervisorActive ? 'none' : active.supervisorWaiting ? 'waiting' : 'busy',
    protectedOperations: external ? 0 : (active.protectedOperations ?? 0),
    verified: !unverified(active),
  };
}

/**
 * Install now and restart-to-update on demand: any busy lifecycle, protected
 * operation or unread activity refuses. Only external work never does.
 */
function blocksImmediateInstall(active: UpdateActiveWork): boolean {
  const runtime = runtimeOf(active);
  if (runtime === 'external') return false;
  return (
    unverified(active) ||
    runtime === 'background-bundled' ||
    active.featureCount > 0 ||
    active.supervisorActive ||
    (active.protectedOperations ?? 0) > 0
  );
}

/**
 * Install when idle and its scheduled reconciliation: a supervisor waiting on
 * the user does not hold the install up — only `starting | running` does.
 */
function blocksIdleInstall(active: UpdateActiveWork): boolean {
  const runtime = runtimeOf(active);
  if (runtime === 'external') return false;
  return (
    unverified(active) ||
    runtime === 'background-bundled' ||
    active.featureCount > 0 ||
    (active.supervisorActive && !active.supervisorWaiting) ||
    (active.protectedOperations ?? 0) > 0
  );
}

/** The install surfaces' summary: present only when something would hold an install now. */
function installSurfaceSummary(active: UpdateActiveWork): string | undefined {
  if (runtimeOf(active) === 'external') return undefined;
  return blocksImmediateInstall(active) ? activeSummary(active) : undefined;
}

function activeSummary(active: UpdateActiveWork): string {
  const runtime = runtimeOf(active);
  if (runtime === 'external') {
    return 'Only an external server is connected; its work and any accepted server update continue.';
  }
  if (runtime === 'background-bundled') return BACKGROUND_BUNDLED_MESSAGE;
  if (unverified(active)) return 'Active work status could not be verified.';
  const parts: string[] = [];
  if (active.featureCount > 0) {
    parts.push(`${active.featureCount} workflow${active.featureCount === 1 ? '' : 's'}`);
  }
  const protectedOperations = active.protectedOperations ?? 0;
  if (protectedOperations > 0) {
    parts.push(
      `${protectedOperations} repository operation${protectedOperations === 1 ? '' : 's'} must finish`,
    );
  }
  const supervisor = supervisorActivitySentence(active);
  if (supervisor !== null) parts.push(supervisor);
  return parts.length === 0 ? 'No active workflows or supervisor work.' : parts.join('. ');
}

async function fetchJson(fetchImpl: typeof fetch, url: string, maxBytes: number): Promise<unknown> {
  const bytes = await fetchBytes(fetchImpl, url, maxBytes, FETCH_TIMEOUT_MS, {
    Accept: 'application/vnd.github+json',
  });
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  maxBytes: number,
  timeoutMs: number,
  headers: FetchHeaders = {},
): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchWithTrustedRedirect(fetchImpl, url, controller.signal, headers);
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) > maxBytes) {
      throw new Error('The update response exceeded the size limit.');
    }
    if (!response.ok) {
      throw new Error(`GitHub Releases returned HTTP ${response.status}.`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error('The update response exceeded the size limit.');
    }
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Streamed download for the large update package. A total deadline would
 * abort slow-but-flowing transfers, so it aborts only when no bytes arrive
 * for `idleTimeoutMs`, and enforces `maxBytes` as chunks accumulate.
 */
export async function fetchBytesStreaming(
  fetchImpl: typeof fetch,
  url: string,
  maxBytes: number,
  idleTimeoutMs: number,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout },
  onChunk: (downloadedBytes: number) => void,
): Promise<Buffer> {
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const armIdleTimer = () => {
    if (idleTimer !== null) timers.clearTimeout(idleTimer);
    idleTimer = timers.setTimeout(() => controller.abort(), idleTimeoutMs);
  };
  // Injected fetch mocks may not honor the abort signal, so every await is
  // raced against the stall rejection.
  const stalled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(new Error('The update download stalled without receiving data.')),
      { once: true },
    );
  });
  void stalled.catch(() => undefined);
  armIdleTimer();
  try {
    const response = await Promise.race([
      fetchWithTrustedRedirect(fetchImpl, url, controller.signal, {}),
      stalled,
    ]);
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) > maxBytes) {
      throw new Error('The update response exceeded the size limit.');
    }
    if (!response.ok) {
      throw new Error(`GitHub Releases returned HTTP ${response.status}.`);
    }
    if (response.body === null) {
      throw new Error('The update download returned no response body.');
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let downloadedBytes = 0;
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stalled]);
      if (done) break;
      armIdleTimer();
      downloadedBytes += value.byteLength;
      if (downloadedBytes > maxBytes) {
        throw new Error('The update response exceeded the size limit.');
      }
      chunks.push(Buffer.from(value));
      onChunk(downloadedBytes);
    }
    return Buffer.concat(chunks);
  } finally {
    if (idleTimer !== null) timers.clearTimeout(idleTimer);
  }
}

async function fetchWithTrustedRedirect(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal,
  headers: FetchHeaders,
): Promise<Response> {
  let current = url;
  for (let redirectCount = 0; redirectCount < 3; redirectCount += 1) {
    assertTrustedDownloadUrl(current);
    const response = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers,
    });
    if (!isRedirectStatus(response.status)) {
      return response;
    }
    const location = response.headers.get('location');
    if (location === null) {
      throw new Error('The update download redirected without a Location header.');
    }
    current = new URL(location, current).toString();
    assertTrustedDownloadUrl(current);
  }
  throw new Error('The update download redirected too many times.');
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function assertTrustedDownloadUrl(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !TRUSTED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error('The update feed referenced an untrusted download host.');
  }
}

function verifyReleaseSignature(
  payload: Buffer,
  signaturePayload: Buffer,
  publicKey: string | KeyObject,
): boolean {
  try {
    const key = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
    return verifyDetachedSignatureBytes(null, payload, key, parseSignature(signaturePayload));
  } catch {
    return false;
  }
}

function parseSignature(signaturePayload: Buffer): Buffer {
  const text = signaturePayload.toString('utf8').trim();
  const match = /^agentico-ed25519:([A-Za-z0-9+/=]+)$/.exec(text);
  if (match === null) {
    throw new Error('Unsupported update signature format.');
  }
  const encoded = match[1];
  if (encoded === undefined) {
    throw new Error('Unsupported update signature format.');
  }
  return Buffer.from(encoded, 'base64');
}

function parseReleaseEnvelope(payload: Buffer, releaseTag: string): ReleaseEnvelope {
  const parsed = JSON.parse(payload.toString('utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('The signed release envelope was malformed.');
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    !hasExactKeys(candidate, ['schema_version', 'tag', 'version', 'commit', 'artifacts']) ||
    candidate.schema_version !== 1 ||
    candidate.tag !== releaseTag ||
    typeof candidate.version !== 'string' ||
    candidate.tag !== `v${candidate.version}` ||
    typeof candidate.commit !== 'string' ||
    !/^[0-9a-f]{40}$/.test(candidate.commit) ||
    !Array.isArray(candidate.artifacts)
  ) {
    throw new Error('The signed release envelope did not match the selected release.');
  }
  const artifacts = candidate.artifacts.map((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('The signed release envelope was malformed.');
    }
    const artifact = value as Record<string, unknown>;
    if (
      !hasExactKeys(artifact, ['name', 'sha256', 'size']) ||
      typeof artifact.name !== 'string' ||
      typeof artifact.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(artifact.sha256) ||
      typeof artifact.size !== 'number' ||
      !Number.isSafeInteger(artifact.size) ||
      artifact.size <= 0
    ) {
      throw new Error('The signed release envelope was malformed.');
    }
    return {
      name: artifact.name,
      sha256: artifact.sha256,
      size: artifact.size,
    };
  });
  const expectedNames = expectedDesktopArtifactNames(candidate.version);
  if (
    artifacts.length !== expectedNames.length ||
    expectedNames.some(
      (name) => artifacts.filter((artifact) => artifact.name === name).length !== 1,
    )
  ) {
    throw new Error(
      'The signed release envelope did not contain the exact desktop package inventory.',
    );
  }
  return {
    schema_version: 1,
    tag: releaseTag,
    version: candidate.version,
    commit: candidate.commit,
    artifacts,
  };
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

function writeFileAtomic(filePath: string, data: Buffer, mode: number): void {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, data, { mode });
  fs.renameSync(tempPath, filePath);
  fs.chmodSync(filePath, mode);
}

function parseSemver(value: string): [number, number, number] | null {
  const match = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(value.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function stripLeadingV(value: string): string {
  return value.startsWith('v') ? value.slice(1) : value;
}

/**
 * Free-form failure text that rides diagnostics: shared token/user-path
 * redaction plus generic absolute-path scrubbing, so an installer error can
 * never echo a private filesystem location.
 */
function redactUpdateDiagnostics(text: string): string {
  return redactText(text)
    .replace(/[A-Za-z]:\\[^\s"']+/g, '[path]')
    .replace(/(^|[\s("'=])\/(?!\/)[^\s"']+/g, '$1[path]');
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Update check failed.';
}

function sha256Buffer(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeAssetName(name: string): string {
  return path.basename(name).replace(/[^A-Za-z0-9._-]/g, '_');
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function fileResponse(filePath: string, contentType: string): Response {
  const bytes = fs.readFileSync(filePath);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-length': String(bytes.byteLength),
      'content-type': contentType,
    },
  });
}
