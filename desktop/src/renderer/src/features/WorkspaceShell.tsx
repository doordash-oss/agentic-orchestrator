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
 * The readiness-gated main surface: a translucent Bench sidebar — the pinned
 * Supervisor row plus five lane-grouped sections of every feature — with
 * exactly one content pane mounted at a time: the Supervisor page (home) or
 * one feature's cockpit. Feature creation descends over that pane as a
 * window-modal sheet reached from the toolbar's "New feature" on every page —
 * the pane beneath stays mounted and navigable, so ⌘-digit shortcuts, routed
 * navigation, and attention deep-links change what is underneath without
 * touching the draft.
 * The Recovery sheet descends the same way from every page: it stacks the
 * recovery workspace above bulk resume/retry and is reached from the
 * toolbar, the Recovery and Bulk Resume / Retry commands, and the attention
 * inbox's recovery jump.
 * Partial readiness — a runtime with a ready provider whose setup is still
 * incomplete — adds a compact banner between the toolbar and the pane that
 * names the first blocking issue, and the setup wizard as a sheet that
 * descends like Recovery: from the banner's "Open setup", the Setup…
 * command and the `setup` route, never on its own. A snapshot that becomes
 * complete takes both away.
 * Settings is not a state of this shell at all: it lives in its own window,
 * so every settings entry path is handled in the main process and nothing
 * here has a settings special case.
 * Local settings store ONLY presentation preferences (sidebar collapse and
 * width); the current destination per server is session state owned by the
 * session navigation store above readiness (`navigation/sessionNavigation`)
 * and mirrored to the main process's in-memory session map, so reconnects,
 * switches, reloads and a recreated window return to it while a new app
 * process starts on Supervisor. Every feature itself is always reloaded from
 * the server. "Home" is "no feature selected": fresh launches, server
 * switches with no recorded selection, feature close and feature delete all
 * land on the Supervisor page.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  AttentionItem,
  FeatureSnapshot,
  FeatureSummaryView,
  MainWindowUiState,
  RoutedRequest,
  RuntimeReadinessSnapshot,
  ShellPrefs,
  UpdateState,
} from '../../../shared/ipc';
import {
  applyShellPatch,
  attentionOwnerFeatureId,
  DEFAULT_RUNTIME_ID,
  defaultShellPrefs,
  isConnectionErrorState,
  sameMainWindowUiState,
  type ShellPatch,
} from '../../../shared/ipc';
import type { CanonicalError } from '../../../shared/api/parse';
import {
  featureCommandEnablement,
  isFeatureCommandId,
  type FeatureCommandView,
} from '../../../shared/commands';
import { runFeatureCommand, toggleActiveInspector } from './featureCommands';
import { focusLandingHeading } from '../navigation/landingFocus';
import { parseIpcError } from '../wizard/ipcError';
import { ErrorSurface } from '../components/ErrorSurface';
import { isEditingShortcutTarget } from '../components/CommandPalette';
import { SidebarResizeHandle } from './SidebarResizeHandle';
import { CreateFeatureForm, type CreatedFeature } from './CreateFeatureForm';
import type { CreationFollowUpState } from './creationSubmission';
import { useCreationDrafts, useCreationDraftEntry } from './creationDrafts';
import { FeatureCockpit } from './FeatureCockpit';
import { CloseIcon, NewConversationIcon } from '../components/icons';
import { updateNoticePending } from '../components/UpdatePopover';
import {
  emptyAttentionDrafts,
  SUPERVISOR_ATTENTION_ROUTE,
  type AttentionDrafts,
} from './AttentionInbox';
import {
  SupervisorPage,
  type SupervisorComposeRequest,
  type SupervisorNewConversationRequest,
} from './supervisor/SupervisorPage';
import { useReportSupervisorPageSelected } from './supervisor/supervisorStatus';
import { SidebarChromeControls } from './SidebarChromeControls';
import { ServerSwitcher } from '../components/ServerSwitcher';
import { Toolbar } from './Toolbar';
import { orderDashboardFeatures } from './featureView';
import { classifyLane } from './laneClassification';
import { FeatureSidebar } from './sidebar/FeatureSidebar';
import { buildSidebarModel } from './sidebar/sidebarGroups';
import { ListStatus, type OpenCheck } from './sidebar/ListStatus';
import {
  DRAWER_MEDIA_QUERY,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampWidth,
  dockBounds,
  useViewportWidth,
} from './sidebar/sidebarWidth';
import {
  ReviewSpaceContext,
  claimsKey,
  reviewSpaceLayout,
  type ReviewSpaceOverride,
  type ReviewSpaceRegistry,
} from './sidebar/reviewSpace';
import { useModalDismiss } from '../components/useModalDismiss';
import { RecoverySheet } from './RecoverySheet';
import { SetupWizard, type SetupServerPlace } from '../components/wizard/SetupWizard';
import type { ReadinessCheck } from '../wizard/useReadinessCheck';
import { setupBannerIssue } from '../wizard/deriveWizardState';
import { useConnectionState, useMediaQuery, type LoadState } from '../hooks';
import { defined } from '../../../shared/defined';
import { focusTip } from '../components/focusTip';
import {
  blockingModalOpen,
  destinationFeatureId,
  destinationFromFeatureId,
  PANE_FOCUS_VIEW_SLOT,
  historyKeyDirection,
  useSessionNavigation,
  useSessionNavigationVersion,
  type Destination,
} from '../navigation/sessionNavigation';
import { HISTORY_BLOCKED_REASON, useBlockingModalOpen } from '../navigation/blockingModal';
import { isMacPlatform, isSidebarToggleKey } from '../../../shared/commands';
import {
  capturePaneFocus,
  restorePaneFocus,
  type PaneFocusSnapshot,
} from '../navigation/paneFocus';
import { ReviewDraftNotices } from './reviewDraft/ReviewDraftNotices';
import { useReviewEdits } from './reviewDraft/reviewEditSession';
import { attentionOwner, isReviewAttentionId } from './attention/attentionModel';
import { useNotificationLanding } from './attention/notificationLanding';
import { NotificationLandingNotice } from './attention/NotificationLandingNotice';
import {
  AttentionReadContext,
  currentRefresh,
  useAttentionView,
  type RefreshAttention,
} from './attention/attentionRead';

const EMPTY_REFRESH = currentRefresh();

/** How long a restore waits for lazily loaded content before giving up (frames). */
const PANE_FOCUS_RESTORE_FRAMES = 60;

/**
 * The loaded list remembers which server it was read from, so a late result
 * or a render between a server change and its reload never shows (or makes
 * actionable) another server's rows — feature ids are only unique per server.
 */
/**
 * Every id a complete list vouches for: the parents it lists, plus their
 * active and closed children (the list carries children only under their
 * parent, so a child's absence from the top level proves nothing).
 */
function listedFeatureIds(features: readonly FeatureSummaryView[]): Set<string> {
  const ids = new Set<string>();
  for (const feature of features) {
    ids.add(feature.id);
    if (feature.activeChild !== undefined) ids.add(feature.activeChild.id);
    for (const child of feature.childHistory ?? []) ids.add(child.id);
  }
  return ids;
}

/** The list endpoint's page bound: a full page may be truncated, so it proves no absence. */
const MAX_LISTED_FEATURES = 500;

type ListState = LoadState<{
  phase: 'loaded';
  features: FeatureSnapshot[];
  serverKey: string;
  /** A later refresh failed: these are the server's last rows, out of date. */
  stale: CanonicalError | null;
  /** The read came back with warnings: some features may be missing. */
  incomplete: boolean;
}>;

type Selection = Destination;

/**
 * How many features one list load may fetch detail for. Detail responses cost
 * server-side git freshness probes per repository, so the list must never fan
 * out one per feature: only the selection and the active rows whose sub-line
 * and pip read detail-only fields are refined, and never more than this many.
 */
const MAX_DETAIL_FETCHES = 8;

/**
 * Widens a list summary into the snapshot shape the lane, row, and pip helpers
 * read. Fields the summary DTO does not carry (pipeline profile, roadmap and
 * iteration counters, durable setup, the action catalogue) stay absent rather
 * than invented: a row renders one grade coarser until its detail arrives.
 */
function snapshotFromSummary(summary: FeatureSummaryView): FeatureSnapshot {
  return {
    id: summary.id,
    name: summary.name,
    // Absent from the summary DTO and never read from a list row.
    slug: '',
    status: summary.status,
    currentPhase: summary.currentPhase,
    repos: summary.repos,
    createdAt: summary.createdAt,
    activeRun: summary.activeRun,
    actions: [],
    reviewGate: {
      reviewingGate: false,
      reviewFixing: false,
      validatingPlan: false,
      validatorStatuses: {},
    },
    automaticReview: { mode: 'default', enabled: false, source: 'global' },
    warnings: summary.warnings,
    // The owned-error projection rides the summary, so lanes classify from
    // the same list the detail route will refine.
    errors: summary.errors,
    ...defined('phaseStatus', summary.phaseStatus),
    ...defined('activeChild', summary.activeChild),
    ...defined('childHistory', summary.childHistory),
    ...defined('childHistoryTotal', summary.childHistoryTotal),
    ...defined('childHistoryTruncated', summary.childHistoryTruncated),
  };
}

/** The bounded detail set: the current selection first, then the active rows. */
function detailFetchIds(
  rows: readonly FeatureSnapshot[],
  activeFeatureId: string | null,
): string[] {
  const ids: string[] = [];
  const add = (id: string): void => {
    if (ids.length < MAX_DETAIL_FETCHES && !ids.includes(id)) ids.push(id);
  };
  if (activeFeatureId !== null && rows.some((row) => row.id === activeFeatureId)) {
    add(activeFeatureId);
  }
  for (const row of rows) {
    const lane = classifyLane(row);
    if (lane === 'waiting' || lane === 'failed' || lane === 'running') add(row.id);
  }
  return ids;
}

/** True while a modal other than the Recovery sheet (or its own nested dialogs) owns the window. */
function blockingModalOutsideRecovery(): boolean {
  return [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].some(
    (dialog) => dialog.closest('.recovery-sheet') === null,
  );
}

export function WorkspaceShell({
  attentionItems = [],
  refreshAttention = EMPTY_REFRESH,
  attentionDrafts,
  setAttentionDrafts,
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
  setupReadiness = null,
}: {
  attentionItems?: AttentionItem[];
  refreshAttention?: RefreshAttention;
  attentionDrafts?: AttentionDrafts;
  setAttentionDrafts?: Dispatch<SetStateAction<AttentionDrafts>>;
  attentionJump?: {
    requestId: number;
    featureId: string;
    attentionId?: string;
    /** The request's kind: ids are only unique within one. */
    attentionKind?: AttentionItem['kind'];
  } | null;
  onAttentionJumpHandled?: () => void;
  /** Owned by App: routes a bell/inbox/notification jump into the shell's own selection. */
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
   * Owned by ReadinessGate: non-null while the workspace shows over an
   * incomplete setup. The latest snapshot drives the banner and the wizard
   * sheet; `onSnapshot` replaces the gate's own copy and `check` is the
   * gate's one shared recheck, so a check started in the sheet keeps
   * running when it closes and updates the banner, the sheet and the gate
   * together. The gate also owns whether the sheet is open.
   */
  setupReadiness?: {
    snapshot: RuntimeReadinessSnapshot;
    onSnapshot(next: RuntimeReadinessSnapshot): void;
    check?: ReadinessCheck;
    checkedAt?: number | null;
    server?: SetupServerPlace | null;
    sheetOpen?: boolean;
    openSheet?(): void;
    closeSheet?(): void;
  } | null;
}) {
  // The shared request read's freshness, when App mounts one (tests may not).
  const attentionReadStore = useContext(AttentionReadContext);
  const attentionView = useAttentionView();
  // null while the local shell prefs are being restored.
  const [sidebarPreviewWidth, setSidebarPreviewWidth] = useState<number | null>(null);
  const [shell, setShell] = useState<ShellPrefs | null>(null);
  // Below 700 CSS px the list is a drawer, never docked. That is a fact of
  // the window, not a preference: it never writes `shell.sidebarCollapsed`
  // or `shell.sidebarWidth` (only deliberate toggles and resizes do), so
  // widening back restores whatever the user last chose.
  const isNarrowForSidebar = useMediaQuery(DRAWER_MEDIA_QUERY);
  const viewportWidth = useViewportWidth();
  const dock = isNarrowForSidebar ? null : dockBounds(viewportWidth);
  // The drawer: a session-only, modal browse of the same list. It stays open
  // across a widening until the user picks or dismisses.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDivElement>(null);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const connection = useConnectionState();
  const runtimeReady = connection.status === 'ready';
  // Per-server scoping: the active-feature selection is keyed on the
  // connected server's identity, so switching servers restores each server's
  // own selection. The default scope only covers a ready state older than
  // the serverKey field.
  const scopeKey = connection.serverKey ?? DEFAULT_RUNTIME_ID;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  // Review space: a document review or a multi-file comparison claims room
  // for its work (`useReviewSpace`). The visit key covers the server and
  // every claim, so another server, owner, run or review starts fresh.
  const [reviewClaims, setReviewClaims] = useState<ReadonlyMap<string, string>>(() => new Map());
  const reviewSpaceRegistry = useMemo<ReviewSpaceRegistry>(
    () => ({
      claim: (id, visitKey) =>
        setReviewClaims((claims) =>
          claims.get(id) === visitKey ? claims : new Map(claims).set(id, visitKey),
        ),
      release: (id) =>
        setReviewClaims((claims) => {
          if (!claims.has(id)) return claims;
          const next = new Map(claims);
          next.delete(id);
          return next;
        }),
    }),
    [],
  );
  const liveClaimKey = claimsKey(reviewClaims);
  // An arrow scan through the docked list keeps the layout it started with
  // (and focus in the list) until the reader enters a destination.
  const [scanClaim, setScanClaim] = useState<{ key: string | null } | null>(null);
  const appliedClaimKey = scanClaim === null ? liveClaimKey : scanClaim.key;
  const reviewVisitKey = appliedClaimKey === null ? null : `${scopeKey}\u0001${appliedClaimKey}`;
  // The reviewer's temporary list choices: session-only, never persisted,
  // and only for the visit that made them.
  const [reviewOverrideState, setReviewOverride] = useState<
    (ReviewSpaceOverride & { visitKey: string }) | null
  >(null);
  const reviewOverride =
    reviewOverrideState !== null && reviewOverrideState.visitKey === reviewVisitKey
      ? reviewOverrideState
      : null;
  useEffect(() => {
    setReviewOverride((current) =>
      current !== null && current.visitKey !== reviewVisitKey ? null : current,
    );
  }, [reviewVisitKey]);
  const reviewSpace = reviewSpaceLayout({
    viewport: viewportWidth,
    dock,
    preferredWidth: shell?.sidebarWidth ?? SIDEBAR_DEFAULT_WIDTH,
    preferenceCollapsed: shell?.sidebarCollapsed ?? false,
    claimed: reviewVisitKey !== null,
    override: reviewOverride,
  });
  const reviewSpaceRef = useRef({ visitKey: reviewVisitKey, layout: reviewSpace });
  reviewSpaceRef.current = { visitKey: reviewVisitKey, layout: reviewSpace };
  // Without room to dock — a narrow window, or a review that needs the room —
  // the list is a drawer, opened only on request.
  const drawerMode = dock === null || reviewSpace.tucked || drawerOpen;
  const drawerModeRef = useRef(drawerMode);
  drawerModeRef.current = drawerMode;
  const navigation = useSessionNavigation();
  const reviewEdits = useReviewEdits();
  const navigationVersion = useSessionNavigationVersion(navigation);
  // Reactive, so the menu and the title controls show Back and Forward as
  // unavailable beneath a modal instead of only refusing at dispatch.
  const modalOpen = useBlockingModalOpen();
  // A named server introduces itself by name; a name-less (older) server
  // keeps the generic ready label. Display-only — the footer row still owns
  // exactly one interactive element.
  const runtimeLabel = runtimeReady
    ? (connection.serverName ?? 'Runtime ready')
    : isConnectionErrorState(connection)
      ? 'Runtime needs attention'
      : 'Connecting';
  const runtimeTone = runtimeReady
    ? 'ready'
    : isConnectionErrorState(connection)
      ? 'error'
      : 'progress';
  // The footer dot and the toolbar update button share one predicate, so they
  // appear and disappear together.
  const updatePending = updateNoticePending(updateState, updateDismissedVersion);
  const shellStateRef = useRef<ShellPrefs | null>(null);
  const shellPersistenceRef = useRef<Promise<void>>(Promise.resolve());
  const [list, setList] = useState<ListState>({ phase: 'loading' });
  /** A stale row being checked with a fresh read before it opens. */
  const [openCheck, setOpenCheck] = useState<OpenCheck | null>(null);
  const openCheckTokenRef = useRef(0);
  const [localAttentionDrafts, setLocalAttentionDrafts] = useState(emptyAttentionDrafts);
  const activeAttentionDrafts = attentionDrafts ?? localAttentionDrafts;
  const updateAttentionDrafts = setAttentionDrafts ?? setLocalAttentionDrafts;
  const newFeatureButtonRef = useRef<HTMLButtonElement | null>(null);
  const handledAttentionJump = useRef<number | null>(null);
  const [attentionPreviewRequest, setAttentionPreviewRequest] = useState<{
    requestId: number;
    featureId: string;
    attentionId?: string;
    attentionKind?: AttentionItem['kind'];
    /** A review row's exact checkpoint: opens the review, never the live form. */
    reviewId?: string;
  } | null>(null);
  /** The inbox's exact Supervisor request choice, for the Supervisor page. */
  const [supervisorAttentionRequest, setSupervisorAttentionRequest] = useState<{
    requestId: number;
    attentionId?: string;
    attentionKind?: AttentionItem['kind'];
  } | null>(null);
  /**
   * A notification click on a request no feature or conversation owns: the
   * inbox opens over the current destination with just that row expanded.
   * Negative ids never collide with routed requests' positive ones.
   */
  const [ownerlessInboxRequest, setOwnerlessInboxRequest] = useState<{
    id: number;
    attentionId: string;
    expand: true;
  } | null>(null);
  const ownerlessInboxSequence = useRef(0);
  const handledRouteRequest = useRef<number | null>(null);
  // A routed 'supervisor' request waits here until the Supervisor page —
  // which may only mount after the selection switches to it — consumes it;
  // clearing it then keeps a later remount from replaying the draft.
  const [supervisorCompose, setSupervisorCompose] = useState<SupervisorComposeRequest | null>(null);
  const clearSupervisorCompose = useCallback(() => setSupervisorCompose(null), []);
  // The single "New conversation" intent the toolbar button, the palette and
  // the Navigate menu share; held like a compose request until the Supervisor
  // page consumes it. Ids come from one shell-local counter so every intent is
  // distinct whichever surface raised it.
  const [supervisorNewConversation, setSupervisorNewConversation] =
    useState<SupervisorNewConversationRequest | null>(null);
  const newConversationSeqRef = useRef(0);
  const clearSupervisorNewConversation = useCallback(() => setSupervisorNewConversation(null), []);
  // Route-and-focus signal for the footer's server switcher (the menu and
  // palette "Switch Server…" command lands here).
  const [switcherRoute, setSwitcherRoute] = useState<{ id: number } | null>(null);
  // Cleared when the switcher has consumed a route: the control moves
  // between two homes across the collapse breakpoint, and a kept id would
  // reopen the popover on the remount.
  const clearSwitcherRoute = useCallback(() => setSwitcherRoute(null), []);
  const listRequestRef = useRef(0);
  const listFlight = useRef<{ dirty: boolean } | null>(null);
  const remote = runtimeReady && connection.kind === 'remote';
  const contentPaneRef = useRef<HTMLDivElement | null>(null);
  /** The server and destination the content pane shows, updated after each commit. */
  const shownRef = useRef<{ serverKey: string; destination: Destination } | null>(null);
  /** A Back/Forward step whose pane focus is still to be put back. */
  const pendingRestoreRef = useRef<{
    serverKey: string;
    destination: Destination;
    token: number;
    /** Enter opened it: with no remembered place, land on its relevant heading. */
    landing?: boolean;
  } | null>(null);
  // Bumped by every traversal: a newer step cancels an older step's restore.
  const restoreTokenRef = useRef(0);
  // Bumped when a focus hand-off is scheduled for a destination that may
  // already be showing (a previewed feature committed with Enter).
  const [restoreRequest, setRestoreRequest] = useState(0);
  const cancelRestoreRef = useRef<() => void>(() => {});
  /**
   * Per server and feature, the latest list request issued when the feature
   * last became current. Only a list issued after that can prove the feature
   * is gone: an older read may simply predate its creation.
   */
  const knownSinceRef = useRef(new Map<string, number>());
  // The last listed name of each feature, so a deletion can still be named
  // once its row is gone.
  const featureNamesRef = useRef(new Map<string, string>());
  // Confirms deletions an authoritative list proves; assigned every render.
  const confirmListedAbsencesRef = useRef<
    (serverKey: string, request: number, ids: Set<string>) => void
  >(() => {});
  /**
   * The one explanation of a history repair or of a remembered place that
   * is gone, scoped to its server.
   */
  const [historyNotice, setHistoryNotice] = useState<{
    serverKey: string;
    message: string;
  } | null>(null);
  // The creation sheet's open flag and retained draft live per server in a
  // store that survives this shell's unmount (a disconnect or a server
  // switch unmounts the whole ready tree; the store lives above it in App).
  const creationDrafts = useCreationDrafts();
  const creationEntry = useCreationDraftEntry(creationDrafts, scopeKey);
  const creationOpen = creationEntry?.open ?? false;
  const openCreation = useCallback(() => {
    creationDrafts.openDraft(scopeKey);
  }, [creationDrafts, scopeKey]);
  const closeCreation = useCallback(() => {
    // Explicit discard retires the server's draft and its associations.
    creationDrafts.retire(scopeKey);
  }, [creationDrafts, scopeKey]);
  // The cockpit-owned half of the native menu's summary: the live action
  // catalogue behind every feature verb, and the unpersisted inspector state
  // behind the View menu's Show/Hide label.
  const [cockpitUi, setCockpitUi] = useState<{
    serverKey: string;
    featureId: string;
    commands: readonly FeatureCommandView[] | null;
    commandContext: string | null;
    inspectorOpen: boolean;
  } | null>(null);
  const pushedUiStateRef = useRef<MainWindowUiState | null>(null);
  // The Recovery sheet, null while closed. Closing unmounts it, so every open
  // is a fresh sheet: Recovery auto-scans once per open, and a bulk-routed
  // open's preview request (`bulkPreviewKey`) dies with that instance.
  const [recoverySheet, setRecoverySheet] = useState<{ bulkPreviewKey: number | null } | null>(
    null,
  );
  /**
   * A plain open (`null`) keeps an already-open sheet as it is; a bulk-routed
   * open passes its route id, which loads the preview on open — or reloads
   * it when the sheet is already showing, since ⌘⇧B is an explicit ask.
   */
  const openRecoverySheet = useCallback((bulkPreviewKey: number | null) => {
    setRecoverySheet((current) =>
      current !== null && bulkPreviewKey === null ? current : { bulkPreviewKey },
    );
  }, []);
  const closeRecoverySheet = useCallback(() => setRecoverySheet(null), []);
  // The setup wizard sheet: opened only by an explicit ask, and only while
  // setup is incomplete. The gate owns the flag (falling back to local state
  // for a standalone shell); a complete snapshot unmounts the sheet and
  // resets it, so a later regression to partial readiness never reopens it
  // on its own.
  const setupIncomplete = setupReadiness !== null;
  const [localSetupSheetOpen, setLocalSetupSheetOpen] = useState(false);
  if (localSetupSheetOpen && !setupIncomplete) setLocalSetupSheetOpen(false);
  const setupSheetOpen = setupIncomplete && (setupReadiness.sheetOpen ?? localSetupSheetOpen);
  const gateOpenSheet = setupReadiness?.openSheet;
  const gateCloseSheet = setupReadiness?.closeSheet;
  const openSetupSheet = useCallback(
    () => (gateOpenSheet ?? (() => setLocalSetupSheetOpen(true)))(),
    [gateOpenSheet],
  );
  const closeSetupSheet = useCallback(
    () => (gateCloseSheet ?? (() => setLocalSetupSheetOpen(false)))(),
    [gateCloseSheet],
  );
  // Completion while the sheet is open: the sheet hands focus back to its
  // opener when that control still exists; when it went with the banner,
  // focus resumes at the page's normal entry — the Supervisor composer or
  // the feature's heading. Focus the user already moved elsewhere stays put.
  const setupSheetWasOpen = useRef(false);
  useEffect(() => {
    const wasOpen = setupSheetWasOpen.current;
    setupSheetWasOpen.current = setupSheetOpen;
    if (!wasOpen || setupIncomplete) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      const pane = contentPaneRef.current;
      const entry =
        pane?.querySelector<HTMLElement>('.supervisor-page textarea') ??
        pane?.querySelector<HTMLElement>('h1, h2, h3');
      if (entry === null || entry === undefined) return;
      if (!entry.matches('textarea, [tabindex]')) entry.tabIndex = -1;
      entry.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [setupSheetOpen, setupIncomplete]);
  // Keyed by server and feature; the cockpit also remembers the choice in the
  // session navigation store, which survives this shell remounting.
  const [selectedRuns, setSelectedRuns] = useState<Record<string, number | null>>({});
  // The pass a reader came from when they opened its shipped parent's runs,
  // keyed like selectedRuns by server + parent; offered as Return to pass.
  const [passOrigins, setPassOrigins] = useState<Record<string, string>>({});
  const [creationWarnings, setCreationWarnings] = useState<
    Record<string, readonly CanonicalError[]>
  >({});
  // The setup or start a confirmed creation asked for, per server and
  // feature: pending while dispatched, failed with its error until the
  // feature's own recovery action supersedes it.
  const [creationFollowUps, setCreationFollowUps] = useState<Record<string, CreationFollowUpState>>(
    {},
  );
  // Exactly once per created feature, whichever entry point created it.
  const dispatchedFollowUpsRef = useRef(new Set<string>());
  // Bumped by each deliberate navigation, so the list reveals the selection
  // then and never for a background update.
  const [revealToken, setRevealToken] = useState(0);

  // Read by the ⌘2-9/⌘⌃S global listener below, which is registered exactly
  // once on mount: the listener itself must stay referentially stable across
  // re-renders (there's nothing to key its effect deps on that wouldn't churn
  // every keystroke's worth of state), so it reaches through this ref for
  // whatever is current at the moment a shortcut actually fires instead of
  // closing over a stale render's callbacks.
  const shortcutRef = useRef<{
    featureOrder: string[];
    navigateFeature(featureId: string): void;
    toggleSidebar(): void;
    traverse(direction: 'back' | 'forward'): void;
  }>({ featureOrder: [], navigateFeature: () => {}, toggleSidebar: () => {}, traverse: () => {} });

  // ⌘2-9: the 1st-8th feature by absolute sidebar position, counting across
  // every lane regardless of its disclosure state (unlike Arrow/Home/End,
  // which only ever land on a visible row); the pinned Supervisor row is not
  // numbered. ⌘1 — Supervisor — stays entirely on the native-menu →
  // routeRequest("home") path.
  // ⌘⌃S toggles the same persisted collapse the toolbar button does, and ⌘N
  // opens the creation sheet the File item and the palette entry open. All of
  // them bail out untouched when a text input, textarea, or contenteditable
  // element has focus, matching the ⌘K guard in CommandPalette.
  useEffect(() => {
    const isMac = isMacPlatform(navigator.platform);
    const onKeyDown = (event: KeyboardEvent): void => {
      // History keys work from text fields too (one Back from a review must
      // resume the Supervisor draft), but never inside Monaco, where ⌘[ / ⌘]
      // indent and outdent, and never during IME composition.
      const direction = historyKeyDirection(event, isMac);
      if (direction !== null) {
        if (event.target instanceof Element && event.target.closest('.monaco-editor') !== null)
          return;
        event.preventDefault();
        shortcutRef.current.traverse(direction);
        return;
      }
      if (isEditingShortcutTarget(event.target)) return;
      if (isSidebarToggleKey(event, isMac)) {
        event.preventDefault();
        shortcutRef.current.toggleSidebar();
        return;
      }
      const commandKey = event.metaKey || event.ctrlKey;
      // ⌘N mirrors the File item and the palette entry: it opens the creation
      // sheet over whatever pane is current. Opening is idempotent, so the
      // native accelerator and this listener both firing is harmless — the
      // same duplicate-binding posture ⌘K already has.
      if (commandKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        openCreation();
        return;
      }
      if (commandKey && !event.shiftKey && !event.altKey && /^[2-9]$/.test(event.key)) {
        const featureId = shortcutRef.current.featureOrder[Number(event.key) - 2];
        if (featureId === undefined) return;
        event.preventDefault();
        shortcutRef.current.navigateFeature(featureId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /**
   * Seeds the server's session destination once and reflects whatever the
   * session store holds as current into the shell state: a remount (reconnect,
   * failed switch and return) keeps this session's choice even when the main
   * process's copy is a write behind, and a server seen for the first time
   * starts from the main process's session map — empty on a fresh launch.
   */
  const withSessionDestination = useCallback(
    (prefs: ShellPrefs, serverKey: string): ShellPrefs => {
      const stored = destinationFromFeatureId(prefs.featureByServer[serverKey] ?? null);
      const featureId = destinationFeatureId(navigation.seed(serverKey, stored));
      if ((prefs.featureByServer[serverKey] ?? null) === featureId) return prefs;
      return applyShellPatch(prefs, { setActiveFeature: { serverKey, featureId } });
    },
    [navigation],
  );

  // Restore ONLY identity/presentation state locally; corrupt or missing
  // settings fall back to an empty selection.
  useEffect(() => {
    let alive = true;
    const restore = (prefs: ShellPrefs): void => {
      if (!alive) return;
      const next = withSessionDestination(prefs, scopeKeyRef.current);
      shellStateRef.current = next;
      setShell(next);
    };
    window.agentico
      .getSettings()
      .then((settings) => restore(settings.shell))
      .catch(() => restore(defaultShellPrefs()));
    return () => {
      alive = false;
    };
  }, [withSessionDestination]);

  // A switch abandons any check made on the previous server.
  useEffect(() => {
    openCheckTokenRef.current += 1;
    setOpenCheck(null);
  }, [scopeKey]);

  // A server change inside one mount seeds that server's destination too.
  useEffect(() => {
    const current = shellStateRef.current;
    if (current === null) return;
    const next = withSessionDestination(current, scopeKey);
    if (next === current) return;
    shellStateRef.current = next;
    setShell(next);
  }, [scopeKey, withSessionDestination]);

  /**
   * Refines a bounded few sidebar rows with their server detail — the
   * selection first, then the active rows whose sub-line and pip read
   * detail-only fields. Settles per feature: a rejected detail leaves that
   * row rendering from its summary, one grade coarser, and every other row
   * still refines.
   */
  const refineDetails = useCallback(
    async (rows: readonly FeatureSnapshot[], isCurrent: () => boolean) => {
      const ids = detailFetchIds(
        rows,
        shellStateRef.current?.featureByServer[scopeKeyRef.current] ?? null,
      );
      if (ids.length === 0) return;
      const settled = await Promise.allSettled(ids.map((id) => window.agentico.getFeature(id)));
      if (!isCurrent()) return;
      const details = new Map<string, FeatureSnapshot>();
      ids.forEach((id, index) => {
        const result = settled[index];
        if (result?.status === 'fulfilled') details.set(id, result.value);
      });
      if (details.size === 0) return;
      setList((current) =>
        current.phase !== 'loaded'
          ? current
          : {
              ...current,
              features: orderDashboardFeatures(
                current.features.map((feature) => details.get(feature.id) ?? feature),
              ),
            },
      );
    },
    [],
  );

  /**
   * The sidebar renders from the list summaries alone, so every row stays
   * alive even when a single feature's detail is unusable.
   */
  const loadList = useCallback(
    function readList() {
      // Explicit retries and changes made here supersede an earlier read.
      // Stream invalidations instead share one trailing refresh. Otherwise a
      // busy server can invalidate every response before it reaches the UI.
      const flight = { dirty: false };
      listFlight.current = flight;
      const request = ++listRequestRef.current;
      // Fenced by server as well as by request: a read issued for one server
      // never lands after the shell moved to another.
      const serverKey = scopeKeyRef.current;
      const isCurrent = () =>
        request === listRequestRef.current && serverKey === scopeKeyRef.current;
      window.agentico
        .listFeatures()
        .then(
          (list) => {
            if (!isCurrent()) return;
            const rows = orderDashboardFeatures(list.features.map(snapshotFromSummary));
            setList({
              phase: 'loaded',
              features: rows,
              serverKey,
              stale: null,
              incomplete: list.warnings.length > 0,
            });
            // A fresh list ends any check made against the old one.
            setOpenCheck(null);
            // Only a complete list is authoritative: warnings mean a partial read,
            // a full page may have been truncated, and a truncated child history
            // hides closed children.
            if (
              !flight.dirty &&
              list.warnings.length === 0 &&
              list.features.length < MAX_LISTED_FEATURES &&
              !list.features.some((feature) => feature.childHistoryTruncated === true)
            ) {
              confirmListedAbsencesRef.current(serverKey, request, listedFeatureIds(list.features));
            }
            for (const row of rows)
              featureNamesRef.current.set(`${serverKey}\u0000${row.id}`, row.name);
            // Remote detail reads cost a round trip and per-repository probes.
            // Leave those to hover, keyboard focus and the selected cockpit.
            if (remote || flight.dirty) return;
            void refineDetails(rows, isCurrent).catch(() => {
              // Refinement is additive; the summary-derived rows already render.
            });
          },
          (err: unknown) => {
            if (!isCurrent()) return;
            const error = parseIpcError(err);
            // A failed refresh keeps this server's last rows, marked out of date;
            // only a first failure leaves nothing to show.
            setList((current) =>
              current.phase === 'loaded' && current.serverKey === serverKey
                ? { ...current, stale: error }
                : { phase: 'error', error },
            );
          },
        )
        .finally(() => {
          if (listFlight.current !== flight) return;
          listFlight.current = null;
          if (flight.dirty && isCurrent()) readList();
        });
    },
    [refineDetails, remote],
  );

  // The sidebar's feature list follows the authoritative server state: fetch
  // on mount (and for each server) and refetch on any feature-scoped
  // invalidation or full resync.
  useEffect(() => {
    // The local connection lookup resolves just after mount. Starting a list
    // under the placeholder key would immediately repeat it for the real one.
    if (connection.status === 'idle') return;
    setList({ phase: 'loading' });
    loadList();
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') {
        return;
      }
      if (
        event.kind === 'resync' ||
        event.kind.startsWith('feature') ||
        event.kind.startsWith('lifecycle') ||
        event.kind.startsWith('relationship') ||
        event.kind.startsWith('config')
      ) {
        if (listFlight.current !== null) listFlight.current.dirty = true;
        else loadList();
      }
    });
    return () => {
      unsubscribe();
      listFlight.current = null;
      listRequestRef.current += 1;
    };
  }, [connection.status, loadList, scopeKey]);

  /** Persist failures never block the UI — the shell selection is presentation only. */
  const persistPatch = useCallback((patch: ShellPatch) => {
    const base = shellStateRef.current ?? defaultShellPrefs();
    const next = applyShellPatch(base, patch);
    shellStateRef.current = next;
    setShell(next);
    const write = () =>
      window.agentico
        .updateSettings({ shell: patch })
        .then(() => undefined)
        .catch(() => {
          // The server-side feature state is unaffected; keep later writes moving.
        });
    shellPersistenceRef.current = shellPersistenceRef.current.then(write, write);
  }, []);

  /**
   * The one way the current destination changes: the session store records a
   * new entry (a same-destination visit is a no-op), and the shell state and
   * the main process's session map follow it.
   */
  /** Stamps the current destination as known from now on (see knownSinceRef). */
  const markCurrentKnown = useCallback(() => {
    const current = navigation.current(scopeKey);
    if (current?.kind !== 'feature') return;
    knownSinceRef.current.set(`${scopeKey}\u0000${current.featureId}`, listRequestRef.current);
  }, [navigation, scopeKey]);

  const visit = useCallback(
    (destination: Destination) => {
      if (navigation.visit(scopeKey, destination)) setHistoryNotice(null);
      setRevealToken((token) => token + 1);
      // Any newer navigation supersedes a pending check and its explanation.
      openCheckTokenRef.current += 1;
      setOpenCheck(null);
      markCurrentKnown();
      const featureId = destinationFeatureId(destination);
      if ((shellStateRef.current?.featureByServer[scopeKey] ?? null) === featureId) return;
      persistPatch({ setActiveFeature: { serverKey: scopeKey, featureId } });
    },
    [markCurrentKnown, navigation, persistPatch, scopeKey],
  );

  const selectFeature = useCallback(
    (featureId: string) => visit({ kind: 'feature', featureId }),
    [visit],
  );

  /** Dispatches a creation's chosen follow-up once, after its feature opened. */
  const runCreationFollowUp = useCallback(
    (serverKey: string, featureId: string, action: CreatedFeature['followUp']) => {
      const key = `${serverKey}\u0000${featureId}`;
      if (dispatchedFollowUpsRef.current.has(key)) return;
      dispatchedFollowUpsRef.current.add(key);
      setCreationFollowUps((current) => ({ ...current, [key]: { action, state: 'pending' } }));
      const request =
        action === 'start'
          ? window.agentico.dispatchFeatureAction({ featureId, action: 'start' })
          : window.agentico.dispatchFeatureSetup(featureId);
      request.then(
        () => {
          setCreationFollowUps((current) => {
            const next = { ...current };
            delete next[key];
            return next;
          });
        },
        (err: unknown) => {
          // The feature exists; only the follow-up failed. The cockpit
          // refreshes the feature when the follow-up settles, so its own
          // recovery action comes from the server's catalogue.
          setCreationFollowUps((current) => ({
            ...current,
            [key]: { action, state: 'failed', error: parseIpcError(err) },
          }));
        },
      );
    },
    [],
  );
  const clearCreationFollowUp = useCallback((serverKey: string, featureId: string) => {
    const key = `${serverKey}\u0000${featureId}`;
    setCreationFollowUps((current) => {
      if (current[key]?.state !== 'failed') return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  /** Mirrors the store's current destination into the shell state, without pushing. */
  const reflectCurrent = useCallback(() => {
    const featureId = destinationFeatureId(navigation.current(scopeKey) ?? { kind: 'supervisor' });
    if ((shellStateRef.current?.featureByServer[scopeKey] ?? null) === featureId) return;
    persistPatch({ setActiveFeature: { serverKey: scopeKey, featureId } });
  }, [navigation, persistPatch, scopeKey]);

  /**
   * One step Back or Forward. Rechecked at dispatch: a modal dialog owns the
   * window (nothing moves beneath it, and the move is dropped rather than
   * replayed), and a direction with no stop is a no-op.
   */
  const traverse = useCallback(
    (direction: 'back' | 'forward') => {
      if (blockingModalOpen()) return;
      const target =
        direction === 'back' ? navigation.back(scopeKey) : navigation.forward(scopeKey);
      if (target === null) return;
      setHistoryNotice(null);
      setRevealToken((token) => token + 1);
      openCheckTokenRef.current += 1;
      setOpenCheck(null);
      markCurrentKnown();
      restoreTokenRef.current += 1;
      pendingRestoreRef.current = {
        serverKey: scopeKey,
        destination: target,
        token: restoreTokenRef.current,
      };
      reflectCurrent();
    },
    [markCurrentKnown, navigation, reflectCurrent, scopeKey],
  );

  /** A keyboard-scan move through the list: one history stop for the whole scan. */
  const previewDestination = useCallback(
    (destination: Destination) => {
      navigation.preview(scopeKey, destination);
      openCheckTokenRef.current += 1;
      setOpenCheck(null);
      setHistoryNotice(null);
      markCurrentKnown();
      reflectCurrent();
    },
    [markCurrentKnown, navigation, reflectCurrent, scopeKey],
  );

  /**
   * Repairs this server's history after a confirmed deletion (a successful
   * delete, an authoritative list without the feature, or a not_found read)
   * and explains the change once. Every stop for the feature goes; if it was
   * current, Supervisor takes its place so both directions survive.
   */
  const confirmDeletion = useCallback(
    (serverKey: string, featureId: string) => {
      const removal = navigation.removeFeature(serverKey, featureId);
      // Unsaved review text for the feature stays readable from Supervisor.
      reviewEdits.markFeatureDeleted(serverKey, featureId);
      knownSinceRef.current.delete(`${serverKey}\u0000${featureId}`);
      if (serverKey !== scopeKeyRef.current) return;
      reflectCurrent();
      if (removal.changed) {
        const name = featureNamesRef.current.get(`${serverKey}\u0000${featureId}`) ?? 'A feature';
        setHistoryNotice({
          serverKey,
          message: `${name} was deleted. Back and Forward skip it now.`,
        });
      }
    },
    [navigation, reflectCurrent, reviewEdits],
  );

  confirmListedAbsencesRef.current = (serverKey, request, ids) => {
    for (const entry of navigation.history(serverKey)) {
      if (entry.kind !== 'feature' || ids.has(entry.featureId)) continue;
      const knownSince = knownSinceRef.current.get(`${serverKey}\u0000${entry.featureId}`) ?? 0;
      if (request > knownSince) confirmDeletion(serverKey, entry.featureId);
    }
  };

  /**
   * The sidebar header's chrome-cluster toggle (the toolbar's leading zone
   * hosts it while collapsed): click-to-collapse/expand, persisted
   * through the same settings IPC as the selection — or, without room to
   * dock, the drawer's open/close, which is never persisted. The ⌘⌃S handler
   * above calls this same function.
   */
  const toggleSidebar = useCallback(() => {
    // Without room to dock, the toggle opens and closes the drawer and never
    // touches the saved preference.
    if (drawerModeRef.current) {
      // Another dialog keeps its single focus boundary: the list opens only
      // once it closes (the Changes dialog, say).
      const blocked = modalOpenBesidesDrawer();
      setDrawerOpen((open) => (open ? false : !blocked));
      return;
    }
    // During a review a docked toggle is temporary.
    const review = reviewSpaceRef.current;
    if (review.visitKey !== null) {
      const visitKey = review.visitKey;
      const collapsed = !review.layout.collapsed;
      setReviewOverride((current) => ({
        ...(current?.visitKey === visitKey ? current : {}),
        visitKey,
        collapsed,
      }));
      return;
    }
    const base = shellStateRef.current ?? shell ?? defaultShellPrefs();
    persistPatch({ sidebarCollapsed: !base.sidebarCollapsed });
  }, [persistPatch, shell]);

  /**
   * Goes home: the Supervisor page is "no feature selected", so selecting it
   * is clearing the persisted feature — written only when one is recorded.
   */
  const selectSupervisor = useCallback(() => visit({ kind: 'supervisor' }), [visit]);

  /**
   * A move from outside any open modal — the sidebar, ⌘2-9, the menu, the
   * tray, a notification. A blocking modal owns the window, so the move is
   * dropped (never queued for after dismissal) and the pane beneath, the
   * sheet and its draft stay as they are. Moves a modal makes itself (a
   * creation success, Recovery's Open feature) call `visit` directly.
   */
  const selectFromChrome = useCallback(
    (destination: Destination) => {
      if (blockingModalOpen()) return;
      visit(destination);
    },
    [visit],
  );

  const listStateRef = useRef(list);
  listStateRef.current = list;

  /** Hands the destination its own focus once it shows, as a step Back would. */
  const scheduleDestinationFocus = useCallback(
    (destination: Destination, serverKey: string = scopeKeyRef.current, landing = false) => {
      restoreTokenRef.current += 1;
      pendingRestoreRef.current = {
        serverKey,
        destination,
        token: restoreTokenRef.current,
        ...(landing ? { landing } : {}),
      };
      setRestoreRequest((request) => request + 1);
    },
    [],
  );

  /**
   * A deliberate open from the list, a number, or Search. While the list is
   * out of date a feature opens only after a fresh read of that identity on
   * the same server; only the latest still-intended choice may navigate,
   * and a failed check explains itself in place, keeping work and history.
   */
  const openFromList = useCallback(
    (destination: Destination, onOpened?: () => void) => {
      // The drawer is the one modal a choice may come from (or sit beneath).
      if (modalOpenBesidesDrawer()) return;
      const opened = (): void => {
        setDrawerOpen(false);
        visit(destination);
        onOpened?.();
      };
      const token = ++openCheckTokenRef.current;
      const current = listStateRef.current;
      const serverKey = scopeKeyRef.current;
      const stale =
        current.phase === 'loaded' && current.serverKey === serverKey && current.stale !== null;
      if (destination.kind !== 'feature' || !stale) {
        opened();
        return;
      }
      const { featureId } = destination;
      const name = featureNamesRef.current.get(`${serverKey}\u0000${featureId}`) ?? 'that feature';
      const intended = (): boolean =>
        token === openCheckTokenRef.current && serverKey === scopeKeyRef.current;
      setOpenCheck({ featureId, name, state: 'checking' });
      window.agentico.getFeature(featureId).then(
        (snapshot) => {
          if (!intended() || snapshot.id !== featureId) return;
          setOpenCheck(null);
          if (modalOpenBesidesDrawer()) return;
          opened();
        },
        (err: unknown) => {
          if (!intended()) return;
          const error = parseIpcError(err);
          // A not_found read is an authoritative deletion (Phase 2 rules).
          if (error.code === 'not_found') confirmDeletion(serverKey, featureId);
          setOpenCheck({ featureId, name, state: 'failed', error });
        },
      );
    },
    [confirmDeletion, visit],
  );

  const requestNewConversation = useCallback(() => {
    selectSupervisor();
    newConversationSeqRef.current += 1;
    setSupervisorNewConversation({ id: newConversationSeqRef.current });
  }, [selectSupervisor]);

  const handleFeatureDeleted = useCallback(
    (featureId: string) => {
      setList((current) =>
        current.phase === 'loaded'
          ? {
              ...current,
              features: current.features.filter((feature) => feature.id !== featureId),
            }
          : current,
      );
      // A confirmed deletion repairs history instead of pushing.
      confirmDeletion(scopeKey, featureId);
      // One authoritative refetch; the optimistic filter above already hides the row.
      loadList();
    },
    [confirmDeletion, loadList, scopeKey],
  );

  const featureLabel = useCallback(
    (featureId: string | undefined): string => {
      if (featureId === undefined) return 'Runtime';
      const listed =
        list.phase === 'loaded'
          ? list.features.find((feature) => feature.id === featureId)?.name
          : undefined;
      return listed ?? 'Untitled feature';
    },
    [list],
  );
  const featureLabelRef = useRef(featureLabel);
  featureLabelRef.current = featureLabel;

  const sidebarModel = useMemo(
    () =>
      buildSidebarModel(
        list.phase === 'loaded' && list.serverKey === scopeKey ? list.features : [],
        attentionItems,
      ),
    [attentionItems, list, scopeKey],
  );
  const sidebarModelRef = useRef(sidebarModel);
  sidebarModelRef.current = sidebarModel;
  const loadRowDetail = useCallback(
    (featureId: string) => window.agentico.getFeature(featureId),
    [],
  );

  useEffect(() => {
    if (attentionJump === null) {
      handledAttentionJump.current = null;
      return;
    }
    if (shell === null || handledAttentionJump.current === attentionJump.requestId) return;
    handledAttentionJump.current = attentionJump.requestId;
    if (blockingModalOpen()) {
      // A notification or tray jump never moves beneath a blocking modal.
      onAttentionJumpHandled();
      return;
    }
    if (attentionJump.featureId === '__recovery__') {
      // Recovery opens over whatever page is showing; the selection stays.
      openRecoverySheet(null);
    } else if (attentionJump.featureId === SUPERVISOR_ATTENTION_ROUTE) {
      selectSupervisor();
      setSupervisorAttentionRequest({
        requestId: attentionJump.requestId,
        ...defined('attentionId', attentionJump.attentionId),
        ...defined('attentionKind', attentionJump.attentionKind),
      });
    } else {
      selectFeature(attentionJump.featureId);
      // A kind-qualified jump names a review exactly; an older id-only jump
      // still recognises the review id's shape.
      const isReview =
        attentionJump.attentionKind === undefined
          ? isReviewAttentionId(attentionJump.attentionId)
          : attentionJump.attentionKind === 'review';
      const reviewId = isReview ? attentionJump.attentionId : undefined;
      setAttentionPreviewRequest({
        requestId: attentionJump.requestId,
        featureId: attentionJump.featureId,
        ...defined('attentionId', reviewId === undefined ? attentionJump.attentionId : undefined),
        ...defined(
          'attentionKind',
          reviewId === undefined ? attentionJump.attentionKind : undefined,
        ),
        ...defined('reviewId', reviewId),
      });
    }
    onAttentionJumpHandled();
  }, [
    attentionJump,
    onAttentionJumpHandled,
    openRecoverySheet,
    selectFeature,
    selectSupervisor,
    shell,
  ]);

  const closeAttentionPreview = useCallback(() => setAttentionPreviewRequest(null), []);

  // A notification click lands here once the shell has its destination: the
  // same owner jump the inbox makes, kind and id together.
  const { controller: notificationLanding } = useNotificationLanding();
  const onAttentionJumpRef = useRef(onAttentionJump);
  onAttentionJumpRef.current = onAttentionJump;
  const shellReady = shell !== null;
  useEffect(() => {
    if (notificationLanding === null || !shellReady) return;
    return notificationLanding.register({
      kind: 'workspace',
      blocked: blockingModalOpen,
      land: (item) => {
        const owner = attentionOwner(item);
        if (owner.kind === 'supervisor') {
          onAttentionJumpRef.current(SUPERVISOR_ATTENTION_ROUTE, item.id, item.kind);
        } else if (owner.kind === 'feature') {
          onAttentionJumpRef.current(attentionOwnerFeatureId(item)!, item.id, item.kind);
        } else {
          ownerlessInboxSequence.current -= 1;
          setOwnerlessInboxRequest({
            id: ownerlessInboxSequence.current,
            attentionId: item.id,
            expand: true,
          });
        }
        return true;
      },
    });
  }, [notificationLanding, shellReady]);

  // The docked list is out of the layout in drawer mode (never persisted) or
  // by the user's explicit choice — see the comment above
  // `isNarrowForSidebar`. Computed here, ahead of the restore gate below,
  // because the pushed summary carries what the user actually sees rather
  // than only what is stored.
  const effectiveSidebarCollapsed = shell !== null && (reviewSpace.collapsed || drawerMode);
  // What the list toggle shows: hidden only while neither docked nor drawn.
  const listHidden = effectiveSidebarCollapsed && !drawerOpen;
  /** The rendered selection, for effects declared ahead of the restore gate. */
  const selectionRef = useRef<Selection>({ kind: 'supervisor' });

  // The drawer is modal: Escape, the close control and the backdrop cancel
  // browsing and hand focus back to whatever opened it (a draft keeps its
  // range); commands beneath stay blocked while it is open.
  useModalDismiss(drawerRef, closeDrawer, drawerOpen);
  // Declared after the modal hook so it runs after its first-control focus:
  // browsing starts at the current row, or its closed heading.
  useEffect(() => {
    if (!drawerOpen) return;
    const drawer = drawerRef.current;
    if (drawer === null) return;
    const current = selectionRef.current;
    const row =
      current.kind === 'feature' ? sidebarModelRef.current.rows.get(current.featureId) : null;
    const target =
      (current.kind === 'supervisor'
        ? document.getElementById('sidebar-supervisor')
        : document.getElementById(`sidebar-row-${current.featureId}`)) ??
      (row != null ? document.getElementById(`sidebar-group-${row.group}`) : null) ??
      document.getElementById('sidebar-supervisor');
    if (target !== null && drawer.contains(target)) {
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'nearest' });
    }
  }, [drawerOpen]);

  // Another server's list is another list: its highlight never carries over.
  useEffect(() => {
    setDrawerOpen(false);
    setScanClaim(null);
  }, [scopeKey]);

  // When the docked list goes away with focus inside it (a deliberate hide,
  // or the window narrowing into drawer mode), focus moves to the toggle that
  // brings it back rather than falling to the document.
  const sidebarNavRef = useRef<HTMLElement>(null);
  const sidebarHadFocusRef = useRef(false);
  const drawerWasOpenRef = useRef(false);
  useLayoutEffect(() => {
    const drawerJustClosed = drawerWasOpenRef.current && !drawerOpen;
    drawerWasOpenRef.current = drawerOpen;
    if (!listHidden) return;
    const hadFocus = sidebarHadFocusRef.current;
    sidebarHadFocusRef.current = false;
    // The drawer's own dismissal restores its invoker.
    if (!hadFocus || drawerJustClosed) return;
    const active = document.activeElement;
    const nav = sidebarNavRef.current;
    if (active !== null && active !== document.body && nav?.contains(active) !== true) return;
    document.querySelector<HTMLElement>('.toolbar .toolbar__sidebar-toggle')?.focus();
  }, [drawerOpen, listHidden]);

  /**
   * The coarse summary the native menu bar runs on. Recomputed only from the
   * things it names — selection, readiness, the two chrome toggles, and the
   * selected feature's live action catalogue.
   */
  /**
   * The selected feature, but only once this server's live list carries it:
   * the sole feature that may enable feature commands. Null on the
   * Supervisor page, while the list is loading or failed, and for a selection
   * the server no longer lists.
   */
  const liveSelectedFeatureId = useMemo(() => {
    const featureId = shell?.featureByServer[scopeKey] ?? null;
    if (featureId === null || list.phase !== 'loaded' || list.serverKey !== scopeKey) return null;
    return list.features.some((feature) => feature.id === featureId) ? featureId : null;
  }, [list, scopeKey, shell]);
  const liveSelectedFeatureIdRef = useRef(liveSelectedFeatureId);
  liveSelectedFeatureIdRef.current = liveSelectedFeatureId;

  const uiStateSummary: MainWindowUiState | null = useMemo(() => {
    if (shell === null) return null;
    const activeFeatureId = shell.featureByServer[scopeKey] ?? null;
    const cockpitMatches =
      cockpitUi !== null &&
      cockpitUi.serverKey === scopeKey &&
      liveSelectedFeatureId !== null &&
      cockpitUi.featureId === liveSelectedFeatureId;
    return {
      activeFeatureId,
      runtimeReady,
      sidebarCollapsed: listHidden,
      inspectorOpen: cockpitMatches ? cockpitUi.inspectorOpen : false,
      // The Supervisor page has nothing to inspect, so there is no toggle to offer.
      inspectorAvailable: activeFeatureId !== null,
      setupIncomplete,
      canGoBack: !modalOpen && navigation.backTarget(scopeKey) !== null,
      canGoForward: !modalOpen && navigation.forwardTarget(scopeKey) !== null,
      ...menuFeatureCommands(
        cockpitMatches ? cockpitUi.commands : null,
        liveSelectedFeatureId !== null,
      ),
      ...(cockpitMatches && cockpitUi.commandContext !== null
        ? { featureCommandContext: cockpitUi.commandContext }
        : {}),
    };
  }, [
    cockpitUi,
    listHidden,
    liveSelectedFeatureId,
    modalOpen,
    navigation,
    navigationVersion,
    runtimeReady,
    scopeKey,
    setupIncomplete,
    shell,
  ]);

  // Push on change only: an identical summary — an unchanged snapshot refresh,
  // a re-render, a repeated readiness event — never reaches the main process.
  useEffect(() => {
    if (uiStateSummary === null) return;
    const previous = pushedUiStateRef.current;
    if (previous !== null && sameMainWindowUiState(previous, uiStateSummary)) return;
    pushedUiStateRef.current = uiStateSummary;
    void window.agentico.publishUiState(uiStateSummary).catch(() => {
      // The menu is a convenience surface; a failed push never disturbs the
      // window the user is looking at.
    });
  }, [uiStateSummary]);

  useEffect(() => {
    if (shell === null || routeRequest === null) return;
    if (handledRouteRequest.current === routeRequest.id) return;
    handledRouteRequest.current = routeRequest.id;
    // The session store outlives this shell: a request already consumed by an
    // earlier mount (before a reconnect or a server switch) is never replayed.
    if (!navigation.claimRoute(routeRequest)) return;
    // Routed navigation never moves beneath a blocking modal (an open
    // creation sheet included): the move is dropped, never replayed, and the
    // sheet and its draft stay intact.
    if (routeRequest.event.target === 'home') {
      selectFromChrome({ kind: 'supervisor' });
    } else if (routeRequest.event.target === 'back' || routeRequest.event.target === 'forward') {
      traverse(routeRequest.event.target);
    } else if (routeRequest.event.target === 'supervisor') {
      const { draft: routedDraft, errorReference: routedReference } = routeRequest.event;
      // Explain in chat and compose carry their own content and may come from
      // inside a dialog; a bare Message Supervisor is chrome navigation.
      if (routedDraft === undefined && routedReference === undefined && blockingModalOpen()) return;
      // Explain in chat from Recovery lands on an editable draft, never under
      // the sheet it came from.
      setRecoverySheet(null);
      selectSupervisor();
      const { draft, errorReference } = routeRequest.event;
      setSupervisorCompose({
        id: routeRequest.id,
        serverKey: scopeKey,
        ...defined('draft', draft),
        ...defined('errorReference', errorReference),
      });
    } else if (routeRequest.event.target === 'new-conversation') {
      if (blockingModalOpen()) return;
      requestNewConversation();
    } else if (routeRequest.event.target === 'recovery') {
      // An open form or confirmation keeps the one modal focus boundary.
      if (blockingModalOutsideRecovery()) return;
      openRecoverySheet(null);
    } else if (routeRequest.event.target === 'bulk') {
      if (blockingModalOutsideRecovery()) return;
      openRecoverySheet(routeRequest.id);
    } else if (routeRequest.event.target === 'setup') {
      // A complete runtime has nothing to set up: the route is a no-op. An
      // open sheet or form keeps the one modal focus boundary (an open setup
      // sheet already is the destination).
      if (setupIncomplete && !blockingModalOpen()) openSetupSheet();
    } else if (routeRequest.event.target === 'new-feature') {
      openCreation();
    } else if (routeRequest.event.target === 'toggle-sidebar') {
      shortcutRef.current.toggleSidebar();
    } else if (routeRequest.event.target === 'toggle-inspector') {
      toggleActiveInspector();
    } else if (routeRequest.event.target === 'select-feature') {
      const featureId = routeRequest.event.featureId;
      if (featureId !== undefined) {
        const destination: Destination = { kind: 'feature', featureId };
        const serverKey = scopeKey;
        // A search result opens with its own focus, like a step Back would.
        openFromList(destination, () => scheduleDestinationFocus(destination, serverKey));
      }
    } else if (routeRequest.event.target === 'switch-server') {
      // The switcher lives outside the drawer: put the drawer away first.
      setDrawerOpen(false);
      setSwitcherRoute({ id: routeRequest.id });
    } else if (routeRequest.event.target === 'feature-command') {
      // The route carries only the command's identity; the funnel resolves the
      // target from the live selection and re-checks its live enablement, so a
      // click that raced a selection change is a no-op.
      const { command, effect, context } = routeRequest.event;
      const featureId = liveSelectedFeatureIdRef.current;
      const shownFeatureId = routeRequest.event.featureId ?? featureId;
      // A click the menu built for another feature never runs on this one.
      if (
        command !== undefined &&
        isFeatureCommandId(command) &&
        featureId !== null &&
        shownFeatureId === featureId
      ) {
        runFeatureCommand(command, {
          featureId,
          ...defined('effect', effect),
          ...defined('context', context),
        });
      }
    }
  }, [
    navigation,
    openFromList,
    openRecoverySheet,
    openSetupSheet,
    requestNewConversation,
    routeRequest,
    scopeKey,
    selectFeature,
    selectSupervisor,
    setupIncomplete,
    shell,
    traverse,
  ]);

  // The supervisor status store decides read-ness from the selected page:
  // the Supervisor page is "no feature selected" once the shell restored.
  const shownDestination = destinationFromFeatureId(shell?.featureByServer[scopeKey] ?? null);
  const shownFeatureId = destinationFeatureId(shownDestination);
  useEffect(() => {
    shownRef.current = {
      serverKey: scopeKey,
      destination: destinationFromFeatureId(shownFeatureId),
    };
  }, [scopeKey, shownFeatureId]);

  /**
   * Remembers the last meaningful focus in the content pane — element,
   * selection endpoints and direction, internal scroll — as it happens, so a
   * pointer, shortcut, overlay or unmount that takes focus away later can no
   * longer replace it. Focus outside the pane (the list, the toolbar, an
   * overlay) is never recorded.
   */
  useEffect(() => {
    const record = (element: Element | null): void => {
      const pane = contentPaneRef.current;
      const shown = shownRef.current;
      if (pane === null || shown === null) return;
      const snapshot = capturePaneFocus(pane, element);
      if (snapshot === null) return;
      navigation.rememberView(shown.serverKey, shown.destination, PANE_FOCUS_VIEW_SLOT, snapshot);
    };
    const onActive = (): void => record(document.activeElement);
    const onFocusOut = (event: FocusEvent): void =>
      record(event.target instanceof Element ? event.target : null);
    const onScroll = (event: Event): void => {
      if (event.target === document.activeElement) onActive();
    };
    document.addEventListener('focusin', onActive);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('selectionchange', onActive);
    document.addEventListener('keyup', onActive, true);
    document.addEventListener('pointerup', onActive, true);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('focusin', onActive);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('selectionchange', onActive);
      document.removeEventListener('keyup', onActive, true);
      document.removeEventListener('pointerup', onActive, true);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [navigation]);

  /**
   * A remount over a server this session already visited — a switch away
   * and back, a failed switch or a reload that resumed the handoff — resumes
   * the current destination's pane focus like a traversal would. A first
   * visit keeps the Phase 1 first-entry behaviour.
   */
  const resumeOnMountRef = useRef<Destination | null | undefined>(undefined);
  if (resumeOnMountRef.current === undefined) {
    resumeOnMountRef.current = navigation.current(scopeKey);
  }
  useEffect(() => {
    const destination = resumeOnMountRef.current;
    if (destination === null || destination === undefined) return;
    resumeOnMountRef.current = null;
    restoreTokenRef.current += 1;
    pendingRestoreRef.current = {
      serverKey: scopeKey,
      destination,
      token: restoreTokenRef.current,
    };
  }, [scopeKey]);

  /**
   * After Back or Forward lands, puts the destination's remembered pane
   * focus back once: content and geometry first, then focus without
   * scrolling. It waits a bounded number of frames for lazy content, and
   * gives up on user movement (a pointer or key), a newer step, a modal or
   * unmount — it never steals focus afterwards. If the remembered element is
   * gone and focus fell to nothing, the selected list row is the survivor.
   */
  useEffect(() => {
    const pending = pendingRestoreRef.current;
    if (pending === null) return;
    if (pending.serverKey !== scopeKey) return;
    if (destinationFeatureId(pending.destination) !== shownFeatureId) return;
    pendingRestoreRef.current = null;
    const snapshot = navigation.recallView(
      pending.serverKey,
      pending.destination,
      PANE_FOCUS_VIEW_SLOT,
    ) as PaneFocusSnapshot | undefined;
    cancelRestoreRef.current();
    let frames = 0;
    let handle = 0;
    const finish = (): void => {
      cancelAnimationFrame(handle);
      window.removeEventListener('pointerdown', finish, true);
      window.removeEventListener('keydown', finish, true);
      cancelRestoreRef.current = () => {};
    };
    const attempt = (): void => {
      if (pending.token !== restoreTokenRef.current || blockingModalOpen()) return finish();
      const pane = contentPaneRef.current;
      if (pane !== null && snapshot !== undefined) {
        if (restorePaneFocus(pane, snapshot, { focus: true }) === 'restored') return finish();
      }
      // No remembered place: an Enter-opened feature lands on its heading
      // once laid out; until then focus stays in the list.
      if (pane !== null && snapshot === undefined && pending.landing === true) {
        if (focusLandingHeading(pane)) return finish();
        if (frames < PANE_FOCUS_RESTORE_FRAMES) {
          frames += 1;
          handle = requestAnimationFrame(attempt);
          return;
        }
        return finish();
      }
      frames += 1;
      if (snapshot === undefined || frames > PANE_FOCUS_RESTORE_FRAMES) {
        const active = document.activeElement;
        if (active === null || active === document.body) {
          const rowId =
            shownFeatureId === null ? 'sidebar-supervisor' : `sidebar-row-${shownFeatureId}`;
          const row = document.getElementById(rowId);
          row?.focus({ preventScroll: true });
          // Say why focus is on the list rather than where the work was.
          if (snapshot !== undefined && row !== null) {
            setHistoryNotice({
              serverKey: pending.serverKey,
              message: `What you last had focused here is no longer available. Focus is on ${
                shownFeatureId === null ? 'Supervisor' : featureLabelRef.current(shownFeatureId)
              } in the list.`,
            });
          }
        }
        return finish();
      }
      handle = requestAnimationFrame(attempt);
    };
    window.addEventListener('pointerdown', finish, true);
    window.addEventListener('keydown', finish, true);
    cancelRestoreRef.current = finish;
    handle = requestAnimationFrame(attempt);
  }, [navigation, navigationVersion, restoreRequest, scopeKey, shownFeatureId]);

  useEffect(() => () => cancelRestoreRef.current(), []);

  useReportSupervisorPageSelected(
    shell !== null && (shell.featureByServer[scopeKey] ?? null) === null,
  );

  if (shell === null) {
    return (
      <section className="shell-card workspace" aria-label="Workspace">
        <p role="status" aria-live="polite" className="cockpit__loading">
          Restoring workspace…
        </p>
      </section>
    );
  }

  const activeFeatureId = shell.featureByServer[scopeKey] ?? null;
  // The cockpit always reloads its own snapshot directly by id, so a
  // persisted selection is trusted even if the summary list hasn't returned
  // it yet (or ever) — the cockpit itself renders the "no longer exists"
  // state when the server truly has nothing under that id.
  const selection: Selection =
    activeFeatureId !== null
      ? { kind: 'feature', featureId: activeFeatureId }
      : { kind: 'supervisor' };
  selectionRef.current = selection;

  const listLoaded = list.phase === 'loaded' && list.serverKey === scopeKey;
  const features = listLoaded ? list.features : [];

  // The absolute feature order ⌘2-9 count by: every group in display order,
  // every feature within it, whichever groups are open. (Arrow/Home/End
  // walk only the rows an open group shows, the Supervisor row included.)
  const featureOrder = sidebarModel.order;
  const requests = sidebarModel.groups.find((g) => g.group === 'needs-you')?.rows;
  const priority =
    requests?.find((row) => row.state === 'waiting') ??
    requests?.[0] ??
    sidebarModel.groups.find((g) => g.group === 'running')?.rows[0];

  const selectedFeature =
    selection.kind === 'feature'
      ? features.find((feature) => feature.id === selection.featureId)
      : undefined;
  const toolbarTitle =
    selection.kind === 'feature' ? featureLabel(selection.featureId) : 'Supervisor';
  const toolbarSubline =
    selection.kind === 'feature' ? repoBranchSubline(selectedFeature) : undefined;

  // Keep the global ⌘2-9/⌘⌃S listener's stale-closure guard current every
  // render — see the ref's declaration above for why it isn't itself a hook.
  shortcutRef.current = {
    featureOrder,
    navigateFeature: (featureId) => openFromList({ kind: 'feature', featureId }),
    toggleSidebar,
    traverse,
  };

  const destinationLabel = (destination: Destination | null): string | null =>
    destination === null
      ? null
      : destination.kind === 'supervisor'
        ? 'Supervisor'
        : featureLabel(destination.featureId);
  const toolbarHistory = {
    back: {
      targetLabel: destinationLabel(navigation.backTarget(scopeKey)),
      ...defined('blockedReason', modalOpen ? HISTORY_BLOCKED_REASON : undefined),
      onMove: () => traverse('back'),
    },
    forward: {
      targetLabel: destinationLabel(navigation.forwardTarget(scopeKey)),
      ...defined('blockedReason', modalOpen ? HISTORY_BLOCKED_REASON : undefined),
      onMove: () => traverse('forward'),
    },
  };

  // The Claude-Desktop-style window-chrome cluster: exactly one instance,
  // moved between two homes rather than rendered twice. While the sidebar is
  // visible it lives in the sidebar header (right of the traffic lights);
  // once the sidebar collapses that header disappears with it, so the same
  // cluster moves into the toolbar's leading zone, which then carries the
  // traffic-light clearance — the buttons never leave the top-left corner.
  const chromeControls = (
    <SidebarChromeControls
      sidebarCollapsed={effectiveSidebarCollapsed}
      onToggleSidebar={toggleSidebar}
      onOpenPalette={onOpenPalette}
    />
  );

  /**
   * One ServerSwitcher instance, homed where it stays visible: the sidebar
   * footer while the sidebar shows, the toolbar's commands once the sidebar
   * is hidden (a narrow window or the user's explicit choice hides the whole
   * footer — and with it the only landing spot for the routed "Switch
   * Server…" command — otherwise). The toolbar home keeps the pane's first
   * line clear: nothing floats over the content.
   */
  const serverSwitcher = runtimeReady ? (
    <ServerSwitcher
      currentLabel={runtimeLabel}
      tone={runtimeTone}
      enabled
      openRequest={switcherRoute}
      onRouteHandled={clearSwitcherRoute}
    />
  ) : null;

  // The saved preference, fitted to the window: docked within the dock's
  // bounds, drawn within the half-window cap (and the window itself, zoomed).
  const preferredWidth = sidebarPreviewWidth ?? reviewSpace.width;
  const listWidth =
    dock !== null && !drawerOpen
      ? clampWidth(preferredWidth, dock)
      : Math.max(
          Math.min(200, viewportWidth - 48),
          Math.min(preferredWidth, SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth / 2)),
        );

  /** The drawer's own pinned controls: Search and a named close. */
  const drawerHeader = (
    <div className="sidebar__chrome-controls sidebar__drawer-controls">
      <button
        type="button"
        className="toolbar__palette-search"
        aria-label="Search features"
        {...focusTip('Search features')}
        // A pointer keeps the highlighted row focused, so cancelling Search
        // returns to it.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onOpenPalette}
      >
        <svg
          aria-hidden="true"
          width="18"
          height="16"
          viewBox="0 0 18 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        >
          <circle cx="8.25" cy="7.25" r="4.5" />
          <line x1="11.75" y1="10.75" x2="15" y2="14" />
        </svg>
      </button>
      <button
        type="button"
        className="toolbar__sidebar-toggle sidebar__drawer-close"
        aria-label="Close feature list"
        {...focusTip('Close feature list')}
        onClick={closeDrawer}
      >
        <CloseIcon aria-hidden="true" />
      </button>
    </div>
  );

  // Review surfaces anywhere in the workspace claim space through context.
  const workspace = (
    <section
      className="workspace"
      style={{ '--sidebar-width': `${listWidth}px` } as CSSProperties}
      aria-label="Workspace"
      data-sidebar-collapsed={effectiveSidebarCollapsed}
    >
      {drawerOpen ? (
        <div className="sidebar-drawer__backdrop" aria-hidden="true" onClick={closeDrawer} />
      ) : null}
      <div
        ref={drawerRef}
        id={DRAWER_ID}
        className="sidebar-frame"
        data-drawer={drawerOpen}
        {...(drawerOpen
          ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Feature list' }
          : {})}
      >
        <nav
          ref={sidebarNavRef}
          id="feature-sidebar"
          className="sidebar"
          aria-label="Feature sidebar"
          data-collapsed={listHidden}
          onFocus={() => {
            sidebarHadFocusRef.current = true;
          }}
        >
          <div className="sidebar__header">
            {drawerOpen ? drawerHeader : effectiveSidebarCollapsed ? null : chromeControls}
          </div>
          <FeatureSidebar
            onCreate={() => openCreation()}
            serverKey={scopeKey}
            model={sidebarModel}
            loaded={listLoaded}
            selection={selection}
            revealToken={revealToken}
            stale={listLoaded && list.stale !== null}
            onActivate={(destination, how) => {
              // Explicit activation commits the scan where it stands.
              navigation.endScan(scopeKey);
              setScanClaim(null);
              // From the drawer the destination takes focus as the drawer goes;
              // Enter on a feature hands focus to its work once it shows.
              const landing = how === 'keyboard' && destination.kind === 'feature';
              openFromList(
                destination,
                drawerOpen || landing
                  ? () => scheduleDestinationFocus(destination, undefined, landing)
                  : undefined,
              );
            }}
            onPreview={(destination) => {
              if (blockingModalOpen()) return;
              // The docked list keeps its layout through the scan.
              if (!drawerOpen) {
                setScanClaim((scan) => scan ?? { key: liveClaimKey });
              }
              previewDestination(destination);
            }}
            onEndScan={() => {
              navigation.endScan(scopeKey);
              setScanClaim(null);
            }}
            loadDetail={loadRowDetail}
            browsing={drawerOpen}
            hidden={listHidden}
          />
          {/* The list's own state stays local to navigation: the Supervisor
           * page and the open feature stay usable beside it. */}
          <ListStatus
            failure={list.phase === 'error' ? list.error : null}
            stale={listLoaded ? list.stale : null}
            incomplete={listLoaded && list.incomplete}
            check={openCheck}
            onRetry={loadList}
          />
          <div className="sidebar__footer" data-tone={runtimeTone}>
            {/* The runtime pill is the server control while connected; every
             * non-ready state keeps the passive pill. */}
            {!effectiveSidebarCollapsed && serverSwitcher !== null ? (
              serverSwitcher
            ) : (
              <span className="sidebar__runtime" role="status">
                <span aria-hidden="true">●</span> {runtimeLabel}
              </span>
            )}
            {/* Indicator only, never a target: the toolbar button stays the one
             * way into the update popover, and the footer keeps exactly one
             * interactive element. */}
            {updatePending ? (
              <span className="sidebar__update-dot" role="img" aria-label="Update available" />
            ) : null}
          </div>
          {!effectiveSidebarCollapsed && dock !== null && (
            <SidebarResizeHandle
              width={clampWidth(reviewSpace.width, dock)}
              minimum={SIDEBAR_MIN_WIDTH}
              maximum={dock.max}
              onPreview={setSidebarPreviewWidth}
              onCommit={(sidebarWidth) => {
                setSidebarPreviewWidth(null);
                // During a review a resize is temporary.
                if (reviewVisitKey !== null) {
                  const visitKey = reviewVisitKey;
                  setReviewOverride((current) => ({
                    ...(current?.visitKey === visitKey ? current : {}),
                    visitKey,
                    width: sidebarWidth,
                  }));
                  return;
                }
                persistPatch({ sidebarWidth });
              }}
            />
          )}
        </nav>
      </div>

      <div className="content-column">
        <Toolbar
          leading={effectiveSidebarCollapsed ? chromeControls : undefined}
          title={toolbarTitle}
          subline={toolbarSubline}
          history={toolbarHistory}
          {...defined(
            'server',
            effectiveSidebarCollapsed && serverSwitcher !== null ? serverSwitcher : undefined,
          )}
          onNewFeature={() => openCreation()}
          newFeatureButtonRef={newFeatureButtonRef}
          recovery={{
            attention: attentionItems.some((item) => item.kind === 'recovery'),
            onOpen: () => openRecoverySheet(null),
          }}
          attention={{
            items: attentionItems,
            ...(attentionReadStore === null ? {} : { view: attentionView }),
            refresh: refreshAttention,
            onOpenRecovery: () => openRecoverySheet(null),
            featureLabel,
            drafts: activeAttentionDrafts,
            setDrafts: updateAttentionDrafts,
            onJump: onAttentionJump,
            openRequest:
              ownerlessInboxRequest ??
              (routeRequest?.event.target === 'attention'
                ? { id: routeRequest.id, attentionId: routeRequest.event.attentionId }
                : null),
          }}
          update={{
            update: updateState,
            dismissedVersion: updateDismissedVersion,
            scheduling: schedulingUpdate,
            onDismiss: onDismissUpdate,
            onOpenSettings: onOpenUpdatesSettings,
            onInstallWhenIdle: onInstallUpdateWhenIdle,
          }}
          pageActions={
            selection.kind === 'supervisor' ? (
              // Narrow windows collapse this to its icon (app.css); the label
              // stays in the accessibility tree, so the name never changes.
              <button
                type="button"
                className="toolbar__page-action"
                {...focusTip('New conversation')}
                onClick={requestNewConversation}
              >
                <NewConversationIcon className="toolbar__page-action-icon" />
                <span className="toolbar__page-action-label">New conversation</span>
              </button>
            ) : undefined
          }
        />
        <NotificationLandingNotice />
        {historyNotice !== null && historyNotice.serverKey === scopeKey ? (
          <div className="history-notice" role="status">
            <p className="history-notice__text">{historyNotice.message}</p>
            <button
              type="button"
              className="history-notice__dismiss"
              onClick={() => setHistoryNotice(null)}
            >
              Dismiss
            </button>
          </div>
        ) : null}
        {/* Review drafts that outlived their surface: disk problems and
         * preserved text, for this server only (owned by reviewDraft/). */}
        <ReviewDraftNotices serverKey={scopeKey} activeFeatureId={activeFeatureId} />
        {setupReadiness !== null ? (
          <section className="setup-banner" aria-label="Setup incomplete">
            {/* The compact canonical surface takes its role from the issue's
             * class, like every other compact error surface. */}
            <ErrorSurface
              error={setupBannerIssue(setupReadiness.snapshot)}
              variant="compact"
              localAction={{ label: 'Open setup', onAction: openSetupSheet }}
            />
            {/* A check that failed after the sheet closed stays retryable
             * here, beside the issue it could not update. */}
            {!setupSheetOpen && setupReadiness.check?.error != null ? (
              <ErrorSurface
                error={setupReadiness.check.error}
                variant="compact"
                localAction={{ label: 'Check again', onAction: setupReadiness.check.run }}
              />
            ) : null}
          </section>
        ) : null}
        <div
          ref={contentPaneRef}
          className={
            selection.kind === 'feature'
              ? 'content-pane content-pane--flush'
              : 'content-pane content-pane--conversation'
          }
        >
          {selection.kind === 'supervisor' ? (
            <SupervisorPage
              overview={
                priority
                  ? {
                      name: priority.feature.name,
                      action:
                        priority.group === 'running'
                          ? 'Running'
                          : priority.state === 'failed'
                            ? 'Failed'
                            : 'Needs your input',
                      onSelect: () =>
                        openFromList({ kind: 'feature', featureId: priority.feature.id }),
                    }
                  : undefined
              }
              key={scopeKey}
              serverKey={scopeKey}
              entryFocus
              attentionDrafts={activeAttentionDrafts}
              setAttentionDrafts={updateAttentionDrafts}
              refreshAttention={refreshAttention}
              composeRequest={supervisorCompose}
              onComposeRequestHandled={clearSupervisorCompose}
              attentionRequest={supervisorAttentionRequest}
              newConversationRequest={supervisorNewConversation}
              onNewConversationRequestHandled={clearSupervisorNewConversation}
            />
          ) : (
            <FeatureCockpit
              // Keyed by server too: an identical id on another server is
              // another feature, never a re-render of this one.
              key={`${scopeKey}\u0000${selection.featureId}`}
              active
              featureId={selection.featureId}
              creationWarnings={creationWarnings[selection.featureId] ?? []}
              creationFollowUp={creationFollowUps[`${scopeKey}\u0000${selection.featureId}`]}
              onCreationFollowUpSettled={() => clearCreationFollowUp(scopeKey, selection.featureId)}
              titleHint={featureLabel(selection.featureId)}
              {...defined(
                'loadingSummary',
                remote && listLoaded && list.stale === null
                  ? features.find((feature) => feature.id === selection.featureId)
                  : undefined,
              )}
              onClose={selectSupervisor}
              onDeleted={handleFeatureDeleted}
              onMissing={(featureId) => confirmDeletion(scopeKey, featureId)}
              onLoadedName={() => {}}
              attentionItems={attentionItems.filter(
                (item) =>
                  item.kind !== 'recovery' && attentionOwnerFeatureId(item) === selection.featureId,
              )}
              refreshAttention={refreshAttention}
              attentionDrafts={activeAttentionDrafts}
              setAttentionDrafts={updateAttentionDrafts}
              attentionPreviewRequest={
                attentionPreviewRequest?.featureId === selection.featureId
                  ? attentionPreviewRequest
                  : null
              }
              onAttentionPreviewClose={closeAttentionPreview}
              serverKey={scopeKey}
              selectedRunNumber={selectedRuns[`${scopeKey}\u0000${selection.featureId}`] ?? null}
              onSelectRun={(runNumber) => {
                const runKey = `${scopeKey}\u0000${selection.featureId}`;
                setSelectedRuns((current) => ({ ...current, [runKey]: runNumber }));
              }}
              onSelectOwnerRun={(ownerId, runNumber) => {
                const ownerKey = `${scopeKey}\u0000${ownerId}`;
                setSelectedRuns((current) => ({ ...current, [ownerKey]: runNumber }));
                setPassOrigins((current) => ({ ...current, [ownerKey]: selection.featureId }));
                selectFeature(ownerId);
              }}
              featureLabelOf={featureLabel}
              {...(passOrigins[`${scopeKey}\u0000${selection.featureId}`] !== undefined
                ? {
                    passOrigin: {
                      featureId: passOrigins[`${scopeKey}\u0000${selection.featureId}`]!,
                      label: featureLabel(passOrigins[`${scopeKey}\u0000${selection.featureId}`]),
                    },
                    onReturnToPass: (passId: string) => {
                      const passKey = `${scopeKey}\u0000${passId}`;
                      setSelectedRuns((current) => ({ ...current, [passKey]: null }));
                      selectFeature(passId);
                    },
                  }
                : {})}
              onUiStateChange={(state) => setCockpitUi({ ...state, serverKey: scopeKey })}
            />
          )}
        </div>
      </div>

      {recoverySheet !== null ? (
        <RecoverySheet
          serverKey={scopeKey}
          bulkPreviewKey={recoverySheet.bulkPreviewKey}
          onClose={closeRecoverySheet}
          onNavigateToFeature={(featureId) => {
            closeRecoverySheet();
            selectFeature(featureId);
          }}
        />
      ) : null}

      {setupSheetOpen && setupReadiness !== null ? (
        <SetupWizard
          host="sheet"
          snapshot={setupReadiness.snapshot}
          onSnapshot={setupReadiness.onSnapshot}
          {...defined('check', setupReadiness.check)}
          checkedAt={setupReadiness.checkedAt ?? null}
          server={setupReadiness.server ?? null}
          onClose={closeSetupSheet}
        />
      ) : null}

      {creationOpen ? (
        <CreateFeatureForm
          key={scopeKey}
          retainedDraft={creationEntry?.state}
          onDraftDetach={(state) => creationDrafts.persist(scopeKey, state)}
          onDraftChange={(state) => creationDrafts.noteLive(scopeKey, state)}
          onClose={closeCreation}
          onCreated={({ featureId, warnings, followUp }) => {
            // The confirmed ID is success: open it at once, retire the draft,
            // then run the chosen follow-up without waiting on it here.
            if (warnings !== undefined && warnings.length > 0) {
              setCreationWarnings((current) => ({ ...current, [featureId]: warnings }));
            }
            loadList();
            selectFeature(featureId);
            closeCreation();
            runCreationFollowUp(scopeKey, featureId, followUp);
          }}
          onOpenExisting={(featureId) => {
            // A feature the user recognized as their lost creation opens as
            // it is: nothing is created, set up or started for it.
            loadList();
            selectFeature(featureId);
            closeCreation();
          }}
        />
      ) : null}
    </section>
  );
  return (
    <ReviewSpaceContext.Provider value={reviewSpaceRegistry}>
      {workspace}
    </ReviewSpaceContext.Provider>
  );
}

/**
 * The toolbar's mono sub-line: the first repository plus its feature branch
 * (read from the matching setup task, when the server reported one), with a
 * `+N` suffix when more repositories exist beyond the first. Absent data —
 * no repos, no matching branch — is omitted outright rather than rendered as
 * "undefined" or a dangling separator. The Supervisor page never calls this.
 */
function repoBranchSubline(feature: FeatureSnapshot | undefined): string | undefined {
  if (feature === undefined) return undefined;
  const [firstRepo, ...restRepos] = feature.repos;
  if (firstRepo === undefined) return undefined;
  const branch = feature.setup?.tasks.find((task) => task.repo === firstRepo)?.branch;
  const base = branch !== undefined && branch !== '' ? `${firstRepo} · ${branch}` : firstRepo;
  return restRepos.length > 0 ? `${base} +${restRepos.length}` : base;
}

export { supervisorRowView } from './sidebar/SupervisorRow';

/** The drawer's element id: the one modal a list choice may come from. */
const DRAWER_ID = 'feature-drawer';

function modalOpenBesidesDrawer(): boolean {
  return Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).some(
    (element) => element.id !== DRAWER_ID,
  );
}

/**
 * The native Feature menu's half of the summary: enablement, labels and
 * effects straight from the visible owner's verbs, or the catalogue's dimmed
 * defaults when no owner is mounted for the selection.
 */
function menuFeatureCommands(
  commands: readonly FeatureCommandView[] | null,
  hasSelection: boolean,
): Pick<MainWindowUiState, 'featureCommands' | 'featureCommandDetails'> {
  if (commands === null) {
    return { featureCommands: featureCommandEnablement(null, { hasSelection }) };
  }
  return {
    featureCommands: Object.fromEntries(commands.map((command) => [command.id, command.enabled])),
    featureCommandDetails: Object.fromEntries(
      commands.map((command) => [command.id, { label: command.label, effect: command.effect }]),
    ),
  };
}
