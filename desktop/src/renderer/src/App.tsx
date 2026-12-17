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

import {
  backgroundRecoveryScan,
  invalidateRecoveryScan,
  setRecoveryServer,
} from './features/recovery/recoveryScans';
import { DEFAULT_RUNTIME_ID, disabledMainWindowUiState } from '../../shared/ipc';
import type {
  AppRouteEvent,
  AttentionItem,
  RoutedRequest,
  SessionDrafts,
  UpdateState,
} from '../../shared/ipc';
import { ConnectionShell } from './components/ConnectionShell';
import { CommandPalette } from './components/CommandPalette';
import { HelpOverlay } from './components/HelpOverlay';
import { ReadinessGate } from './components/ReadinessGate';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { emptyAttentionDrafts, type AttentionDrafts } from './features/AttentionInbox';
import {
  AttentionReadContext,
  AttentionReadStore,
  useAttentionView,
  type AttentionRefreshResult,
} from './features/attention/attentionRead';
import { attentionSubmissionGate } from './features/attention/submissionGate';
import {
  NotificationLandingContext,
  NotificationLandingController,
} from './features/attention/notificationLanding';
import { useConnectionState, useSystemAccentMirror, useTheme } from './hooks';
import { usePassAutoStartDriver } from './features/refactor/passAutoStart';
import { ExplainChatProvider } from './explainChat';
import { CreationDraftsContext, CreationDraftsStore } from './features/creationDrafts';
import {
  SupervisorDeliveryController,
  SupervisorDeliveryProvider,
} from './features/supervisor/supervisorDelivery';
import {
  SupervisorDraftsContext,
  SupervisorDraftsStore,
} from './features/supervisor/supervisorDrafts';
import {
  createSupervisorStatusStore,
  SupervisorStatusProvider,
  type SupervisorStatusStore,
} from './features/supervisor/supervisorStatus';
import { defined } from '../../shared/defined';
import { SessionNavigation, SessionNavigationContext } from './navigation/sessionNavigation';
import {
  SidebarDisclosureContext,
  SidebarDisclosureStore,
} from './features/sidebar/sidebarDisclosure';
import { exportSessionDrafts, importSessionDrafts } from './sessionDrafts';
import {
  sharedReviewEdits,
  subscribeReviewEditsHandoff,
} from './features/reviewDraft/reviewEditSession';
import { answerDraftCapture, type DraftCaptureOwners } from './draftCapture';
import { SetupDeferrals } from './wizard/setupDeferrals';

export default function App() {
  // Called purely for its side effect (mirroring the resolved theme onto
  // <html data-theme>, following OS changes); the switcher itself now lives
  // in the Settings window's Appearance pane, whose own useTheme() instance
  // reaches this one through the main process's theme broadcast.
  const theme = useTheme();
  useSystemAccentMirror(theme.resolved);
  const connection = useConnectionState();
  const runtimeReady = connection.status === 'ready';
  const serverKey = connection.serverKey ?? null;
  /**
   * The one current view of the connected server's requests: the bell, the
   * inbox, the sidebar and every inline decision read it, and a failed read
   * keeps the last known rows marked out of date instead of clearing them.
   */
  const attentionRead = useRef<AttentionReadStore | null>(null);
  if (attentionRead.current === null) {
    attentionRead.current = new AttentionReadStore(() => window.agentico.getAttention());
  }
  const attentionServerKey = runtimeReady ? (serverKey ?? DEFAULT_RUNTIME_ID) : null;
  // Layout effects run before every passive effect, so no child's first
  // refresh can read under the previous server.
  useLayoutEffect(() => {
    attentionRead.current!.setServer(attentionServerKey);
    // Scans and late replies are scoped to the ready server alone.
    setRecoveryServer(attentionServerKey);
    // Answer holds follow the server; a reconnect blip keeps them.
    if (attentionServerKey !== null) attentionSubmissionGate.setServer(attentionServerKey);
  }, [attentionServerKey]);
  const attentionView = useAttentionView(attentionRead.current);
  // A launch's automatic start follows the pass through any detour and is
  // canceled when the connection drops or the server changes.
  usePassAutoStartDriver(attentionServerKey);
  /**
   * Attention drafts are scoped to the connected server's identity: this
   * component deliberately does NOT unmount during a connection flip, so the
   * map keeps each server's in-progress drafts and nothing bleeds across.
   * Entries live for the app session only (a reload hands them to the main
   * process's memory and back); nothing is persisted.
   */
  const [draftsByServer, setDraftsByServer] = useState<ReadonlyMap<string, AttentionDrafts>>(
    () => new Map(),
  );
  const draftsByServerRef = useRef(draftsByServer);
  draftsByServerRef.current = draftsByServer;
  const attentionDrafts: AttentionDrafts =
    (serverKey !== null ? draftsByServer.get(serverKey) : undefined) ?? emptyAttentionDrafts();
  const setAttentionDrafts = useCallback<Dispatch<SetStateAction<AttentionDrafts>>>(
    (next) => {
      if (serverKey === null) {
        return;
      }
      setDraftsByServer((current) => {
        const previous = current.get(serverKey) ?? emptyAttentionDrafts();
        const resolved = typeof next === 'function' ? next(previous) : next;
        if (resolved === previous) {
          return current;
        }
        const updated = new Map(current);
        updated.set(serverKey, resolved);
        return updated;
      });
    },
    [serverKey],
  );
  const [attentionJump, setAttentionJump] = useState<{
    requestId: number;
    featureId: string;
    attentionId?: string;
    attentionKind?: AttentionItem['kind'];
  } | null>(null);
  const [routeRequest, setRouteRequest] = useState<RoutedRequest | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [updateDismissedVersion, setUpdateDismissedVersion] = useState<string | null>(null);
  const [schedulingUpdate, setSchedulingUpdate] = useState(false);
  // Reported by the readiness gate: the shell is mounted over a runtime whose
  // setup is incomplete, so the palette offers Setup….
  const [setupIncomplete, setSetupIncomplete] = useState(false);
  /**
   * The connection view's recovery chooser is open. A connection restored
   * beneath it keeps the view (and the chooser's list and focus) until the
   * user closes it, so reconnection never takes focus from the chooser.
   */
  const [chooserHold, setChooserHold] = useState(false);
  const routeSequence = useRef(0);
  /**
   * Creation drafts are scoped per server exactly like attention drafts, but
   * through a small store: the sheet captures its state here whenever the
   * ready tree unmounts (disconnect or switch) and rehydrates from it when
   * its server is ready again. In-memory only — a relaunch starts fresh.
   */
  const creationDraftsStore = useRef<CreationDraftsStore | null>(null);
  if (creationDraftsStore.current === null) {
    creationDraftsStore.current = new CreationDraftsStore();
  }
  /**
   * Supervisor composer drafts (text, error reference, attachments, queue)
   * per server, beside the creation drafts and just as in-memory: they
   * survive opening a feature and switching servers, never a relaunch.
   */
  const supervisorDraftsStore = useRef<SupervisorDraftsStore | null>(null);
  if (supervisorDraftsStore.current === null) {
    supervisorDraftsStore.current = new SupervisorDraftsStore();
  }
  /**
   * Supervisor delivery beside the drafts it moves: it follows the ready
   * server's stream and releases that server's queue one message per
   * completed turn, whichever page is shown and while the window is hidden.
   */
  const supervisorDelivery = useRef<SupervisorDeliveryController | null>(null);
  if (supervisorDelivery.current === null) {
    supervisorDelivery.current = new SupervisorDeliveryController(supervisorDraftsStore.current);
  }
  /**
   * The supervisor's lifecycle, the window's focus and the Supervisor row's
   * unread flag per server, beside the drafts and just as in-memory: the
   * sidebar row, update surfaces and setup banner read it from any page.
   */
  const supervisorStatusStore = useRef<SupervisorStatusStore | null>(null);
  if (supervisorStatusStore.current === null) {
    supervisorStatusStore.current = createSupervisorStatusStore();
  }
  /**
   * Each server's current destination, session history and consumed routed
   * requests, above the readiness gate: a disconnect, a failed switch or a
   * switch away and back remounts the workspace without losing where it was
   * or replaying a request it already handled. In-memory only.
   */
  const sessionNavigation = useRef<SessionNavigation | null>(null);
  if (sessionNavigation.current === null) {
    sessionNavigation.current = new SessionNavigation();
  }
  /**
   * A reload or a recreated window resumes the session the main process holds
   * for it. The workspace waits for that read, so no default seed can land
   * first; a failed read starts this load fresh. Every later change is handed
   * back with this load's generation, which outranks any older window's.
   */
  /** How each server's list groups were left; session memory beside navigation. */
  const sidebarDisclosure = useRef<SidebarDisclosureStore | null>(null);
  if (sidebarDisclosure.current === null) {
    sidebarDisclosure.current = new SidebarDisclosureStore();
  }
  /**
   * Each server's "Set up later", above the readiness gate so a reconnect or
   * a switch away and back keeps it until quit. In-memory only.
   */
  const setupDeferrals = useRef<SetupDeferrals | null>(null);
  if (setupDeferrals.current === null) {
    setupDeferrals.current = new SetupDeferrals();
  }
  /**
   * Follows request notification clicks into the mounted workspace, above
   * the readiness gate so a click survives the workspace remounting while
   * it is checked. Main holds a click until a workspace or setup gate
   * registers here.
   */
  const interactionCount = useRef(0);
  const notificationLanding = useRef<NotificationLandingController | null>(null);
  if (notificationLanding.current === null) {
    notificationLanding.current = new NotificationLandingController({
      refresh: () => attentionRead.current!.refresh(),
      check: (clickId) => window.agentico.checkAttentionClick({ clickId }),
      acknowledge: (clickId) => {
        void window.agentico.acknowledgeAttentionClick({ clickId }).catch(() => {
          // An unacknowledged click is redelivered once; the duplicate is ignored.
        });
      },
      setReady: (ready) => {
        void window.agentico.setAttentionClickReadiness({ ready }).catch(() => {
          // Main keeps the click until a later registration succeeds.
        });
      },
      subscribeClicks: (listener) => window.agentico.onAttentionClick(listener),
      interactions: () => interactionCount.current,
      navigation: () => sessionNavigation.current!.snapshot(),
    });
  }
  useEffect(() => notificationLanding.current!.start(), []);
  // Any keystroke, press or composition after a click is newer work the
  // jump must not interrupt.
  useEffect(() => {
    const bump = (): void => {
      interactionCount.current += 1;
    };
    const events = ['keydown', 'pointerdown', 'compositionstart'] as const;
    for (const type of events) document.addEventListener(type, bump, true);
    return () => {
      for (const type of events) document.removeEventListener(type, bump, true);
    };
  }, []);
  const [sessionRestored, setSessionRestored] = useState(false);
  /** Settles once the handoff read finished, either way; captures wait for it. */
  const restoredGate = useRef<{ promise: Promise<void>; open(): void } | null>(null);
  if (restoredGate.current === null) {
    let open = (): void => undefined;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    restoredGate.current = { promise, open };
  }
  const handoffGeneration = useRef(0);
  const scheduleHandoff = useRef<(() => void) | null>(null);
  /**
   * Hands the session to main now. Resolves the drafts main accepted
   * (undefined when none fit), or null when main refused it; rejects when
   * the push failed. Reads only refs, so it never goes stale.
   */
  const sendHandoff = useCallback(async (): Promise<{
    drafts: SessionDrafts | undefined;
  } | null> => {
    const drafts = exportSessionDrafts({
      supervisor: supervisorDraftsStore.current!,
      creation: creationDraftsStore.current!,
      attention: draftsByServerRef.current,
    });
    const { accepted } = await window.agentico.replaceSessionHandoff({
      generation: handoffGeneration.current,
      servers: sessionNavigation.current!.exportHandoff(),
      ...defined('drafts', drafts),
      sidebar: sidebarDisclosure.current!.exportHandoff(),
    });
    return accepted ? { drafts } : null;
  }, []);
  useEffect(() => {
    let alive = true;
    const navigation = sessionNavigation.current!;
    void window.agentico
      .getSessionHandoff()
      .then(({ handoff }) => {
        if (!alive) return;
        handoffGeneration.current = (handoff?.generation ?? 0) + 1;
        if (handoff === null) return;
        navigation.importHandoff(handoff.servers);
        if (handoff.sidebar !== undefined)
          sidebarDisclosure.current!.importHandoff(handoff.sidebar);
        // Drafts land in their owners before any surface mounts, so no
        // default can overwrite them; each stays with its own server.
        if (handoff.drafts !== undefined) {
          setDraftsByServer(
            importSessionDrafts(handoff.drafts, {
              supervisor: supervisorDraftsStore.current!,
              creation: creationDraftsStore.current!,
            }),
          );
        }
      })
      .catch(() => {
        handoffGeneration.current = 1;
      })
      .finally(() => {
        if (alive) setSessionRestored(true);
        restoredGate.current!.open();
      });
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!sessionRestored) return;
    const navigation = sessionNavigation.current!;
    let scheduled = false;
    const push = (): void => {
      scheduled = false;
      sendHandoff().catch(() => {
        // Losing the handoff only costs resuming position after a reload.
      });
    };
    // Coalesced per task: a burst of keystrokes or a scan is one message.
    const schedule = (): void => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(push);
    };
    const unsubscribe = navigation.subscribe(schedule);
    const unsubscribeViews = navigation.subscribeViews(schedule);
    const unsubscribeSupervisor = supervisorDraftsStore.current!.subscribe(schedule);
    const unsubscribeCreation = creationDraftsStore.current!.subscribeHandoff(schedule);
    const unsubscribeReviewEdits = subscribeReviewEditsHandoff(schedule);
    const unsubscribeSidebar = sidebarDisclosure.current!.subscribe(schedule);
    scheduleHandoff.current = schedule;
    // A reload tears the page down without another task: hand off now.
    window.addEventListener('pagehide', push);
    return () => {
      unsubscribe();
      unsubscribeViews();
      unsubscribeSupervisor();
      unsubscribeCreation();
      unsubscribeReviewEdits();
      unsubscribeSidebar();
      scheduleHandoff.current = null;
      window.removeEventListener('pagehide', push);
    };
  }, [sendHandoff, sessionRestored]);
  /**
   * Main asks this window to capture its last edit before a quit, a close or
   * an update restart (or to drop one listed draft). A request that arrives
   * before the session is restored waits for it: answering from empty
   * owners would report restored work as absent. Main's bounded wait names
   * a window that never answers as unchecked.
   */
  useEffect(() => {
    let disposed = false;
    const owners: DraftCaptureOwners = {
      supervisor: supervisorDraftsStore.current!,
      creation: creationDraftsStore.current!,
      reviewEdits: sharedReviewEdits(),
      attention: () => draftsByServerRef.current,
      setAttention: (next) => {
        draftsByServerRef.current = next;
        setDraftsByServer(next);
      },
      pushHandoff: sendHandoff,
    };
    const unsubscribe = window.agentico.onDraftCaptureRequested?.((request) => {
      void restoredGate
        .current!.promise.then(async () => {
          if (disposed) return;
          const report = await answerDraftCapture(request, owners);
          await window.agentico.completeDraftCapture(report);
        })
        .catch(() => {
          // Unanswered: main names this window unchecked rather than clear.
        });
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [sendHandoff]);
  // Attention drafts live in state here rather than a store.
  useEffect(() => {
    scheduleHandoff.current?.();
  }, [draftsByServer]);

  /**
   * Settings lives in its own window, so a settings route is an ask to the
   * main process rather than shell state; every other target stays a local
   * route request the mounted shell handles.
   */
  const requestRoute = useCallback((event: AppRouteEvent) => {
    if (event.target === 'settings') {
      void window.agentico
        .openSettingsWindow(defined('section', event.settingsSection))
        .catch(() => {
          // The window is a destination, not a mutation: a failed open never
          // needs to disturb the surface the user is looking at.
        });
      return;
    }
    routeSequence.current += 1;
    setRouteRequest({ id: routeSequence.current, event });
  }, []);

  useEffect(() => window.agentico.onRouteRequest(requestRoute), [requestRoute]);

  // While the runtime is down the shell — the native menu bar's only source of
  // selection and enablement — is not mounted at all, so readiness is pushed
  // from here: the menu goes dark rather than holding whatever it last knew.
  useEffect(() => {
    if (runtimeReady) return;
    void window.agentico.publishUiState(disabledMainWindowUiState()).catch(() => {
      // A menu that stays stale for a moment is never worth surfacing.
    });
  }, [runtimeReady]);

  const refreshUpdates = useCallback(async () => {
    try {
      setUpdateState(await window.agentico.getUpdates());
    } catch {
      setUpdateState(null);
    }
  }, []);

  useEffect(() => {
    void refreshUpdates();
    const interval = setInterval(() => void refreshUpdates(), 60000);
    return () => clearInterval(interval);
  }, [refreshUpdates]);

  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (event.type === 'invalidated' && event.kind === 'updates.changed') {
          void refreshUpdates();
        }
      }),
    [refreshUpdates],
  );

  const refreshAttention = useCallback(
    (): Promise<AttentionRefreshResult> => attentionRead.current!.refresh(),
    [],
  );

  const refreshRecovery = useCallback(() => {
    if (attentionServerKey === null) return;
    // The watchdog owns routine recovery. Its scan stays deliberately quiet —
    // failures included — and goes through the scan coordinator, so an open
    // Recovery sheet learns its own snapshot was superseded instead of acting
    // on one the server has already forgotten. Only an exhausted lifecycle
    // failure is promoted by the server.
    backgroundRecoveryScan(attentionServerKey);
  }, [attentionServerKey]);

  useEffect(() => {
    if (!runtimeReady) return;
    void refreshAttention();
    refreshRecovery();
    return window.agentico.onAppEvent((event) => {
      if (event.type === 'status') {
        void refreshAttention();
        return;
      }
      if (event.type !== 'invalidated') return;
      if (event.kind === 'resync') {
        void refreshAttention();
        // A reconnect may have missed anything: the held scan is untrusted
        // and a new connection generation begins before the quiet rescan.
        if (attentionServerKey !== null) invalidateRecoveryScan(attentionServerKey, 'resync');
        refreshRecovery();
        return;
      }
      if (
        event.kind === 'permission.updated' ||
        event.kind === 'prompt.updated' ||
        event.kind.startsWith('feature') ||
        event.kind.startsWith('lifecycle')
      ) {
        void refreshAttention();
      }
    });
  }, [refreshAttention, refreshRecovery, runtimeReady, attentionServerKey]);

  const attentionItems = attentionView.items;

  return (
    // The explain-in-chat provider rides at the renderer root so every
    // ErrorSurface can route a question to the Supervisor without prop
    // drilling the root requester through panels.
    <ExplainChatProvider requestRoute={runtimeReady ? requestRoute : null}>
      <NotificationLandingContext.Provider value={notificationLanding.current}>
        <AttentionReadContext.Provider value={attentionRead.current}>
          <SessionNavigationContext.Provider value={sessionNavigation.current}>
            <SidebarDisclosureContext.Provider value={sidebarDisclosure.current}>
              <CreationDraftsContext.Provider value={creationDraftsStore.current}>
                <SupervisorDraftsContext.Provider value={supervisorDraftsStore.current}>
                  <SupervisorStatusProvider
                    store={supervisorStatusStore.current}
                    serverKey={runtimeReady ? (serverKey ?? DEFAULT_RUNTIME_ID) : null}
                  >
                    <SupervisorDeliveryProvider
                      controller={supervisorDelivery.current}
                      serverKey={runtimeReady ? (serverKey ?? DEFAULT_RUNTIME_ID) : null}
                      uploadServerKey={runtimeReady ? serverKey : null}
                    >
                      <div className="app-frame">
                        {runtimeReady && sessionRestored && !chooserHold ? (
                          <ReadinessGate
                            key={serverKey}
                            serverKey={serverKey}
                            setupDeferrals={setupDeferrals.current}
                            server={
                              connection.status === 'ready'
                                ? { kind: connection.kind, name: connection.serverName ?? null }
                                : null
                            }
                            attentionItems={attentionItems}
                            refreshAttention={refreshAttention}
                            attentionDrafts={attentionDrafts}
                            setAttentionDrafts={setAttentionDrafts}
                            attentionJump={attentionJump}
                            onAttentionJumpHandled={() => setAttentionJump(null)}
                            routeRequest={routeRequest}
                            onAttentionJump={(featureId, attentionId, attentionKind) => {
                              routeSequence.current += 1;
                              setAttentionJump({
                                requestId: routeSequence.current,
                                featureId,
                                ...defined('attentionId', attentionId),
                                ...defined('attentionKind', attentionKind),
                              });
                            }}
                            updateState={updateState}
                            updateDismissedVersion={updateDismissedVersion}
                            schedulingUpdate={schedulingUpdate}
                            onDismissUpdate={(version) => setUpdateDismissedVersion(version)}
                            onOpenUpdatesSettings={() =>
                              requestRoute({ target: 'settings', settingsSection: 'updates' })
                            }
                            onOpenPalette={() => requestRoute({ target: 'palette' })}
                            onSetupIncompleteChange={setSetupIncomplete}
                            onInstallUpdateWhenIdle={async () => {
                              try {
                                setSchedulingUpdate(true);
                                setUpdateState(await window.agentico.installUpdateWhenIdle());
                              } finally {
                                setSchedulingUpdate(false);
                              }
                            }}
                          />
                        ) : (
                          <ConnectionShell onChooserOpenChange={setChooserHold} />
                        )}
                        <CommandPalette
                          ready={runtimeReady}
                          setupIncomplete={runtimeReady && setupIncomplete}
                          routeRequest={routeRequest}
                          onRoute={requestRoute}
                        />
                        <HelpOverlay routeRequest={routeRequest} />
                      </div>
                    </SupervisorDeliveryProvider>
                  </SupervisorStatusProvider>
                </SupervisorDraftsContext.Provider>
              </CreationDraftsContext.Provider>
            </SidebarDisclosureContext.Provider>
          </SessionNavigationContext.Provider>
        </AttentionReadContext.Provider>
      </NotificationLandingContext.Provider>
    </ExplainChatProvider>
  );
}
