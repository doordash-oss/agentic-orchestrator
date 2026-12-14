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
import { backgroundWorkSummary } from './supervisor/SupervisorBackgroundWork';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  AttentionItem,
  FeatureActionView,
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
import { featureCommandEnablement, isFeatureCommandId } from '../../../shared/commands';
import { runFeatureCommand, toggleActiveInspector } from './featureCommands';
import { parseIpcError } from '../wizard/ipcError';
import { ErrorSurface } from '../components/ErrorSurface';
import { isEditingShortcutTarget } from '../components/CommandPalette';
import { SidebarResizeHandle } from './SidebarResizeHandle';
import { CreateFeatureForm } from './CreateFeatureForm';
import { useCreationDrafts, useCreationDraftEntry } from './creationDrafts';
import { FeatureCockpit } from './FeatureCockpit';
import { PipRail } from '../components/Pip';
import { NewConversationIcon, SupervisorIcon } from '../components/icons';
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
import {
  useReportSupervisorPageSelected,
  useSupervisorStatus,
  type SupervisorStatus,
} from './supervisor/supervisorStatus';
import { SidebarChromeControls } from './SidebarChromeControls';
import { ServerSwitcher } from '../components/ServerSwitcher';
import { Toolbar } from './Toolbar';
import {
  childStatusSpineIndex,
  displayStatusLabel,
  highestSeverityError,
  isRunAtRest,
  orderDashboardFeatures,
  runningPhaseSubline,
  spineActiveIndex,
  spineStages,
} from './featureView';
import {
  LANES,
  classifyFeaturesByLaneWithAttention,
  classifyLane,
  laneLabel,
  type Lane,
} from './laneClassification';
import { RecoverySheet } from './RecoverySheet';
import { SetupWizard } from '../components/wizard/SetupWizard';
import { setupBannerIssue } from '../wizard/deriveWizardState';
import { retryAction, useConnectionState, useMediaQuery, type LoadState } from '../hooks';
import { defined } from '../../../shared/defined';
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
import { isMacPlatform } from '../../../shared/commands';
import {
  capturePaneFocus,
  restorePaneFocus,
  type PaneFocusSnapshot,
} from '../navigation/paneFocus';
import { ReviewDraftNotices } from './reviewDraft/ReviewDraftNotices';
import { useReviewEdits } from './reviewDraft/reviewEditSession';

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

type ListState = LoadState<{ phase: 'loaded'; features: FeatureSnapshot[]; serverKey: string }>;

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

export function WorkspaceShell({
  attentionItems = [],
  refreshAttention = async () => [],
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
  refreshAttention?: () => Promise<AttentionItem[]>;
  attentionDrafts?: AttentionDrafts;
  setAttentionDrafts?: Dispatch<SetStateAction<AttentionDrafts>>;
  attentionJump?: {
    requestId: number;
    featureId: string;
    attentionId?: string;
  } | null;
  onAttentionJumpHandled?: () => void;
  /** Owned by App: routes a bell/inbox jump into the shell's own selection. */
  onAttentionJump?(featureId: string, attentionId?: string): void;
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
   * Owned by ReadinessGate: non-null while the runtime has a ready provider
   * but setup is incomplete. The latest snapshot drives the banner and the
   * wizard sheet; `onSnapshot` replaces the gate's own copy, so a recheck
   * inside the sheet updates the banner, the sheet and the gate together.
   */
  setupReadiness?: {
    snapshot: RuntimeReadinessSnapshot;
    onSnapshot(next: RuntimeReadinessSnapshot): void;
  } | null;
}) {
  // null while the local shell prefs are being restored.
  const [sidebarPreviewWidth, setSidebarPreviewWidth] = useState<number | null>(null);
  const [shell, setShell] = useState<ShellPrefs | null>(null);
  // A purely visual auto-collapse below ~700px: it never writes
  // `shell.sidebarCollapsed` (only the toolbar button and ⌘⌃S do that), so
  // widening back past the breakpoint restores whatever the user last chose
  // explicitly instead of fighting a value this hook itself set.
  const isNarrowForSidebar = useMediaQuery('(max-width: 700px)');
  const connection = useConnectionState();
  const runtimeReady = connection.status === 'ready';
  // Per-server scoping: the active-feature selection is keyed on the
  // connected server's identity, so switching servers restores each server's
  // own selection. The default scope only covers a ready state older than
  // the serverKey field.
  const scopeKey = connection.serverKey ?? DEFAULT_RUNTIME_ID;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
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
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const [overflowSlot, setOverflowSlot] = useState<HTMLDivElement | null>(null);
  // The cockpit owns its inspector's open/closed state itself, so it resets
  // for free on every feature switch via the `key={featureId}` remount
  // below; this slot is only the chrome-owned mount point its wide-layout
  // toggle button portals into.
  const [inspectorSlot, setInspectorSlot] = useState<HTMLDivElement | null>(null);
  const shellStateRef = useRef<ShellPrefs | null>(null);
  const shellPersistenceRef = useRef<Promise<void>>(Promise.resolve());
  const [list, setList] = useState<ListState>({ phase: 'loading' });
  const [localAttentionDrafts, setLocalAttentionDrafts] = useState(emptyAttentionDrafts);
  const activeAttentionDrafts = attentionDrafts ?? localAttentionDrafts;
  const updateAttentionDrafts = setAttentionDrafts ?? setLocalAttentionDrafts;
  const newFeatureButtonRef = useRef<HTMLButtonElement | null>(null);
  const handledAttentionJump = useRef<number | null>(null);
  const [attentionPreviewRequest, setAttentionPreviewRequest] = useState<{
    requestId: number;
    featureId: string;
    attentionId?: string;
  } | null>(null);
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
  const contentPaneRef = useRef<HTMLDivElement | null>(null);
  /** The server and destination the content pane shows, updated after each commit. */
  const shownRef = useRef<{ serverKey: string; destination: Destination } | null>(null);
  /** A Back/Forward step whose pane focus is still to be put back. */
  const pendingRestoreRef = useRef<{
    serverKey: string;
    destination: Destination;
    token: number;
  } | null>(null);
  // Bumped by every traversal: a newer step cancels an older step's restore.
  const restoreTokenRef = useRef(0);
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
    actions: readonly FeatureActionView[] | null;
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
  // setup is incomplete. A complete snapshot unmounts it (which hands focus
  // back to the opener) and resets the flag, so a later regression to
  // partial readiness never reopens it on its own.
  const setupIncomplete = setupReadiness !== null;
  const [setupSheetOpen, setSetupSheetOpen] = useState(false);
  const openSetupSheet = useCallback(() => setSetupSheetOpen(true), []);
  const closeSetupSheet = useCallback(() => setSetupSheetOpen(false), []);
  useEffect(() => {
    if (!setupIncomplete) setSetupSheetOpen(false);
  }, [setupIncomplete]);
  // Keyed by server and feature; the cockpit also remembers the choice in the
  // session navigation store, which survives this shell remounting.
  const [selectedRuns, setSelectedRuns] = useState<Record<string, number | null>>({});
  const [creationWarnings, setCreationWarnings] = useState<
    Record<string, readonly CanonicalError[]>
  >({});
  const [expandedLanes, setExpandedLanes] = useState<Record<Lane, boolean>>({
    failed: true,
    waiting: true,
    running: true,
    published: true,
    done: false,
    'at-rest': true,
  });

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
      if (event.metaKey && event.ctrlKey && event.key.toLowerCase() === 's') {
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
  const loadList = useCallback(() => {
    const request = ++listRequestRef.current;
    // Fenced by server as well as by request: a read issued for one server
    // never lands after the shell moved to another.
    const serverKey = scopeKeyRef.current;
    const isCurrent = () => request === listRequestRef.current && serverKey === scopeKeyRef.current;
    window.agentico.listFeatures().then(
      (list) => {
        if (!isCurrent()) return;
        const rows = orderDashboardFeatures(list.features.map(snapshotFromSummary));
        setList({ phase: 'loaded', features: rows, serverKey });
        // Only a complete list is authoritative: warnings mean a partial read,
        // a full page may have been truncated, and a truncated child history
        // hides closed children.
        if (
          list.warnings.length === 0 &&
          list.features.length < MAX_LISTED_FEATURES &&
          !list.features.some((feature) => feature.childHistoryTruncated === true)
        ) {
          confirmListedAbsencesRef.current(serverKey, request, listedFeatureIds(list.features));
        }
        for (const row of rows)
          featureNamesRef.current.set(`${serverKey}\u0000${row.id}`, row.name);
        void refineDetails(rows, isCurrent).catch(() => {
          // Refinement is additive; the summary-derived rows already render.
        });
      },
      (err: unknown) => {
        // Only a failed LIST is fatal: there is nothing to render without it.
        if (isCurrent()) setList({ phase: 'error', error: parseIpcError(err) });
      },
    );
  }, [refineDetails]);

  // The sidebar's feature list follows the authoritative server state: fetch
  // on mount (and for each server) and refetch on any feature-scoped
  // invalidation or full resync.
  useEffect(() => {
    setList({ phase: 'loading' });
    loadList();
    return window.agentico.onAppEvent((event) => {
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
        loadList();
      }
    });
  }, [loadList, scopeKey]);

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
   * through the same settings IPC as the selection. The ⌘⌃S handler above
   * calls this same function; the visual-only auto-collapse below ~700px is
   * `effectiveSidebarCollapsed`, computed above the restore gate below.
   */
  const toggleSidebar = useCallback(() => {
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

  const attentionByFeature = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of attentionItems) {
      // A refactor pass's prompts count against the parent it owns.
      const owner = attentionOwnerFeatureId(item);
      if (owner === undefined) continue;
      counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }
    return counts;
  }, [attentionItems]);
  const attentionKindsByFeature = useMemo(() => {
    const kinds = new Map<string, Record<AttentionItem['kind'], number>>();
    for (const item of attentionItems) {
      const owner = attentionOwnerFeatureId(item);
      if (owner === undefined) continue;
      const entry =
        kinds.get(owner) ??
        ({
          permission: 0,
          questions: 0,
          help: 0,
          gate: 0,
          review: 0,
          recovery: 0,
          error: 0,
        } as Record<AttentionItem['kind'], number>);
      entry[item.kind] += 1;
      kinds.set(owner, entry);
    }
    return kinds;
  }, [attentionItems]);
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
    } else {
      selectFeature(attentionJump.featureId);
      setAttentionPreviewRequest({
        requestId: attentionJump.requestId,
        featureId: attentionJump.featureId,
        ...defined('attentionId', attentionJump.attentionId),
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

  // A visual-only auto-collapse: never persisted, and an explicit user choice
  // (persisted `true`) always wins over the breakpoint once one exists — see
  // the module doc comment above `isNarrowForSidebar`. Computed here, ahead of
  // the restore gate below, because the pushed summary carries what the user
  // actually sees rather than only what is stored.
  const effectiveSidebarCollapsed =
    shell !== null && (shell.sidebarCollapsed || isNarrowForSidebar);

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
      sidebarCollapsed: effectiveSidebarCollapsed,
      inspectorOpen: cockpitMatches ? cockpitUi.inspectorOpen : false,
      // The Supervisor page has nothing to inspect, so there is no toggle to offer.
      inspectorAvailable: activeFeatureId !== null,
      setupIncomplete,
      canGoBack: !modalOpen && navigation.backTarget(scopeKey) !== null,
      canGoForward: !modalOpen && navigation.forwardTarget(scopeKey) !== null,
      featureCommands: featureCommandEnablement(cockpitMatches ? cockpitUi.actions : null, {
        hasSelection: liveSelectedFeatureId !== null,
      }),
    };
  }, [
    cockpitUi,
    effectiveSidebarCollapsed,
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
      selectSupervisor();
      const { draft, errorReference } = routeRequest.event;
      setSupervisorCompose({
        id: routeRequest.id,
        ...defined('draft', draft),
        ...defined('errorReference', errorReference),
      });
    } else if (routeRequest.event.target === 'new-conversation') {
      if (blockingModalOpen()) return;
      requestNewConversation();
    } else if (routeRequest.event.target === 'recovery') {
      openRecoverySheet(null);
    } else if (routeRequest.event.target === 'bulk') {
      openRecoverySheet(routeRequest.id);
    } else if (routeRequest.event.target === 'setup') {
      // A complete runtime has nothing to set up: the route is a no-op.
      if (setupIncomplete) openSetupSheet();
    } else if (routeRequest.event.target === 'new-feature') {
      openCreation();
    } else if (routeRequest.event.target === 'toggle-sidebar') {
      shortcutRef.current.toggleSidebar();
    } else if (routeRequest.event.target === 'toggle-inspector') {
      toggleActiveInspector();
    } else if (routeRequest.event.target === 'select-feature') {
      const featureId = routeRequest.event.featureId;
      if (featureId !== undefined) {
        selectFromChrome({ kind: 'feature', featureId });
      }
    } else if (routeRequest.event.target === 'switch-server') {
      setSwitcherRoute({ id: routeRequest.id });
    } else if (routeRequest.event.target === 'feature-command') {
      // The route carries only the command's identity; the funnel resolves the
      // target from the live selection and re-checks its live enablement, so a
      // click that raced a selection change is a no-op.
      const command = routeRequest.event.command;
      const featureId = liveSelectedFeatureIdRef.current;
      if (command !== undefined && isFeatureCommandId(command) && featureId !== null) {
        runFeatureCommand(command, { featureId });
      }
    }
  }, [
    navigation,
    openRecoverySheet,
    openSetupSheet,
    requestNewConversation,
    routeRequest,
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
  }, [navigation, navigationVersion, scopeKey, shownFeatureId]);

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

  const toggleLane = (lane: Lane, expanded: boolean) => {
    setExpandedLanes((current) => ({ ...current, [lane]: expanded }));
  };

  const features = list.phase === 'loaded' && list.serverKey === scopeKey ? list.features : [];
  const laneGroups = classifyFeaturesByLaneWithAttention(features, attentionByFeature);
  const counts = Object.fromEntries(LANES.map((lane) => [lane, laneGroups[lane].length])) as Record<
    Lane,
    number
  >;

  // The absolute feature order ⌘2-9 count by: every lane in display order,
  // every feature within it — regardless of which lanes are currently
  // expanded. (Arrow/Home/End instead walk the DOM directly, at click time,
  // so they only ever land on what a `<details>` disclosure state is
  // actually showing, the Supervisor row included.)
  const featureOrder = LANES.flatMap((lane) => laneGroups[lane].map((feature) => feature.id));

  const selectedFeature =
    selection.kind === 'feature'
      ? features.find((feature) => feature.id === selection.featureId)
      : undefined;
  const showTrailingToolbar = selection.kind === 'feature';
  const toolbarTitle =
    selection.kind === 'feature' ? featureLabel(selection.featureId) : 'Supervisor';
  const toolbarSubline =
    selection.kind === 'feature' ? repoBranchSubline(selectedFeature) : undefined;

  // Keep the global ⌘2-9/⌘⌃S listener's stale-closure guard current every
  // render — see the ref's declaration above for why it isn't itself a hook.
  shortcutRef.current = {
    featureOrder,
    navigateFeature: (featureId) => selectFromChrome({ kind: 'feature', featureId }),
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

  /**
   * Roving tabindex: ArrowUp/ArrowDown/Home/End move focus AND selection
   * together ("selection follows focus") through every row the DOM
   * currently exposes as `role="option"` — rows inside a collapsed
   * `<details>` lane stay in the DOM (so ⌘2-9 above can still reach them)
   * but are excluded here by checking each row's nearest `<details>`
   * ancestor, matching the disclosure-aware roving-focus pattern already
   * used for the run-cohort roster in CurrentRunInspection.
   */
  const onSidebarListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      // Explicit activation commits the scan where it stands.
      navigation.endScan(scopeKey);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
    ).filter((row) => {
      const details = row.closest('details');
      return details === null || details.open;
    });
    if (rows.length === 0) return;
    const current = rows.findIndex((row) => row === document.activeElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % rows.length
            : (Math.max(current, 0) - 1 + rows.length) % rows.length;
    const target = rows[next];
    if (target === undefined) return;
    event.preventDefault();
    if (blockingModalOpen()) return;
    target.focus();
    previewDestination(
      target.id === 'sidebar-supervisor'
        ? { kind: 'supervisor' }
        : { kind: 'feature', featureId: target.id.slice('sidebar-row-'.length) },
    );
  };

  // Leaving the list (into the pane, the toolbar, anywhere) ends a scan.
  const onSidebarListBlur = (event: React.FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    navigation.endScan(scopeKey);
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
   * footer while the sidebar shows, a dock under the toolbar once the
   * sidebar is collapsed (a narrow window's auto-collapse or the user's
   * explicit choice hides the whole footer — and with it the only landing
   * spot for the routed "Switch Server…" command — otherwise).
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

  return (
    <section
      className="workspace"
      style={
        {
          '--sidebar-width': `${sidebarPreviewWidth ?? shell?.sidebarWidth ?? 260}px`,
        } as CSSProperties
      }
      aria-label="Workspace"
      data-sidebar-collapsed={effectiveSidebarCollapsed}
    >
      <nav
        id="feature-sidebar"
        className="sidebar"
        aria-label="Feature sidebar"
        data-collapsed={effectiveSidebarCollapsed}
      >
        <div className="sidebar__header">{effectiveSidebarCollapsed ? null : chromeControls}</div>
        <div
          className="sidebar__list"
          role="listbox"
          aria-label="Features"
          onKeyDown={onSidebarListKeyDown}
          onBlur={onSidebarListBlur}
        >
          <SidebarSupervisorRow
            selected={selection.kind === 'supervisor'}
            onSelect={() => selectFromChrome({ kind: 'supervisor' })}
          />
          {LANES.map((lane) => {
            const laneFeatures = laneGroups[lane];
            if (laneFeatures.length === 0) return null;
            return (
              <details
                key={lane}
                className="sidebar__lane"
                open={expandedLanes[lane]}
                onToggle={(event) => toggleLane(lane, event.currentTarget.open)}
              >
                <summary className="sidebar__lane-summary">
                  <span>{laneLabel(lane)}</span>
                  <span className="sidebar__lane-count" aria-hidden="true">
                    {counts[lane]}
                  </span>
                </summary>
                <div role="group" aria-label={laneLabel(lane)} className="sidebar__lane-rows">
                  {laneFeatures.map((feature) => (
                    <SidebarFeatureRow
                      key={feature.id}
                      lane={lane}
                      feature={feature}
                      attentionKinds={attentionKindsByFeature.get(feature.id)}
                      selected={selection.kind === 'feature' && selection.featureId === feature.id}
                      onSelect={() => selectFromChrome({ kind: 'feature', featureId: feature.id })}
                    />
                  ))}
                </div>
              </details>
            );
          })}
        </div>
        {/* Only a failed LIST is surfaced: the Supervisor page stays usable
         * beneath it, and Retry reloads the list in place. */}
        {list.phase === 'error' ? (
          <div className="sidebar__list-error">
            <ErrorSurface
              error={list.error}
              variant="compact"
              localAction={retryAction(loadList)}
            />
          </div>
        ) : null}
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
        {!effectiveSidebarCollapsed && (
          <SidebarResizeHandle
            width={shell?.sidebarWidth ?? 260}
            onPreview={setSidebarPreviewWidth}
            onCommit={(sidebarWidth) => {
              setSidebarPreviewWidth(null);
              persistPatch({ sidebarWidth });
            }}
          />
        )}
      </nav>

      <div className="content-column">
        <Toolbar
          leading={effectiveSidebarCollapsed ? chromeControls : undefined}
          title={toolbarTitle}
          subline={toolbarSubline}
          history={toolbarHistory}
          showTrailing={showTrailingToolbar}
          onNewFeature={() => openCreation()}
          newFeatureButtonRef={newFeatureButtonRef}
          recovery={{
            attention: attentionItems.some((item) => item.kind === 'recovery'),
            onOpen: () => openRecoverySheet(null),
          }}
          attention={{
            items: attentionItems,
            refresh: refreshAttention,
            featureLabel,
            drafts: activeAttentionDrafts,
            setDrafts: updateAttentionDrafts,
            onJump: onAttentionJump,
            openRequest:
              routeRequest?.event.target === 'attention'
                ? { id: routeRequest.id, attentionId: routeRequest.event.attentionId }
                : null,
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
                title="New conversation"
                onClick={requestNewConversation}
              >
                <NewConversationIcon className="toolbar__page-action-icon" />
                <span className="toolbar__page-action-label">New conversation</span>
              </button>
            ) : undefined
          }
          actionsSlotRef={setActionsSlot}
          overflowSlotRef={setOverflowSlot}
          inspectorSlotRef={setInspectorSlot}
        />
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
          </section>
        ) : null}
        {/* The collapsed-sidebar home of the switcher above: a zero-height
         * anchor on the content pane's top edge, below the toolbar (one or two
         * lines) and any notice line, so the pill never covers a control and
         * the content pane never shifts. */}
        {effectiveSidebarCollapsed && serverSwitcher !== null ? (
          <div className="server-switcher-dock">
            <div className="server-switcher-dock__anchor">{serverSwitcher}</div>
          </div>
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
              key={scopeKey}
              serverKey={scopeKey}
              entryFocus
              attentionDrafts={activeAttentionDrafts}
              setAttentionDrafts={updateAttentionDrafts}
              refreshAttention={refreshAttention}
              composeRequest={supervisorCompose}
              onComposeRequestHandled={clearSupervisorCompose}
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
              titleHint={featureLabel(selection.featureId)}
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
              actionsHost={actionsSlot}
              overflowMenuHost={overflowSlot}
              inspectorToggleHost={inspectorSlot}
              onUiStateChange={(state) => setCockpitUi({ ...state, serverKey: scopeKey })}
            />
          )}
        </div>
      </div>

      {recoverySheet !== null ? (
        <RecoverySheet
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
          onCreated={({ featureId, warnings }) => {
            // A successful creation retires the draft only after the
            // existing success handling completes.
            if (warnings !== undefined && warnings.length > 0) {
              setCreationWarnings((current) => ({ ...current, [featureId]: warnings }));
            }
            loadList();
            selectFeature(featureId);
            closeCreation();
          }}
        />
      ) : null}
    </section>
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

type SupervisorRowMarker = 'needs-response' | 'working' | 'error' | 'none';

/** What the pinned Supervisor row shows for the current server's status. */
interface SupervisorRowView {
  marker: SupervisorRowMarker;
  tone?: 'attention' | 'progress' | 'danger';
  subline?: string;
  /** The unread dot: only at rest, never beside another marker. */
  unread: boolean;
}

/**
 * The Supervisor row by priority: needs response (a pending permission or
 * question), working, error, then unread. Idle, stopped and paused rest
 * show nothing.
 */
export function supervisorRowView(status: SupervisorStatus): SupervisorRowView {
  const { state } = status;
  const plural = (count: number) => (count === 1 ? '' : 's');
  const pending = (kind: 'permission' | 'questions') =>
    Math.max(1, state?.pendingRequests.filter((request) => request.kind === kind).length ?? 0);
  switch (state?.lifecycle) {
    case 'waiting_permission': {
      const count = pending('permission');
      return {
        marker: 'needs-response',
        tone: 'attention',
        subline: `Approve ${count} request${plural(count)}`,
        unread: false,
      };
    }
    case 'waiting_question': {
      const count = pending('questions');
      return {
        marker: 'needs-response',
        tone: 'attention',
        subline: `Answer ${count} question${plural(count)}`,
        unread: false,
      };
    }
    case 'starting':
    case 'running':
      return {
        marker: 'working',
        tone: 'progress',
        subline: ['Working', backgroundWorkSummary(state.backgroundTasks)]
          .filter(Boolean)
          .join(' · '),
        unread: false,
      };
    case 'failed':
      return {
        marker: 'error',
        tone: 'danger',
        ...defined('subline', state.failure === undefined ? undefined : state.failure.title),
        unread: false,
      };
    default:
      return {
        marker: 'none',
        unread: status.unread,
        ...(backgroundWorkSummary(state?.backgroundTasks) === ''
          ? {}
          : {
              subline: backgroundWorkSummary(state?.backgroundTasks),
              tone: state?.backgroundTasks?.some(
                (task) => task.state === 'interrupted' || task.state === 'failed',
              )
                ? 'attention'
                : 'progress',
            }),
      };
  }
}

/**
 * The pinned Supervisor row. Its accessible name stays exactly
 * "Supervisor" whatever the state; the sub-line is its description, and the
 * state rides data attributes for tests and journeys.
 */
function SidebarSupervisorRow({ selected, onSelect }: { selected: boolean; onSelect(): void }) {
  const view = supervisorRowView(useSupervisorStatus());
  return (
    <div
      id="sidebar-supervisor"
      role="option"
      aria-label="Supervisor"
      aria-describedby={view.subline !== undefined ? 'sidebar-supervisor-subline' : undefined}
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      className="sidebar__row"
      data-selected={selected}
      data-supervisor-state={view.marker}
      data-unread={view.unread}
      onClick={onSelect}
    >
      <span
        className="sidebar__row-glyph sidebar__row-glyph--supervisor"
        data-tone={view.tone}
        aria-hidden="true"
      >
        <SupervisorIcon />
        {view.unread ? <span className="sidebar__row-unread" /> : null}
      </span>
      <span className="sidebar__row-body">
        <span className="sidebar__row-name">Supervisor</span>
        {view.subline !== undefined ? (
          <span id="sidebar-supervisor-subline" className="sidebar__row-subline">
            {view.subline}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** A single row in the Bench sidebar's listbox: a lane member. */
function SidebarRow({
  id,
  label,
  subline,
  glyphTone,
  pip,
  selected,
  onSelect,
}: {
  id: string;
  label: string;
  subline?: string;
  /** The status dot's tone; decorative — the row's name is the label and sub-line. */
  glyphTone?: 'danger' | 'attention' | 'progress' | 'ok' | 'quiet';
  pip?: {
    stageCount: number;
    activeIndex: number;
    atRest: boolean;
    tone: 'progress' | 'attention' | 'danger';
  };
  selected: boolean;
  onSelect(): void;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      className="sidebar__row"
      data-selected={selected}
      onClick={onSelect}
    >
      <span className="sidebar__row-glyph" data-tone={glyphTone ?? 'quiet'} aria-hidden="true" />
      <span className="sidebar__row-body">
        <span className="sidebar__row-name">{label}</span>
        {subline !== undefined ? <span className="sidebar__row-subline">{subline}</span> : null}
      </span>
      {pip !== undefined ? (
        <PipRail
          stageCount={pip.stageCount}
          activeIndex={pip.activeIndex}
          atRest={pip.atRest}
          tone={pip.tone}
          label={`${label} progress`}
        />
      ) : null}
    </div>
  );
}

const LANE_GLYPH_TONE: Readonly<
  Record<Lane, 'danger' | 'attention' | 'progress' | 'ok' | 'quiet'>
> = {
  failed: 'danger',
  waiting: 'attention',
  running: 'progress',
  published: 'ok',
  done: 'ok',
  'at-rest': 'quiet',
};

/** Renders a feature row's mono sub-line and progress pip strictly from lane rules. */
function SidebarFeatureRow({
  lane,
  feature,
  attentionKinds,
  selected,
  onSelect,
}: {
  lane: Lane;
  feature: FeatureSnapshot;
  attentionKinds: Record<AttentionItem['kind'], number> | undefined;
  selected: boolean;
  onSelect(): void;
}) {
  const subline = laneSubline(lane, feature, attentionKinds);
  const pipInfo =
    lane === 'waiting' || lane === 'failed' || lane === 'running' ? pipRailFor(feature) : null;
  return (
    <SidebarRow
      id={`sidebar-row-${feature.id}`}
      label={feature.name}
      subline={subline}
      glyphTone={LANE_GLYPH_TONE[lane]}
      selected={selected}
      onSelect={onSelect}
      pip={
        pipInfo === null
          ? undefined
          : {
              ...pipInfo,
              tone: lane === 'running' ? 'progress' : lane === 'failed' ? 'danger' : 'attention',
            }
      }
    />
  );
}

/** The pipeline position backing a sidebar row's pip strip, from the active child pass
 * when there is one, otherwise the parent's own pipeline. Returns null when the
 * status names no phase the rail can place a needle on. */
function pipRailFor(
  feature: FeatureSnapshot,
): { stageCount: number; activeIndex: number; atRest: boolean } | null {
  const child = feature.activeChild;
  if (child !== undefined) {
    const stages = spineStages(child.pipeline);
    const index = childStatusSpineIndex(child.status, stages);
    if (index === null) return null;
    return { stageCount: stages.length, activeIndex: index, atRest: false };
  }
  const stages = spineStages(feature.pipeline);
  return {
    stageCount: stages.length,
    activeIndex: spineActiveIndex(feature, stages),
    atRest: isRunAtRest(feature.status),
  };
}

/** One pending-attention summary counter, ordered by how a person should triage them. */
function attentionSummary(
  counts: Record<AttentionItem['kind'], number> | undefined,
): string | undefined {
  if (counts === undefined) return undefined;
  const plural = (count: number) => (count === 1 ? '' : 's');
  if (counts.questions > 0) return `Answer ${counts.questions} question${plural(counts.questions)}`;
  if (counts.permission > 0)
    return `Approve ${counts.permission} request${plural(counts.permission)}`;
  if (counts.help > 0) return `Respond to ${counts.help} prompt${plural(counts.help)}`;
  if (counts.review > 0) return `Review ${counts.review} item${plural(counts.review)}`;
  return undefined;
}

/**
 * The row sub-line, entirely lane-scoped: failed rows carry the blocking
 * error's catalog title, waiting rows summarize what needs a person (the
 * prompt cascade first, then the highest-severity error's catalog title,
 * then the status text), running rows name the active pass or the phase and
 * iteration, at-rest rows show the plain status text, and published/done
 * rows carry no sub-line at all — only the name and the status glyph, per
 * the mock. Any part the snapshot has no data for is omitted rather than
 * rendered as "undefined".
 */
function laneSubline(
  lane: Lane,
  feature: FeatureSnapshot,
  attentionKinds: Record<AttentionItem['kind'], number> | undefined,
): string | undefined {
  if (lane === 'failed') {
    return highestSeverityError(feature.errors)?.error.title;
  }
  if (lane === 'waiting') {
    return (
      attentionSummary(attentionKinds) ??
      highestSeverityError(feature.errors)?.error.title ??
      displayStatusLabel(feature.status)
    );
  }
  if (lane === 'running') {
    if (feature.activeChild !== undefined) return feature.activeChild.name;
    return runningPhaseSubline(
      feature.currentPhase,
      feature.currentRoadmapPhase,
      feature.totalRoadmapPhases,
      feature.currentIteration,
    );
  }
  if (lane === 'at-rest') {
    return displayStatusLabel(feature.status);
  }
  // published / done: name + glyph only, no sub-line.
  return undefined;
}
