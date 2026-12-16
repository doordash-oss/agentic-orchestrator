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
 * Decides what a ready connection shows: nothing but a checking state until
 * the current server's first authoritative readiness snapshot arrives (so an
 * already-ready runtime never flashes the wizard), then one of three modes.
 * With no ready provider the full-page setup wizard opens first and can be
 * deferred. With at least one ready provider, or after deferring setup, the
 * main view mounts in partial-readiness mode, carrying the snapshot so its
 * banner and on-demand wizard sheet read the same truth the gate does. Once
 * everything passes the main view mounts as-is. Partial and complete render
 * the same shell element, so a "Check again" that completes setup never
 * remounts it, and once the workspace is showing a recheck that loses every
 * provider keeps it (and an open sheet) in place rather than swapping in the
 * full page. Mounted fresh on every reconnect, so resume always starts from
 * the server truth; the deferral itself lives above it, per server.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  DEFAULT_RUNTIME_ID,
  type AttentionItem,
  type RoutedRequest,
  type RuntimeReadinessSnapshot,
  type UpdateState,
} from '../../../shared/ipc';
import { WorkspaceShell } from '../features/WorkspaceShell';
import type { AttentionDrafts } from '../features/AttentionInbox';
import { readinessGateMode } from '../wizard/deriveWizardState';
import { SetupDeferrals } from '../wizard/setupDeferrals';
import { useReadinessCheck } from '../wizard/useReadinessCheck';
import { retryAction, useIpcLoad } from '../hooks';
import { SetupWizard, type SetupServerPlace } from './wizard/SetupWizard';
import { ErrorSurface } from './ErrorSurface';
import { ServerSwitcher } from './ServerSwitcher';
import { currentRefresh, type RefreshAttention } from '../features/attention/attentionRead';
import { useNotificationLanding } from '../features/attention/notificationLanding';
import { SetupRequestNote } from '../features/attention/NotificationLandingNotice';

const EMPTY_REFRESH = currentRefresh();

interface CheckedSnapshot {
  snapshot: RuntimeReadinessSnapshot;
  /** When this snapshot arrived, for the wizard's "Last checked" line. */
  checkedAt: number;
}

export function ReadinessGate({
  attentionDrafts,
  setAttentionDrafts,
  attentionItems = [],
  refreshAttention = EMPTY_REFRESH,
  attentionJump = null,
  onAttentionJumpHandled = () => {},
  onAttentionJump = () => {},
  routeRequest = null,
  updateState = null,
  updateDismissedVersion = null,
  schedulingUpdate = false,
  onDismissUpdate = () => {},
  onOpenUpdatesSettings = () => {},
  onInstallUpdateWhenIdle = async () => {},
  onOpenPalette = () => {},
  onSetupIncompleteChange = () => {},
  serverKey = null,
  server = null,
  setupDeferrals,
}: {
  attentionDrafts?: AttentionDrafts;
  setAttentionDrafts?: Dispatch<SetStateAction<AttentionDrafts>>;
  attentionItems?: AttentionItem[];
  refreshAttention?: RefreshAttention;
  attentionJump?: {
    requestId: number;
    featureId: string;
    attentionId?: string;
    attentionKind?: AttentionItem['kind'];
  } | null;
  onAttentionJumpHandled?: () => void;
  /** Owned by App: routes a bell/inbox/notification jump into the shell's selection. */
  onAttentionJump?(featureId: string, attentionId?: string, kind?: AttentionItem['kind']): void;
  routeRequest?: RoutedRequest | null;
  updateState?: UpdateState | null;
  updateDismissedVersion?: string | null;
  schedulingUpdate?: boolean;
  onDismissUpdate?(version: string): void;
  onOpenUpdatesSettings?(): void;
  onInstallUpdateWhenIdle?(): Promise<void>;
  /** Owned by App: dispatches the same 'palette' routeRequest ⌘K resolves to. */
  onOpenPalette?(): void;
  /**
   * Owned by App: true while the shell is mounted in partial-readiness mode,
   * so the palette can offer Setup…; false otherwise and on unmount.
   */
  onSetupIncompleteChange?(incomplete: boolean): void;
  /** The connected server's identity; deferral is remembered under it. */
  serverKey?: string | null;
  /** Where the connected server runs, so setup can say where commands go. */
  server?: SetupServerPlace | null;
  /** Owned by App: this session's "Set up later" choices, per server. */
  setupDeferrals?: SetupDeferrals;
}) {
  const load = useCallback(
    () =>
      window.agentico
        .getRuntimeReadiness()
        .then((snapshot): CheckedSnapshot => ({ snapshot, checkedAt: Date.now() })),
    [],
  );
  const { state, reload, replace } = useIpcLoad(load, []);
  // Background updates must leave the shell and any open draft mounted.
  const revision = useRef(0);
  const onSnapshot = useCallback(
    (snapshot: RuntimeReadinessSnapshot) => {
      ++revision.current;
      replace({ snapshot, checkedAt: Date.now() });
    },
    [replace],
  );
  useEffect(() => {
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated' || event.kind !== 'config.providers.rechecked') return;
      const request = ++revision.current;
      void load().then(
        (result) => {
          if (request === revision.current) replace(result);
        },
        () => {
          // Preserve the last verified snapshot while the server is unavailable.
        },
      );
    });
    return () => {
      ++revision.current;
      unsubscribe();
    };
  }, [load, replace]);
  // One check shared by the page, the sheet and the banner.
  const check = useReadinessCheck(onSnapshot);
  const mode = state.phase === 'loaded' ? readinessGateMode(state.data.snapshot) : null;

  // Deferral is per server and outlives this gate; a standalone gate (tests,
  // previews) keeps its own.
  const [ownDeferrals] = useState(() => new SetupDeferrals());
  const deferrals = setupDeferrals ?? ownDeferrals;
  const deferralKey = serverKey ?? DEFAULT_RUNTIME_ID;
  const [setupDeferred, setSetupDeferred] = useState(() => deferrals.has(deferralKey));
  const deferSetup = useCallback(() => {
    deferrals.defer(deferralKey);
    setSetupDeferred(true);
  }, [deferrals, deferralKey]);

  // Once the workspace has shown, a later loss of every provider never swaps
  // it for the full page: it stays partial, with any open sheet intact.
  const [workspaceShown, setWorkspaceShown] = useState(false);
  const showWizard = mode === 'wizard' && !setupDeferred && !workspaceShown;
  if (mode !== null && !showWizard && !workspaceShown) setWorkspaceShown(true);
  const setupIncomplete = mode !== null && mode !== 'complete' && !showWizard;

  // The on-demand sheet, owned here so a pending check, a loss of providers
  // and a close all read the same state.
  const [setupSheetOpen, setSetupSheetOpen] = useState(false);
  if (setupSheetOpen && !setupIncomplete) setSetupSheetOpen(false);
  const openSetupSheet = useCallback(() => setSetupSheetOpen(true), []);
  const closeSetupSheet = useCallback(() => setSetupSheetOpen(false), []);
  // No ready provider while the workspace shows and the sheet is closed —
  // closed by the user, or dismissed before the loss arrived — counts as
  // deferring setup for this server.
  useEffect(() => {
    if (mode === 'wizard' && workspaceShown && !setupSheetOpen && !setupDeferred) deferSetup();
  }, [mode, workspaceShown, setupSheetOpen, setupDeferred, deferSetup]);

  // The full-page wizard keeps focus: a notification click is acknowledged
  // with a note and never replayed once setup finishes or is deferred.
  const { controller: landing } = useNotificationLanding();
  useEffect(() => {
    if (landing === null || !showWizard) return;
    const unregister = landing.register({
      kind: 'setup',
      blocked: () => true,
      land: () => false,
    });
    return () => {
      unregister();
      if (landing.getOutcome().kind === 'blocked') landing.dismiss();
    };
  }, [landing, showWizard]);

  const onSetupIncompleteChangeRef = useRef(onSetupIncompleteChange);
  onSetupIncompleteChangeRef.current = onSetupIncompleteChange;
  useEffect(() => {
    onSetupIncompleteChangeRef.current(setupIncomplete);
  }, [setupIncomplete]);
  useEffect(() => () => onSetupIncompleteChangeRef.current(false), []);

  if (state.phase === 'loading') {
    return (
      <section className="shell-card setup-gate" aria-label="Runtime readiness">
        <p className="setup-gate__loading" role="status" aria-live="polite">
          <span className="setup-gate__mark" aria-hidden="true">
            ↻
          </span>{' '}
          Checking runtime readiness…
        </p>
      </section>
    );
  }

  if (state.phase === 'error') {
    return (
      <section className="shell-card setup-gate" aria-label="Runtime readiness">
        {/* The parsed canonical error owns the presentation — code, title,
         * summary, remediation — so no hand-written remediation sentence
         * rides along. The server stays connected: Retry re-reads readiness
         * alone, and choosing another server keeps this one marked current. */}
        <ErrorSurface error={state.error} variant="compact" localAction={retryAction(reload)} />
        <ServerSwitcher currentLabel="" tone="error" enabled variant="readiness" />
      </section>
    );
  }

  const { snapshot, checkedAt } = state.data;
  if (!showWizard) {
    return (
      <WorkspaceShell
        attentionItems={attentionItems}
        refreshAttention={refreshAttention}
        attentionDrafts={attentionDrafts}
        setAttentionDrafts={setAttentionDrafts}
        attentionJump={attentionJump}
        onAttentionJumpHandled={onAttentionJumpHandled}
        onAttentionJump={onAttentionJump}
        routeRequest={routeRequest}
        updateState={updateState}
        updateDismissedVersion={updateDismissedVersion}
        schedulingUpdate={schedulingUpdate}
        onDismissUpdate={onDismissUpdate}
        onOpenUpdatesSettings={onOpenUpdatesSettings}
        onInstallUpdateWhenIdle={onInstallUpdateWhenIdle}
        onOpenPalette={onOpenPalette}
        setupReadiness={
          setupIncomplete
            ? {
                snapshot,
                onSnapshot,
                check,
                checkedAt,
                server,
                sheetOpen: setupSheetOpen,
                openSheet: openSetupSheet,
                closeSheet: closeSetupSheet,
              }
            : null
        }
      />
    );
  }

  return (
    <>
      <SetupRequestNote />
      <SetupWizard
        snapshot={snapshot}
        onSnapshot={onSnapshot}
        check={check}
        checkedAt={checkedAt}
        server={server}
        onDefer={deferSetup}
      />
    </>
  );
}
