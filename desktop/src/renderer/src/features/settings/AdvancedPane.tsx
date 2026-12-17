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
 * Settings › Advanced: the folder this desktop's bundled runtime keeps its
 * state and configuration in. The preference is saved immediately; the
 * running bundled runtime keeps its current folder until it restarts.
 *
 * Main owns every decision: canonical comparison, whether a change is
 * pending, whether the runtime is idle, and the restart itself (rechecked at
 * activation, one cycle per activation). This pane only reads and asks. It
 * checks on events while shown — mount, focus, visibility, connection and
 * server invalidations — and never polls.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  CanonicalError,
  RuntimeFolderStatus,
  RuntimeRestartCheck,
  RuntimeRestartResult,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { BUNDLED_RUNTIME_LABEL } from '../../components/ServerSwitcher';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsPaneFrame, SettingsPaneNote } from './SettingsPaneFrame';
import {
  abbreviateHome,
  DESKTOP_TARGET,
  useSettingsTarget,
  useTargetBoundRequest,
} from './settingsTarget';

/**
 * Pending folders already offered Restart now / Later. Module-level because
 * the pane unmounts on navigation: the offer appears once per pending folder.
 */
const offeredFolders = new Set<string>();

/** Test-only: forget which folders were offered. */
export function resetAdvancedOffersForTests(): void {
  offeredFolders.clear();
}

/** Coalesces bursts of server invalidations into one check. */
const INVALIDATION_SETTLE_MS = 400;

function visibleAndFocused(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

type Outcome =
  | { kind: 'applied'; runtimeDir: string }
  | { kind: 'different-destination'; connectedRuntimeDir: string | null }
  | { kind: 'failed' }
  | null;

function blockText(check: Extract<RuntimeRestartCheck, { eligible: false }>): string {
  switch (check.reason) {
    case 'busy': {
      const sessions = check.activeSessions ?? 0;
      const parts: string[] = [];
      if (sessions > 0)
        parts.push(sessions === 1 ? '1 session is running' : `${sessions} sessions are running`);
      if (check.supervisor === 'working') parts.push('the Supervisor is working');
      return `Not idle: ${parts.join(' and ') || 'work is running'}. Restart when it finishes, then check again.`;
    }
    case 'waiting':
      return check.supervisor === 'waiting'
        ? 'The Supervisor is waiting for your answer. Restarting now would interrupt it; answer it first, then check again.'
        : 'A session is waiting for your input. Answer it first, then check again.';
    case 'unknown':
      return 'Agentico couldn’t read the runtime’s work, so it won’t restart. Check again when the server responds.';
    case 'not-connected':
      return 'Not connected to the bundled runtime, so its work can’t be checked yet.';
    case 'connected-elsewhere':
      return 'The bundled runtime isn’t the connected server. Switch back to it to apply the change.';
    case 'not-owned':
      return 'The runtime on this machine was started outside Agentico, so Agentico won’t restart it. The new folder is used the next time Agentico starts its own runtime.';
    case 'path-changed':
      return 'The folder changed since this was checked. Review the folder above, then check again.';
    case 'not-pending':
      return 'The bundled runtime already uses the configured folder.';
    case 'restarting':
      return 'A restart is already in progress.';
  }
}

export function AdvancedPane() {
  const serverTarget = useSettingsTarget();
  const { run } = useTargetBoundRequest(serverTarget);
  const [status, setStatus] = useState<RuntimeFolderStatus | null>(null);
  const [readError, setReadError] = useState<CanonicalError | null>(null);
  const [actionError, setActionError] = useState<CanonicalError | null>(null);
  const [check, setCheck] = useState<{ forDir: string; result: RuntimeRestartCheck } | null>(null);
  const [checking, setChecking] = useState(false);
  const [picking, setPicking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [unchanged, setUnchanged] = useState(false);
  const [offerFor, setOfferFor] = useState<string | null>(null);
  const [attentive, setAttentive] = useState(visibleAndFocused);
  const restartingRef = useRef(false);
  const mounted = useRef(true);
  const missedWhileHidden = useRef(false);
  const headingId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /**
   * One read of the folder state and, when a change is pending on the
   * connected bundled runtime, of its eligibility. Bound to the target and
   * generation: a switch or reconnect supersedes it, so an idle answer from
   * before the change can never be shown, let alone act.
   */
  const evaluate = useCallback(async () => {
    if (document.visibilityState !== 'visible') {
      missedWhileHidden.current = true;
      return;
    }
    missedWhileHidden.current = false;
    setChecking(true);
    const result = await run(
      'runtime-folder',
      async () => {
        const next = await window.agentico.getRuntimeFolderStatus();
        const pendingDir = next.pendingRuntimeDir;
        // Connected elsewhere: offer the switch back before checking any work.
        const eligibility =
          pendingDir !== null && next.connected?.isBundled === true && !next.restarting
            ? await window.agentico.checkRuntimeRestart({ runtimeDir: pendingDir })
            : null;
        return { next, eligibility };
      },
      { allowUnready: true },
    );
    if (!mounted.current) return;
    if (result.status === 'current') {
      const { next, eligibility } = result.value;
      setStatus(next);
      setReadError(null);
      setCheck(
        eligibility === null || next.pendingRuntimeDir === null
          ? null
          : { forDir: next.pendingRuntimeDir, result: eligibility },
      );
    } else if (result.status === 'failed') {
      setReadError(parseIpcError(result.error));
      setCheck(null);
    }
    if (result.status !== 'superseded') setChecking(false);
  }, [run]);

  // Event-driven checks while shown: mount and every connection change.
  useEffect(() => {
    void evaluate();
  }, [evaluate, serverTarget.generation, serverTarget.serverKey]);

  useEffect(() => {
    let settle: ReturnType<typeof setTimeout> | null = null;
    const soon = (): void => {
      if (settle !== null) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = null;
        void evaluate();
      }, INVALIDATION_SETTLE_MS);
    };
    const onFocus = (): void => {
      setAttentive(visibleAndFocused());
      void evaluate();
    };
    const onBlur = (): void => setAttentive(false);
    const onVisibility = (): void => {
      setAttentive(visibleAndFocused());
      if (document.visibilityState === 'visible' && missedWhileHidden.current) void evaluate();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    const offApp = window.agentico.onAppEvent((event) => {
      if (event.type === 'invalidated') soon();
    });
    const offSupervisor = window.agentico.onSupervisorEvent(() => soon());
    return () => {
      if (settle !== null) clearTimeout(settle);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
      offApp();
      offSupervisor();
    };
  }, [evaluate]);

  const pending = status?.pendingRuntimeDir ?? null;
  const connectedToBundled = status?.connected?.isBundled === true;
  const eligibleNow =
    pending !== null && check !== null && check.forDir === pending && check.result.eligible;

  // Restart now / Later is offered once per pending folder, and only while
  // this pane is visible and focused with a verified idle answer for it.
  useEffect(() => {
    if (!eligibleNow || pending === null || !attentive || restarting) return;
    if (offeredFolders.has(pending)) return;
    offeredFolders.add(pending);
    setOfferFor(pending);
  }, [attentive, eligibleNow, pending, restarting]);

  const pickFolder = useCallback(async () => {
    setActionError(null);
    setUnchanged(false);
    setPicking(true);
    try {
      const picked = await window.agentico.pickWorkspaceDirectory();
      // Cancelling the native picker changes nothing.
      if (picked.path === null) return;
      const result = await window.agentico.setRuntimeFolder({ path: picked.path });
      if (!mounted.current) return;
      setStatus(result.status);
      setOutcome(null);
      setUnchanged(!result.changed);
      void evaluate();
    } catch (e: unknown) {
      if (mounted.current) setActionError(parseIpcError(e));
    } finally {
      if (mounted.current) setPicking(false);
    }
  }, [evaluate]);

  const restartNow = useCallback(async () => {
    if (restartingRef.current || pending === null) return;
    restartingRef.current = true;
    setRestarting(true);
    setOfferFor(null);
    setOutcome(null);
    setActionError(null);
    let result: RuntimeRestartResult | null = null;
    try {
      // Main rechecks ownership, folder, connection and work before acting.
      result = await window.agentico.applyRuntimeRestart({ runtimeDir: pending });
    } catch (e: unknown) {
      if (mounted.current) setActionError(parseIpcError(e));
    } finally {
      restartingRef.current = false;
    }
    if (!mounted.current) return;
    setRestarting(false);
    if (result === null) setOutcome({ kind: 'failed' });
    else if (result.status === 'blocked') setCheck({ forDir: pending, result: result.check });
    else if (result.status === 'applied')
      setOutcome({ kind: 'applied', runtimeDir: result.runtimeDir });
    else if (result.status === 'different-destination') {
      setOutcome({
        kind: 'different-destination',
        connectedRuntimeDir: result.connectedRuntimeDir,
      });
    } else setOutcome({ kind: 'failed' });
    void evaluate();
  }, [evaluate, pending]);

  const switchToBundled = useCallback(() => {
    void window.agentico.startLocalRuntime().catch(() => {
      // The connection view owns a failed switch's recovery.
    });
  }, []);

  const connected = status?.connected ?? null;
  const connectedText =
    serverTarget.status !== 'ready'
      ? serverTarget.status === 'connecting'
        ? `${serverTarget.displayName} · reconnecting`
        : `${serverTarget.displayName} · connection lost`
      : connected === null
        ? 'Not connected'
        : connected.isBundled
          ? `${BUNDLED_RUNTIME_LABEL} · the bundled runtime`
          : connected.kind === 'remote'
            ? `${serverTarget.displayName} · remote; it keeps its own folder`
            : `${serverTarget.displayName} · ${
                connected.ownership === 'external' ? 'started outside Agentico' : 'local'
              }${connected.runtimeDir === null ? '' : ` at ${abbreviateHome(connected.runtimeDir)}`}`;
  const bundledText =
    status === null
      ? '…'
      : status.bundled.runningRuntimeDir === null
        ? 'Not running from Agentico. It starts in the configured folder.'
        : `Running from ${status.bundled.runningRuntimeDir}`;
  const offerShown = offerFor !== null && offerFor === pending && !restarting;
  const blocked =
    check !== null && check.forDir === pending && !check.result.eligible ? check.result : null;

  let pendingLine: string;
  if (restarting) {
    pendingLine = 'Restarting the bundled runtime. Settings stays open while it reconnects.';
  } else if (!connectedToBundled) {
    pendingLine = `You’re connected to ${
      connected === null ? 'no server' : serverTarget.displayName
    }, so the bundled runtime on this machine isn’t checked or restarted from here. Switch back to it to apply the change.`;
  } else if (blocked !== null) {
    pendingLine = blockText(blocked);
  } else if (eligibleNow) {
    pendingLine = 'The runtime is idle and ready to restart.';
  } else {
    pendingLine = 'Checking whether the runtime is idle…';
  }

  return (
    <SettingsPaneFrame
      pane="advanced"
      target={DESKTOP_TARGET}
      description="The folder this desktop’s bundled runtime keeps its state and configuration in. Remote servers and runtimes started outside Agentico keep their own."
      notes={
        <SettingsPaneNote>
          A new folder is saved immediately. The bundled runtime keeps using its current folder
          until it restarts; Agentico never restarts it on its own.
        </SettingsPaneNote>
      }
      state={pending === null ? 'ready' : eligibleNow ? 'pending-ready' : 'pending'}
    >
      {readError !== null ? (
        <div className="settings-panel__server-error">
          <ErrorSurface error={readError} variant="compact" />
          <button
            type="button"
            className="settings-panel__root-btn"
            onClick={() => void evaluate()}
          >
            Retry
          </button>
        </div>
      ) : null}
      {actionError !== null ? <ErrorSurface error={actionError} variant="compact" /> : null}
      <section className="settings-panel__section" aria-labelledby={headingId}>
        <h2 id={headingId} className="settings-panel__section-subtitle">
          Runtime folder
        </h2>
        <dl className="runtime-folder">
          <dt>Connected server</dt>
          <dd>{connectedText}</dd>
          <dt>Bundled runtime</dt>
          <dd>
            {BUNDLED_RUNTIME_LABEL}
            {' · '}
            <span className="runtime-folder__path">{bundledText}</span>
          </dd>
          <dt>Configured folder</dt>
          <dd>
            <code className="runtime-folder__path">{status?.configured.runtimeDir ?? '…'}</code>
            {status !== null && status.configured.selection === null ? ' (default)' : ''}
          </dd>
        </dl>
        <p className="settings-panel__section-desc">
          The bundled runtime reads <code>config.yaml</code> and keeps features under{' '}
          <code>features/</code> in this folder. Pick a folder that already holds them to reuse that
          state, or an empty one to start fresh.
        </p>
        <div className="settings-panel__button-row">
          <button
            type="button"
            className="setup-wizard__action"
            onClick={() => void pickFolder()}
            disabled={picking || restarting}
          >
            {picking ? 'Choosing…' : 'Change folder…'}
          </button>
        </div>
        {unchanged ? (
          <p className="settings-panel__copy-notice" role="status">
            That is already the configured folder. Nothing changed.
          </p>
        ) : null}

        {pending !== null ? (
          <div
            className="restart-pending__banner"
            role="group"
            aria-label="Pending runtime folder change"
            data-ready={eligibleNow && !restarting}
          >
            <div className="restart-pending__text">
              <p className="restart-pending__summary">
                The bundled runtime still runs from <code>{status?.bundled.runningRuntimeDir}</code>
                . Restart it to use <code>{pending}</code>.
              </p>
              <p className="restart-pending__state" role="status">
                {pendingLine}
              </p>
            </div>
            <div className="restart-pending__actions">
              {offerShown ? (
                <>
                  <button
                    type="button"
                    className="setup-wizard__action setup-wizard__action--primary"
                    onClick={() => void restartNow()}
                  >
                    Restart now
                  </button>
                  <button
                    type="button"
                    className="setup-wizard__action"
                    onClick={() => setOfferFor(null)}
                  >
                    Later
                  </button>
                </>
              ) : !connectedToBundled && !restarting ? (
                <button type="button" className="setup-wizard__action" onClick={switchToBundled}>
                  Switch to {BUNDLED_RUNTIME_LABEL}
                </button>
              ) : (
                <>
                  {blocked !== null || readError !== null ? (
                    <button
                      type="button"
                      className="setup-wizard__action"
                      onClick={() => void evaluate()}
                      disabled={checking || restarting}
                    >
                      Check again
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="setup-wizard__action setup-wizard__action--primary"
                    onClick={() => void restartNow()}
                    disabled={restarting}
                  >
                    {restarting ? 'Restarting…' : 'Restart now'}
                  </button>
                </>
              )}
            </div>
          </div>
        ) : null}

        {outcome?.kind === 'applied' ? (
          <p className="settings-panel__copy-notice" role="status">
            Restarted. The bundled runtime now runs from <code>{outcome.runtimeDir}</code>.
          </p>
        ) : null}
        {outcome?.kind === 'different-destination' ? (
          <p className="settings-panel__copy-notice" role="status">
            The restart finished, but Agentico connected to{' '}
            {outcome.connectedRuntimeDir === null ? (
              'another server'
            ) : (
              <code>{outcome.connectedRuntimeDir}</code>
            )}
            . The folder change is still pending.
          </p>
        ) : null}
        {outcome?.kind === 'failed' ? (
          <p className="settings-panel__copy-notice" role="status" data-tone="bad">
            The restart didn’t finish. The main window shows what happened and how to recover; the
            folder change is still pending.
          </p>
        ) : null}
      </section>
    </SettingsPaneFrame>
  );
}
