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
 * Feature cockpit: always reloads the authoritative feature snapshot from the
 * server, renders server-owned setup/run/action state, and resolves the
 * feature's blocking attention items through the same controls as the inbox.
 * A vanished feature renders a close affordance instead of crashing. No runtime
 * files are read here.
 */
import { attentionOccurrenceKey } from './attention/attentionModel';
import { FeatureIdentityLine } from './FeatureIdentityLine';
import { StageTabs, stageTabIds, type StageSurfaceId, type StageTab } from './StageTabs';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  attentionOwnerFeatureId,
  isPendingReviewStatus,
  LOOK_NEEDS_REVIEW_STATUS,
  PICK_A_LOOK,
  isSyntheticHelpItem,
  type AttentionError,
  type ErrorReference,
  type FeatureSnapshot,
  type RunDetailView,
  type RunPlace,
  type FeatureActionRequest,
  type OperationCheck,
} from '../../../shared/ipc';
import { ErrorSurface, type ErrorSurfaceAction } from '../components/ErrorSurface';
import { useDetailsDismiss } from '../components/useDetailsDismiss';
import { useTransientPopover } from '../components/transientPopover';
import { focusTip } from '../components/focusTip';
import { useModalDismiss } from '../components/useModalDismiss';
import { retryAction as retryLoadAction, useConnectionState, type LoadState } from '../hooks';
import { parseIpcError } from '../wizard/ipcError';
import type { CanonicalError } from '../../../shared/ipc';
import { AutoResumeCard } from './AutoResumeCard';
import { CurrentRunInspection, type RunMetrics } from './CurrentRunInspection';
import { classifyHold, railSegments, railTrio } from './phaseRail';
import { PhaseRail } from './PhaseRailRow';
import { ReviewSurface } from './ReviewSurface';
import { LookSurface } from './look/LookSurface';
import { ReviewSpaceClaim } from './sidebar/reviewSpace';
import { ReviewClosedMarker } from './reviewDraft/ReviewDraftNotices';
import { FeatureConfigPanel, type FeatureConfigDismissGuard } from './ConfigEditor';
import { ParkedConfigNotice } from './config/ParkedConfigNotice';
import { ArchiveMode, type ArchivePlace } from './ArchiveMode';
import { RunSwitcher } from './RunSwitcher';
import { RewindJourney } from './RewindJourney';
import { RewindLanding } from './operations/RewindLanding';
import {
  claimRewindOutcome,
  readRewindDetail,
  useRewindAttempt,
  type RewindOutcome,
} from './operations/rewindAttempt';
import { StopSheet } from './operations/StopSheet';
import { RestartSheet } from './operations/RestartSheet';
import { OperationCheckNotice } from './operations/OperationCheckNotice';
import { operationAdmitted, useOperationChecks } from './operations/operationLedger';
import { DeliverySummary } from './delivery/DeliverySummary';
import { attentionRepoOf } from './delivery/deliverySummaryModel';
import { AftercareFacts } from './AftercareFacts';
import { useDeliveryEvidence } from './delivery/useDeliveryEvidence';
import { InspectorContent } from './CockpitInspector';
import { RepositoryInstrument } from './RepositoryInstrument';
import { InspectorDrawer } from './InspectorDrawer';
import { SourceDetailHost, SourceDetailSlot } from './sourceDetailHost';
import {
  captureFocusCarry,
  restoreFocusCarry,
  useInspectorPresentation,
  type FocusCarry,
  type InspectorPresentation,
} from './inspectorPresentation';
import { ContinueDeletionAction, DeleteSheet } from './operations/DeleteSheet';
import {
  resolvePostImplementationMode,
  type AftercareAction,
  type AftercareModalId,
} from './postImplementationModel';
import { RefactorLauncher } from './refactor/RefactorLauncher';
import { ReviewFeedbackWorkspace } from './reviewFeedback/ReviewFeedbackWorkspace';
import { RefactorPassWorkspace, useRefactorPass } from './refactor/RefactorPassWorkspace';
import { cancelAutoStart } from './refactor/passAutoStart';
import {
  passClosure,
  passReceipt,
  recallPassView,
  rememberPassClosure,
  rememberPassReceipt,
  rememberPassView,
  forgetPassClosure,
  type PassClosure,
  type PassViewOwner,
} from './refactor/passSession';
import { launchUnavailableReason, runPassLaunch, upToDateMessage } from './refactor/passLaunch';
import { passKindLabel } from './refactor/refactorPassModel';
import { errorStatusChip } from './statusChip';
import {
  focusErrorCardWhenRegistered,
  useRegisteredErrorCard,
} from '../components/errorCardRegistry';
import { useCompletionPreflight } from './completion/useCompletionPreflight';
import { classifyRepos } from './delivery/deliveryRepos';
import {
  deliveryVerbModels,
  PUBLISH_LOCKED_REASON,
  withDeliveryCommands,
} from './delivery/deliveryGate';
import { usePublishLocked } from './delivery/publishLocks';
import { pendingDeliveryFact, pendingDeliverySummary } from './completion/pendingDelivery';
import { ChangesSurface } from './completion/ChangesSurface';
import { useFeatureChangesMemory } from './completion/changesView';
import { DeliveryDialogs, type DeliveryDialogState } from './delivery/DeliveryDialogs';
import { DeliveryMenu } from './delivery/DeliveryMenu';
import type { DeliveredOutcome } from './delivery/deliverySheet';
import type { DeliveryVerb } from './delivery/deliveryRepos';
import { confirmedSteps, subscribeConfirmedSteps } from './delivery/deliverySession';
import {
  AttentionDetail,
  OwnerAwareAttention,
  attentionErrorMessage,
  runAttentionSubmit,
  unsentAttentionText,
  type AttentionDrafts,
} from './AttentionInbox';
import { QuestionComposer, QuestionConversationTurn, questionAnswersRequest } from './QuestionTurn';
import type { AttentionItem } from '../../../shared/ipc';
import {
  actionById,
  catalogErrorAction,
  disabledReasonCopy,
  displayFeatureMessage,
  displayStatusLabel,
  featureBranch,
  featureIdentity,
  type FeatureIdentity,
  isReadyToStart,
  isRunAtRest,
  showsRun,
} from './featureView';
import {
  createFeatureRefreshScheduler,
  type FeatureRefreshScheduler,
} from './featureRefreshScheduler';
import {
  featureCommandContextOf,
  featureCommandOwnerOf,
  notifyFeatureCommandsChanged,
  openFeatureCommandReasons,
  registerFeatureCommandExecutor,
} from './featureCommands';
import type { CreationFollowUpState } from './creationSubmission';
import {
  commandById,
  featureCommandViews,
  type FeatureCommandGate,
  type FeatureCommandId,
  type FeatureCommandView,
} from '../../../shared/commands';
import { defined } from '../../../shared/defined';
import {
  resolveRunRestore,
  useFeatureRunMemory,
  useReadingPositions,
  type ReadingSnapshot,
} from './featureRunView';
import { type RefreshAttention, useAttentionView } from './attention/attentionRead';
import { RequestSequenceHeader, useRequestSequence } from './attention/RequestSequence';

type CockpitState = LoadState<
  { phase: 'missing'; error: CanonicalError } | { phase: 'loaded'; snapshot: FeatureSnapshot }
>;

const FOCUSED_COMPLETION_SETTLE_MS = 500;

interface FeatureCockpitProps {
  featureId: string;
  /**
   * The owning server: the remembered run view (run, stage, inspector,
   * preview, reading positions) is kept under this server and feature.
   */
  serverKey?: string;
  /** Immediate, non-durable warnings returned by this feature's creation. */
  creationWarnings?: readonly CanonicalError[];
  /** The setup or start its creation asked for, while pending or failed. */
  creationFollowUp?: CreationFollowUpState;
  /** A later accepted lifecycle action supersedes a failed follow-up. */
  onCreationFollowUpSettled?(): void;
  /** Whether this cockpit is the active workspace panel. */
  active?: boolean;
  /** Local presentation hint shown until the authoritative name loads. */
  titleHint: string;
  /** Display only. Never feed a list projection to the live action model. */
  loadingSummary?: FeatureSnapshot;
  onClose(): void;
  onDeleted?(featureId: string): void;
  /**
   * The server answered this feature's read with not_found: an authoritative
   * deletion. Without a handler the cockpit shows the not_found card.
   */
  onMissing?(featureId: string): void;
  /** Reports the authoritative feature name for the tab title hint. */
  onLoadedName(name: string): void;
  attentionItems: AttentionItem[];
  refreshAttention: RefreshAttention;
  attentionDrafts: AttentionDrafts;
  setAttentionDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  attentionPreviewRequest?: {
    requestId: number;
    attentionId?: string;
    attentionKind?: AttentionItem['kind'];
    reviewId?: string;
  } | null;
  onAttentionPreviewClose?(): void;
  /** Selected sealed run number for archive mode; null/0 means current run. */
  selectedRunNumber?: number | null;
  /** Persist a new selected run number (or null to return to current). */
  onSelectRun?(runNumber: number | null): void;
  /**
   * Opens another owner's run (a pass's shipped parent), its `runNumber` null
   * for that owner's Current. Supplied by the shell, which owns navigation.
   */
  onSelectOwnerRun?(featureId: string, runNumber: number | null): void;
  /** Names another feature (the parent of a pass) for owner-scoped labels. */
  featureLabelOf?(featureId: string): string;
  /** The pass the reader came from into this parent's history, offered as Return to pass. */
  passOrigin?: { featureId: string; label: string };
  onReturnToPass?(passId: string): void;
  /**
   * Reports the cockpit-owned half of the shell's UI-state summary — the live
   * action catalogue behind every feature command's enablement, and the
   * deliberately-unpersisted inspector state behind the View menu's Show/Hide
   * label. Called on change only; the shell dedupes and pushes to the main
   * process from there.
   */
  onUiStateChange?(state: {
    featureId: string;
    commands: readonly FeatureCommandView[] | null;
    /** The owner those commands belong to; a menu click must hand it back. */
    commandContext: string | null;
    inspectorOpen: boolean;
  }): void;
}

/** Cockpit menu keys of the consequential verbs, set apart at the end of the menu. */
const CONSEQUENTIAL_MENU_KEYS: ReadonlySet<string> = new Set(['restart', 'rewind', 'delete']);

/** A remembered run place as the archive's own place (without its run key). */
function archivePlaceOf(place: RunPlace | undefined): ArchivePlace | undefined {
  if (place === undefined) return undefined;
  const { run: _run, ...rest } = place;
  return rest;
}

function isArchiveRunSelected(runNumber: number | null | undefined): boolean {
  return runNumber !== undefined && runNumber !== null && runNumber > 0;
}

const PRIMARY_CLASS: Record<CockpitPrimaryAction['variant'], string> = {
  setup: 'setup-wizard__action',
  primary: 'cockpit__start',
  stop: 'cockpit__stop',
  resume: 'cockpit__resume',
  restart: 'cockpit__restart',
};

/** A contextual verb the current state invites, rendered as a bar button. */
interface CockpitPrimaryAction {
  key: string;
  label: string;
  /** Shown (with an ellipsis) while a dispatch is in flight. */
  busyLabel?: string;
  ariaLabel?: string;
  variant: 'setup' | 'primary' | 'stop' | 'resume' | 'restart';
  onClick(): void;
  busy?: boolean;
  disabled?: boolean;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

/** An action that lives in the overflow menu; disabled ones carry their reason. */
interface CockpitMenuAction {
  key: string;
  label: string;
  ariaLabel?: string;
  onClick(): void;
  enabled: boolean;
  reasons?: string[];
  /** The consequence of an enabled entry, e.g. that it replaces a schedule. */
  detail?: string;
  variant?: 'default' | 'danger';
}

/**
 * The feature's status row: the first line of the cockpit, under the shell
 * toolbar. It reads left to right by purpose — where the feature stands (the
 * status chip), what it invites now (the primary verbs and completion
 * controls), then the view controls (the ⋯ menu with every other action,
 * including unavailable verbs with their reason inline, and the inspector
 * toggle). The toolbar keeps only window-wide commands.
 */
function CockpitActionBar({
  status,
  statusOverride,
  onStatusClick,
  primaryActions,
  menuActions,
  extraControls,
  isNarrow,
  inspectorButtonRef,
  onOpenInspector,
  inspectorOpen,
  onToggleInspector,
  heldReason,
  onExplainUnavailable,
  identity,
}: {
  status: FeatureSnapshot['status'];
  /** Replaces the raw status label (e.g. an owned-error chip while one is present). */
  statusOverride?: { label: string; tone: 'info' | 'attention' | 'danger'; title?: string };
  /**
   * When the override reflects an owned error, the chip becomes a button that
   * fires this handler — the handler resolves the entry's reference through
   * the error-card registry and focuses the owning card. The chip itself
   * renders no error text beyond its label.
   */
  onStatusClick?: () => void;
  primaryActions: CockpitPrimaryAction[];
  menuActions: CockpitMenuAction[];
  extraControls?: ReactNode;
  isNarrow: boolean;
  inspectorButtonRef: RefObject<HTMLButtonElement | null>;
  /** Narrow-only: opens the slide-over drawer (it has its own close affordances). */
  onOpenInspector(): void;
  /** Whether the wide-layout trailing split-view pane is currently open. */
  inspectorOpen: boolean;
  /** Wide-only: flips the trailing split-view pane open/close. */
  onToggleInspector(): void;
  /** Why every live verb is held right now (stale data, a running command). */
  heldReason?: string;
  /** “Why unavailable?”: the palette at the feature commands and their reasons. */
  onExplainUnavailable?: () => void;
  /** Repository, its own branch and the rest, leading the row. */
  identity?: FeatureIdentity;
}) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  const closeMenu = () => {
    if (menuRef.current !== null) menuRef.current.open = false;
  };
  const [menuOpen, setMenuOpen] = useState(false);
  // The ⋯ menu is one of the window's transient popovers: opening it closes
  // the inbox, a switcher or row details, and opening any of those closes it.
  useTransientPopover(menuOpen, closeMenu);

  useDetailsDismiss(menuRef, '.cockpit__overflow-summary');

  const statusIsChip =
    statusOverride !== undefined && onStatusClick !== undefined && statusOverride.tone !== 'info';
  const statusChip = statusIsChip ? (
    <button
      type="button"
      className="cockpit__phase-status cockpit__phase-status--button"
      aria-label={
        statusOverride?.title !== undefined
          ? `${statusOverride?.label}. ${statusOverride.title}. Focus the error card.`
          : `${statusOverride?.label}. Focus the error card.`
      }
      title={statusOverride?.title}
      onClick={onStatusClick}
    >
      <code data-status={status} {...defined('data-tone', statusOverride?.tone)}>
        {statusOverride?.label ?? displayStatusLabel(status)}
      </code>
    </button>
  ) : (
    <p className="cockpit__phase-status" role="status" aria-label="Current feature status">
      <code data-status={status} {...defined('data-tone', statusOverride?.tone)}>
        {statusOverride?.label ?? displayStatusLabel(status)}
      </code>
    </p>
  );

  const commands =
    primaryActions.length > 0 || extraControls != null ? (
      <div className="cockpit__status-commands">
        {primaryActions.map((action) => (
          <button
            key={action.key}
            ref={action.buttonRef}
            type="button"
            className={PRIMARY_CLASS[action.variant]}
            disabled={action.disabled === true}
            onClick={action.onClick}
            {...defined('aria-label', action.ariaLabel)}
          >
            {action.busy === true ? `${action.busyLabel ?? action.label}…` : action.label}
          </button>
        ))}
        {extraControls}
      </div>
    ) : null;
  const held =
    heldReason !== undefined || onExplainUnavailable !== undefined ? (
      <div className="cockpit__status-held">
        {heldReason !== undefined ? <p className="cockpit__held-reason">{heldReason}</p> : null}
        {onExplainUnavailable !== undefined ? (
          <button
            type="button"
            className="cockpit__why-unavailable"
            aria-haspopup="dialog"
            onClick={onExplainUnavailable}
          >
            Why unavailable?
          </button>
        ) : null}
      </div>
    ) : null;

  const overflow =
    menuActions.length > 0 ? (
      <details
        ref={menuRef}
        className="cockpit__overflow"
        onToggle={(event) => setMenuOpen(event.currentTarget.open)}
      >
        <summary
          className="cockpit__overflow-summary"
          aria-label="More actions"
          {...focusTip('More actions')}
        >
          <span aria-hidden="true">⋯</span>
        </summary>
        <div className="cockpit__overflow-menu" role="menu">
          {menuActions.map((action, index) => (
            <div
              key={action.key}
              className="cockpit__overflow-item"
              data-variant={action.variant ?? 'default'}
              data-group-start={
                CONSEQUENTIAL_MENU_KEYS.has(action.key) &&
                index > 0 &&
                !CONSEQUENTIAL_MENU_KEYS.has(menuActions[index - 1]!.key)
                  ? 'true'
                  : undefined
              }
            >
              <button
                type="button"
                role="menuitem"
                disabled={!action.enabled}
                onClick={() => {
                  closeMenu();
                  action.onClick();
                }}
                {...defined('aria-label', action.ariaLabel)}
              >
                {action.label}
              </button>
              {action.enabled && action.detail !== undefined ? (
                <p className="cockpit__overflow-detail">{action.detail}</p>
              ) : null}
              {!action.enabled && action.reasons !== undefined && action.reasons.length > 0 ? (
                <ul className="cockpit__overflow-reasons">
                  {action.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
      </details>
    ) : null;
  const inspectorToggle = isNarrow ? (
    <button
      ref={inspectorButtonRef}
      type="button"
      className="cockpit__inspector-toggle"
      aria-controls="cockpit-inspector-drawer"
      onClick={onOpenInspector}
    >
      Inspector
    </button>
  ) : (
    (() => {
      // The trailing split-view pane's toggle closes the row, after the ⋯
      // menu: both change what this pane shows rather than the feature.
      const toggle = (
        <button
          ref={inspectorButtonRef}
          type="button"
          className="toolbar__inspector-toggle"
          aria-label="Toggle inspector"
          aria-pressed={inspectorOpen}
          {...focusTip(inspectorOpen ? 'Hide inspector' : 'Show inspector')}
          onClick={onToggleInspector}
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
            <rect x="1.75" y="2.75" width="14.5" height="10.5" rx="2.75" />
            <line x1="11.25" y1="3.25" x2="11.25" y2="12.75" />
          </svg>
        </button>
      );
      return toggle;
    })()
  );

  return (
    <div className="cockpit__status-row" role="group" aria-label="Feature actions">
      {identity !== undefined ? <FeatureIdentityLine identity={identity} /> : null}
      {statusChip}
      {commands}
      {held}
      <div className="cockpit__status-view">
        {overflow}
        {inspectorToggle}
      </div>
    </div>
  );
}

/**
 * Centered modal for a do-and-dismiss task (configuration, cycles): a real
 * scrim, a titled card, and a body that scrolls inside the card. Trays
 * (attention inbox, narrow inspector) never use this shell.
 */
function CockpitModal({
  title,
  ariaLabel,
  onClose,
  variant = 'default',
  children,
}: {
  title: string;
  ariaLabel: string;
  onClose(): void;
  variant?: 'default' | 'workspace';
  children: ReactNode;
}) {
  const modalRef = useRef<HTMLDivElement>(null);
  useModalDismiss(modalRef, onClose);

  return (
    <div className="cockpit__modal-overlay" onMouseDown={onClose}>
      <div
        ref={modalRef}
        className={`cockpit__modal ${variant === 'workspace' ? 'cockpit__modal--workspace' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="cockpit__modal-header">
          <h3>{title}</h3>
          <button type="button" className="cockpit__modal-close" onClick={onClose}>
            Close
          </button>
        </header>
        <div
          className={`cockpit__modal-body ${
            variant === 'workspace' ? 'cockpit__modal-body--workspace' : ''
          }`}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/** The configuration editor in a modal whose dismissal protects unsaved edits. */
function ConfigurationModal({
  title,
  featureId,
  serverKey,
  runNumber,
  onClose,
}: {
  title: string;
  featureId: string;
  serverKey: string;
  runNumber: number;
  onClose(): void;
}) {
  const guard = useRef<FeatureConfigDismissGuard>(null);
  return (
    <CockpitModal
      title={title}
      ariaLabel="Feature configuration"
      onClose={() => (guard.current === null ? onClose() : guard.current.requestDismiss())}
    >
      <FeatureConfigPanel
        featureId={featureId}
        serverKey={serverKey}
        runNumber={runNumber}
        guardRef={guard}
        onDismissed={onClose}
      />
    </CockpitModal>
  );
}

export function FeatureCockpit({
  featureId,
  serverKey = 'local',
  creationWarnings = [],
  creationFollowUp,
  onCreationFollowUpSettled,
  titleHint,
  loadingSummary,
  onClose,
  onDeleted,
  onMissing,
  onLoadedName,
  attentionItems,
  refreshAttention,
  attentionDrafts,
  setAttentionDrafts,
  attentionPreviewRequest = null,
  onAttentionPreviewClose,
  selectedRunNumber,
  onSelectRun,
  onSelectOwnerRun,
  featureLabelOf,
  passOrigin,
  onReturnToPass,
  active = true,
  onUiStateChange,
}: FeatureCockpitProps) {
  const [state, setState] = useState<CockpitState>({ phase: 'loading' });
  const stageIdPrefix = `cockpit-stage-${useId().replace(/:/g, '')}`;
  const [liveExpandHost, setLiveExpandHost] = useState<HTMLDivElement | null>(null);
  // The Live surface has no frame of its own, so its view toggle and refresh
  // ride the stage bar alongside the expand control.
  const [liveControlsHost, setLiveControlsHost] = useState<HTMLDivElement | null>(null);
  const [streamStale, setStreamStale] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const stale = streamStale || refreshFailed;
  const [busyState, setBusy] = useState(false);
  // A creation follow-up in flight blocks every duplicate lifecycle action.
  const followUpPending = creationFollowUp?.state === 'pending';
  const busy = busyState || followUpPending;
  const followUpPendingRef = useRef(followUpPending);
  followUpPendingRef.current = followUpPending;
  const [announcement, setAnnouncement] = useState('');
  const [actionError, setActionError] = useState<{
    action:
      | 'Start'
      | 'Stop'
      | 'Resume'
      | 'Retry'
      | 'Restart'
      | 'Delete'
      | 'Rebase'
      | 'Cancel auto-resume';
    error: CanonicalError;
  } | null>(null);
  const [rebaseLaunchBusy, setRebaseLaunchBusy] = useState(false);
  /** A quiet rebase result that created nothing ("Already up to date …"). */
  const [rebaseResult, setRebaseResult] = useState<string | null>(null);
  const connectionForLaunch = useConnectionState();
  // The cockpit remounts per server; a launch only needs to know that the
  // connection it belongs to is still up when it sends.
  const currentServerKeyRef = useRef<string | null>(serverKey);
  currentServerKeyRef.current = ['ready', 'idle', 'resolving-runtime'].includes(
    connectionForLaunch.status,
  )
    ? serverKey
    : null;
  const [stopDialog, setStopDialog] = useState(false);
  const [restartDialog, setRestartDialog] = useState(false);
  /**
   * Stop or Restart aimed at the visible pass: the same sheets, frozen on the
   * pass snapshot and owner context the reader saw when choosing the verb.
   */
  const [passSheet, setPassSheet] = useState<{
    kind: 'stop' | 'restart';
    child: FeatureSnapshot;
    context: string;
  } | null>(null);
  // Open Delete sheet; `continuing` resumes a known unfinished deletion.
  const [deleteDialog, setDeleteDialog] = useState<{ continuing?: OperationCheck } | null>(null);
  /** The owner context a Stop or Restart confirmation was opened for. */
  const [sheetContext, setSheetContext] = useState<string | null>(null);
  const runMemory = useFeatureRunMemory(serverKey, featureId);
  const changesMemory = useFeatureChangesMemory(serverKey, featureId);
  const rememberedRun = runMemory.initial;
  const rememberRun = runMemory.remember;
  // An explicit jump present at mount outranks the remembered view.
  const [explicitJumpAtMount] = useState(() => attentionPreviewRequest !== null);
  const [cockpitRoot, setCockpitRoot] = useState<HTMLElement | null>(null);
  // The docked inspector is a remembered preference that survives width
  // changes; the narrow drawer is a transient overlay that never reopens on
  // its own. The one exception: a focused dock that stops fitting carries
  // its focus into the drawer rather than dropping it.
  const [dockOpen, setDockOpen] = useState(rememberedRun?.inspectorOpen === true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const inspectorCarryRef = useRef<{ to: InspectorPresentation; carry: FocusCarry } | null>(null);
  const inspectorPresentation = useInspectorPresentation(cockpitRoot, (next) => {
    const outgoing =
      next === 'drawer'
        ? (cockpitRoot?.querySelector('.cockpit__inspector') ?? null)
        : document.querySelector('#cockpit-inspector-drawer [data-inspector-body]');
    const carry = captureFocusCarry(outgoing);
    inspectorCarryRef.current = carry === null ? null : { to: next, carry };
    if (carry !== null && next === 'drawer') setDrawerOpen(true);
  });
  const isNarrow = inspectorPresentation === 'drawer';
  const isNarrowRef = useRef(isNarrow);
  isNarrowRef.current = isNarrow;
  const inspectorOpen = isNarrow ? drawerOpen : dockOpen;
  const setInspectorOpen = useCallback((next: boolean | ((current: boolean) => boolean)) => {
    (isNarrowRef.current ? setDrawerOpen : setDockOpen)(next);
  }, []);
  useEffect(() => {
    rememberRun({ inspectorOpen: dockOpen });
  }, [dockOpen, rememberRun]);
  const [attentionBusy, setAttentionBusy] = useState<string | null>(null);
  const [rewindDialog, setRewindDialog] = useState(false);
  const [rewindSourceRunNumber, setRewindSourceRunNumber] = useState<number | undefined>();
  const [launcherModal, setLauncherModal] = useState<AftercareModalId | null>(null);
  /** The open delivery dialog, with the owner context and effect it was chosen under. */
  const [deliveryDialog, setDeliveryDialog] = useState<DeliveryDialogState | null>(null);
  const deliveryDialogKeyRef = useRef(0);
  /** The control that opened the dialog, for focus on Cancel. */
  const deliveryInvokerRef = useRef<HTMLElement | null>(null);
  /**
   * The last confirmed delivery, announced once and kept as an accessible
   * result on the summary until the next one.
   */
  const [deliveryOutcome, setDeliveryOutcome] = useState<{
    run: number;
    message: string;
    stepIndex: number;
  } | null>(null);
  /** Bumped after a confirmed delivery so supplemental evidence is read again. */
  const [evidenceGeneration, setEvidenceGeneration] = useState(0);
  const [runRecordOpen, setRunRecordOpen] = useState(false);
  const showsAftercareRef = useRef(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [runMetrics, setRunMetrics] = useState<RunMetrics | null>(null);
  const [aftercareRun, setAftercareRun] = useState<RunDetailView | null>(null);
  const [activeSurface, setActiveSurface] = useState<'live' | 'changes' | 'document' | 'files'>(
    () => (explicitJumpAtMount ? undefined : rememberedRun?.surface) ?? 'document',
  );
  useEffect(() => {
    rememberRun({ surface: activeSurface });
  }, [activeSurface, rememberRun]);
  /**
   * What the return changed, explained once: the watched run was sealed while
   * away (shown read-only), or the remembered run no longer exists.
   */
  // The sealed run an explicit request pulled the reader away from.
  const [requestDetour, setRequestDetour] = useState<{
    runNumber: number;
    state: 'idle' | 'checking' | 'missing' | 'failed';
  } | null>(null);
  // The review document an answered request pulled the reader away from,
  // within this feature: offered back beside the request's final result.
  const [reviewDetour, setReviewDetour] = useState<{
    reviewId: string | null;
    state: 'idle' | 'checking' | 'gone' | 'failed';
  } | null>(null);
  // The comparison an explicit request pulled the reader away from, on this
  // feature's run: offered back after each answer, never reopened on its own.
  const [changesDetour, setChangesDetour] = useState<{
    runNumber: number;
    state: 'idle' | 'checking' | 'gone' | 'failed';
  } | null>(null);
  /**
   * The comparison "Feedback for this file" left: the tab or the delivery
   * dialog, and the file the feed is scoped to. Local Back returns there.
   */
  const [feedbackOrigin, setFeedbackOrigin] = useState<{
    from: 'tab' | 'dialog';
    target: { repo: string; path: string; oldPath?: string };
  } | null>(null);
  const feedbackOriginRef = useRef(feedbackOrigin);
  feedbackOriginRef.current = feedbackOrigin;
  // The run and Changes availability a request jump is measured against.
  const changesOriginRef = useRef<{ runNumber: number; available: boolean } | null>(null);
  // Returning puts focus back into the document once it has loaded.
  const [reviewFocusOnOpen, setReviewFocusOnOpen] = useState(false);
  // A recorded review decision, announced once and focused after the refresh.
  const [decisionOutcome, setDecisionOutcome] = useState<string | null>(null);
  const activeSurfaceRef = useRef(activeSurface);
  activeSurfaceRef.current = activeSurface;
  const attentionPreviewRequestRef = useRef(attentionPreviewRequest);
  attentionPreviewRequestRef.current = attentionPreviewRequest;
  const pendingReviewIdRef = useRef<string | null>(null);
  pendingReviewIdRef.current =
    attentionItems.find((item) => item.kind === 'review' && item.featureId === featureId)?.id ??
    null;
  const [restoreNotice, setRestoreNotice] = useState<{
    kind: 'sealedWhileAway' | 'missing';
    runNumber: number;
  } | null>(null);
  const [readingRestore, setReadingRestore] = useState<ReadingSnapshot | null>(() =>
    explicitJumpAtMount || rememberedRun === undefined
      ? null
      : { reading: rememberedRun.reading ?? [], openDetails: rememberedRun.openDetails ?? [] },
  );
  useReadingPositions(cockpitRoot, readingRestore, (snapshot) =>
    rememberRun({ reading: snapshot.reading, openDetails: snapshot.openDetails }),
  );
  const [previewMemory] = useState(() =>
    explicitJumpAtMount || rememberedRun === undefined
      ? undefined
      : {
          ...defined('sessionId', rememberedRun.sessionId),
          ...defined('previewView', rememberedRun.previewView),
          ...defined('expanded', rememberedRun.expanded),
        },
  );
  /** The run restoration asked for, until the shell's selection reflects it. */
  const runRestoreRef = useRef<{
    settled: boolean;
    /** Selection the shell has not reflected yet. */
    pending: number | null;
    /** The sealed run the return reopened, until it is confirmed or gone. */
    restored: number | null;
    /** The selection last remembered, to tell a deliberate run switch. */
    previous: number | null;
  }>({ settled: false, pending: null, restored: null, previous: null });
  // The verified rewind outcome, kept across the normal and delivery views
  // until dismissed; `focus` is spent by the first mount that takes it.
  const [rewindLanding, setRewindLanding] = useState<{
    outcome: RewindOutcome;
    focus: boolean;
  } | null>(null);
  const rewindAttempt = useRewindAttempt(serverKey, featureId);
  // A rewind that finished while its dialog was gone (the reader moved on)
  // lands here on its owner, without taking focus.
  const rewindAttemptKind = rewindAttempt?.state.kind;
  useEffect(() => {
    if (rewindDialog || rewindAttemptKind !== 'applied') return;
    const outcome = claimRewindOutcome(serverKey, featureId);
    if (outcome !== null) setRewindLanding({ outcome, focus: false });
  }, [featureId, rewindAttemptKind, rewindDialog, serverKey]);
  const [currentRunBadges, setCurrentRunBadges] = useState({ changed: false, attention: false });
  const [documentVisible, setDocumentVisible] = useState(
    () => document.visibilityState === 'visible',
  );
  const retainedEffectsActive = active && documentVisible;
  const actionInFlightRef = useRef(false);
  const loadRequestRef = useRef(0);
  const schedulerRef = useRef<FeatureRefreshScheduler | null>(null);
  const completionRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const completionSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedRunNumberRef = useRef(selectedRunNumber);
  selectedRunNumberRef.current = selectedRunNumber;
  const stopButtonRef = useRef<HTMLButtonElement>(null);
  const inspectorButtonRef = useRef<HTMLButtonElement>(null);
  const onLoadedNameRef = useRef(onLoadedName);
  onLoadedNameRef.current = onLoadedName;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;
  const onMissingRef = useRef(onMissing);
  onMissingRef.current = onMissing;
  const onUiStateChangeRef = useRef(onUiStateChange);
  onUiStateChangeRef.current = onUiStateChange;

  /**
   * The funnel's view of this cockpit, refreshed every render (the flows it
   * calls are plain closures over the loaded snapshot, so they cannot be
   * hooks) and read at invocation time so a stale command can never dispatch.
   */
  const commandContextRef = useRef<string | null>(null);
  const commandTargetRef = useRef<{
    commands: readonly FeatureCommandView[] | null;
    /** A confirmation, launcher or editor this cockpit owns is open. */
    modalOpen: boolean;
    run(id: FeatureCommandId): void;
  }>({ commands: null, modalOpen: false, run: () => {} });

  useEffect(
    () =>
      registerFeatureCommandExecutor({
        featureId,
        commands: () => commandTargetRef.current.commands,
        context: () => commandContextRef.current,
        busy: () =>
          actionInFlightRef.current ||
          followUpPendingRef.current ||
          commandTargetRef.current.modalOpen,
        run: (id) => commandTargetRef.current.run(id),
        refused: (id, outcome) => {
          const view = commandTargetRef.current.commands?.find((entry) => entry.id === id);
          setRefusedCommand({
            label: view?.label ?? commandById(id).label,
            reason:
              outcome === 'changed'
                ? 'The feature changed after it was offered. Check its current state, then choose again.'
                : (view?.reason ?? 'It is not available right now.'),
          });
        },
        toggleInspector: () => setInspectorOpen((current) => !current),
      }),
    [featureId],
  );

  // The visible owner's verbs, shared verbatim with the palette and the
  // native Feature menu. A sealed run is read-only everywhere, and a stale
  // read or a running command holds every live verb with its reason.
  const showingSealedRun = isArchiveRunSelected(selectedRunNumber);
  // An unresolved Stop, Restart, Delete or Rewind on this feature, its pass
  // or its parent holds every live verb until it is checked; an operation
  // admitted from any entry point holds them while it is sent.
  const operationChecks = useOperationChecks(serverKey);
  const relatedIds =
    state.phase === 'loaded'
      ? [featureId, state.snapshot.activeChild?.id, state.snapshot.parentId].filter(
          (id): id is string => id !== undefined,
        )
      : [featureId];
  const pendingCheck = operationChecks.find(
    (check) => relatedIds.includes(check.featureId) || relatedIds.includes(check.passId ?? ''),
  );
  const operationInFlight = relatedIds.some((id) =>
    operationAdmitted({ serverKey, featureId: id }),
  );
  /** Continue deletion for a known unfinished deletion of this parent. */
  const operationCheckExtra: ReactNode | undefined =
    pendingCheck !== undefined && state.phase === 'loaded' && !operationInFlight ? (
      <ContinueDeletionAction
        check={pendingCheck}
        snapshot={state.snapshot}
        onOpen={(check) => setDeleteDialog({ continuing: check })}
      />
    ) : undefined;
  const commandGate: FeatureCommandGate | undefined = showingSealedRun
    ? 'sealed'
    : busy || rebaseLaunchBusy || operationInFlight
      ? 'busy'
      : pendingCheck !== undefined
        ? 'unresolved'
        : stale
          ? 'stale'
          : undefined;
  const baseCommandViews = useMemo(() => {
    if (state.phase !== 'loaded') return null;
    const snapshot = state.snapshot;
    return featureCommandViews(
      snapshot.actions,
      { ...featureCommandOwnerOf(snapshot), ...defined('gate', commandGate) },
      { hasSelection: true },
    );
  }, [commandGate, state]);

  // A failed request check is never "nothing waiting": verified work stays
  // readable beside a warning with a local Retry.
  const attentionRead = useAttentionView();
  const requestCheckFailed = attentionRead.failure !== null;

  /**
   * The finished run whose final passage the reader stayed on (`open`), or
   * left for the delivery summary. Only a run that finishes while its Live or
   * Files view is on screen is kept; a first visit still leads to delivery.
   */
  const [passageHold, setPassageHold] = useState<{ run: number; open: boolean } | null>(null);
  /** What the last commit showed, so a finish can tell it was being read. */
  const shownPassageRef = useRef<{ run: number; passage: boolean } | null>(null);
  const nextShownPassageRef = useRef<{ run: number; passage: boolean } | null>(null);
  useEffect(() => {
    shownPassageRef.current = nextShownPassageRef.current;
  });
  /**
   * A successful Start, Resume or Retry while another view is read: the
   * reader stays put and is offered Live once the server confirms the run.
   */
  const [liveRoute, setLiveRoute] = useState(false);
  /** A menu or palette command that did not run, explained beside the status. */
  const [refusedCommand, setRefusedCommand] = useState<{ label: string; reason: string } | null>(
    null,
  );
  const shownSurfaceRef = useRef<string | null>(null);
  const routeFocusRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (routeFocusRef.current !== null) cancelAnimationFrame(routeFocusRef.current);
    },
    [],
  );

  // A review row lands on the review; an expired checkpoint is explained
  // rather than opening whatever review is there now.
  const [reviewJumpNotice, setReviewJumpNotice] = useState<string | null>(null);
  // The jump whose forced Live view the reader has since left by choice.
  const [releasedJumpId, setReleasedJumpId] = useState<number | null>(null);
  useEffect(() => {
    if (attentionPreviewRequest === null || attentionPreviewRequest.attentionId !== undefined) {
      return;
    }
    const reviewId = attentionPreviewRequest.reviewId;
    const stillWaiting =
      reviewId === undefined ||
      attentionItems.some((item) => item.kind === 'review' && item.id === reviewId);
    setReviewJumpNotice(stillWaiting ? null : 'The review you chose is no longer waiting.');
    if (stillWaiting) setActiveSurface('document');
    onAttentionPreviewClose?.();
    // Only a new jump decides; later refreshes never repeat it.
  }, [attentionPreviewRequest, onAttentionPreviewClose]);

  const runFeatureRefresh = useCallback(
    (options: { silent?: boolean } = {}) => {
      const request = ++loadRequestRef.current;
      if (options.silent !== true) {
        setRefreshFailed(false);
        setState({ phase: 'loading' });
      }
      const featureRefresh = window.agentico
        .getFeature(featureId)
        .then((snapshot) => {
          if (request !== loadRequestRef.current) return;
          setRefreshFailed(false);
          setState({ phase: 'loaded', snapshot });
          onLoadedNameRef.current(snapshot.name);
        })
        .catch((err: unknown) => {
          if (request !== loadRequestRef.current) return;
          const parsed = parseIpcError(err);
          if (parsed.code === 'not_found') {
            setRefreshFailed(false);
            setState({ phase: 'missing', error: parsed });
            onMissingRef.current?.(featureId);
          } else if (options.silent === true) {
            setRefreshFailed(true);
          } else {
            setState({ phase: 'error', error: parsed });
          }
        });
      const completionRefresh = completionRefreshRef.current?.() ?? Promise.resolve();
      return Promise.all([featureRefresh, completionRefresh]).then(() => undefined);
    },
    [featureId],
  );

  const refreshFeature = useCallback(
    (options: { silent?: boolean } = {}) =>
      schedulerRef.current?.refresh(options) ?? Promise.resolve(),
    [],
  );

  const cancelCompletionSettle = useCallback(() => {
    if (completionSettleTimerRef.current === null) return;
    clearTimeout(completionSettleTimerRef.current);
    completionSettleTimerRef.current = null;
  }, []);

  const scheduleCompletionSettle = useCallback(() => {
    if (!retainedEffectsActive || completionSettleTimerRef.current !== null) return;

    completionSettleTimerRef.current = setTimeout(() => {
      completionSettleTimerRef.current = null;
      void refreshFeature({ silent: true });
    }, FOCUSED_COMPLETION_SETTLE_MS);
  }, [refreshFeature, retainedEffectsActive]);

  useEffect(() => {
    if (!retainedEffectsActive) cancelCompletionSettle();
    return cancelCompletionSettle;
  }, [cancelCompletionSettle, retainedEffectsActive]);

  // The detail route is the only carrier of the preserved diff bodies and of
  // the closed passes a list projection caps away.
  const loadFullChildHistory = useCallback(
    () => window.agentico.getFeature(featureId).then((detail) => detail.childHistory ?? []),
    [featureId],
  );

  // Aftercare widens the gate deliberately: undelivered work has to stay
  // detectable in terminal states, where every completion verb can be disabled.
  const completionEnabled =
    state.phase === 'loaded' &&
    ((['publish', 'merge', 'mark-done', 'cleanup'] as const).some(
      (id) => actionById(state.snapshot, id)?.enabled === true,
    ) ||
      resolvePostImplementationMode(state.snapshot).kind === 'aftercare');
  const preflightCompletion = useCallback(
    (id: string) => window.agentico.preflightCompletion({ featureId: id }),
    [],
  );
  const completion = useCompletionPreflight(featureId, completionEnabled, preflightCompletion);
  completionRefreshRef.current = completionEnabled ? completion.refresh : null;
  // During a current run Changes reads its own manifest on entry and on
  // Refresh only: live refreshes never re-read the comparison under the reader.
  const inRunChangesOpen =
    !completionEnabled &&
    state.phase === 'loaded' &&
    showsRun(state.snapshot) &&
    !isArchiveRunSelected(selectedRunNumber) &&
    activeSurface === 'changes';
  const inRunChanges = useCompletionPreflight(featureId, inRunChangesOpen, preflightCompletion);
  // Same-run completion keeps the snapshot already on screen until delivery's arrives.
  const changesManifest =
    completionEnabled && (completion.preflight !== null || inRunChanges.preflight === null)
      ? completion
      : inRunChanges;
  const pendingDelivery = useMemo(
    () => pendingDeliverySummary(completion.preflight),
    [completion.preflight],
  );
  // Publish, Merge, Mark done and Clean up: one gate for every entry point.
  // The window's command (catalogue + gates) comes first, then the fresh
  // preflight, then a Publish lock left by a lost reply in this app process.
  const publishLocked = usePublishLocked(serverKey, featureId);
  const deliveryRepos = useMemo(() => classifyRepos(completion.preflight), [completion.preflight]);
  const lockingPass = state.phase === 'loaded' ? state.snapshot.activeChild : undefined;
  const lockingPassName = lockingPass?.name;
  const unlockedDeliveryVerbs = useMemo(
    () =>
      completionEnabled
        ? deliveryVerbModels({
            commands: baseCommandViews,
            preflight: completion.preflight,
            repos: deliveryRepos,
            preflightState:
              completion.error !== null
                ? 'failed'
                : completion.preflight === null
                  ? 'loading'
                  : 'ready',
            publishLocked,
          })
        : null,
    [
      baseCommandViews,
      completion.error,
      completion.preflight,
      completionEnabled,
      deliveryRepos,
      publishLocked,
    ],
  );
  // A parent held by a pass offers no delivery through any entry point.
  const deliveryVerbs = useMemo(
    () =>
      unlockedDeliveryVerbs === null || lockingPassName === undefined
        ? unlockedDeliveryVerbs
        : unlockedDeliveryVerbs.map((verb) => ({
            ...verb,
            enabled: false,
            primary: false,
            reason: `Locked while ${lockingPassName} runs.`,
          })),
    [lockingPassName, unlockedDeliveryVerbs],
  );
  const commandViews = useMemo(
    () => withDeliveryCommands(baseCommandViews, deliveryVerbs),
    [baseCommandViews, deliveryVerbs],
  );
  const commandViewsKey = commandViews === null ? '' : JSON.stringify(commandViews);
  const commandContext =
    state.phase === 'loaded' ? featureCommandContextOf(serverKey, state.snapshot) : null;
  commandContextRef.current = commandContext;
  useEffect(() => {
    onUiStateChangeRef.current?.({
      featureId,
      commands: commandViews,
      commandContext,
      inspectorOpen,
    });
    notifyFeatureCommandsChanged();
    // The key captures every field the views carry, so an identical refresh
    // neither re-renders the shell nor re-reads the palette.
  }, [featureId, inspectorOpen, commandViewsKey, commandContext]);
  // The scheduler-backed feature refresh also refreshes the completion
  // preflight (completionRefreshRef), so a dialog waits on that one promise.
  const refreshDelivery = useCallback(
    () => refreshFeature({ silent: true }).catch(() => {}),
    [refreshFeature],
  );

  const onPassChanged = useCallback(() => {
    void refreshFeature({ silent: true });
  }, [refreshFeature]);
  const refactorPass = useRefactorPass(
    state.phase === 'loaded' ? state.snapshot : null,
    onPassChanged,
    retainedEffectsActive,
    serverKey,
  );
  const activePassId = state.phase === 'loaded' ? state.snapshot.activeChild?.id : undefined;
  /**
   * Which owner the parent's page shows while a pass is active: the pass's
   * work (the default) or the parent's full delivery summary. Remembered per
   * server, parent and pass for the session; switching adds no history step.
   */
  const [passOwner, setPassOwnerState] = useState<PassViewOwner>(() =>
    activePassId === undefined ? 'pass' : recallPassView(serverKey, featureId, activePassId),
  );
  const [passReturnNotice, setPassReturnNotice] = useState<string | null>(null);
  const passOwnerFor = useRef<string | undefined>(activePassId);
  if (passOwnerFor.current !== activePassId) {
    passOwnerFor.current = activePassId;
    setPassOwnerState(
      activePassId === undefined ? 'pass' : recallPassView(serverKey, featureId, activePassId),
    );
  }
  const showPassOwner = useCallback(
    (owner: PassViewOwner) => {
      if (activePassId === undefined) return;
      rememberPassView(serverKey, featureId, activePassId, owner);
      setPassOwnerState(owner);
      setPassReturnNotice(null);
    },
    [activePassId, featureId, serverKey],
  );
  /** The pass the reader last saw, so Return to pass can explain a closure or replacement. */
  const passSeenRef = useRef<{ id: string; name: string } | null>(null);
  /** A pass that settled under the reader: a short result on the parent summary. */
  const [passResult, setPassResult] = useState<PassClosure | null>(
    () => passClosure(serverKey, featureId) ?? null,
  );
  const [passHistoryFocus, setPassHistoryFocus] = useState<string | null>(null);
  const discardSettledRef = useRef<string | null>(null);
  /** Whether the reader was on the pass's own work, as of the last render with a pass. */
  const watchingPassRef = useRef(false);
  if (activePassId !== undefined) watchingPassRef.current = passOwner === 'pass';
  const effectsActiveRef = useRef(retainedEffectsActive);
  effectsActiveRef.current = retainedEffectsActive;
  const activePassView = state.phase === 'loaded' ? state.snapshot.activeChild : undefined;
  const settledPasses = state.phase === 'loaded' ? state.snapshot.childHistory : undefined;
  useEffect(() => {
    if (activePassView !== undefined) {
      passSeenRef.current = { id: activePassView.id, name: activePassView.name };
      return;
    }
    const seen = passSeenRef.current;
    if (seen === null) return;
    // Closure is confirmed only against the original relationship: the same
    // pass listed in this parent's own history.
    const entry = settledPasses?.find((candidate) => candidate.id === seen.id);
    if (entry === undefined) return;
    passSeenRef.current = null;
    cancelAutoStart(serverKey, seen.id, 'closed');
    // Eligibility and per-repository delivery facts change with the closure.
    void completionRefreshRef.current?.();
    const watching =
      discardSettledRef.current === seen.id ||
      (watchingPassRef.current && effectsActiveRef.current);
    discardSettledRef.current = null;
    if (!watching) return;
    const closure: PassClosure = {
      childId: entry.id,
      name: entry.name,
      outcome: entry.outcome ?? 'closed',
      warnings: entry.warnings.length,
    };
    rememberPassClosure(serverKey, featureId, closure);
    setPassResult(closure);
  }, [activePassView, featureId, serverKey, settledPasses]);
  const returnToPass = useCallback(() => {
    const original = passSeenRef.current;
    void window.agentico.getFeature(featureId).then(
      (fresh) => {
        if (original !== null && fresh.activeChild?.id === original.id) {
          showPassOwner('pass');
          return;
        }
        setPassReturnNotice(
          fresh.activeChild === undefined
            ? `${original?.name ?? 'The pass'} has closed. Its result is in pass history.`
            : `${original?.name ?? 'The pass'} was replaced by ${fresh.activeChild.name}.`,
        );
        void refreshFeature({ silent: true });
      },
      () => setPassReturnNotice('The pass couldn’t be confirmed. Retry Return to pass.'),
    );
  }, [featureId, refreshFeature, showPassOwner]);

  /**
   * One-click rebase launch, shared by the delivery summary, Merge guidance,
   * the palette and the native menu. Zero-input and single-flight: the
   * launch rechecks the server, parent, run and action, saves a minimal
   * pending check, sends once and validates the returned pass. Already up to
   * date stays on delivery with a quiet result; a lost reply leaves a
   * read-only check and is never resent. Merge is never retried from here.
   */
  const launchRebase = useCallback(() => {
    if (actionInFlightRef.current || rebaseLaunchBusy || state.phase !== 'loaded') return;
    const parent = state.snapshot;
    const unavailable = launchUnavailableReason(parent, 'launch-rebase');
    if (unavailable !== null) {
      setRefusedCommand({ label: 'Start rebase pass', reason: unavailable });
      return;
    }
    actionInFlightRef.current = true;
    setRebaseLaunchBusy(true);
    setActionError(null);
    setDeliveryDialog(null);
    setLauncherModal(null);
    setRebaseResult(null);
    setAnnouncement('Requesting a rebase pass…');
    void runPassLaunch({
      serverKey,
      parent,
      effect: 'launch-rebase',
      currentServerKey: () => currentServerKeyRef.current,
      send: () => window.agentico.launchRebaseChild({ featureId: parent.id }),
    })
      .then((outcome) => {
        switch (outcome.kind) {
          case 'launched':
            refactorPass.armAutoStart(outcome.reply.childId);
            setAnnouncement('Rebase pass created. Setting it up…');
            break;
          case 'up-to-date': {
            const message = upToDateMessage(outcome.error);
            setRebaseResult(message);
            setAnnouncement(message);
            break;
          }
          case 'refused':
          case 'changed':
            setRefusedCommand({ label: 'Start rebase pass', reason: outcome.reason });
            setAnnouncement('');
            break;
          case 'mismatch':
            setRefusedCommand({ label: 'Start rebase pass', reason: outcome.reason });
            setAnnouncement('');
            break;
          case 'save-failed':
            setActionError({ action: 'Rebase', error: outcome.error });
            setAnnouncement('The pending check couldn’t be saved, so the rebase wasn’t requested.');
            break;
          case 'rejected':
            setActionError({ action: 'Rebase', error: outcome.error });
            setAnnouncement('');
            break;
          case 'uncertain':
            setAnnouncement('The rebase request may or may not have reached the server.');
            break;
        }
        void refreshFeature({ silent: true });
      })
      .finally(() => {
        actionInFlightRef.current = false;
        setRebaseLaunchBusy(false);
      });
  }, [rebaseLaunchBusy, refactorPass, refreshFeature, serverKey, state]);

  // Fetch on mount; refetch on relevant invalidations; track stream health
  // so the view can show that it is refreshing after a reconnect.
  useEffect(() => {
    const scheduler = createFeatureRefreshScheduler(runFeatureRefresh, {
      // Initial loading is independent of panel activity and window visibility.
      // The actual values are applied immediately after its first request starts.
      active: true,
      visible: true,
    });
    schedulerRef.current = scheduler;
    const onVisibilityChange = () => {
      const visible = document.visibilityState === 'visible';
      setDocumentVisible(visible);
      scheduler.setVisible(visible);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type === 'status') {
        setStreamStale(event.stream !== 'live');
        return;
      }
      if (event.type !== 'invalidated') return;
      if (event.relationshipDeleted === true && event.parentId === featureId) {
        if (onDeletedRef.current !== undefined) onDeletedRef.current(featureId);
        else onCloseRef.current();
        return;
      }
      const relevant =
        event.kind === 'resync' ||
        event.featureId === featureId ||
        event.resourceId === featureId ||
        event.parentId === featureId;
      if (relevant) {
        if (isArchiveRunSelected(selectedRunNumberRef.current)) {
          setCurrentRunBadges((badges) => ({
            ...badges,
            changed: true,
          }));
        }
        scheduler.invalidate();
      }
    });
    void scheduler.refresh();
    scheduler.setActive(active);
    onVisibilityChange();
    return () => {
      scheduler.dispose();
      schedulerRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      loadRequestRef.current += 1;
      unsubscribe();
    };
  }, [featureId, runFeatureRefresh]);

  useEffect(() => {
    schedulerRef.current?.setActive(active);
  }, [active]);

  useEffect(() => {
    if (state.phase !== 'loaded' || !isRunAtRest(state.snapshot.status)) {
      setAftercareRun(null);
      return;
    }
    let current = true;
    setAftercareRun(null);
    setRunMetrics(null);
    void window.agentico
      .getRun({ featureId, runNumber: state.snapshot.activeRun })
      .then((run) => {
        if (!current) return;
        setAftercareRun(run);
        if (run.timing !== undefined && run.cost !== undefined) {
          setRunMetrics({
            totalSeconds: run.timing.totalSeconds,
            totalUsd: run.cost.totalUsd,
          });
        }
      })
      .catch(() => {
        if (current) {
          setAftercareRun(null);
          setRunMetrics(null);
        }
      });
    return () => {
      current = false;
    };
  }, [featureId, state]);

  useEffect(() => {
    if (selectedRunNumber === undefined || selectedRunNumber === null || selectedRunNumber <= 0) {
      return;
    }
    if (
      attentionItems.some(
        (item) =>
          item.kind !== 'recovery' && !isSyntheticHelpItem(item) && item.featureId === featureId,
      )
    ) {
      setCurrentRunBadges((badges) => ({ ...badges, attention: true }));
    }
  }, [attentionItems, featureId, selectedRunNumber]);

  const onSelectRunRef = useRef(onSelectRun);
  onSelectRunRef.current = onSelectRun;

  // Returning: once fresh feature data arrives, reopen the remembered run (or
  // the watched run that was sealed while away); afterwards remember each
  // selection. A deliberate run switch forgets the previous run's session and
  // reading positions.
  useEffect(() => {
    if (state.phase !== 'loaded') return;
    const restore = runRestoreRef.current;
    const activeRun = state.snapshot.activeRun;
    const selected = isArchiveRunSelected(selectedRunNumber) ? selectedRunNumber! : null;
    if (!restore.settled) {
      restore.settled = true;
      restore.previous = selected;
      const decision = resolveRunRestore(rememberedRun, activeRun, explicitJumpAtMount);
      if (decision.kind !== 'current' && onSelectRunRef.current !== undefined) {
        restore.restored = decision.runNumber;
        if (decision.kind === 'sealedWhileAway') {
          setRestoreNotice({ kind: 'sealedWhileAway', runNumber: decision.runNumber });
        }
        if (selected !== decision.runNumber) {
          restore.pending = decision.runNumber;
          onSelectRunRef.current(decision.runNumber);
          return;
        }
      }
    }
    if (restore.pending !== null) {
      if (selected !== restore.pending) return;
      restore.pending = null;
      restore.previous = selected;
    }
    if (restore.previous !== selected) {
      restore.previous = selected;
      restore.restored = null;
      rememberRun({ sessionId: undefined, reading: undefined, openDetails: undefined });
    }
    rememberRun(selected === null ? { run: null, liveRun: activeRun } : { run: selected });
  }, [explicitJumpAtMount, rememberRun, rememberedRun, selectedRunNumber, state]);

  // Leaving the run a notice explains retires the notice.
  useEffect(() => {
    setRestoreNotice((notice) =>
      notice?.kind === 'sealedWhileAway' && notice.runNumber !== selectedRunNumber ? null : notice,
    );
  }, [selectedRunNumber]);

  // An explicit jump while reading lands on the current run's live work; a
  // refresh or a new item never moves the reader. The sealed run it left is
  // offered back beside the request's final result, never reopened on its own.
  useEffect(() => {
    if (attentionPreviewRequest === null) return;
    setReadingRestore(null);
    setRestoreNotice(null);
    const left = selectedRunNumberRef.current;
    if (isArchiveRunSelected(left)) {
      setRequestDetour({ runNumber: left!, state: 'idle' });
      onSelectRunRef.current?.(null);
    }
    // Answering a request leaves the review document open underneath.
    if (
      attentionPreviewRequest.attentionId !== undefined &&
      !isArchiveRunSelected(left) &&
      activeSurfaceRef.current === 'document' &&
      pendingReviewIdRef.current !== null
    ) {
      setReviewDetour({ reviewId: pendingReviewIdRef.current, state: 'idle' });
    }
    // Answering a request leaves the comparison underneath; later requests
    // in the same sequence keep the original place, never the Live view.
    const origin = changesOriginRef.current;
    if (
      attentionPreviewRequest.attentionId !== undefined &&
      !isArchiveRunSelected(left) &&
      activeSurfaceRef.current === 'changes' &&
      origin?.available === true
    ) {
      setChangesDetour((existing) => existing ?? { runNumber: origin.runNumber, state: 'idle' });
    }
  }, [attentionPreviewRequest]);

  // Choosing any sealed run deliberately makes the offer moot.
  useEffect(() => {
    if (isArchiveRunSelected(selectedRunNumber)) setRequestDetour(null);
  }, [selectedRunNumber]);

  const requestDetourRef = useRef(requestDetour);
  requestDetourRef.current = requestDetour;
  // Revalidates the run before reopening it: a run that is gone is named,
  // and a failed check keeps the offer with a retry.
  const returnFromDetour = useCallback(() => {
    const detour = requestDetourRef.current;
    if (detour === null || detour.state === 'checking') return;
    const { runNumber } = detour;
    setRequestDetour({ runNumber, state: 'checking' });
    window.agentico
      .getRun({ featureId, runNumber })
      .then(() => {
        if (requestDetourRef.current?.runNumber !== runNumber) return;
        setRequestDetour(null);
        onSelectRunRef.current?.(runNumber);
      })
      .catch((error: unknown) => {
        if (requestDetourRef.current?.runNumber !== runNumber) return;
        setRequestDetour({
          runNumber,
          state: parseIpcError(error).code === 'not_found' ? 'missing' : 'failed',
        });
      });
  }, [featureId]);

  const reviewDetourRef = useRef(reviewDetour);
  reviewDetourRef.current = reviewDetour;
  /**
   * Back to the review document an answered request pulled the reader away
   * from: the same checkpoint is revalidated first, and the document then
   * restores its own place. No history step is added.
   */
  const returnToReview = useCallback(() => {
    const detour = reviewDetourRef.current;
    if (detour === null || detour.state === 'checking') return;
    setReviewDetour({ ...detour, state: 'checking' });
    window.agentico
      .readReview({ featureId })
      .then(() => {
        if (reviewDetourRef.current?.reviewId !== detour.reviewId) return;
        if (pendingReviewIdRef.current !== detour.reviewId) {
          setReviewDetour({ ...detour, state: 'gone' });
          return;
        }
        setReviewDetour(null);
        setReviewFocusOnOpen(true);
        setActiveSurface('document');
        setReleasedJumpId(attentionPreviewRequestRef.current?.requestId ?? null);
      })
      .catch((error: unknown) => {
        if (reviewDetourRef.current?.reviewId !== detour.reviewId) return;
        const code = parseIpcError(error).code;
        setReviewDetour({
          ...detour,
          state: code === 'not_found' || code === 'conflict' ? 'gone' : 'failed',
        });
      });
  }, [featureId]);

  const changesDetourRef = useRef(changesDetour);
  changesDetourRef.current = changesDetour;
  /**
   * Back to the comparison a request pulled the reader away from: the same
   * feature and run are revalidated first, then Changes restores its own
   * remembered file, passage and focus. No history step is added, and a
   * replacement run is never substituted.
   */
  const returnToChanges = useCallback(() => {
    const detour = changesDetourRef.current;
    if (detour === null || detour.state === 'checking') return;
    setChangesDetour({ ...detour, state: 'checking' });
    window.agentico
      .getFeature(featureId)
      .then((fresh) => {
        if (changesDetourRef.current?.runNumber !== detour.runNumber) return;
        if (fresh.id !== featureId || fresh.activeRun !== detour.runNumber) {
          setChangesDetour({ ...detour, state: 'gone' });
          return;
        }
        setChangesDetour(null);
        setActiveSurface('changes');
        setReleasedJumpId(attentionPreviewRequestRef.current?.requestId ?? null);
      })
      .catch((error: unknown) => {
        if (changesDetourRef.current?.runNumber !== detour.runNumber) return;
        setChangesDetour({
          ...detour,
          state: parseIpcError(error).code === 'not_found' ? 'gone' : 'failed',
        });
      });
  }, [featureId]);

  const handleArchiveMissing = useCallback((runNumber: number) => {
    const restore = runRestoreRef.current;
    if (restore.restored !== runNumber) return;
    restore.restored = null;
    setReadingRestore(null);
    setRestoreNotice({ kind: 'missing', runNumber });
    onSelectRunRef.current?.(null);
  }, []);

  const rememberPreview = useCallback(
    (patch: {
      sessionId?: string;
      previewView?: 'conversation' | 'trace' | 'files';
      expanded?: boolean;
    }) => rememberRun(patch),
    [rememberRun],
  );

  const retrySetup = useCallback(() => {
    if (actionInFlightRef.current || followUpPendingRef.current) {
      return;
    }
    actionInFlightRef.current = true;
    setBusy(true);
    setActionError(null);
    setAnnouncement('');
    window.agentico
      .dispatchFeatureSetup(featureId)
      .then(() => {
        setAnnouncement('Setup dispatched. Progress updates below.');
        onCreationFollowUpSettled?.();
        return refreshFeature({ silent: true });
      })
      .catch((err: unknown) => {
        // A failed retry is a rejected action like any lifecycle verb: the
        // canonical card owns the failure, and nothing is written to the
        // announcement region for it.
        setActionError({ action: 'Retry', error: parseIpcError(err) });
        setAnnouncement('');
        return refreshFeature({ silent: true });
      })
      .finally(() => {
        actionInFlightRef.current = false;
        setBusy(false);
      });
  }, [featureId, refreshFeature]);

  const dispatchLifecycleAction = useCallback(
    (
      request: FeatureActionRequest,
      pendingAnnouncement: string,
      acceptedAnnouncement: string,
      errorLabel: 'Start' | 'Resume' | 'Retry' | 'Restart' | 'Cancel auto-resume',
    ) => {
      if (actionInFlightRef.current || followUpPendingRef.current) return;
      actionInFlightRef.current = true;
      setBusy(true);
      setActionError(null);
      setLiveRoute(false);
      setRefusedCommand(null);
      setAnnouncement(pendingAnnouncement);
      window.agentico
        .dispatchFeatureAction(request)
        .then(() => {
          setAnnouncement(acceptedAnnouncement);
          // Work that runs again is offered from the view being read, never
          // switched to; the route shows once the refresh confirms it runs.
          if (
            (request.action === 'start' ||
              request.action === 'resume' ||
              request.action === 'retry') &&
            shownSurfaceRef.current !== null &&
            shownSurfaceRef.current !== 'live'
          ) {
            setLiveRoute(true);
          }
          onCreationFollowUpSettled?.();
          return refreshFeature({ silent: true });
        })
        .catch((err: unknown) => {
          setActionError({ action: errorLabel, error: parseIpcError(err) });
          setAnnouncement('');
          return refreshFeature({ silent: true });
        })
        .finally(() => {
          actionInFlightRef.current = false;
          setBusy(false);
        });
    },
    [refreshFeature],
  );

  // A settled creation follow-up changes the feature server-side: read it
  // again so only the applicable next action shows.
  const followUpWasPending = useRef(followUpPending);
  useEffect(() => {
    if (followUpWasPending.current && !followUpPending) void refreshFeature({ silent: true });
    followUpWasPending.current = followUpPending;
  }, [followUpPending, refreshFeature]);

  const start = useCallback(
    () =>
      dispatchLifecycleAction(
        { featureId, action: 'start' },
        'Starting from the current server snapshot…',
        'Start accepted. Refreshing authoritative run state…',
        'Start',
      ),
    [dispatchLifecycleAction, featureId],
  );

  const resume = useCallback(
    () =>
      dispatchLifecycleAction(
        { featureId, action: 'resume' },
        'Resuming from the paused gate…',
        'Resume accepted. Refreshing authoritative state…',
        'Resume',
      ),
    [dispatchLifecycleAction, featureId],
  );

  const retry = useCallback(
    () =>
      dispatchLifecycleAction(
        { featureId, action: 'retry' },
        'Retrying from the server snapshot…',
        'Retry accepted. Refreshing authoritative state…',
        'Retry',
      ),
    [dispatchLifecycleAction, featureId],
  );

  const cancelAutoResume = useCallback(
    () =>
      dispatchLifecycleAction(
        { featureId, action: 'pause-stop' },
        'Cancelling the automatic resume…',
        'Auto-resume cancelled. The feature is now interrupted.',
        'Cancel auto-resume',
      ),
    [dispatchLifecycleAction, featureId],
  );

  const restartExtendsIterationBudget =
    state.phase === 'loaded' && state.snapshot.failure?.code === 'iteration_budget_exhausted';

  const restart = useCallback(() => {
    setActionError(null);
    setSheetContext(commandContextRef.current);
    setRestartDialog(true);
  }, []);

  /**
   * Confirmed deletion from the Delete sheet. It may arrive after this
   * cockpit unmounted; the shell's handler repairs history and only moves a
   * selection that is still the deleted feature.
   */
  const handleDeleteConfirmed = useCallback((deletedId: string) => {
    setDeleteDialog(null);
    if (onDeletedRef.current !== undefined) onDeletedRef.current(deletedId);
    else onCloseRef.current();
  }, []);

  const closeStopDialog = useCallback(() => {
    setStopDialog(false);
    stopButtonRef.current?.focus();
  }, []);

  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
    requestAnimationFrame(() => inspectorButtonRef.current?.focus());
  }, []);

  /** Wide layout only: flips the trailing split-view pane open/closed. */
  const toggleInspector = useCallback(() => {
    setInspectorOpen((current) => !current);
  }, []);

  useEffect(() => {
    if (!isNarrow) setDrawerOpen(false);
  }, [isNarrow]);

  // Runs after the drawer's own first-focus effect (parent effects follow
  // children's), so the carried control wins. Widening lands on the dock's
  // matching control when the dock is open, else on the one toggle.
  useEffect(() => {
    const pending = inspectorCarryRef.current;
    if (pending === null || pending.to !== inspectorPresentation) return;
    inspectorCarryRef.current = null;
    const target =
      pending.to === 'drawer'
        ? document.querySelector('#cockpit-inspector-drawer [data-inspector-body]')
        : (cockpitRoot?.querySelector('.cockpit__inspector') ?? null);
    if (!restoreFocusCarry(target, pending.carry)) inspectorButtonRef.current?.focus();
  }, [inspectorPresentation, drawerOpen, cockpitRoot]);

  // The aftercare receipt's on-demand facts. Gated on the surface actually
  // being aftercare so no other view pays for the fetches, and keyed on the
  // repository names inside the hook so the polling refresh cannot restart
  // them.
  const aftercareSurface =
    state.phase === 'loaded' &&
    !isArchiveRunSelected(selectedRunNumber) &&
    resolvePostImplementationMode(state.snapshot).kind === 'aftercare' &&
    state.snapshot.activeChild === undefined;
  const aftercareEvidence = useDeliveryEvidence({
    featureId,
    run: state.phase === 'loaded' ? state.snapshot.activeRun : 0,
    repos: state.phase === 'loaded' ? state.snapshot.repos : [],
    hasPullRequest:
      state.phase === 'loaded' &&
      (state.snapshot.repoStatus ?? []).some((repo) => repo.prUrl !== undefined),
    enabled: aftercareSurface,
    generation: evidenceGeneration,
  });
  // Confirmed delivery steps live in session memory, keyed server/feature/run.
  const deliveryRun = state.phase === 'loaded' ? state.snapshot.activeRun : 0;
  const deliverySteps = useSyncExternalStore(subscribeConfirmedSteps, () =>
    confirmedSteps(serverKey, featureId, deliveryRun),
  );

  const visibleAttentionItems = attentionItems.filter((item) => item.kind !== 'review');
  const featureAttentionItems = visibleAttentionItems.filter(
    (item) => item.kind !== 'recovery' && item.featureId === featureId,
  );
  // One active inline form with a picker; a routed jump selects its exact
  // request and a missing one is explained, never replaced by the first.
  // A child pass's request is routed through its parent to the pass's own
  // sequence; the parent's sequence never claims it as missing.
  const routedChildItem =
    attentionPreviewRequest?.attentionId === undefined
      ? undefined
      : attentionItems.find(
          (item) =>
            item.kind !== 'recovery' &&
            item.id === attentionPreviewRequest.attentionId &&
            (attentionPreviewRequest.attentionKind === undefined ||
              item.kind === attentionPreviewRequest.attentionKind) &&
            item.featureId !== featureId &&
            attentionOwnerFeatureId(item) === featureId,
        );
  // A jump to the pass's own request lands on the pass, even when the parent
  // summary was the remembered view; it never falls through to the parent.
  const routedChildOwner =
    routedChildItem === undefined || routedChildItem.kind === 'recovery'
      ? undefined
      : routedChildItem.featureId;
  useEffect(() => {
    if (routedChildOwner !== undefined && routedChildOwner === activePassId) {
      showPassOwner('pass');
    }
  }, [activePassId, routedChildOwner, showPassOwner]);
  const requestSequence = useRequestSequence(
    featureAttentionItems,
    routedChildItem === undefined ? attentionPreviewRequest : null,
    (item) => unsentAttentionText(item, attentionDrafts),
  );
  // Beside the final result only, once no request is waiting on the reader.
  const detourReturn =
    requestDetour === null || requestSequence.active !== undefined ? undefined : (
      <p className="request-sequence__return" data-state={requestDetour.state}>
        {requestDetour.state === 'missing' ? (
          <span role="status">Run {requestDetour.runNumber} is no longer available.</span>
        ) : (
          <>
            <button
              type="button"
              className="request-sequence__return-button"
              disabled={requestDetour.state === 'checking'}
              onClick={returnFromDetour}
            >
              Return to Run {requestDetour.runNumber}
            </button>
            {requestDetour.state === 'failed' ? (
              <span role="status">
                Run {requestDetour.runNumber} couldn’t be checked. Try again.
              </span>
            ) : null}
          </>
        )}
      </p>
    );
  // The way back to the review document, beside the final result only.
  const reviewReturn =
    reviewDetour === null || requestSequence.active !== undefined ? undefined : (
      <p className="request-sequence__return" data-state={reviewDetour.state}>
        {reviewDetour.state === 'gone' || pendingReviewIdRef.current !== reviewDetour.reviewId ? (
          <span role="status">The review you were reading is no longer waiting.</span>
        ) : (
          <>
            <button
              type="button"
              className="request-sequence__return-button"
              disabled={reviewDetour.state === 'checking'}
              onClick={returnToReview}
            >
              Return to review
            </button>
            {reviewDetour.state === 'failed' ? (
              <span role="status">The review couldn’t be checked. Try again.</span>
            ) : null}
          </>
        )}
      </p>
    );
  // The way back to the comparison: beside the next request once one was
  // answered, and beside the final result.
  const changesReturn =
    changesDetour === null ? undefined : (
      <p className="request-sequence__return" data-state={changesDetour.state}>
        {changesDetour.state === 'gone' ? (
          <span role="status">The comparison you were reading is no longer available.</span>
        ) : (
          <>
            <button
              type="button"
              className="request-sequence__return-button"
              disabled={changesDetour.state === 'checking'}
              onClick={returnToChanges}
            >
              Return to diff
            </button>
            {changesDetour.state === 'failed' ? (
              <span role="status">The comparison couldn’t be checked. Try again.</span>
            ) : null}
          </>
        )}
      </p>
    );
  const requestReturn =
    detourReturn ??
    reviewReturn ??
    (requestSequence.active !== undefined ? undefined : changesReturn);
  const routedErrorItem =
    attentionPreviewRequest === null || attentionPreviewRequest.attentionId === undefined
      ? undefined
      : featureAttentionItems.find(
          (item) =>
            item.kind === 'error' &&
            item.id === attentionPreviewRequest.attentionId &&
            (attentionPreviewRequest.attentionKind ?? 'error') === 'error',
        );
  const activeAttentionItem: AttentionItem | undefined =
    requestSequence.active ??
    routedErrorItem ??
    (requestSequence.outcome === null
      ? featureAttentionItems.find((item) => item.kind === 'error')
      : undefined);
  const activeAttentionOwnerIsVisible = useRegisteredErrorCard(
    activeAttentionItem?.kind === 'error' ? activeAttentionItem.ref : undefined,
  );
  const questionsAttention =
    activeAttentionItem?.kind === 'questions' ? activeAttentionItem : undefined;
  const pendingQuestion = questionsAttention?.questions[0];
  const suppressQuestion =
    pendingQuestion === undefined
      ? undefined
      : {
          prompt: pendingQuestion.question,
          optionLabels: pendingQuestion.options.map((option) => option.label),
        };

  if (state.phase !== 'loaded') {
    // No authoritative catalogue, no funnel target: every feature command
    // resolves to a no-op until the snapshot lands.
    commandTargetRef.current = { commands: null, modalOpen: false, run: () => {} };
  }

  // The funnel's completion-modal opener lives above the early returns so
  // the error-chip and attention-jump hooks below can call it unconditionally.
  /**
   * Opens a delivery dialog from any entry point. The dialog reads the
   * feature and preflight fresh itself, so nothing waits here and a late
   * read can never open a dialog the reader has moved on from.
   */
  const openDelivery = (verb: DeliveryVerb, options: { retryRepo?: string } = {}): void => {
    if (state.phase !== 'loaded') return;
    const active = document.activeElement;
    deliveryInvokerRef.current = active instanceof HTMLElement ? active : null;
    deliveryDialogKeyRef.current += 1;
    setDeliveryDialog({
      verb,
      context: featureCommandContextOf(serverKey, state.snapshot),
      effect:
        options.retryRepo === undefined
          ? (deliveryVerbs?.find((model) => model.verb === verb)?.effect ?? null)
          : null,
      ...(options.retryRepo === undefined ? {} : { retryRepo: options.retryRepo }),
      key: deliveryDialogKeyRef.current,
    });
  };

  // Resolves an owned error's reference through the owner-card registry: a
  // repository entry opens the publish modal first, since that is where its
  // card lives. Shared by the status chip, attention jumps, and the inline
  // banner's Open.
  const focusErrorOwner = (ref: ErrorReference): void => {
    // A repository's failure card lives on the delivery summary; elsewhere
    // the route opens a fresh review of exactly that repository.
    if (ref.scope === 'repository' && !showsAftercareRef.current && ref.repository !== undefined) {
      openDelivery('publish', { retryRepo: ref.repository });
      return;
    }
    focusErrorCardWhenRegistered(ref);
  };
  const openAttentionOwner =
    activeAttentionItem?.kind === 'error'
      ? () => focusErrorOwner(activeAttentionItem.ref)
      : undefined;

  // An attention jump carrying an error item id focuses its owner exactly
  // like the chip. Guarded by request id so one jump focuses once; the
  // registry retry keeps trying briefly while the cockpit loads.
  const handledErrorJumpRef = useRef<number | null>(null);
  useEffect(() => {
    if (attentionPreviewRequest === null || attentionPreviewRequest.attentionId === undefined) {
      return;
    }
    const item = attentionItems.find(
      (candidate): candidate is AttentionError =>
        candidate.kind === 'error' &&
        candidate.id === attentionPreviewRequest.attentionId &&
        attentionOwnerFeatureId(candidate) === featureId,
    );
    if (item === undefined) return;
    // Route only once the feature is read: whether the owner is the summary's
    // card or a one-repository review depends on where the feature rests.
    if (state.phase !== 'loaded') return;
    if (handledErrorJumpRef.current === attentionPreviewRequest.requestId) return;
    handledErrorJumpRef.current = attentionPreviewRequest.requestId;
    focusErrorOwner(item.ref);
  });

  const loadedSnapshot = 'snapshot' in state ? state.snapshot : null;
  const reviewWaiting = loadedSnapshot !== null && isPendingReviewStatus(loadedSnapshot.status);
  /**
   * After a recorded decision and its refresh, focus stays with this owner:
   * the next waiting request's heading if there is one (never an answer),
   * otherwise the outcome. A reader who has already moved on keeps their place.
   */
  const decisionOutcomeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (decisionOutcome === null || reviewWaiting) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      const root = cockpitRoot;
      const free =
        active === null ||
        active === document.body ||
        (root !== null && root.contains(active) && active.closest('.review-doc, .look') !== null);
      if (!free) return;
      const heading = root?.querySelector<HTMLElement>('.request-sequence__heading') ?? null;
      (heading ?? decisionOutcomeRef.current)?.focus({ preventScroll: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [cockpitRoot, decisionOutcome, reviewWaiting]);
  // A new checkpoint makes the last outcome moot.
  useEffect(() => {
    if (reviewWaiting) setDecisionOutcome((outcome) => (outcome === null ? outcome : null));
  }, [reviewWaiting]);

  if (state.phase === 'loading') {
    return (
      <section className="cockpit" aria-label={`Feature ${titleHint}`}>
        {loadingSummary?.id === featureId && !isArchiveRunSelected(selectedRunNumber ?? null) ? (
          <div className="cockpit__status-row">
            <FeatureIdentityLine identity={featureIdentity(loadingSummary)} />
            <p className="cockpit__phase-status">
              <code data-status={loadingSummary.status}>
                {displayStatusLabel(loadingSummary.status)}
              </code>
            </p>
          </div>
        ) : null}
        <p role="status" aria-live="polite" className="cockpit__loading">
          Loading {titleHint} from the runtime…
        </p>
      </section>
    );
  }

  if (state.phase === 'missing') {
    return (
      <section className="cockpit" aria-label={`Feature ${titleHint}`}>
        {/* The server's own not_found canonical, not a hand-rolled message:
         * the card carries the catalog text and the tab's way out. */}
        <ErrorSurface
          error={state.error}
          variant="compact"
          localAction={{ label: 'Close tab', onAction: onClose }}
        />
      </section>
    );
  }

  if (state.phase === 'error') {
    return (
      <section className="cockpit" aria-label={`Feature ${titleHint}`}>
        <ErrorSurface
          error={state.error}
          variant="compact"
          localAction={retryLoadAction(() => refreshFeature())}
        />
      </section>
    );
  }

  const { snapshot } = state;
  const branch = featureBranch(snapshot);
  const ready = isReadyToStart(snapshot);
  const setupAction = actionById(snapshot, 'setup');
  const startAction = actionById(snapshot, 'start');
  const stopAction = actionById(snapshot, 'pause-stop');
  const resumeAction = actionById(snapshot, 'resume');
  const retryAction = actionById(snapshot, 'retry');
  // While a usage-limit auto-resume is pending, pause-stop cancels it; the
  // countdown card owns that control instead of the header Stop button.
  const autoResumePending = snapshot.autoResume !== undefined;
  const restartAction = actionById(snapshot, 'restart');
  const rewindAction = actionById(snapshot, 'rewind');
  const deleteAction = actionById(snapshot, 'delete');
  const rebaseAction = actionById(snapshot, 'rebase');
  const refactorAction = actionById(snapshot, 'refactor');
  const reviewFeedbackAction = actionById(snapshot, 'review-feedback');
  const hasPendingReview = isPendingReviewStatus(snapshot.status);
  const isArchiveMode = isArchiveRunSelected(selectedRunNumber);

  // The rail's hold looks at every open item this feature owns (including a
  // refactor pass's routed items), not the review-filtered list the question
  // surfaces use — a paused *NeedsReview checkpoint still needs its review
  // item's `waitingSince` for the Paused Nm duration.
  const railOpenAttentionItems = attentionItems.filter(
    (item) => attentionOwnerFeatureId(item) === featureId,
  );
  const railHold = classifyHold(snapshot.status, railOpenAttentionItems);
  const railSegmentsList = railSegments(snapshot, railHold);
  const railTrioEntries = railTrio({
    totalSeconds: runMetrics?.totalSeconds,
    totalUsd: runMetrics?.totalUsd,
    contextPercentage: runMetrics?.contextPercentage,
    hold: railHold,
  });

  const openStopDialog = () => {
    setActionError(null);
    setSheetContext(commandContext);
    setStopDialog(true);
  };

  /**
   * A Stop or Restart sheet finished: say what is now true and refresh the
   * owner. Focus returns to Stop when it still exists (the sheet's own
   * restoration covers the rest).
   */
  const settleOperationSheet = (message: string) => {
    setStopDialog(false);
    setRestartDialog(false);
    setAnnouncement(message);
    void refreshFeature({ silent: true });
  };

  const openPassSheet = (kind: 'stop' | 'restart') => {
    const child = refactorPass.child;
    if (child === null || refactorPass.busy) return;
    setActionError(null);
    setPassSheet({ kind, child, context: featureCommandContextOf(serverKey, child) });
  };
  const passSheetProps =
    passSheet === null
      ? null
      : {
          serverKey,
          snapshot: passSheet.child,
          openedContext: passSheet.context,
          onDismiss: () => setPassSheet(null),
          onSettled: (outcome: { message: string }) => {
            setPassSheet(null);
            setAnnouncement(outcome.message);
            refactorPass.reload();
          },
          onRefresh: () => refactorPass.reload(),
        };

  const operationSheets = (
    <>
      {passSheetProps !== null && passSheet?.kind === 'stop' ? (
        <StopSheet {...passSheetProps} />
      ) : null}
      {passSheetProps !== null && passSheet?.kind === 'restart' ? (
        <RestartSheet {...passSheetProps} />
      ) : null}
      {stopDialog && sheetContext !== null ? (
        <StopSheet
          serverKey={serverKey}
          snapshot={snapshot}
          openedContext={sheetContext}
          onDismiss={closeStopDialog}
          onSettled={(outcome) => settleOperationSheet(outcome.message)}
          onRefresh={() => void refreshFeature({ silent: true })}
        />
      ) : null}
      {restartDialog && sheetContext !== null ? (
        <RestartSheet
          serverKey={serverKey}
          snapshot={snapshot}
          openedContext={sheetContext}
          onDismiss={() => setRestartDialog(false)}
          onSettled={(outcome) => settleOperationSheet(outcome.message)}
          onRefresh={() => void refreshFeature({ silent: true })}
        />
      ) : null}
    </>
  );

  // While this window is still sending the change, its own check is not an
  // unknown outcome yet: the sheet or journey that holds the admission owns it.
  const operationCheckNotice =
    pendingCheck === undefined || operationInFlight ? null : (
      <OperationCheckNotice
        key={pendingCheck.id}
        check={pendingCheck}
        onResolved={(outcome) => {
          setAnnouncement(outcome.message);
          void refreshFeature({ silent: true });
        }}
        {...defined('extraAction', operationCheckExtra)}
        onOpenCandidate={(candidateId) => {
          // Inspection only: the candidate is shown, never started or resent.
          if (activePassId === candidateId) showPassOwner('pass');
          void refreshFeature({ silent: true });
        }}
        {...(pendingCheck.effect === 'publish' && publishLocked
          ? { guidance: PUBLISH_LOCKED_REASON }
          : {})}
      />
    );

  const submitAttention = async (
    item: AttentionItem,
    action: Parameters<typeof runAttentionSubmit>[1],
    options?: Parameters<typeof runAttentionSubmit>[3],
  ) => {
    if (attentionBusy !== null) return;
    setAttentionBusy(item.id);
    requestSequence.beginAnswer(item);
    try {
      const { notice, latest } = await runAttentionSubmit(
        attentionOccurrenceKey(item),
        action,
        async () => {
          const latest = await refreshAttention();
          await refreshFeature({ silent: true });
          return latest;
        },
        options,
      );
      setAnnouncement(notice);
      requestSequence.afterAnswer(item, latest);
    } catch (error) {
      setAnnouncement(attentionErrorMessage(error));
    } finally {
      setAttentionBusy(null);
    }
  };

  const submitQuestionAnswers = () => {
    if (questionsAttention === undefined) return;
    void submitAttention(questionsAttention, () =>
      window.agentico.answerQuestions(questionAnswersRequest(questionsAttention, attentionDrafts)),
    );
  };

  // The stage carries at most one surface at a time. The segmented control is
  // fixed — all four segments always render for a run-facing view — but only
  // one surface can actually exist at a time, so unavailable segments render
  // disabled rather than being hidden or reordered. An attention preview
  // always forces the live surface.
  const documentAvailable = hasPendingReview && !isArchiveMode;
  const liveAvailable = showsRun(snapshot) && !isArchiveMode;
  const filesAvailable = liveAvailable;
  const sealedReason = 'A sealed run is read-only. Return to current to open live work.';
  const stageSurfaces: StageTab[] = [
    {
      id: 'live',
      label: 'Live',
      available: liveAvailable,
      reason: isArchiveMode ? sealedReason : 'Live opens once the run starts.',
    },
    {
      id: 'changes',
      label: 'Changes',
      // A read-only snapshot during the run; delivery's comparison afterwards.
      available: (completionEnabled || liveAvailable) && !isArchiveMode,
      reason: isArchiveMode ? sealedReason : 'Changes open once the run starts.',
    },
    {
      id: 'document',
      label: snapshot.status === LOOK_NEEDS_REVIEW_STATUS ? PICK_A_LOOK : 'Review doc',
      available: documentAvailable,
      reason: isArchiveMode ? sealedReason : 'No review is waiting for you.',
    },
    {
      id: 'files',
      label: 'Files',
      available: filesAvailable,
      reason: isArchiveMode ? sealedReason : 'Files open once the run starts.',
    },
  ];
  const surfacePanel = (id: StageSurfaceId) => ({
    role: 'tabpanel' as const,
    id: stageTabIds(stageIdPrefix, id).panel,
    'aria-labelledby': stageTabIds(stageIdPrefix, id).tab,
  });
  const availableSurfaceIds = stageSurfaces
    .filter((surface) => surface.available)
    .map((surface) => surface.id);
  // An error jump lands on its card in place; only an answerable request
  // takes over the Live preview.
  const errorJump =
    attentionPreviewRequest?.attentionKind === 'error' ||
    (attentionPreviewRequest?.attentionKind === undefined && routedErrorItem !== undefined);
  // A jump opens Live once; a deliberate tab choice afterwards wins.
  const forcedLive =
    attentionPreviewRequest?.attentionId !== undefined &&
    attentionPreviewRequest.requestId !== releasedJumpId &&
    !errorJump &&
    liveAvailable;
  const resolvedSurface: 'live' | 'changes' | 'document' | 'files' | null = forcedLive
    ? 'live'
    : ready
      ? null
      : availableSurfaceIds.includes(activeSurface)
        ? activeSurface
        : (availableSurfaceIds[0] ?? null);
  changesOriginRef.current = {
    runNumber: snapshot.activeRun,
    available: availableSurfaceIds.includes('changes') && !ready,
  };

  // One home for the switcher's wiring: the persistent stage bar and the
  // aftercare bar mount the same popup. Aftercare only renders outside archive
  // mode, so the shared archive state is correct at both sites.
  const ownerLabel = snapshot.name !== '' ? snapshot.name : (titleHint ?? 'This feature');
  const runSwitcher =
    onSelectRun === undefined ? null : (
      <RunSwitcher
        owner={{
          featureId,
          label: ownerLabel,
          currentRunNumber: snapshot.activeRun,
          ...(snapshot.currentPhase !== '' ? { currentPhase: snapshot.currentPhase } : {}),
          ...(snapshot.currentIteration !== undefined
            ? { currentIteration: snapshot.currentIteration }
            : {}),
        }}
        {...(snapshot.parentId !== undefined && onSelectOwnerRun !== undefined
          ? {
              parent: {
                featureId: snapshot.parentId,
                label: featureLabelOf?.(snapshot.parentId) ?? 'Parent feature',
                currentRunNumber: 0,
              },
            }
          : {})}
        selection={{ featureId, runNumber: isArchiveMode ? selectedRunNumber! : null }}
        onSelect={(choice) => {
          if (choice.featureId === featureId) onSelectRun(choice.runNumber);
          else onSelectOwnerRun?.(choice.featureId, choice.runNumber);
        }}
        onChooseCurrentAgain={() => {
          // On the delivery summary, Current opens the completed run's record;
          // ordinary first entry still lands on the summary.
          if (showsAftercareRef.current) setRunRecordOpen(true);
        }}
      />
    );
  const showsLiveExpand = !isArchiveMode && resolvedSurface === 'live';

  // The stage bar row is persistent across live and sealed runs: the popup
  // is the sole run switcher, so it (and the segmented control, disabled
  // while a sealed run is shown) renders above whichever surface — live or
  // archive — is currently below it.
  const stageBarRow =
    !ready || isArchiveMode ? (
      <div className="cockpit__stage-bar">
        <StageTabs
          tabs={stageSurfaces}
          selected={resolvedSurface}
          idPrefix={stageIdPrefix}
          onSelect={(id) => {
            setActiveSurface(id);
            // A deliberate tab choice replaces the reading context the
            // request shortcut pointed back to.
            setReviewDetour(null);
            setChangesDetour(null);
            setDecisionOutcome(null);
            if (id === 'live') setLiveRoute(false);
            if (attentionPreviewRequest !== null)
              setReleasedJumpId(attentionPreviewRequest.requestId);
          }}
          decoration={(id) =>
            id === 'live' && resolvedSurface !== 'live' && stopAction !== undefined ? (
              <span className="cockpit__segment-dot" aria-label="Live activity in progress" />
            ) : null
          }
        />
        {runSwitcher !== null || showsLiveExpand ? (
          <div className="cockpit__stage-bar-trailing">
            {runSwitcher}
            {showsLiveExpand ? (
              <>
                <div className="cockpit__stage-bar-controls" ref={setLiveControlsHost} />
                <div className="cockpit__stage-bar-expand" ref={setLiveExpandHost} />
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    ) : null;

  // Every disabled verb shows its first reason — the same one the palette,
  // the Feature menu and the canonical card give.
  const reasonsOf = (action: ReturnType<typeof actionById>): string[] => {
    const first = action?.disabledReasons[0];
    return first === undefined ? [] : [displayFeatureMessage(disabledReasonCopy(first))];
  };
  /** "Feedback for this file" from either Changes presentation. */
  const feedbackForFile = (from: 'tab' | 'dialog') =>
    reviewFeedbackAction === undefined
      ? undefined
      : {
          available: reviewFeedbackAction.enabled,
          ...defined(
            'reason',
            reviewFeedbackAction.enabled
              ? undefined
              : (reasonsOf(reviewFeedbackAction)[0] ??
                  'Review feedback isn’t available right now.'),
          ),
          onOpen: (target: { repo: string; path: string; oldPath?: string }) => {
            // Feedback replaces the comparison: never two active dialogs.
            setFeedbackOrigin({ from, target });
            if (from === 'dialog') setChangesOpen(false);
            setLauncherModal('review-feedback');
          },
        };
  /** Local Back from feedback: the originating comparison, else the feature. */
  const leaveFeedback = () => {
    const origin = feedbackOriginRef.current;
    setLauncherModal(null);
    setFeedbackOrigin(null);
    if (origin?.from === 'dialog') setChangesOpen(true);
    else if (origin?.from === 'tab') setActiveSurface('changes');
  };
  const commandView = (id: FeatureCommandId): FeatureCommandView | undefined =>
    commandViews?.find((view) => view.id === id);
  const restartLabel = commandView('feature.restart')?.label ?? 'Restart';
  const retryLabel = commandView('feature.retry')?.label ?? 'Retry';
  const commandHeld = commandGate !== undefined && commandGate !== 'sealed';
  const heldReason = commandHeld ? commandView('feature.start')?.reason : undefined;

  // The durable failure surface resolves the error's referenced action
  // against the feature's action catalog: the card's own primary button and
  // its disabled-reason text come from the server's enabled state.
  const resolveFailureAction = (actionId: string): ErrorSurfaceAction | undefined => {
    const label =
      actionId === 'setup' ? 'Retry setup' : actionId === 'retry' ? retryLabel : restartLabel;
    const action = catalogErrorAction(snapshot, actionId, label);
    // A budget extension states its actual increase beside the error.
    const detail =
      restartExtendsIterationBudget && (actionId === 'retry' || actionId === 'restart')
        ? commandView(actionId === 'retry' ? 'feature.retry' : 'feature.restart')?.detail
        : undefined;
    return action === undefined || detail === undefined || !action.enabled
      ? action
      : { ...action, detail };
  };

  const handleFailureAction = (actionId: string): void => {
    if (actionId === 'setup') {
      retrySetup();
      return;
    }
    if (actionId === 'restart') {
      restart();
      return;
    }
    if (actionId === 'retry') {
      retry();
    }
  };

  // A setup failure has one owner: the failing setup task. When the run's
  // thin failure record names a setup task that carries its own canonical
  // error, the card renders the task's object captioned with the task label;
  // every other terminal failure renders the run failure as before.
  const owningSetupTask = (() => {
    const key = snapshot.failure?.context?.setup_task?.key;
    if (key === undefined) return undefined;
    return snapshot.setup?.tasks.find((task) => task.key === key && task.error !== undefined);
  })();
  const durableError = owningSetupTask?.error ?? snapshot.failure;
  const durableErrorCaption = owningSetupTask !== undefined ? owningSetupTask.label : undefined;
  const primaryActions: CockpitPrimaryAction[] = [];
  if (setupAction?.enabled === true) {
    primaryActions.push({
      key: 'setup',
      label: snapshot.setup?.status === 'failed' ? 'Retry setup' : 'Run setup',
      busyLabel: 'Dispatching',
      variant: 'setup',
      onClick: retrySetup,
      busy,
      disabled: busy || commandHeld,
    });
  }
  if (startAction?.enabled === true) {
    primaryActions.push({
      key: 'start',
      label: 'Start',
      busyLabel: 'Starting',
      variant: 'primary',
      onClick: start,
      busy,
      disabled: busy || commandHeld,
    });
  }
  if (stopAction?.enabled === true && !autoResumePending) {
    primaryActions.push({
      key: 'stop',
      label: 'Stop',
      variant: 'stop',
      onClick: () => void openStopDialog(),
      disabled: busy || commandHeld,
      buttonRef: stopButtonRef,
    });
  }
  if (resumeAction?.enabled === true) {
    primaryActions.push({
      key: 'resume',
      label: 'Resume',
      busyLabel: 'Resuming',
      variant: 'resume',
      onClick: resume,
      busy,
      disabled: busy || commandHeld,
    });
  }
  // While an auto-resume is scheduled, a manual Retry is the secondary
  // choice: it lives in Actions and says it replaces the schedule.
  if (retryAction?.enabled === true && !autoResumePending) {
    primaryActions.push({
      key: 'retry',
      label: retryLabel,
      busyLabel: 'Retrying',
      variant: 'resume',
      onClick: retry,
      busy,
      disabled: busy || commandHeld,
    });
  }
  const menuActions: CockpitMenuAction[] = [];
  if (retryAction?.enabled === true && autoResumePending) {
    menuActions.push({
      key: 'retry',
      label: retryLabel,
      enabled: !busy && !commandHeld,
      ...defined('detail', commandView('feature.retry')?.detail),
      onClick: retry,
    });
  }
  if (startAction !== undefined && !startAction.enabled) {
    menuActions.push({
      key: 'start',
      label: 'Start',
      enabled: false,
      reasons: reasonsOf(startAction),
      onClick: () => {},
    });
  }
  if (stopAction !== undefined && !stopAction.enabled && !autoResumePending) {
    menuActions.push({
      key: 'stop',
      label: 'Stop',
      enabled: false,
      reasons: reasonsOf(stopAction),
      onClick: () => {},
    });
  }
  if (setupAction !== undefined && !setupAction.enabled) {
    menuActions.push({
      key: 'setup',
      label: snapshot.setup?.status === 'failed' ? 'Retry setup' : 'Run setup',
      enabled: false,
      reasons: reasonsOf(setupAction),
      onClick: () => {},
    });
  }
  menuActions.push({
    key: 'edit-config',
    label: 'Edit configuration…',
    enabled: true,
    onClick: () => setConfigOpen(true),
  });
  if (rebaseAction?.enabled === true) {
    menuActions.push({
      key: 'rebase',
      label: rebaseLaunchBusy ? 'Rebasing…' : 'Rebase',
      enabled: !rebaseLaunchBusy,
      onClick: () => launchRebase(),
    });
  }
  if (refactorAction?.enabled === true) {
    menuActions.push({
      key: 'refactor',
      label: 'Refactor',
      enabled: true,
      onClick: () => setLauncherModal('refactor'),
    });
  }
  if (reviewFeedbackAction?.enabled === true) {
    menuActions.push({
      key: 'review-feedback',
      label: 'Address review feedback',
      enabled: true,
      onClick: () => {
        setFeedbackOrigin(null);
        setLauncherModal('review-feedback');
      },
    });
  } else if (reviewFeedbackAction !== undefined) {
    menuActions.push({
      key: 'review-feedback',
      label: 'Address review feedback',
      enabled: false,
      reasons: reasonsOf(reviewFeedbackAction),
      onClick: () => {},
    });
  }
  // The consequential group closes the menu: Restart, Rewind, Delete.
  if (restartAction?.enabled === true) {
    menuActions.push({
      key: 'restart',
      label: restartLabel,
      enabled: !busy && !commandHeld,
      ...defined('reasons', commandHeld && heldReason !== undefined ? [heldReason] : undefined),
      onClick: restart,
    });
  }
  // Every entry point opens the same journey on the run shown now; an
  // unresolved check or an admitted operation holds it like the others.
  const openRewind = (): void => {
    if (commandHeld) return;
    setRewindSourceRunNumber(snapshot.activeRun);
    setRewindDialog(true);
  };
  if (rewindAction?.enabled === true) {
    menuActions.push({
      key: 'rewind',
      label: 'Rewind',
      ariaLabel: 'Rewind feature',
      enabled: !commandHeld,
      ...defined('reasons', commandHeld && heldReason !== undefined ? [heldReason] : undefined),
      onClick: openRewind,
    });
  }
  if (deleteAction !== undefined) {
    menuActions.push({
      key: 'delete',
      label: 'Delete',
      ariaLabel: 'Delete feature',
      enabled: deleteAction.enabled && !busy,
      reasons: reasonsOf(deleteAction),
      variant: 'danger',
      onClick: () => setDeleteDialog({}),
    });
  }

  // The single error chip: derived from the snapshot's highest-severity
  // owned error, present exactly when one exists. Clicking focuses the
  // entry's owning card.
  const chip = errorStatusChip(snapshot);
  const chipOverride =
    chip === undefined ? undefined : { label: chip.label, tone: chip.tone, title: chip.title };
  const focusChipTarget = (): void => {
    if (chip !== undefined) focusErrorOwner(chip.entry.ref);
  };

  /**
   * The funnel's dispatch table: every entry is the *same* callback the
   * cockpit's own control for that verb uses, so a palette or Feature-menu
   * invocation lands on the identical flow — immediate dispatch for the three
   * lifecycle verbs, confirmation dialogs for Stop/Restart/Delete, the
   * completion preflight modals for the four wrap-up verbs, and the existing
   * launchers and editors for the rest.
   */
  const featureCommandFlows: Record<FeatureCommandId, () => void> = {
    'feature.start': start,
    'feature.pause-stop': () =>
      autoResumePending ? void cancelAutoResume() : void openStopDialog(),
    'feature.resume': resume,
    'feature.retry': retry,
    'feature.setup': retrySetup,
    'feature.restart': restart,
    'feature.rewind': openRewind,
    'feature.publish': () => openDelivery('publish'),
    'feature.merge': () => openDelivery('merge'),
    'feature.mark-done': () => openDelivery('mark-done'),
    'feature.cleanup': () => openDelivery('cleanup'),
    'feature.rebase': () => launchRebase(),
    'feature.refactor': () => setLauncherModal('refactor'),
    'feature.review-feedback': () => setLauncherModal('review-feedback'),
    'feature.configuration': () => setConfigOpen(true),
    'feature.delete': () => setDeleteDialog({}),
  };
  commandTargetRef.current = {
    commands: commandViews,
    modalOpen:
      stopDialog ||
      restartDialog ||
      deleteDialog !== null ||
      rewindDialog ||
      configOpen ||
      deliveryDialog !== null ||
      launcherModal !== null,
    run: (id) => featureCommandFlows[id](),
  };

  // --- Rewind: the journey and the landing on the verified new run ----------
  const landRewind = (outcome: RewindOutcome, focus: boolean): void => {
    setRewindDialog(false);
    setRewindSourceRunNumber(undefined);
    // Back to the current run through the switcher's own selection: no
    // destination history step, each run keeps its place.
    onSelectRun?.(null);
    setRewindLanding({ outcome, focus });
    setAnnouncement(
      `Rewind complete. Run ${outcome.sourceRunNumber} is sealed; Run ${outcome.newRunNumber} was created.`,
    );
    void refreshFeature({ silent: true });
  };
  const rewindJourney = rewindDialog ? (
    <RewindJourney
      serverKey={serverKey}
      featureId={featureId}
      featureName={snapshot.name}
      validPhaseOptions={
        rewindAction?.inputs?.find((input) => input.name === 'target_phase')?.options ?? []
      }
      {...defined('currentRoadmapPhase', snapshot.currentRoadmapPhase)}
      {...defined('totalRoadmapPhases', snapshot.totalRoadmapPhases)}
      {...defined('currentPipeline', snapshot.pipeline)}
      {...defined('reconcileSourceRunNumber', rewindSourceRunNumber)}
      onClose={() => {
        setRewindDialog(false);
        setRewindSourceRunNumber(undefined);
        void refreshFeature({ silent: true });
      }}
      onRewindComplete={(outcome, { focus }) => landRewind(outcome, focus)}
    />
  ) : null;
  const rewindLandingNode =
    rewindLanding !== null && rewindLanding.outcome.featureId === featureId ? (
      <RewindLanding
        outcome={rewindLanding.outcome}
        activeRun={snapshot.activeRun}
        focusOnMount={rewindLanding.focus}
        onFocused={() =>
          setRewindLanding((current) => (current === null ? null : { ...current, focus: false }))
        }
        onOpenSource={(runNumber) => onSelectRun?.(runNumber)}
        onRetryDetail={async () => {
          try {
            const outcome = await readRewindDetail(rewindLanding.outcome);
            setRewindLanding((current) => (current === null ? null : { ...current, outcome }));
            return true;
          } catch {
            return false;
          }
        }}
        onDismiss={() => setRewindLanding(null)}
      />
    ) : null;
  // Delivery verbs: on a narrow window one compact keyboard menu; on a wide
  // one the summary carries them in aftercare, and the action bar elsewhere.
  const deliveryShown = (deliveryVerbs ?? []).filter((v) => v.enabled || v.pendingWork);
  const deliveryMenu =
    deliveryVerbs === null ? null : (
      <DeliveryMenu
        verbs={deliveryVerbs}
        attentionRepo={attentionRepoOf(completion.preflight)}
        onSelect={openDelivery}
      />
    );
  const completionControls =
    deliveryVerbs === null || deliveryShown.length === 0
      ? null
      : isNarrow
        ? deliveryMenu
        : (() => {
            // The first unavailable verb says why beside itself; the rest keep
            // their reason on the control, which stays focusable and inert.
            const explained = deliveryShown.find((v) => !v.enabled && v.reason !== undefined);
            return (
              <>
                {deliveryShown.map((v) => (
                  <button
                    key={v.verb}
                    type="button"
                    className={
                      v.primary ? 'delivery-control delivery-control--primary' : 'delivery-control'
                    }
                    aria-disabled={v.enabled ? undefined : true}
                    aria-describedby={v === explained ? 'delivery-control-reason' : undefined}
                    title={v.reason}
                    onClick={() => {
                      if (v.enabled) openDelivery(v.verb);
                    }}
                  >
                    {v.label}
                  </button>
                ))}
                {explained !== undefined ? (
                  <span id="delivery-control-reason" className="delivery-control__reason">
                    {explained.reason}
                  </span>
                ) : null}
              </>
            );
          })();
  const aftercareCompletionControls = isNarrow ? deliveryMenu : null;
  /** Cancel or Close: focus returns to the control that opened it, or the summary. */
  const closeDeliveryDialog = (): void => {
    setDeliveryDialog(null);
    const invoker = deliveryInvokerRef.current;
    deliveryInvokerRef.current = null;
    requestAnimationFrame(() => {
      if (invoker !== null && invoker.isConnected && !invoker.hasAttribute('disabled')) {
        invoker.focus();
        return;
      }
      cockpitRoot?.querySelector<HTMLElement>('.aftercare-workspace__headline')?.focus();
    });
  };
  /**
   * A confirmed delivery: close, announce once, read fresh evidence and focus
   * the step's record on the summary. A reader who stayed on a finished run's
   * Live or Files keeps that view; the result waits beside it.
   */
  const deliveryConfirmed = (outcome: DeliveredOutcome): void => {
    setDeliveryDialog(null);
    const invoker = deliveryInvokerRef.current;
    deliveryInvokerRef.current = null;
    setAnnouncement(outcome.message);
    setEvidenceGeneration((generation) => generation + 1);
    const steps = confirmedSteps(serverKey, featureId, snapshot.activeRun);
    const stepIndex = Math.max(0, steps.lastIndexOf(outcome.step));
    setDeliveryOutcome({ run: snapshot.activeRun, message: outcome.message, stepIndex });
    void refreshDelivery();
    requestAnimationFrame(() => {
      const record =
        cockpitRoot?.querySelector<HTMLElement>(`#delivery-step-${stepIndex}`) ??
        cockpitRoot?.querySelector<HTMLElement>('.aftercare-workspace__headline');
      if (record !== null && record !== undefined) {
        record.focus();
        return;
      }
      // A held reading view keeps the reader where they were; the result
      // waits beside it with the route to the summary.
      if (invoker !== null && invoker.isConnected) invoker.focus();
    });
  };
  const deliveryDialogs = (
    <DeliveryDialogs
      dialog={deliveryDialog}
      serverKey={serverKey}
      snapshot={snapshot}
      rebaseAvailable={actionById(snapshot, 'rebase')?.enabled === true}
      onStartRebase={() => {
        setDeliveryDialog(null);
        launchRebase();
      }}
      onDismiss={closeDeliveryDialog}
      onDelivered={deliveryConfirmed}
      onRefresh={refreshDelivery}
    />
  );

  const postImplementationMode = resolvePostImplementationMode(snapshot);
  // The same run finishing under the reader keeps its final passage readable
  // with a route to delivery instead of swapping the view out from under them.
  const shownPassage = shownPassageRef.current;
  const holdingPassage =
    !isArchiveMode &&
    postImplementationMode.kind === 'aftercare' &&
    snapshot.activeChild === undefined &&
    (passageHold?.run === snapshot.activeRun
      ? passageHold.open
      : shownPassage?.passage === true && shownPassage.run === snapshot.activeRun);
  if (holdingPassage && passageHold?.run !== snapshot.activeRun) {
    setPassageHold({ run: snapshot.activeRun, open: true });
  }
  const showsAftercare =
    !isArchiveMode && postImplementationMode.kind !== 'regular' && !holdingPassage;
  showsAftercareRef.current = showsAftercare;
  const showsPassage =
    !showsAftercare &&
    !isArchiveMode &&
    (resolvedSurface === 'live' || resolvedSurface === 'files');
  nextShownPassageRef.current = { run: snapshot.activeRun, passage: showsPassage };
  shownSurfaceRef.current = showsAftercare || isArchiveMode ? null : resolvedSurface;

  const focusAfterLayout = (selector: string): void => {
    if (routeFocusRef.current !== null) cancelAnimationFrame(routeFocusRef.current);
    routeFocusRef.current = requestAnimationFrame(() => {
      routeFocusRef.current = null;
      cockpitRoot?.querySelector<HTMLElement>(selector)?.focus();
    });
  };
  const openDeliverySummary = (): void => {
    setPassageHold({ run: snapshot.activeRun, open: false });
    focusAfterLayout('.aftercare-workspace__headline');
  };
  const openLive = (): void => {
    setLiveRoute(false);
    setActiveSurface('live');
    focusAfterLayout('.cockpit__surface--live');
  };
  const routeNotices = (
    <>
      {holdingPassage ? (
        <div className="history-notice history-notice--route" role="status">
          <p className="history-notice__text">
            Run {snapshot.activeRun} finished. Its final activity stays here to read.
          </p>
          <button type="button" className="history-notice__route" onClick={openDeliverySummary}>
            Open delivery summary
          </button>
        </div>
      ) : null}
      {holdingPassage && deliveryOutcome !== null && deliveryOutcome.run === snapshot.activeRun ? (
        // Visible only: the cockpit's polite line already announced it once.
        <p className="history-notice__text history-notice__text--result">
          {deliveryOutcome.message}
        </p>
      ) : null}
      {liveRoute && stopAction !== undefined && liveAvailable && resolvedSurface !== 'live' ? (
        <div className="history-notice history-notice--route" role="status">
          <p className="history-notice__text">The run is working again.</p>
          <button type="button" className="history-notice__route" onClick={openLive}>
            Open Live
          </button>
          <button
            type="button"
            className="history-notice__dismiss"
            onClick={() => setLiveRoute(false)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {refusedCommand !== null ? (
        <div className="history-notice history-notice--route" role="status">
          <p className="history-notice__text">
            {refusedCommand.label} didn’t run. {refusedCommand.reason}
          </p>
          <button
            type="button"
            className="history-notice__dismiss"
            onClick={() => setRefusedCommand(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {requestCheckFailed ? (
        <div className="history-notice history-notice--route" role="status">
          <p className="history-notice__text">
            Couldn’t check whether this feature is waiting for you. Requests shown here may be out
            of date.
          </p>
          <button
            type="button"
            className="history-notice__dismiss"
            onClick={() => void refreshAttention()}
          >
            Retry
          </button>
        </div>
      ) : null}
    </>
  );
  const postMenuActions = menuActions.filter((action) => {
    // Passes live on the aftercare runway in both their enabled and blocked
    // forms; the overflow menu would only duplicate them.
    if (['start', 'stop', 'setup', 'rebase', 'refactor', 'review-feedback'].includes(action.key)) {
      return false;
    }
    return true;
  });
  const openAftercareAction = (action: AftercareAction): void => {
    if (action.id === 'publish' || action.id === 'publish-updates') {
      openDelivery('publish');
      return;
    }
    if (action.id === 'merge' || action.id === 'merge-updates') {
      openDelivery('merge');
      return;
    }
    if (action.id === 'rebase') {
      launchRebase();
      return;
    }
    setLauncherModal(action.id);
  };
  // One facts element for both aftercare inspector presentations: the trailing
  // pane when wide, the drawer when narrow.
  const aftercarePendingFact = pendingDeliveryFact(pendingDelivery);
  // The aftercare inspector keeps the repository instrument beside the
  // feature facts: a publish failure leaves the feature in aftercare, and the
  // instrument's indication is the cockpit's link into the publish modal.
  const aftercareFactsFor = (presentation: 'pane' | 'drawer') => (
    <>
      <AftercareFacts
        snapshot={snapshot}
        run={aftercareRun}
        {...(aftercarePendingFact === null ? {} : { pendingFact: aftercarePendingFact })}
        {...(presentation === 'pane' ? { title: 'Feature' } : {})}
        onOpenPullRequest={(url) => {
          void window.agentico.openExternal({ url });
        }}
      />
      {snapshot.repoStatus !== undefined && snapshot.repoStatus.length > 0 ? (
        <RepositoryInstrument
          repos={snapshot.repoStatus}
          onOpenPullRequest={(url) => {
            void window.agentico.openExternal({ url });
          }}
          onOpenPublish={(repo) => openDelivery('publish', { retryRepo: repo })}
        />
      ) : null}
    </>
  );
  const standaloneAttention =
    activeAttentionItem === undefined ? (
      requestSequence.outcome === null ? null : (
        <section className="live-preview__attention" aria-label="Agent request">
          <RequestSequenceHeader
            state={requestSequence}
            outcomeAction={requestReturn}
            answeredAction={changesReturn}
          />
        </section>
      )
    ) : (
      <OwnerAwareAttention item={activeAttentionItem}>
        <section className="live-preview__attention" aria-label="Agent request">
          {activeAttentionItem.kind === 'error' ? null : (
            <RequestSequenceHeader
              state={requestSequence}
              outcomeAction={requestReturn}
              answeredAction={changesReturn}
            />
          )}
          <AttentionDetail
            key={`${activeAttentionItem.kind}:${activeAttentionItem.id}`}
            item={activeAttentionItem}
            busy={attentionBusy === activeAttentionItem.id}
            drafts={attentionDrafts}
            setDrafts={setAttentionDrafts}
            submit={(action, options) => void submitAttention(activeAttentionItem, action, options)}
            onJump={openAttentionOwner}
          />
        </section>
      </OwnerAwareAttention>
    );

  const missingRunNotice =
    restoreNotice?.kind === 'missing' ? (
      <div className="history-notice" role="status">
        <p className="history-notice__text">
          Run {restoreNotice.runNumber} is no longer available. Showing the current run.
        </p>
        <button
          type="button"
          className="history-notice__dismiss"
          onClick={() => setRestoreNotice(null)}
        >
          Dismiss
        </button>
      </div>
    ) : reviewJumpNotice !== null ? (
      <div className="history-notice" role="status">
        <p className="history-notice__text">{reviewJumpNotice}</p>
        <button
          type="button"
          className="history-notice__dismiss"
          onClick={() => setReviewJumpNotice(null)}
        >
          Dismiss
        </button>
      </div>
    ) : null;

  if (showsAftercare) {
    return (
      <section
        ref={setCockpitRoot}
        className="cockpit cockpit--post-implementation"
        aria-label={`Feature ${snapshot.name}`}
      >
        {rewindLandingNode}
        {missingRunNotice}
        {postImplementationMode.kind === 'aftercare' ? (
          snapshot.activeChild !== undefined && passOwner === 'pass' ? (
            <>
              <CockpitActionBar
                status={snapshot.status}
                statusOverride={chipOverride}
                onStatusClick={chip === undefined ? undefined : focusChipTarget}
                primaryActions={refactorPass.actions.map((action) => ({
                  key: `pass-${action.id}`,
                  label: action.label,
                  busyLabel: action.label,
                  variant:
                    action.id === 'pause-stop'
                      ? ('stop' as const)
                      : action.id === 'resume' || action.id === 'retry'
                        ? ('resume' as const)
                        : action.id === 'restart'
                          ? ('restart' as const)
                          : ('primary' as const),
                  onClick: () =>
                    action.id === 'pause-stop' || action.id === 'restart'
                      ? openPassSheet(action.id === 'restart' ? 'restart' : 'stop')
                      : void refactorPass.dispatch(action.id),
                  busy: refactorPass.busy,
                  disabled: refactorPass.busy,
                }))}
                menuActions={postMenuActions}
                extraControls={
                  refactorPass.discardAction === undefined ? null : (
                    <button
                      type="button"
                      className="cockpit__discard-pass"
                      disabled={!refactorPass.discardAction.enabled || refactorPass.busy}
                      title={
                        refactorPass.discardAction.enabled
                          ? undefined
                          : refactorPass.discardAction.disabledReasons
                              .map((reason) => reason.message)
                              .join(' ')
                      }
                      onClick={refactorPass.openDiscard}
                    >
                      Discard pass…
                    </button>
                  )
                }
                isNarrow={isNarrow}
                inspectorButtonRef={inspectorButtonRef}
                onOpenInspector={() => setInspectorOpen(true)}
                inspectorOpen={inspectorOpen}
                onToggleInspector={toggleInspector}
              />
              {standaloneAttention}
              <RefactorPassWorkspace
                parent={snapshot}
                pass={refactorPass}
                onRestart={() => openPassSheet('restart')}
                active={retainedEffectsActive}
                serverKey={serverKey}
                launchReceipt={passReceipt(serverKey, snapshot.activeChild.id)?.text ?? null}
                onOpenParentSummary={() => showPassOwner('parent')}
                onDiscardSettled={(outcome) => {
                  discardSettledRef.current = outcome.childId;
                  setAnnouncement(outcome.message);
                  void refreshFeature({ silent: true });
                }}
                attentionItems={attentionItems}
                attentionRequest={routedChildItem === undefined ? null : attentionPreviewRequest}
                refreshAttention={refreshAttention}
                attentionDrafts={attentionDrafts}
                setAttentionDrafts={setAttentionDrafts}
                isNarrow={isNarrow}
                inspectorOpen={inspectorOpen}
                onCloseInspector={closeInspector}
              />
            </>
          ) : (
            <>
              <CockpitActionBar
                status={snapshot.status}
                statusOverride={chipOverride}
                onStatusClick={chip === undefined ? undefined : focusChipTarget}
                primaryActions={[]}
                menuActions={postMenuActions}
                extraControls={aftercareCompletionControls}
                isNarrow={isNarrow}
                inspectorButtonRef={inspectorButtonRef}
                onOpenInspector={() => setInspectorOpen(true)}
                inspectorOpen={inspectorOpen}
                onToggleInspector={toggleInspector}
              />
              {runSwitcher === null ? null : (
                <div className="cockpit__stage-bar cockpit__stage-bar--aftercare">
                  <div className="cockpit__stage-bar-trailing">{runSwitcher}</div>
                </div>
              )}
              {standaloneAttention}
              {isNarrow && inspectorOpen ? (
                <InspectorDrawer onClose={closeInspector}>
                  {aftercareFactsFor('drawer')}
                </InspectorDrawer>
              ) : null}
              <div
                className={
                  !isNarrow && inspectorOpen
                    ? 'cockpit__content cockpit__content--inspector-open'
                    : 'cockpit__content'
                }
              >
                <DeliverySummary
                  snapshot={snapshot}
                  run={aftercareRun}
                  actionError={actionError}
                  preflight={completion.preflight}
                  preflightState={
                    completion.error !== null
                      ? 'failed'
                      : completion.preflight === null
                        ? 'loading'
                        : 'ready'
                  }
                  preflightError={completion.error}
                  onRetryPreflight={() => void completion.refresh()}
                  verbs={deliveryVerbs ?? []}
                  {...defined('busyVerb', deliveryDialog?.verb)}
                  steps={deliverySteps}
                  evidence={aftercareEvidence}
                  outcome={
                    deliveryOutcome !== null && deliveryOutcome.run === snapshot.activeRun
                      ? { message: deliveryOutcome.message, stepIndex: deliveryOutcome.stepIndex }
                      : rebaseResult !== null
                        ? { message: rebaseResult }
                        : passReturnNotice !== null
                          ? { message: passReturnNotice }
                          : null
                  }
                  lock={
                    snapshot.activeChild === undefined
                      ? null
                      : {
                          passName: snapshot.activeChild.name,
                          passKind: passKindLabel(snapshot.activeChild.kind),
                          passStatus: snapshot.activeChild.displayState,
                          onReturnToPass: returnToPass,
                        }
                  }
                  passResult={
                    snapshot.activeChild !== undefined || passResult === null
                      ? null
                      : {
                          ...passResult,
                          onOpenHistory: () => setPassHistoryFocus(passResult.childId),
                          onDismiss: () => {
                            forgetPassClosure(serverKey, featureId);
                            setPassResult(null);
                          },
                        }
                  }
                  passReceiptFor={(childId) => passReceipt(serverKey, childId)?.text}
                  focusPassHistoryId={passHistoryFocus}
                  busyAction={
                    rebaseLaunchBusy ? { id: 'rebase', label: 'Starting rebase pass' } : undefined
                  }
                  onLoadFullChildHistory={loadFullChildHistory}
                  onVerb={openDelivery}
                  onRetryRepo={(repo) => openDelivery('publish', { retryRepo: repo })}
                  onPassAction={openAftercareAction}
                  onOpenRunRecord={() => setRunRecordOpen(true)}
                  onOpenChanges={() => setChangesOpen(true)}
                  onOpenConfiguration={() => setConfigOpen(true)}
                  onOpenPullRequest={(url) => {
                    void window.agentico.openExternal({ url });
                  }}
                />
                {!isNarrow && inspectorOpen ? (
                  <aside className="cockpit__inspector" aria-label="Feature inspector">
                    {aftercareFactsFor('pane')}
                  </aside>
                ) : null}
              </div>
            </>
          )
        ) : null}

        {operationCheckNotice}
        {actionError === null || snapshot.activeChild === undefined ? null : (
          <ErrorSurface
            error={actionError.error}
            variant="compact"
            caption={`${actionError.action} was rejected`}
            explain={{ featureName: snapshot.name }}
          />
        )}
        <p className="cockpit__announcement" role="status" aria-live="polite">
          {announcement}
        </p>

        {!configOpen && !showingSealedRun ? (
          <ParkedConfigNotice
            serverKey={serverKey}
            featureId={featureId}
            activeRun={snapshot.activeRun}
            onResume={() => setConfigOpen(true)}
          />
        ) : null}
        {configOpen ? (
          <ConfigurationModal
            title={snapshot.activeChild !== undefined ? 'Paired configuration' : 'Configuration'}
            featureId={featureId}
            serverKey={serverKey}
            runNumber={snapshot.activeRun}
            onClose={() => setConfigOpen(false)}
          />
        ) : null}
        {runRecordOpen ? (
          <CockpitModal
            title={`Run ${snapshot.activeRun} record`}
            ariaLabel="Run record"
            onClose={() => setRunRecordOpen(false)}
            variant="workspace"
          >
            <CurrentRunInspection
              featureId={featureId}
              runNumber={snapshot.activeRun}
              active={retainedEffectsActive}
              currentPhase={snapshot.currentPhase}
              currentRoadmapPhase={snapshot.currentRoadmapPhase}
              currentIteration={snapshot.currentIteration}
              reviewGate={snapshot.reviewGate}
              shouldStream={false}
              presentation="record"
            />
          </CockpitModal>
        ) : null}

        {changesOpen ? (
          <CockpitModal
            title="Changes"
            ariaLabel="Feature changes"
            onClose={() => setChangesOpen(false)}
            variant="workspace"
          >
            <ChangesSurface
              featureId={featureId}
              preflight={completion.preflight}
              loading={completion.loading}
              error={completion.error}
              onRetry={() => void completion.refresh()}
              getRepositoryDiff={(id, repo, filePath) =>
                window.agentico.getRepositoryDiff({
                  featureId: id,
                  repo,
                  ...defined('filePath', filePath),
                })
              }
              openExternal={(url) => window.agentico.openExternal({ url })}
              revealPath={(id, repo) => window.agentico.revealPath({ featureId: id, repo })}
              copyText={(text) => window.agentico.writeClipboardText(text)}
              runNumber={snapshot.activeRun}
              {...defined('feedbackForFile', feedbackForFile('dialog'))}
              {...defined('initialView', changesMemory.recall())}
              onViewChange={changesMemory.remember}
            />
          </CockpitModal>
        ) : null}

        {operationSheets}

        {rewindJourney}

        {launcherModal === 'refactor' ? (
          <CockpitModal
            title="Start refactor"
            ariaLabel="Start refactor"
            onClose={() => setLauncherModal(null)}
          >
            <RefactorLauncher
              featureId={featureId}
              snapshot={snapshot}
              serverKey={serverKey}
              onOpenPass={() => {
                setLauncherModal(null);
                showPassOwner('pass');
              }}
              onDispatched={(launch) => {
                if (launch.autoStart) refactorPass.armAutoStart(launch.childId);
                void refreshFeature({ silent: true });
              }}
              onCancel={() => setLauncherModal(null)}
            />
          </CockpitModal>
        ) : null}

        {launcherModal === 'review-feedback' ? (
          <ReviewFeedbackWorkspace
            featureId={featureId}
            snapshot={snapshot}
            serverKey={serverKey}
            {...defined('fileScope', feedbackOrigin?.target)}
            {...(feedbackOrigin === null ? {} : { backLabel: 'Back to changes' })}
            onBack={leaveFeedback}
            onDispatched={(launch) => {
              // A launched pass never returns to an obsolete comparison.
              feedbackOriginRef.current = null;
              setFeedbackOrigin(null);
              refactorPass.armAutoStart(launch.childId);
              if (launch.receipt !== undefined) {
                rememberPassReceipt(serverKey, launch.childId, { text: launch.receipt });
              }
              void refreshFeature({ silent: true });
            }}
          />
        ) : null}

        {deliveryDialogs}

        {deleteDialog !== null ? (
          <DeleteSheet
            serverKey={serverKey}
            snapshot={snapshot}
            continuing={deleteDialog.continuing}
            onDismiss={() => setDeleteDialog(null)}
            onDeleted={handleDeleteConfirmed}
            onSettled={() => void refreshFeature({ silent: true })}
          />
        ) : null}
      </section>
    );
  }

  return (
    <section ref={setCockpitRoot} className="cockpit" aria-label={`Feature ${snapshot.name}`}>
      {isArchiveMode ? (
        <div className="cockpit__archive" data-scroll-region="archive">
          {stageBarRow}
          <ArchiveMode
            // Each run keeps its own place: remounting per run restores it fresh.
            key={selectedRunNumber!}
            featureId={featureId}
            ownerLabel={ownerLabel}
            serverKey={serverKey}
            selectedRunNumber={selectedRunNumber!}
            active={retainedEffectsActive}
            pipeline={snapshot.pipeline}
            currentRunBadges={currentRunBadges}
            onReturnToCurrent={() => {
              onSelectRun?.(null);
              setRestoreNotice(null);
              setCurrentRunBadges({ changed: false, attention: false });
            }}
            sealedWhileAway={
              restoreNotice?.kind === 'sealedWhileAway' &&
              restoreNotice.runNumber === selectedRunNumber
            }
            {...defined(
              'initialPlace',
              archivePlaceOf(runMemory.recallRunPlace(selectedRunNumber!)),
            )}
            onPlaceChange={(place) =>
              runMemory.rememberRunPlace({ run: selectedRunNumber!, ...place })
            }
            {...(passOrigin !== undefined && onReturnToPass !== undefined
              ? {
                  passOrigin: {
                    label: passOrigin.label,
                    open:
                      snapshot.activeChild?.id === passOrigin.featureId &&
                      snapshot.activeChild.closedAt === undefined,
                  },
                  onReturnToPass: () => onReturnToPass(passOrigin.featureId),
                }
              : {})}
            onMissing={handleArchiveMissing}
          />
        </div>
      ) : (
        <>
          <CockpitActionBar
            status={snapshot.status}
            statusOverride={chipOverride}
            onStatusClick={chip === undefined ? undefined : focusChipTarget}
            primaryActions={primaryActions}
            menuActions={menuActions}
            extraControls={completionControls}
            isNarrow={isNarrow}
            inspectorButtonRef={inspectorButtonRef}
            onOpenInspector={() => setInspectorOpen(true)}
            inspectorOpen={inspectorOpen}
            onToggleInspector={toggleInspector}
            {...defined('heldReason', heldReason)}
            identity={featureIdentity(snapshot)}
            {...((primaryActions.length === 0 && completionControls === null) || commandHeld
              ? { onExplainUnavailable: () => void openFeatureCommandReasons() }
              : {})}
          />

          <PhaseRail
            segments={railSegmentsList}
            trio={railTrioEntries}
            hold={railHold}
            tone={snapshot.status === 'Failed' ? 'error' : 'progress'}
          />

          {rewindLandingNode}

          {missingRunNotice}
          {routeNotices}

          {isNarrow && inspectorOpen ? (
            <InspectorDrawer onClose={closeInspector}>
              <InspectorContent
                snapshot={snapshot}
                branch={branch}
                stale={stale}
                runMetrics={runMetrics}
                onOpenPullRequest={(url) => {
                  void window.agentico.openExternal({ url });
                }}
                onOpenPublish={(repo) => openDelivery('publish', { retryRepo: repo })}
              />
            </InspectorDrawer>
          ) : null}

          <SourceDetailHost>
            <div
              className={
                !isNarrow && inspectorOpen
                  ? 'cockpit__content cockpit__content--inspector-open'
                  : 'cockpit__content'
              }
            >
              <main className="cockpit__stage" data-surface={resolvedSurface ?? undefined}>
                <>
                  {resolvedSurface !== 'live' ? standaloneAttention : null}

                  {stageBarRow}

                  {decisionOutcome !== null && !hasPendingReview ? (
                    <p
                      className="cockpit__decision-outcome"
                      role="status"
                      tabIndex={-1}
                      ref={decisionOutcomeRef}
                    >
                      {decisionOutcome}
                    </p>
                  ) : null}

                  {/* Unsaved text of a review that closed elsewhere stays readable. */}
                  {!hasPendingReview ? <ReviewClosedMarker featureId={featureId} /> : null}

                  {resolvedSurface === 'document' ? (
                    <div
                      className="cockpit__surface cockpit__surface--document"
                      {...surfacePanel('document')}
                    >
                      <ReviewSpaceClaim
                        visitKey={`review:${featureId}:${snapshot.activeRun}:${snapshot.status}:${snapshot.currentRoadmapPhase ?? ''}`}
                      />
                      {snapshot.status === LOOK_NEEDS_REVIEW_STATUS ? (
                        <LookSurface
                          key={`${serverKey}:${featureId}:${snapshot.activeRun}`}
                          serverKey={serverKey}
                          featureId={featureId}
                          workSeconds={snapshot.timing?.totalSeconds}
                          focusOnOpen={reviewFocusOnOpen}
                          onOpened={() => setReviewFocusOnOpen(false)}
                          onDecided={setDecisionOutcome}
                          onResolved={() => refreshFeature({ silent: true })}
                        />
                      ) : (
                        <ReviewSurface
                          featureId={featureId}
                          ownerLabel={ownerLabel}
                          focusOnOpen={reviewFocusOnOpen}
                          onOpened={() => setReviewFocusOnOpen(false)}
                          onDecided={setDecisionOutcome}
                          onResolved={() => refreshFeature({ silent: true })}
                        />
                      )}
                    </div>
                  ) : null}

                  {resolvedSurface === 'live' ? (
                    <div
                      className="cockpit__surface cockpit__surface--live"
                      data-scroll-region="surface"
                      {...surfacePanel('live')}
                    >
                      <CurrentRunInspection
                        featureId={featureId}
                        runNumber={snapshot.activeRun}
                        active={retainedEffectsActive}
                        {...defined('initialView', previewMemory)}
                        onViewChange={rememberPreview}
                        currentPhase={snapshot.currentPhase}
                        currentRoadmapPhase={snapshot.currentRoadmapPhase}
                        currentIteration={snapshot.currentIteration}
                        reviewGate={snapshot.reviewGate}
                        shouldStream={stopAction !== undefined}
                        expandHost={liveExpandHost}
                        controlsHost={liveControlsHost}
                        attentionRequestId={
                          attentionPreviewRequest?.attentionId === undefined || errorJump
                            ? undefined
                            : attentionPreviewRequest.requestId
                        }
                        onAttentionPreviewClose={onAttentionPreviewClose}
                        onRunMetrics={setRunMetrics}
                        onSessionSettled={scheduleCompletionSettle}
                        suppressQuestion={suppressQuestion}
                        attentionTurn={
                          questionsAttention === undefined ? undefined : (
                            <QuestionConversationTurn
                              key={`${questionsAttention.kind}:${questionsAttention.id}`}
                              item={questionsAttention}
                              busy={attentionBusy === questionsAttention.id}
                              drafts={attentionDrafts}
                              setDrafts={setAttentionDrafts}
                              onSubmit={submitQuestionAnswers}
                            />
                          )
                        }
                        attentionFooter={
                          activeAttentionItem === undefined ? (
                            requestSequence.outcome === null ? undefined : (
                              <RequestSequenceHeader
                                state={requestSequence}
                                outcomeAction={requestReturn}
                                answeredAction={changesReturn}
                              />
                            )
                          ) : activeAttentionOwnerIsVisible ? undefined : questionsAttention !==
                            undefined ? (
                            <RequestSequenceHeader
                              state={requestSequence}
                              outcomeAction={requestReturn}
                              answeredAction={changesReturn}
                            >
                              <QuestionComposer
                                item={questionsAttention}
                                busy={attentionBusy === questionsAttention.id}
                                drafts={attentionDrafts}
                                setDrafts={setAttentionDrafts}
                                onSubmit={submitQuestionAnswers}
                              />
                            </RequestSequenceHeader>
                          ) : (
                            <OwnerAwareAttention item={activeAttentionItem}>
                              {activeAttentionItem.kind === 'error' ? null : (
                                <RequestSequenceHeader
                                  state={requestSequence}
                                  outcomeAction={requestReturn}
                                  answeredAction={changesReturn}
                                />
                              )}
                              <AttentionDetail
                                key={`${activeAttentionItem.kind}:${activeAttentionItem.id}`}
                                item={activeAttentionItem}
                                busy={attentionBusy === activeAttentionItem.id}
                                drafts={attentionDrafts}
                                setDrafts={setAttentionDrafts}
                                submit={(action, options) =>
                                  void submitAttention(activeAttentionItem, action, options)
                                }
                                onJump={openAttentionOwner}
                              />
                            </OwnerAwareAttention>
                          )
                        }
                      />
                    </div>
                  ) : null}

                  {resolvedSurface === 'changes' ? (
                    <div
                      className="cockpit__surface cockpit__surface--live"
                      {...surfacePanel('changes')}
                    >
                      <ChangesSurface
                        featureId={featureId}
                        preflight={changesManifest.preflight}
                        loading={changesManifest.loading}
                        error={changesManifest.error}
                        onRetry={() => void changesManifest.refresh()}
                        runNumber={snapshot.activeRun}
                        workMarker={[
                          snapshot.status,
                          snapshot.currentPhase,
                          snapshot.currentRoadmapPhase ?? '',
                          snapshot.currentIteration ?? '',
                          snapshot.phaseStatus ?? '',
                        ].join('|')}
                        inRun={!completionEnabled}
                        {...defined('feedbackForFile', feedbackForFile('tab'))}
                        getRepositoryDiff={(id, repo, filePath) =>
                          window.agentico.getRepositoryDiff({
                            featureId: id,
                            repo,
                            ...defined('filePath', filePath),
                          })
                        }
                        openExternal={(url) => window.agentico.openExternal({ url })}
                        revealPath={(id, repo) =>
                          window.agentico.revealPath({ featureId: id, repo })
                        }
                        copyText={(text) => window.agentico.writeClipboardText(text)}
                        {...defined('initialView', changesMemory.recall())}
                        onViewChange={changesMemory.remember}
                      />
                    </div>
                  ) : null}

                  {resolvedSurface === 'files' ? (
                    <div
                      className="cockpit__surface cockpit__surface--live"
                      data-scroll-region="surface"
                      {...surfacePanel('files')}
                    >
                      <CurrentRunInspection
                        featureId={featureId}
                        runNumber={snapshot.activeRun}
                        active={retainedEffectsActive}
                        currentPhase={snapshot.currentPhase}
                        currentRoadmapPhase={snapshot.currentRoadmapPhase}
                        currentIteration={snapshot.currentIteration}
                        reviewGate={snapshot.reviewGate}
                        // The files surface renders no transcript, so it never
                        // subscribes to cohort output.
                        shouldStream={false}
                        mode="files"
                      />
                    </div>
                  ) : null}

                  {resolvedSurface === null && ready ? (
                    <div className="cockpit__empty-state" role="status">
                      <span aria-hidden="true">●</span> Ready to start
                      <p>Start runs the {snapshot.currentPhase} phase for this feature.</p>
                    </div>
                  ) : null}

                  <div className="cockpit__stage-status">
                    {/* A usage-limit failure with a pending auto-resume is not
                     * a dead end: the countdown card replaces the failure card
                     * until the server resumes the feature or the user cancels. */}
                    {snapshot.autoResume !== undefined ? (
                      <AutoResumeCard
                        autoResume={snapshot.autoResume}
                        cancelEnabled={stopAction?.enabled === true}
                        {...(reasonsOf(stopAction)[0] === undefined
                          ? {}
                          : { cancelDisabledReason: reasonsOf(stopAction)[0] })}
                        busy={busy}
                        onCancel={cancelAutoResume}
                      />
                    ) : durableError !== undefined ? (
                      <ErrorSurface
                        error={durableError}
                        variant="full"
                        expandDiagnostics={durableError.code === 'safety_rail_tripped'}
                        caption={durableErrorCaption}
                        resolveAction={resolveFailureAction}
                        onAction={handleFailureAction}
                        explain={{
                          // The reference names the durable home the server
                          // resolves: the owning setup task when the card is
                          // fed by it, otherwise the run's failure record.
                          reference:
                            owningSetupTask !== undefined
                              ? {
                                  scope: 'setup',
                                  code: durableError.code,
                                  featureId,
                                  taskKey: owningSetupTask.key,
                                }
                              : { scope: 'run', code: durableError.code, featureId },
                          featureName: snapshot.name,
                        }}
                      />
                    ) : null}

                    {snapshot.activeChild === undefined ? operationCheckNotice : null}
                    {actionError !== null ? (
                      <ErrorSurface
                        error={actionError.error}
                        variant="compact"
                        caption={`${actionError.action} was rejected`}
                        explain={{ featureName: snapshot.name }}
                      />
                    ) : null}

                    {snapshot.warnings.map((warning, index) => (
                      <ErrorSurface
                        key={`${warning.code}:${index}`}
                        error={warning}
                        variant="compact"
                      />
                    ))}

                    {creationFollowUp?.state === 'pending' ? (
                      <p className="cockpit__follow-up" role="status">
                        {creationFollowUp.action === 'start'
                          ? 'Starting the new feature: setup, then the first phase…'
                          : 'Running setup for the new feature…'}
                      </p>
                    ) : creationFollowUp?.state === 'failed' ? (
                      <ErrorSurface
                        error={creationFollowUp.error}
                        variant="compact"
                        caption={
                          creationFollowUp.action === 'start'
                            ? 'The feature was created, but starting it failed'
                            : 'The feature was created, but setup failed to start'
                        }
                        explain={{ featureName: snapshot.name }}
                      />
                    ) : null}

                    {creationWarnings.map((warning, index) => (
                      <ErrorSurface
                        key={`creation:${warning.code}:${index}`}
                        error={warning}
                        variant="compact"
                      />
                    ))}

                    <p className="cockpit__announcement" role="status" aria-live="polite">
                      {announcement}
                    </p>
                  </div>
                </>
              </main>
              {!isNarrow && inspectorOpen ? (
                <aside className="cockpit__inspector" aria-label="Feature inspector">
                  <SourceDetailSlot>
                    <InspectorContent
                      snapshot={snapshot}
                      branch={branch}
                      stale={stale}
                      runMetrics={runMetrics}
                      onOpenPullRequest={(url) => {
                        void window.agentico.openExternal({ url });
                      }}
                      onOpenPublish={(repo) => openDelivery('publish', { retryRepo: repo })}
                    />
                  </SourceDetailSlot>
                </aside>
              ) : null}
            </div>
          </SourceDetailHost>

          {!configOpen && !showingSealedRun ? (
            <ParkedConfigNotice
              serverKey={serverKey}
              featureId={featureId}
              activeRun={snapshot.activeRun}
              onResume={() => setConfigOpen(true)}
            />
          ) : null}
          {configOpen ? (
            <ConfigurationModal
              title="Configuration"
              featureId={featureId}
              serverKey={serverKey}
              runNumber={snapshot.activeRun}
              onClose={() => setConfigOpen(false)}
            />
          ) : null}

          {operationSheets}

          {deleteDialog !== null ? (
            <DeleteSheet
              serverKey={serverKey}
              snapshot={snapshot}
              continuing={deleteDialog.continuing}
              onDismiss={() => setDeleteDialog(null)}
              onDeleted={handleDeleteConfirmed}
              onSettled={() => void refreshFeature({ silent: true })}
            />
          ) : null}

          {rewindJourney}

          {launcherModal === 'refactor' ? (
            <CockpitModal
              title="Refactor"
              ariaLabel="Refactor"
              onClose={() => setLauncherModal(null)}
            >
              <RefactorLauncher
                featureId={featureId}
                snapshot={snapshot}
                serverKey={serverKey}
                onOpenPass={() => {
                  setLauncherModal(null);
                  showPassOwner('pass');
                }}
                onDispatched={(launch) => {
                  if (launch.autoStart) refactorPass.armAutoStart(launch.childId);
                  void refreshFeature({ silent: true });
                }}
                onCancel={() => setLauncherModal(null)}
              />
            </CockpitModal>
          ) : null}

          {launcherModal === 'review-feedback' ? (
            <ReviewFeedbackWorkspace
              featureId={featureId}
              snapshot={snapshot}
              serverKey={serverKey}
              {...defined('fileScope', feedbackOrigin?.target)}
              {...(feedbackOrigin === null ? {} : { backLabel: 'Back to changes' })}
              onBack={leaveFeedback}
              onDispatched={(launch) => {
                // A launched pass never returns to an obsolete comparison.
                feedbackOriginRef.current = null;
                setFeedbackOrigin(null);
                refactorPass.armAutoStart(launch.childId);
                if (launch.receipt !== undefined) {
                  rememberPassReceipt(serverKey, launch.childId, { text: launch.receipt });
                }
                void refreshFeature({ silent: true });
              }}
            />
          ) : null}

          {deliveryDialogs}
        </>
      )}
    </section>
  );
}
