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
 * The creation sheet: a window-modal sheet with a fixed title, two labeled
 * steps and an action footer. Describe gathers the writing beside the
 * repositories and their sources; Confirm reviews the work and the run the
 * workspace defaults produce, with the settings expandable in place. Only a
 * deliberate activation of the final action submits. Cancel and Escape are
 * the only exits (with a discard confirmation for a dirty draft); the
 * workspace stays mounted beneath the scrim. Initial defaults prefill the
 * draft once; later repository discovery preserves every user-owned choice.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  type CloneOperation,
  type CreateFeatureInput,
  type CreationDefaults,
  type EffortLevel,
  type FeatureSummaryView,
  type ReadinessSnapshot,
  type RepositoryFileRef,
  type RepositoryIdentity,
  type RepositoryOriginStatusResult,
  type RepositoryOriginStatusSnapshot,
  type RepositorySourceExpectation,
  type RepositorySourceReconcileResult,
  type RepositorySourcesResult,
  type RepositoryState,
  type WorkspaceRootState,
} from '../../../shared/ipc';
import { ConsentDialog } from '../components/wizard/ConsentDialog';
import { ErrorSurface } from '../components/ErrorSurface';
import { FieldError, fieldAriaDescribedBy, fieldAriaInvalid } from '../components/FieldError';
import { useModalDismiss } from '../components/useModalDismiss';
import { retryAction, useConnectionState, type LoadState } from '../hooks';
import {
  isBlockingStagedItem,
  STAGED_ITEMS_BLOCK_SUBMIT,
  submittableReferences,
  type ComposerUploadItem,
} from './stagedItems';
import { parseIpcError } from '../wizard/ipcError';
import type { CanonicalError } from '../../../shared/ipc';
import {
  GATE_FIELDS,
  ModelEffortRow,
  applicableGates,
  applicablePhaseFields,
  useModelCatalogue,
  type PhaseKey,
} from './ConfigEditor';
import {
  retainableDraft,
  type CloneAssociation,
  type CreationDraftState,
  type PendingCreate,
  type PendingInitialize,
} from './creationDrafts';
import {
  CLONE_ACTIVE_STATES,
  CLONE_STATE_LABELS,
  InitializeOffer,
  type InitializeOfferController,
} from './cloneViews';
import { FolderReview, useReviewedFolderSave } from './FolderReview';
import {
  checkServerPath,
  classifyFolderDiscovery,
  computerLabel,
  planInitialization,
  repositoriesUnder,
  repositoryBlocker,
  REPOSITORY_SELECTION_LIMIT,
} from './folderPreparation';
import {
  initializeLocalFolder,
  recheckTemporaryParent,
  removeTemporaryParent,
  repositoryAt,
} from './folderInitialization';
import { PickerCloneDialog } from './PickerCloneDialog';
import { PickerCreateDialog } from './PickerCreateDialog';
import type { CreateRepositoryStartInput } from './createViews';
import { DescriptionComposer } from './DescriptionComposer';
import { fieldForCreationError } from './featureView';
import {
  hasUnresolvedSelection,
  isSelectableRepository,
  reconcileRepoSelections,
  reconcileRepositoryFiles,
  resolvedSelectionKeys,
  sameRepoIdentity,
  type RepoSelection,
} from './repoSelections';
import {
  isUncertainUpdateError,
  isUnsettledReconcileError,
  noticeFor,
  reconcileErrorText,
  reconcileNoticeText,
  serverLabelFor,
  sharesCommonDirectory,
  uncertaintyFor,
  uncertaintyRequestFor,
  updateBlockedExplanation,
  updateErrorText,
  updateImpactText,
  updateRefusalText,
  updateSuccessText,
  updateTargetFor,
  updateUncertainText,
  withoutNoticesFor,
  withoutUncertaintyFor,
  type SourceUpdateAction,
  type SourceUpdateNotice,
  type SourceUpdateUncertainty,
} from './sourceUpdates';
import { PIPELINES, isPipeline, type Pipeline } from './runContract';
import {
  defaultEffortByKey,
  defaultModelsByKey,
  effectiveCheckpoints,
  groupModelEffort,
  inheritedChanges,
  inheritedCheckpoints,
  publishingSummary,
  reviewStopsText,
  withCheckpointChange,
  type CheckpointOverrides,
  type InheritedChange,
} from './creationContract';
import {
  changedSources,
  continuityAfter,
  isUncertainCreationError,
  possibleMatches,
  shortSha,
  type CreationFollowUp,
  type SubmissionRecord,
  type SubmittedCreation,
} from './creationSubmission';
import { defined } from '../../../shared/defined';

type DefaultsState = LoadState<{ phase: 'loaded'; defaults: CreationDefaults }>;
type SourceState =
  | { phase: 'idle' | 'loading' }
  | { phase: 'loaded'; value: RepositorySourcesResult }
  | { phase: 'error'; error: CanonicalError };
type OriginState =
  | { phase: 'idle' }
  | { phase: 'loaded'; value: RepositoryOriginStatusResult }
  | { phase: 'error'; error: CanonicalError };

/** One-line origin status for a repository row, including the check time. */
function originStatusText(snapshot: RepositoryOriginStatusSnapshot): string {
  const originRef =
    snapshot.originBranch === undefined ? 'origin' : `origin/${snapshot.originBranch}`;
  const checked =
    snapshot.checkedAt === undefined
      ? ''
      : ` · checked ${formatOriginCheckTime(snapshot.checkedAt)}`;
  switch (snapshot.status) {
    case 'checking':
      return 'Origin check still running…';
    case 'up_to_date':
      return `Origin: up to date with ${originRef}${checked}`;
    case 'behind':
      return `Origin: ${originCommitPhrase(snapshot.behindCount)} behind ${originRef}${checked}`;
    case 'ahead':
      return `Origin: ${originCommitPhrase(snapshot.aheadCount)} ahead of ${originRef}${checked}`;
    case 'diverged':
      return `Origin: diverged from ${originRef} (${originCommitPhrase(
        snapshot.aheadCount,
      )} ahead, ${originCommitPhrase(snapshot.behindCount)} behind)${checked}`;
    case 'no_origin':
      return `Origin: no origin remote configured${checked}`;
    case 'remote_branch_missing':
      return `Origin: ${originRef} no longer exists on the remote${checked}`;
    case 'other_upstream':
      return `Origin: tracks a different upstream, not origin${checked}`;
    case 'detached':
      return `Origin: detached source — no origin comparison${checked}`;
    case 'local_base_missing':
      return `Origin: local source missing — repair the branch or commit, or deselect${checked}`;
    case 'unknown': {
      const stale =
        snapshot.staleComparison === undefined
          ? ''
          : ` Earlier comparison: ${originComparisonPhrase(snapshot.staleComparison)} (stale).`;
      return `Origin check unavailable — creation continues from the local source${checked}.${stale}`;
    }
  }
}

/** Review-facing sentence that names the local source and the consequence. */
function originReviewText(snapshot: RepositoryOriginStatusSnapshot): string {
  const source =
    snapshot.kind === 'detached'
      ? `detached commit ${snapshot.commit ?? ''}`
      : (snapshot.branch ?? 'the selected branch');
  const originRef =
    snapshot.originBranch === undefined ? 'origin' : `origin/${snapshot.originBranch}`;
  switch (snapshot.status) {
    case 'checking':
      return `${snapshot.repoKey}: origin check still running; the feature will start from ${source}.`;
    case 'up_to_date':
      return `${snapshot.repoKey}: ${source} is up to date with ${originRef}.`;
    case 'behind':
      return `${snapshot.repoKey}: ${source} is ${originCommitPhrase(
        snapshot.behindCount,
      )} behind ${originRef}; the feature will start from the local source.`;
    case 'ahead':
      return `${snapshot.repoKey}: ${source} is ${originCommitPhrase(
        snapshot.aheadCount,
      )} ahead of ${originRef}; the feature will start from the local source.`;
    case 'diverged':
      return `${snapshot.repoKey}: ${source} has diverged from ${originRef}; the feature will start from the local source.`;
    case 'no_origin':
      return `${snapshot.repoKey}: no origin remote configured; the feature will start from ${source}.`;
    case 'remote_branch_missing':
      return `${snapshot.repoKey}: ${originRef} no longer exists on the remote; the feature will start from ${source}.`;
    case 'other_upstream':
      return `${snapshot.repoKey}: ${source} tracks a different upstream, not origin; the feature will start from the local source.`;
    case 'detached':
      return `${snapshot.repoKey}: detached source ${snapshot.commit ?? ''} has no origin comparison.`;
    case 'local_base_missing':
      return `${snapshot.repoKey}: the local source is missing; repair it or deselect the repository.`;
    case 'unknown': {
      const stale =
        snapshot.staleComparison === undefined
          ? ''
          : ` An earlier comparison (${originComparisonPhrase(snapshot.staleComparison)}) is preserved but stale.`;
      return `${snapshot.repoKey}: the origin check could not complete; the feature will start from ${source}.${stale}`;
    }
  }
}

function originCommitPhrase(count: number | undefined): string {
  const value = count ?? 0;
  return `${value} ${value === 1 ? 'commit' : 'commits'}`;
}

function originComparisonPhrase(comparison: {
  status: 'up_to_date' | 'behind' | 'ahead' | 'diverged';
  aheadCount: number;
  behindCount: number;
}): string {
  switch (comparison.status) {
    case 'up_to_date':
      return 'up to date';
    case 'ahead':
      return `${originCommitPhrase(comparison.aheadCount)} ahead`;
    case 'diverged':
      return 'diverged';
    case 'behind':
      return `${originCommitPhrase(comparison.behindCount)} behind`;
  }
}

function formatOriginCheckTime(checkedAt: string): string {
  const date = new Date(checkedAt);
  if (Number.isNaN(date.getTime())) return 'unknown time';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const EMPTY_REPOSITORIES: readonly RepositoryState[] = [];

const STEPS = ['Describe', 'Confirm'] as const;

/** Field limits shared with the creation contract. */
const NAME_LIMIT = 200;
const DESCRIPTION_LIMIT = 10_000;
const EXIT_CRITERIA_LIMIT = 4_000;
const REPOSITORY_LIMIT = REPOSITORY_SELECTION_LIMIT;
/** Sheet widths below this stack the writing above compact repositories. */
const NARROW_SHEET_PX = 720;
/** Work summaries longer than this fold their remainder in place. */
const SUMMARY_PREVIEW_CHARS = 240;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export interface CreatedFeature {
  featureId: string;
  name: string;
  warnings?: readonly CanonicalError[];
  /** Dispatched once by the owner after it opens the feature. */
  followUp: CreationFollowUp;
}

interface CreateFeatureFormProps {
  /** Creation succeeded: the owner opens the feature and runs the follow-up. */
  onCreated(created: CreatedFeature): void;
  /**
   * The user identified an existing feature as their lost creation: the
   * owner opens it without dispatching creation, setup or start.
   */
  onOpenExisting?(featureId: string): void;
  /** Cancel/Escape after any confirmation: the sheet closes, draft discarded. */
  onClose(): void;
  /**
   * The server's retained draft, when the sheet remounts after a connection
   * flip or server switch. Every user-owned value rehydrates from it; only
   * the catalog is refreshed. Absent for a fresh draft.
   */
  retainedDraft?: CreationDraftState;
  /**
   * Captures the live draft when the sheet unmounts without being retired
   * (a disconnect or server switch). Retirement paths (explicit discard,
   * successful creation) never call it. Absent in standalone renders.
   */
  onDraftDetach?(state: CreationDraftState): void;
  /**
   * Receives the live draft after every render, for the session handoff: a
   * window reload never unmounts the sheet, so the detach capture alone
   * would miss it. Absent in standalone renders.
   */
  onDraftChange?(state: CreationDraftState): void;
}

export function CreateFeatureForm({
  onCreated,
  onOpenExisting,
  onClose,
  retainedDraft,
  onDraftDetach,
  onDraftChange,
}: CreateFeatureFormProps) {
  // A retained draft rehydrates every user-owned value; only in-flight
  // work (a submission, a folder probe) resets, and the mount effect
  // refreshes the catalog instead of re-applying server defaults.
  const retained = retainedDraft;
  const [state, setState] = useState<DefaultsState>(() =>
    retained ? retained.defaultsState : { phase: 'loading' },
  );
  // Older handoffs numbered four steps; anything past Describe is Confirm.
  const [stepIndex, setStepIndex] = useState(() => Math.min(retained?.stepIndex ?? 0, 1));
  const stepIndexRef = useRef(stepIndex);
  stepIndexRef.current = stepIndex;
  /** A selection that changed during final review, which must be reviewed again. */
  const [selectionReview, setSelectionReview] = useState<string | null>(null);
  const [name, setName] = useState(() => retained?.name ?? '');
  const [description, setDescription] = useState(() => retained?.description ?? '');
  // Selections are bound to the server-resolved repository identity captured
  // at selection time; the catalog refresh reconciles them by identity so a
  // rename moves a selection to its current key while a removed or replaced
  // repository surfaces as needing reselection.
  const [repoSelections, setRepoSelections] = useState<readonly RepoSelection[]>(
    () => retained?.repoSelections ?? [],
  );
  const [repoQuery, setRepoQuery] = useState(() => retained?.repoQuery ?? '');
  const [useCurrentBranch, setUseCurrentBranch] = useState(
    () => retained?.useCurrentBranch ?? false,
  );
  const [pipeline, setPipeline] = useState<Pipeline>(() => retained?.pipeline ?? 'medium');
  const [checkpointOverrides, setCheckpointOverrides] = useState<CheckpointOverrides>(
    () => retained?.checkpointOverrides ?? {},
  );
  const [settingsExpanded, setSettingsExpanded] = useState(
    () => retained?.settingsExpanded ?? false,
  );
  const [modelChoices, setModelChoices] = useState<Partial<Record<PhaseKey, string>>>(
    () => retained?.modelChoices ?? {},
  );
  const [effortChoices, setEffortChoices] = useState<Partial<Record<PhaseKey, EffortLevel>>>(
    () => retained?.effortChoices ?? {},
  );
  const [riskLevel, setRiskLevel] = useState<'low' | 'medium' | 'high'>(
    () => retained?.riskLevel ?? 'medium',
  );
  const [inquireness, setInquireness] = useState<'none' | 'medium' | 'high'>(
    () => retained?.inquireness ?? 'medium',
  );
  const [exitCriteria, setExitCriteria] = useState(() => retained?.exitCriteria ?? '');
  const [images, setImages] = useState<readonly string[]>(() => retained?.images ?? []);
  const [attachments, setAttachments] = useState<readonly string[]>(
    () => retained?.attachments ?? [],
  );
  const [imageUploads, setImageUploads] = useState<readonly ComposerUploadItem[]>(
    () => retained?.imageUploads ?? [],
  );
  const [attachmentUploads, setAttachmentUploads] = useState<readonly ComposerUploadItem[]>(
    () => retained?.attachmentUploads ?? [],
  );
  const [repositoryFiles, setRepositoryFiles] = useState<readonly RepositoryFileRef[]>(
    () => retained?.repositoryFiles ?? [],
  );
  const [autoStart, setAutoStart] = useState(() => retained?.autoStart ?? true);
  const [folderCandidate, setFolderCandidate] = useState<string | null>(
    () => retained?.folderCandidate ?? null,
  );
  /** Set once a candidate is a configured root that holds no repository. */
  const [folderHoldsNoRepository, setFolderHoldsNoRepository] = useState(
    () => retained?.folderHoldsNoRepository ?? false,
  );
  const [folderNotice, setFolderNotice] = useState(() => retained?.folderNotice ?? '');
  /** The folder whose discoveries narrow the list; the search is kept for return. */
  const [folderScope, setFolderScope] = useState<string | null>(
    () => retained?.folderScope ?? null,
  );
  /** A temporary parent root whose removal could not be verified. */
  const [cleanupParent, setCleanupParent] = useState<string | null>(
    () => retained?.cleanupParent ?? null,
  );
  const [cleanupPending, setCleanupPending] = useState(false);
  /** A refusal or failure shown at the folder it concerns. */
  const [folderActionError, setFolderActionError] = useState<CanonicalError | null>(null);
  /** An initialization or lookup whose result must be re-read before acting again. */
  const [folderUnclear, setFolderUnclear] = useState<string | null>(null);
  /** A repository adopted in the background, revealed only on request. */
  const [revealKey, setRevealKey] = useState<string | null>(null);
  const [workspaceRoots, setWorkspaceRoots] = useState<readonly string[]>(
    () => retained?.workspaceRoots ?? [],
  );
  const [consentOpen, setConsentOpen] = useState(() => retained?.consentOpen ?? false);
  const [discardOpen, setDiscardOpen] = useState(() => retained?.discardOpen ?? false);
  const [folderPending, setFolderPending] = useState(false);
  /** Typed path + its inline rejection, only ever used on remote servers. */
  const [folderDraft, setFolderDraft] = useState(() => retained?.folderDraft ?? '');
  const [folderError, setFolderError] = useState<string | null>(
    () => retained?.folderError ?? null,
  );
  /** The defaults recheck that precedes a send; null when none is running. */
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<CanonicalError | null>(null);
  const [submission, setSubmission] = useState<SubmissionRecord | null>(
    () => retained?.submission ?? null,
  );
  const [defaultsChanges, setDefaultsChanges] = useState<readonly InheritedChange[]>(
    () => retained?.defaultsChanges ?? [],
  );
  const [reviewedSources, setReviewedSources] = useState<
    readonly RepositorySourceExpectation[] | null
  >(() => retained?.reviewedSources ?? null);
  const [sourceChanges, setSourceChanges] = useState<CreationDraftState['sourceChanges']>(
    () => retained?.sourceChanges ?? [],
  );
  /** Sources to compare once a refresh settles (a stale rejection or a return). */
  const [staleBaseline, setStaleBaseline] = useState<readonly RepositorySourceExpectation[] | null>(
    null,
  );
  const [repoEditing, setRepoEditing] = useState(() => retained?.repoEditing ?? false);
  const [descriptionError, setDescriptionError] = useState<string | null>(null);
  const [exitCriteriaError, setExitCriteriaError] = useState<string | null>(null);
  /** A one-line explanation for an exit that cannot happen right now. */
  const [cancelNotice, setCancelNotice] = useState('');
  /** Polite announcements of step and state changes, never per keystroke. */
  const [announcement, setAnnouncement] = useState('');
  const [matches, setMatches] = useState<
    | { phase: 'idle' | 'loading' }
    | { phase: 'loaded'; features: readonly FeatureSummaryView[] }
    | { phase: 'error'; error: CanonicalError }
  >({ phase: 'idle' });
  const [creationKeyUsed, setCreationKeyUsed] = useState(() => retained?.creationKeyUsed ?? false);
  const pending = submission?.status === 'sending';
  const frozen = submission !== null;
  const [nameError, setNameError] = useState<string | null>(() => retained?.nameError ?? null);
  const [repoError, setRepoError] = useState<string | null>(() => retained?.repoError ?? null);
  const [formError, setFormError] = useState<CanonicalError | null>(
    () => retained?.formError ?? null,
  );
  /** A failed catalog refresh never becomes an authoritative empty catalog. */
  const [catalogRefreshError, setCatalogRefreshError] = useState<CanonicalError | null>(
    () => retained?.catalogRefreshError ?? null,
  );
  const [sourceState, setSourceState] = useState<SourceState>({ phase: 'idle' });
  const [sourceRefreshRevision, setSourceRefreshRevision] = useState(0);
  // Origin checks are advisory and never gate the sheet: the state holds the
  // latest server snapshot for the selected sources, a revision drives
  // one-shot Check-again refreshes, and a poll tick re-requests while any
  // row is still checking.
  const [originState, setOriginState] = useState<OriginState>({ phase: 'idle' });
  const [originRefreshRevision, setOriginRefreshRevision] = useState(0);
  const [originPollTick, setOriginPollTick] = useState(0);
  // The per-row Update from origin action, kept separate from repository
  // selection and origin comparison state: at most one selected update is
  // active at a time, settled outcomes become row-scoped notices that
  // survive later origin checks through the final review, and an attempt
  // whose outcome is unknown becomes a retained uncertainty record instead.
  const [sourceUpdate, setSourceUpdate] = useState<SourceUpdateAction>({ phase: 'idle' });
  const [updateNotices, setUpdateNotices] = useState<readonly SourceUpdateNotice[]>([]);
  // Update attempts whose outcome is unknown (lost responses, timeouts,
  // server switches, unprovable server results). Each record is keyed by
  // its originating server; only records for the currently connected
  // server block or reconcile here, and a retained draft replays them on
  // remount so returning to the originating server reconciles before its
  // source can be accepted.
  const [updateUncertainty, setUpdateUncertainty] = useState<readonly SourceUpdateUncertainty[]>(
    () => retained?.sourceUpdateUncertainty ?? [],
  );
  // One-shot revision for re-triggering settlement reads (Check again on an
  // uncertain row, or returning to the originating server).
  const [reconcileRevision, setReconcileRevision] = useState(0);
  // The nested clone view and its association with this draft, plus the
  // nested create view and its pending adoption.
  const [cloneOpen, setCloneOpen] = useState(() => retained?.cloneOpen ?? false);
  const [cloneAssociation, setCloneAssociation] = useState<CloneAssociation | null>(
    () => retained?.cloneAssociation ?? null,
  );
  const [createOpen, setCreateOpen] = useState(() => retained?.createOpen ?? false);
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(
    () => retained?.pendingCreate ?? null,
  );
  // The picker-initiated explicit initialization this draft is waiting to
  // adopt, plus the offer affordances scoped to the repository action.
  const [pendingInitialize, setPendingInitialize] = useState<PendingInitialize | null>(
    () => retained?.pendingInitialize ?? null,
  );
  const [initializeError, setInitializeError] = useState<CanonicalError | null>(null);
  /** Clone-success offers declined with Not now (hidden per operation). */
  const [declinedInitializeOperations, setDeclinedInitializeOperations] = useState<
    ReadonlySet<string>
  >(() => new Set(retained?.declinedInitializeOperations ?? []));
  /** The unborn catalog row whose inline later-opt-in offer is expanded. */
  const [initializeExpandedKey, setInitializeExpandedKey] = useState<string | null>(null);
  // All configured workspace roots (the destination controls filter for
  // clone eligibility themselves).
  const [cloneableRoots, setCloneableRoots] = useState<readonly WorkspaceRootState[]>(
    () => retained?.cloneableRoots ?? [],
  );
  /** Authoritative snapshot of the associated clone operation. */
  const [cloneOperation, setCloneOperation] = useState<CloneOperation | null>(null);
  /** The repository row awaiting focus once the picker step is visible. */
  const [focusRepoKey, setFocusRepoKey] = useState<string | null>(null);
  const catalogue = useModelCatalogue();
  const creationKey = useRef(retained?.creationKey ?? crypto.randomUUID());
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const repoGroupRef = useRef<HTMLFieldSetElement | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const confirmHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const exitCriteriaRef = useRef<HTMLTextAreaElement | null>(null);
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const outcomeRef = useRef<HTMLElement | null>(null);
  /** Synchronous single flight: one check and at most one send per activation. */
  const submitInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Scroll and focus are read at capture time rather than re-rendered per
  // scroll event or focus move.
  const scrollRef = useRef(retained?.scrollTop ?? 0);
  const focusIdRef = useRef<string | null>(retained?.focusId ?? null);
  const narrow = useNarrowSheet(sheetRef);
  const catalogRefreshSeq = useRef(0);
  const cloneResolveSeq = useRef(0);
  const initializeRequestSeq = useRef(0);
  const sourceRequestSeq = useRef(0);
  const originRequestSeq = useRef(0);
  const originRefreshKeys = useRef<ReadonlySet<string>>(new Set());
  const originContextRef = useRef<string | null>(null);
  // Synchronous single-flight guard: a second activation of the update
  // action cannot issue an overlapping mutation before the disabled state
  // re-renders. Mirrored by the sourceUpdate state for rendering.
  const sourceUpdateActiveRef = useRef(false);
  // Monotonic attempt sequence: late callbacks are fenced by attempt as
  // well as server identity, so a stale generation can never settle or
  // record for a newer attempt.
  const sourceUpdateAttemptRef = useRef(0);
  // Single-flight guard for settlement reads: one reconciliation per form.
  const reconcileInFlightRef = useRef(false);

  // Locality decides how a folder reaches the form: the native directory
  // dialog on a local server (the picker resolves real paths on this
  // machine), typed entry on a remote one (the folder lives on the server
  // host, so only the server can validate it). Follows the live connection
  // state so a server switch swaps the affordance without remounting.
  const connection = useConnectionState();
  const remoteServer = connection.status === 'ready' && connection.kind === 'remote';
  const serverKey = connection.status === 'ready' ? (connection.serverKey ?? null) : null;
  // In-progress, failed, or foreign-server uploads block creation until
  // they are removed (or the user switches back to the server that holds them).
  const uploadsBlocking = [...imageUploads, ...attachmentUploads].some((item) =>
    isBlockingStagedItem(item, serverKey),
  );

  // Retirement marks the two deliberate exits (explicit discard, successful
  // creation); any other unmount is a detach that captures the draft.
  const retiredRef = useRef(false);
  const retire = useCallback(() => {
    retiredRef.current = true;
  }, []);
  const handleCreated = useCallback(
    (created: CreatedFeature) => {
      retire();
      onCreated(created);
    },
    [onCreated, retire],
  );
  const handleClose = useCallback(() => {
    retire();
    onClose();
  }, [onClose, retire]);

  /** Unsaved work worth confirming before it is thrown away. */
  const dirty =
    submission !== null ||
    name.trim() !== '' ||
    description !== '' ||
    repoSelections.length > 0 ||
    images.length > 0 ||
    attachments.length > 0 ||
    imageUploads.length > 0 ||
    attachmentUploads.length > 0;

  // Catalog + reconciled selections. `repositories` is the current catalog;
  // reconciliation by identity is derived so every catalog change (initial
  // load, folder adoption, SSE refresh) re-reconciles selections without
  // touching any other draft value.
  const loadedDefaultsEarly = state.phase === 'loaded' ? state.defaults : null;
  const repositories = loadedDefaultsEarly?.repositories ?? EMPTY_REPOSITORIES;
  const reconciledSelections = useMemo(
    () => reconcileRepoSelections(repoSelections, repositories),
    [repoSelections, repositories],
  );
  const selectedKeys = useMemo(
    () => resolvedSelectionKeys(reconciledSelections),
    [reconciledSelections],
  );
  /** Resolved selections as the identity-bound @-mention search scope. */
  const searchRepositories = useMemo(
    () =>
      reconciledSelections.flatMap((selection) =>
        selection.status === 'selected'
          ? [{ key: selection.key, identity: selection.identity }]
          : [],
      ),
    [reconciledSelections],
  );
  const unresolvedSelections = useMemo(
    () => repoSelections.filter((_, index) => reconciledSelections[index]?.status === 'unresolved'),
    [repoSelections, reconciledSelections],
  );

  // The sheet's scope server: the first server the live connection settles
  // on. The form's own connection view starts unresolved (its initial state
  // precedes the first readiness read), so capturing at first render would
  // freeze the scope at null and drop every keyed record from the retained
  // draft; the first non-null server key is the sheet's own scope, and it
  // never changes for this mount.
  const [scopeServerKey, setScopeServerKey] = useState<string | null>(null);
  useEffect(() => {
    if (serverKey !== null) {
      setScopeServerKey((current) => current ?? serverKey);
    }
  }, [serverKey]);
  // Uncertainty records that belong to the currently connected server: only
  // these block here, and only these server's reconciliation can settle
  // them. Records for other servers stay retained until their server
  // returns.
  const activeUncertainty = useMemo(
    () => updateUncertainty.filter((record) => record.serverKey === serverKey),
    [updateUncertainty, serverKey],
  );
  // The scope server's records in their retainable form, including an
  // in-flight attempt whose response this sheet may never see: unmounting
  // mid-attempt leaves the outcome unknown by definition.
  const scopeUncertainty = useMemo(() => {
    const scoped = updateUncertainty.filter((record) => record.serverKey === scopeServerKey);
    if (sourceUpdate.phase !== 'active' || sourceUpdate.record.serverKey !== scopeServerKey) {
      return scoped;
    }
    const record = sourceUpdate.record;
    return [...withoutUncertaintyFor(scoped, record.identity), record];
  }, [updateUncertainty, sourceUpdate, scopeServerKey]);
  // Acceptance waits for every uncertain source among the current
  // selections (identity or common-directory alias): a branch whose update
  // outcome is unknown cannot be accepted until it is settled.
  const uncertainBlocked = useMemo(() => {
    if (activeUncertainty.length === 0) return false;
    const selected = reconciledSelections.flatMap((selection) =>
      selection.status === 'selected' ? [selection.identity] : [],
    );
    return activeUncertainty.some((record) =>
      selected.some(
        (identity) =>
          sameRepoIdentity(identity, record.identity) ||
          sharesCommonDirectory(identity, record.identity),
      ),
    );
  }, [activeUncertainty, reconciledSelections]);

  // Keep editing hands focus back to the control that asked to cancel, after
  // the form has left its inert state.
  const discardOpenerRef = useRef<HTMLElement | null>(null);
  const requestCancel = useCallback(() => {
    // The request is already with the server: closing cannot take it back,
    // and the outcome must stay reachable here.
    if (submitInFlightRef.current) {
      setCancelNotice(
        'The creation request is already with the server and can’t be canceled. Wait for its result here.',
      );
      return;
    }
    if (dirty) {
      // Keep editing returns focus here once the form is interactive again.
      const focused = document.activeElement;
      discardOpenerRef.current = focused instanceof HTMLElement ? focused : null;
      setDiscardOpen(true);
      return;
    }
    handleClose();
  }, [dirty, handleClose]);

  useEffect(() => {
    if (discardOpen) return;
    const opener = discardOpenerRef.current;
    discardOpenerRef.current = null;
    if (opener !== null && opener.isConnected && sheetRef.current?.contains(opener) === true) {
      opener.focus({ preventScroll: true });
    }
  }, [discardOpen]);

  // Escape routes to the same Cancel path; the hook's nested-dialog bail
  // leaves Escape to the consent and discard dialogs while either is open.
  useModalDismiss(sheetRef, requestCancel);

  const loadInitialDefaults = useCallback(() => {
    setState({ phase: 'loading' });
    window.agentico
      .getCreationDefaults()
      .then((defaults) => {
        setState({ phase: 'loaded', defaults });
        setCloneableRoots(defaults.workspaceRoots);
        setUseCurrentBranch(defaults.defaults.useCurrentBranch);
        if (isPipeline(defaults.defaults.pipeline)) setPipeline(defaults.defaults.pipeline);
        setInquireness(normalizeInquireness(defaults.defaults.inquireness));
      })
      .catch((err: unknown) => setState({ phase: 'error', error: parseIpcError(err) }));
  }, []);

  /**
   * Applies one authoritative readiness snapshot to the live draft: the
   * catalog (and with it every selection) reconciles by identity, attachment
   * references follow their repositories, and the destination controls see
   * the fresh root list — all without resetting any draft value.
   */
  const applyCatalogSnapshot = useCallback((snapshot: ReadinessSnapshot) => {
    setState((current) =>
      current.phase === 'loaded'
        ? {
            phase: 'loaded',
            defaults: { ...current.defaults, repositories: [...snapshot.repositories] },
          }
        : current,
    );
    // Attachment references follow their repository's current key by
    // identity; their relative paths and the description text are kept.
    setRepositoryFiles((files) => [...reconcileRepositoryFiles(files, snapshot.repositories)]);
    setCloneableRoots(snapshot.workspaceRoots);
    setWorkspaceRoots(snapshot.workspaceRoots.map((root) => root.path));
  }, []);

  /**
   * Discovery refreshes reconcile the catalog (and with it every selection)
   * by identity, without resetting any draft value. Requests are fenced by
   * sequence so a stale reply cannot masquerade as a newer catalog, and a
   * failed refresh keeps the last authoritative catalog instead of adopting
   * an empty one.
   */
  const refreshCatalog = useCallback(() => {
    const seq = ++catalogRefreshSeq.current;
    void window.agentico
      .getReadiness()
      .then((snapshot) => {
        if (seq !== catalogRefreshSeq.current) return;
        setCatalogRefreshError(null);
        applyCatalogSnapshot(snapshot);
      })
      .catch((err: unknown) => {
        if (seq !== catalogRefreshSeq.current) return;
        setCatalogRefreshError(parseIpcError(err));
      });
  }, [applyCatalogSnapshot]);

  useEffect(() => {
    const unsub = window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      // Any runtime configuration change can reshape discovery (roots,
      // explicit registrations, clone publication); a resync replays the
      // whole stream, so the catalog is re-read then too.
      if (event.kind === 'resync' || event.kind.startsWith('config')) refreshCatalog();
    });
    return unsub;
  }, [refreshCatalog]);

  /**
   * Resolves the draft's associated clone operation from the authoritative
   * server state: by id when the start was observed, otherwise by
   * idempotency key (a lost acceptance). Late replies cannot replace a
   * newer snapshot, and a failed refresh never drops the association.
   */
  const resolveCloneOperation = useCallback(() => {
    const association = cloneAssociationRef.current;
    if (association === null) {
      setCloneOperation(null);
      return;
    }
    // While the start request itself is in flight, a keyed lookup must not
    // conclude anything: the server may simply not have accepted yet.
    if (association.operationId === null && association.startInFlight) return;
    const seq = ++cloneResolveSeq.current;
    const found: Promise<CloneOperation | null | 'unavailable'> =
      association.operationId !== null
        ? window.agentico
            .getCloneOperation(association.operationId)
            .catch(() => 'unavailable' as const)
        : window.agentico
            .listCloneOperations()
            .then(
              (list) =>
                list.operations.find(
                  (candidate) => candidate.idempotencyKey === association.idempotencyKey,
                ) ?? null,
            )
            .catch(() => 'unavailable' as const);
    void found.then((snapshot) => {
      if (seq !== cloneResolveSeq.current) return;
      if (snapshot === 'unavailable') return;
      if (snapshot === null) {
        if (association.operationId === null) {
          // A keyed lookup that found nothing proves no operation was ever
          // accepted: the association is stale, not in flight.
          setCloneAssociation(null);
          setCloneOperation(null);
          return;
        }
        // A known-id lookup that misses this instant keeps the last known
        // snapshot: the operation is merely unavailable right now.
        return;
      }
      if (association.operationId === null) {
        // A lost acceptance recovered by idempotency key: persist the
        // operation id so later refreshes resolve directly.
        setCloneAssociation({
          idempotencyKey: association.idempotencyKey,
          operationId: snapshot.id,
          adopted: association.adopted,
          startInFlight: false,
        });
      }
      setCloneOperation(snapshot);
    });
  }, []);

  // The association is tracked whether or not the clone view is open:
  // background completion adopts into this draft from any wizard step,
  // across Close, and after a restore — but only while the draft lives.
  const cloneAssociationRef = useRef(cloneAssociation);
  useEffect(() => {
    cloneAssociationRef.current = cloneAssociation;
  }, [cloneAssociation]);
  useEffect(() => {
    if (cloneAssociation === null) {
      setCloneOperation(null);
      return;
    }
    resolveCloneOperation();
    const unsub = window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      if (
        event.kind === 'resync' ||
        event.kind.startsWith('clone.') ||
        event.kind.startsWith('config')
      ) {
        resolveCloneOperation();
      }
    });
    return unsub;
  }, [cloneAssociation, resolveCloneOperation]);

  // A restored draft re-reads its catalog before applying anything
  // asynchronous; a fresh draft loads its creation defaults once. Server
  // defaults are never re-applied over a restored draft's user-owned values.
  useEffect(() => {
    if (retained?.restored === true && retained.defaultsState.phase === 'loaded') {
      refreshCatalog();
      return;
    }
    // The load identity is the mount itself: a restored draft never
    // re-applies defaults, and no later render re-triggers the load.
    loadInitialDefaults();
  }, []);

  // The live draft is captured on every render so an unmount that is not a
  // retirement (a disconnect or a server switch) retains the whole draft.
  const snapshotRef = useRef<CreationDraftState | null>(null);
  useEffect(() => {
    snapshotRef.current = {
      restored: true,
      creationKey: creationKey.current,
      defaultsState: state,
      stepIndex,
      name,
      description,
      repoSelections: [...repoSelections],
      repoQuery,
      useCurrentBranch,
      pipeline,
      checkpointOverrides: { ...checkpointOverrides },
      settingsExpanded,
      modelChoices,
      effortChoices,
      riskLevel,
      inquireness,
      exitCriteria,
      images: [...images],
      attachments: [...attachments],
      imageUploads: [...imageUploads],
      attachmentUploads: [...attachmentUploads],
      repositoryFiles: [...repositoryFiles],
      autoStart,
      folderCandidate,
      folderHoldsNoRepository,
      folderNotice,
      folderScope,
      cleanupParent,
      declinedInitializeOperations: [...declinedInitializeOperations],
      workspaceRoots: [...workspaceRoots],
      consentOpen,
      discardOpen,
      folderDraft,
      folderError,
      nameError,
      repoError,
      formError,
      catalogRefreshError,
      cloneOpen,
      cloneAssociation: cloneAssociation === null ? null : { ...cloneAssociation },
      cloneableRoots: [...cloneableRoots],
      createOpen,
      pendingCreate: pendingCreate === null ? null : { ...pendingCreate },
      pendingInitialize: pendingInitialize === null ? null : { ...pendingInitialize },
      sourceUpdateUncertainty: scopeUncertainty.map((record) => ({ ...record })),
      reviewedSources: reviewedSources === null ? null : [...reviewedSources],
      sourceChanges: [...sourceChanges],
      defaultsChanges: [...defaultsChanges],
      submission,
      creationKeyUsed: creationKeyUsed || submission !== null,
      repoEditing,
      scrollTop: scrollRef.current,
      focusId: focusIdRef.current,
    };
    if (!retiredRef.current) onDraftChange?.(snapshotRef.current);
  });
  const detachRef = useRef(onDraftDetach);
  useEffect(() => {
    detachRef.current = onDraftDetach;
  }, [onDraftDetach]);
  useEffect(
    () => () => {
      if (retiredRef.current || snapshotRef.current === null) return;
      // A detach only retains the draft when a store is listening.
      detachRef.current?.(
        retainableDraft({
          ...snapshotRef.current,
          scrollTop: scrollRef.current,
          focusId: focusIdRef.current,
        }),
      );
    },
    [],
  );

  /**
   * Presents an adoption. In the foreground (the nested view that produced
   * it is open on Describe) the row is revealed and focused. In the
   * background it is only announced, with a Show control: the step, typing
   * focus, cursor, scroll and filters stay exactly where the author left
   * them. On Confirm the updated selection must be reviewed before creating.
   */
  const adoptedInto = (key: string, text: string, foreground: boolean): void => {
    setFolderNotice(text);
    if (foreground && stepIndexRef.current === 0) {
      setFolderScope(null);
      setRepoQuery('');
      setFocusRepoKey(key);
      setCloneOpen(false);
      setCreateOpen(false);
      setRevealKey(null);
      return;
    }
    setRevealKey(key);
    setAnnouncement(text);
    if (stepIndexRef.current === 1) setSelectionReview(text);
  };

  /**
   * A usable clone success adopts into exactly this draft, once: the
   * published identity is selected under its current catalog key after the
   * catalog has refreshed to include it. An unborn result or a publication
   * without provable identity stays visible without selection, and nothing
   * is adopted by a key or path fallback.
   */
  useEffect(() => {
    if (cloneOperation === null || cloneOperation.state !== 'succeeded') return;
    if (cloneAssociation === null || cloneAssociation.adopted) return;
    // Only the draft's own associated operation adopts: a snapshot that
    // belongs to another draft or to Settings stays visible without ever
    // selecting anything here.
    if (cloneOperation.idempotencyKey !== cloneAssociation.idempotencyKey) return;
    const published = cloneOperation.published;
    if (published === undefined || published.identity === undefined) return;
    if (cloneAssociation.cancelRequested === true || cloneAssociation.leftOut === true) {
      // Cancel or leave-out ended automatic inclusion: the published
      // repository exists and stays available for a manual choice only.
      setCloneAssociation({ ...cloneAssociation, adopted: true });
      setFolderNotice(
        cloneAssociation.cancelRequested === true
          ? `${published.repoKey} finished cloning before it could be cancelled. The repository exists; select it yourself if you want it.`
          : `${published.repoKey} finished cloning. It was left out of this feature; select it yourself if you want it.`,
      );
      setRevealKey(published.repoKey);
      return;
    }
    if (!published.hasHead) return;
    const identity = published.identity;
    // Adoption requires the succeeded snapshot plus the repository still
    // being the published one and feature-ready: stream completion alone,
    // a replacement, or an unborn result never selects anything.
    const match = repositories.find(
      (repo) =>
        repo.valid &&
        repo.featureReady &&
        repo.identity !== undefined &&
        sameRepoIdentity(repo.identity, identity),
    );
    if (match === undefined || match.identity === undefined) return;
    const matchIdentity = match.identity;
    // The association has served its purpose: retiring it with the adoption
    // makes the exactly-once guarantee structural — no later invalidation
    // can reselect, and the clone view is free to start a fresh clone.
    setCloneAssociation(null);
    if (repoSelections.length >= REPOSITORY_LIMIT) {
      setFolderNotice(
        `Cloned ${match.name}, but this feature already has ${REPOSITORY_LIMIT} repositories. Remove one to add it.`,
      );
      setRevealKey(match.name);
      return;
    }
    setRepoSelections((current) =>
      current.some((selection) => sameRepoIdentity(selection.identity, matchIdentity))
        ? current
        : [...current, { key: match.name, identity: matchIdentity }],
    );
    setRepoError(null);
    adoptedInto(match.name, `Cloned ${match.name} and selected it.`, cloneOpen);
  }, [cloneOperation, cloneAssociation, repositories]);

  /**
   * A picker-initiated creation adopts into exactly this draft, once: the
   * pending marker is recorded before the request flies, and once the
   * server-resolved identity returns, the repository is selected under its
   * current catalog key after the catalog has refreshed to include it. A
   * result without provable identity never selects anything, and a
   * discarded draft (or a server switch that remounts the sheet) can never
   * adopt a late completion.
   */
  const serverKeyRef = useRef<string | null>(serverKey);
  const serverGenerationRef = useRef(0);
  // The connected server's display name anchors the update impact copy and
  // refusals to the server that actually owns the repository.
  const serverLabel = serverLabelFor(connection);
  useEffect(() => {
    if (serverKeyRef.current !== serverKey) {
      serverGenerationRef.current += 1;
      initializeRequestSeq.current += 1;
      setPendingInitialize(null);
      setInitializeError(null);
      // An in-flight update belongs to the originating server: its late
      // result is discarded by the request fence, so its outcome is unknown
      // and is retained as a record keyed to that server — never as a
      // notice that speaks for another server's repositories. The record
      // replays whenever its server is connected again.
      if (sourceUpdate.phase === 'active') {
        const record = sourceUpdate.record;
        setUpdateUncertainty((records) => [
          ...withoutUncertaintyFor(records, record.identity),
          record,
        ]);
      }
      sourceUpdateActiveRef.current = false;
      setSourceUpdate({ phase: 'idle' });
      setUpdateNotices([]);
      // Returning to a server with retained uncertainty re-triggers its
      // settlement reads.
      setReconcileRevision((revision) => revision + 1);
    }
    serverKeyRef.current = serverKey;
  }, [serverKey, sourceUpdate]);

  useEffect(() => {
    const repositories = reconciledSelections.flatMap((selection) =>
      selection.status === 'selected'
        ? [{ repoKey: selection.key, identity: selection.identity }]
        : [],
    );
    const request = ++sourceRequestSeq.current;
    if (repositories.length === 0 || unresolvedSelections.length > 0) {
      setSourceState({ phase: 'idle' });
      return;
    }
    const requestedServer = serverKey;
    setSourceState({ phase: 'loading' });
    void window.agentico
      .inspectRepositorySources({
        mode: useCurrentBranch ? 'current' : 'default',
        repositories,
      })
      .then(
        (value) => {
          if (sourceRequestSeq.current === request && serverKeyRef.current === requestedServer) {
            setSourceState({ phase: 'loaded', value });
          }
        },
        (error: unknown) => {
          if (sourceRequestSeq.current === request && serverKeyRef.current === requestedServer) {
            setSourceState({ phase: 'error', error: parseIpcError(error) });
          }
        },
      );
  }, [
    reconciledSelections,
    serverKey,
    sourceRefreshRevision,
    unresolvedSelections.length,
    useCurrentBranch,
  ]);

  // Origin checks follow the same selection contract as local sources: the
  // request repeats whenever the selection, shared mode, or server changes,
  // plus one-shot refreshes (Check again) and poll ticks while rows are still
  // checking. A selection/mode/server change invalidates the previous
  // comparisons immediately so a late reply can never label the new
  // selection; refresh keys are consumed by exactly one request.
  useEffect(() => {
    const repositories = reconciledSelections.flatMap((selection) =>
      selection.status === 'selected'
        ? [{ repoKey: selection.key, identity: selection.identity }]
        : [],
    );
    const request = ++originRequestSeq.current;
    if (repositories.length === 0 || unresolvedSelections.length > 0) {
      originRefreshKeys.current = new Set();
      originContextRef.current = null;
      setOriginState({ phase: 'idle' });
      return;
    }
    const contextKey = `${serverKey ?? ''}|${useCurrentBranch ? 'current' : 'default'}|${repositories
      .map((repository) => repository.repoKey)
      .sort()
      .join(',')}`;
    if (originContextRef.current !== contextKey) {
      originContextRef.current = contextKey;
      setOriginState({ phase: 'idle' });
    }
    const refresh = [...originRefreshKeys.current];
    originRefreshKeys.current = new Set();
    const requestedServer = serverKey;
    void window.agentico
      .checkRepositoryOriginStatus({
        mode: useCurrentBranch ? 'current' : 'default',
        repositories,
        ...(refresh.length === 0 ? {} : { refresh }),
      })
      .then(
        (value) => {
          if (originRequestSeq.current === request && serverKeyRef.current === requestedServer) {
            setOriginState({ phase: 'loaded', value });
          }
        },
        (error: unknown) => {
          if (originRequestSeq.current === request && serverKeyRef.current === requestedServer) {
            setOriginState({ phase: 'error', error: parseIpcError(error) });
          }
        },
      );
  }, [
    reconciledSelections,
    serverKey,
    unresolvedSelections.length,
    useCurrentBranch,
    originRefreshRevision,
    originPollTick,
  ]);

  // Poll while any selected row is still checking. The server bounds every
  // attempt with its own deadline, so polling always stops once rows settle.
  useEffect(() => {
    if (originState.phase !== 'loaded') return;
    if (!originState.value.repositories.some((row) => row.status === 'checking')) return;
    const timer = setTimeout(() => setOriginPollTick((tick) => tick + 1), 1500);
    return () => clearTimeout(timer);
  }, [originState]);

  // Check again queues one repository for the next origin request; the
  // revision re-runs the effect, which consumes the queue as a one-shot
  // refresh so the server starts a fresh attempt instead of serving its
  // completed result.
  const requestOriginRecheck = useCallback((repoKey: string) => {
    originRefreshKeys.current = new Set([...originRefreshKeys.current, repoKey]);
    setOriginRefreshRevision((revision) => revision + 1);
  }, []);

  /**
   * Splices one server-resolved status row into the loaded origin snapshot,
   * replacing the row's previous comparison. Used only for a typed stale
   * refusal, whose fresh status row is the comparison the user should see
   * next; the mutation itself is never retried automatically.
   */
  const mergeOriginStatusRow = useCallback(
    (repoKey: string, status: RepositoryOriginStatusSnapshot | undefined) => {
      if (status === undefined) return;
      setOriginState((current) =>
        current.phase === 'loaded'
          ? {
              phase: 'loaded',
              value: {
                repositories: current.value.repositories.map((row) =>
                  row.repoKey === repoKey ? status : row,
                ),
              },
            }
          : current,
      );
    },
    [],
  );

  /**
   * Records one update attempt as outcome-unknown, keyed to its originating
   * server and repository identity. At most one unsettled record exists per
   * repository: a newer attempt for the same repository replaces it.
   */
  const recordUncertainty = useCallback((record: SourceUpdateUncertainty) => {
    setUpdateUncertainty((records) => [...withoutUncertaintyFor(records, record.identity), record]);
  }, []);

  /**
   * The per-row Update from origin action. The request carries the displayed
   * expectations unchanged; a definitive success or no-op refreshes the local
   * source and the comparison, a typed refusal merges its fresh status row
   * and leaves a warning for an explicit new action, and a definitive
   * canonical rejection is preserved as a warning that never blocks
   * submission of a still-valid local source. A result that never
   * definitively arrives from the originating server — a lost response, a
   * timeout, a server switch, or a server that proved nothing either way —
   * records uncertainty instead: the source stays unacceptable until a
   * settlement read on that server establishes the branch's state.
   */
  const requestSourceUpdate = useCallback(
    (row: RepositoryOriginStatusSnapshot) => {
      const target = updateTargetFor(row);
      if (target === null || sourceUpdateActiveRef.current) return;
      const identity = row.identity;
      const startServerKey = serverKeyRef.current;
      const label = serverLabel;
      const record: SourceUpdateUncertainty = {
        serverKey: startServerKey,
        repoKey: row.repoKey,
        identity,
        mode: target.request.mode,
        branch: target.branch,
        originBranch: target.originBranch,
        expectedLocalSha: target.request.expectedLocalSha,
        expectedOriginSha: target.request.expectedOriginSha,
        checkoutHeadRef: target.request.checkoutHeadRef,
        checkoutHeadSha: target.request.checkoutHeadSha,
        attempt: ++sourceUpdateAttemptRef.current,
      };
      sourceUpdateActiveRef.current = true;
      const settle = (): void => {
        sourceUpdateActiveRef.current = false;
      };
      setSourceUpdate({ phase: 'active', record });
      setUpdateNotices((current) => withoutNoticesFor(current, identity));
      void window.agentico.updateRepositorySource(target.request).then(
        (result) => {
          // A completion from another server (or after a remount) is not
          // this draft's result: the new server's UI stays untouched, and
          // the attempt's outcome is unknown on the originating server.
          if (serverKeyRef.current !== startServerKey) {
            settle();
            recordUncertainty(record);
            return;
          }
          settle();
          setSourceUpdate((current) =>
            current.phase === 'active' && current.record.attempt === record.attempt
              ? { phase: 'idle' }
              : current,
          );
          if (result.result === 'updated' || result.result === 'already_up_to_date') {
            setUpdateNotices((current) => [
              ...withoutNoticesFor(current, identity),
              {
                repoKey: row.repoKey,
                identity,
                tone: 'success',
                text: updateSuccessText(result, target, label),
              },
            ]);
            // The definitive result refreshes the selected local source and
            // the comparison; the server's exact-start contract accepts the
            // updated local SHA on a later submission.
            setSourceRefreshRevision((revision) => revision + 1);
            requestOriginRecheck(row.repoKey);
            return;
          }
          setUpdateNotices((current) => [
            ...withoutNoticesFor(current, identity),
            {
              repoKey: row.repoKey,
              identity,
              tone: 'warning',
              text: updateRefusalText(result, target, label),
            },
          ]);
          mergeOriginStatusRow(row.repoKey, result.status);
        },
        (err: unknown) => {
          if (serverKeyRef.current !== startServerKey) {
            settle();
            recordUncertainty(record);
            return;
          }
          settle();
          setSourceUpdate((current) =>
            current.phase === 'active' && current.record.attempt === record.attempt
              ? { phase: 'idle' }
              : current,
          );
          const parsed = parseIpcError(err);
          if (isUncertainUpdateError(parsed)) {
            // The server proved nothing either way (or the response never
            // arrived): never a warning that reads as failure, and never an
            // assumed rollback — the source is unacceptable until settled.
            recordUncertainty(record);
            return;
          }
          setUpdateNotices((current) => [
            ...withoutNoticesFor(current, identity),
            {
              repoKey: row.repoKey,
              identity,
              tone: 'warning',
              text: updateErrorText(target, parsed, label),
            },
          ]);
        },
      );
    },
    [serverLabel, requestOriginRecheck, mergeOriginStatusRow, recordUncertainty],
  );

  /**
   * Applies one settlement outcome: the record retires (its source is
   * acceptable again), the observation becomes the row's notice, and a
   * target or changed observation refreshes the local source and the
   * comparison for an explicit next action. A settlement never retries the
   * mutation and never rolls the branch back.
   */
  const applyReconcileResult = useCallback(
    (record: SourceUpdateUncertainty, result: RepositorySourceReconcileResult) => {
      setUpdateUncertainty((records) => withoutUncertaintyFor(records, record.identity));
      setUpdateNotices((current) => [
        ...withoutNoticesFor(current, record.identity),
        reconcileNoticeText(result, record, serverLabelFor(connection)),
      ]);
      if (result.outcome === 'original_tip_remains') {
        // The displayed comparison is still truthful (nothing moved); only
        // the local source is re-read so continuation is warning-based.
        setSourceRefreshRevision((revision) => revision + 1);
        return;
      }
      setSourceRefreshRevision((revision) => revision + 1);
      requestOriginRecheck(record.repoKey);
    },
    [connection, requestOriginRecheck],
  );

  /**
   * Applies one settlement refusal: a definitive rejection (a replaced
   * repository) retires the record as a warning that requires reselection;
   * anything else — including the server's own unprovability — keeps the
   * outcome unknown, never a proved failure, and a later trigger (Check
   * again, reconnect, remount) retries the read.
   */
  const applyReconcileError = useCallback(
    (record: SourceUpdateUncertainty, error: CanonicalError) => {
      if (!isUnsettledReconcileError(error)) {
        setUpdateUncertainty((records) => withoutUncertaintyFor(records, record.identity));
        setUpdateNotices((current) => [
          ...withoutNoticesFor(current, record.identity),
          {
            repoKey: record.repoKey,
            identity: record.identity,
            tone: 'warning',
            text: reconcileErrorText(record, error, serverLabelFor(connection)),
          },
        ]);
      }
    },
    [connection],
  );

  // Settlement reads: one at a time, only for records that belong to the
  // currently connected server, fenced by that server identity. Failure
  // keeps the record; nothing here retries automatically — a new trigger
  // (Check again, a server switch back, a remount) re-runs the effect.
  useEffect(() => {
    const pending = updateUncertainty.filter((record) => record.serverKey === serverKey);
    const record = pending[0];
    if (record === undefined || reconcileInFlightRef.current) return;
    const startServerKey = serverKey;
    reconcileInFlightRef.current = true;
    const settle = (): void => {
      reconcileInFlightRef.current = false;
    };
    void window.agentico.reconcileSourceUpdate(uncertaintyRequestFor(record)).then(
      (result) => {
        // A settlement from another server never applies here; the record
        // stays unknown until its own server is connected again.
        if (serverKeyRef.current !== startServerKey) {
          settle();
          return;
        }
        settle();
        applyReconcileResult(record, result);
      },
      (err: unknown) => {
        if (serverKeyRef.current !== startServerKey) {
          settle();
          return;
        }
        settle();
        applyReconcileError(record, parseIpcError(err));
      },
    );
  }, [updateUncertainty, serverKey, reconcileRevision, applyReconcileResult, applyReconcileError]);

  const handleCreate = useCallback(
    (input: CreateRepositoryStartInput) => {
      const startServerKey = serverKeyRef.current;
      // The marker precedes the flight: a lost response still adopts from
      // the refreshed catalog, and closing the view never discards it.
      setPendingCreate({ idempotencyKey: input.idempotencyKey, identity: null });
      return window.agentico.createRepository(input).then(
        (result) => {
          // A completion from another server (or after a remount) is not
          // this draft's result: the new server's UI stays untouched.
          if (serverKeyRef.current !== startServerKey) {
            return result;
          }
          if (result.identity !== undefined) {
            setPendingCreate({ idempotencyKey: input.idempotencyKey, identity: result.identity });
          } else {
            // No provable identity (a replayed success whose destination
            // was replaced): visible success, never adopted by key or path.
            setPendingCreate(null);
            setFolderNotice(`Created ${result.repoKey}; select it from the list once it appears.`);
          }
          // The catalog refresh reconciles the new repository (and every
          // selection) by identity; adoption follows from it.
          refreshCatalog();
          return result;
        },
        (err: unknown) => {
          if (serverKeyRef.current !== null && serverKeyRef.current === startServerKey) {
            // The attempt is over for this draft; the form keeps its
            // inputs and shows the canonical rejection.
            setPendingCreate(null);
          }
          throw err;
        },
      );
    },
    [refreshCatalog],
  );

  useEffect(() => {
    if (pendingCreate === null || pendingCreate.identity === null) return;
    const identity = pendingCreate.identity;
    // Adoption requires the published repository to still be the published
    // one and feature-ready in the authoritative catalog.
    const match = repositories.find(
      (repo) =>
        repo.valid &&
        repo.featureReady &&
        repo.identity !== undefined &&
        sameRepoIdentity(repo.identity, identity),
    );
    if (match === undefined || match.identity === undefined) return;
    // Exactly-once is structural: the marker retires with the adoption.
    setPendingCreate(null);
    if (!selectDiscovered(match)) return;
    adoptedInto(match.name, `Created ${match.name} and selected it.`, createOpen);
  }, [pendingCreate, repositories]);

  /**
   * The shared explicit-initialization action, used by both picker entry
   * points: the unborn clone-success offer and the later opt-in beside an
   * unborn catalog row. The pending marker is recorded before the request
   * flies (it also suppresses duplicate actions for that repository); a
   * completion from another server is discarded silently, and a rejection
   * is reconciled by a fresh authoritative read — never by repeating the
   * mutation. Both result values are successes; adoption follows from the
   * refreshed catalog.
   */
  const handleInitialize = useCallback(
    (target: { repoKey: string; identity: RepositoryIdentity; path: string }) => {
      const startServerKey = serverKeyRef.current;
      const startServerGeneration = serverGenerationRef.current;
      const requestSeq = ++initializeRequestSeq.current;
      const isCurrentRequest = (): boolean =>
        requestSeq === initializeRequestSeq.current &&
        startServerGeneration === serverGenerationRef.current &&
        startServerKey === serverKeyRef.current;
      const reconcile = (
        identity: RepositoryIdentity,
        resultRepoKey: string,
        failure: CanonicalError | null,
      ): void => {
        void window.agentico.getReadiness().then(
          (snapshot) => {
            if (!isCurrentRequest()) return;
            applyCatalogSnapshot(snapshot);
            const ready = snapshot.repositories.some(
              (repo) =>
                repo.valid &&
                repo.featureReady &&
                repo.identity !== undefined &&
                sameRepoIdentity(repo.identity, identity),
            );
            if (ready) {
              setInitializeError(null);
              setPendingInitialize({ repoKey: resultRepoKey, identity });
              return;
            }
            setPendingInitialize(null);
            if (failure !== null) {
              setInitializeError(failure);
            } else {
              setFolderNotice(
                `Initialized ${resultRepoKey}, but the repository changed or is no longer available. Reselect it from the current list.`,
              );
            }
          },
          (readError: unknown) => {
            if (!isCurrentRequest()) return;
            // The outcome is still uncertain. Keep the identity-bound
            // marker so another mutation cannot be offered until a later
            // authoritative catalog refresh can prove adoption.
            setPendingInitialize({ repoKey: resultRepoKey, identity });
            setInitializeError(failure ?? parseIpcError(readError));
          },
        );
      };
      setPendingInitialize({ repoKey: target.repoKey, identity: null });
      setInitializeError(null);
      return window.agentico
        .initializeRepository({
          repoKey: target.repoKey,
          identity: target.identity,
          path: target.path,
          consent: true,
        })
        .then(
          (result) => {
            // A completion from another server (or after a remount) is not
            // this draft's result: the new server's UI stays untouched.
            if (!isCurrentRequest()) {
              return result;
            }
            if (result.identity !== undefined) {
              reconcile(result.identity, result.repoKey, null);
            } else {
              // No provable identity: visible success, never adopted by
              // key or path.
              setPendingInitialize(null);
              setFolderNotice(
                `Initialized ${result.repoKey}; select it from the list once it appears.`,
              );
            }
            return result;
          },
          (err: unknown) => {
            if (serverKeyRef.current !== null && isCurrentRequest()) {
              // The attempt is over for this draft; the canonical
              // rejection stays scoped to the repository action.
              const parsed = parseIpcError(err);
              // A lost response is reconciled through a fresh
              // authoritative read; the mutation is never repeated
              // automatically.
              if (parsed.code !== 'E_SERVER_SWITCHED') {
                reconcile(target.identity, target.repoKey, parsed);
              } else {
                setPendingInitialize(null);
              }
            }
            throw err;
          },
        );
    },
    [applyCatalogSnapshot],
  );

  /** Duplicate initialize actions for one repository are suppressed while pending. */
  const initializeSuppressed = useCallback(
    (repo: RepositoryState): boolean => {
      if (pendingInitialize === null) return false;
      if (pendingInitialize.identity === null) return pendingInitialize.repoKey === repo.name;
      return (
        repo.identity !== undefined && sameRepoIdentity(pendingInitialize.identity, repo.identity)
      );
    },
    [pendingInitialize],
  );

  /**
   * A picker-initiated initialization adopts into exactly this draft,
   * once: the pending marker carries the server-resolved identity of the
   * refreshed repository, and the repository is selected under its current
   * catalog key only after current readiness proves the same repository
   * feature-ready. The historical clone record may still report its
   * publication as unborn — that flag never blocks adoption.
   */
  useEffect(() => {
    if (pendingInitialize === null || pendingInitialize.identity === null) return;
    const identity = pendingInitialize.identity;
    const match = repositories.find(
      (repo) =>
        repo.valid &&
        repo.featureReady &&
        repo.identity !== undefined &&
        sameRepoIdentity(repo.identity, identity),
    );
    if (match === undefined || match.identity === undefined) return;
    // Exactly-once is structural: the marker retires with the adoption.
    setPendingInitialize(null);
    // The terminal clone association is historical once its repository is
    // initialized and adopted. Retire it so a later Clone action opens a
    // fresh form instead of reviving the unborn success card.
    setCloneAssociation(null);
    setInitializeExpandedKey(null);
    if (!selectDiscovered(match)) return;
    // A deliberate opt-in is the author's own foreground action.
    adoptedInto(match.name, `Initialized ${match.name} and selected it.`, true);
  }, [pendingInitialize, repositories]);

  /**
   * The initialize offer for the associated unborn clone success. The
   * historical publication flag drives visibility; the pending state and
   * the draft adoption stay with this sheet.
   */
  const cloneInitializeOffer = useMemo<InitializeOfferController | null>(() => {
    if (cloneOperation === null || cloneOperation.state !== 'succeeded') return null;
    const published = cloneOperation.published;
    if (published === undefined || published.hasHead) return null;
    const identity = published.identity;
    if (identity === undefined) return null;
    if (declinedInitializeOperations.has(cloneOperation.id)) return null;
    const pending =
      pendingInitialize !== null &&
      (pendingInitialize.identity === null
        ? pendingInitialize.repoKey === published.repoKey
        : sameRepoIdentity(pendingInitialize.identity, identity));
    return {
      pending,
      error: initializeError,
      onInitialize: () => {
        // The rejection is already surfaced as the scoped offer error;
        // this catch only keeps the discarded promise quiet.
        void handleInitialize({ repoKey: published.repoKey, identity, path: published.path }).catch(
          () => undefined,
        );
      },
      onDecline: () =>
        setDeclinedInitializeOperations((current) => new Set([...current, cloneOperation.id])),
    };
  }, [
    cloneOperation,
    declinedInitializeOperations,
    pendingInitialize,
    initializeError,
    handleInitialize,
  ]);

  /**
   * Pending row focus lands only while the picker step is actually visible,
   * so an adoption that completes elsewhere never steals focus.
   */
  useEffect(() => {
    if (focusRepoKey === null || cloneOpen || createOpen || stepIndex !== 0) return;
    // A compact narrow summary opens the picker so the row can take focus.
    if (narrow && !repoEditing) {
      setRepoEditing(true);
      return;
    }
    const group = repoGroupRef.current;
    if (group === null) return;
    const row = Array.from(group.querySelectorAll<HTMLElement>('[data-repo-key]'))
      .find((candidate) => candidate.dataset.repoKey === focusRepoKey)
      ?.querySelector('.creation-sheet__row-control');
    if (!(row instanceof HTMLInputElement)) return;
    (row as HTMLInputElement).focus();
    setFocusRepoKey(null);
  }, [
    focusRepoKey,
    cloneOpen,
    createOpen,
    stepIndex,
    repositories,
    repoQuery,
    narrow,
    repoEditing,
  ]);

  const browseButtonRef = useRef<HTMLButtonElement | null>(null);
  const folderPathRef = useRef<HTMLInputElement | null>(null);
  const scopeHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const folderBusyRef = useRef(false);
  const computer = computerLabel(connection);

  /**
   * Selects one discovered repository into this draft, once, without
   * replacing earlier choices or exceeding the selection limit.
   */
  const selectDiscovered = (repo: RepositoryState): boolean => {
    const identity = repo.identity;
    if (identity === undefined || repositoryBlocker(repo) !== null) return false;
    if (repoSelections.some((selection) => sameRepoIdentity(selection.identity, identity))) {
      return true;
    }
    if (repoSelections.length >= REPOSITORY_LIMIT) {
      setFolderNotice(
        `This feature already has ${REPOSITORY_LIMIT} repositories. Remove one to add ${repo.name}.`,
      );
      return false;
    }
    setRepoSelections((current) =>
      current.some((selection) => sameRepoIdentity(selection.identity, identity))
        ? current
        : [...current, { key: repo.name, identity }],
    );
    setRepoError(null);
    return true;
  };

  /**
   * Applies fresh discovery for a folder the author chose: exactly one
   * usable result is selected once; anything else is shown in place, scoped
   * to the folder, for the author to choose. Unavailable or unverified
   * results say why and never claim selection.
   */
  const presentFolderDiscovery = (
    folder: string,
    discovered: readonly RepositoryState[],
    origin: 'local' | 'remote',
  ): void => {
    const discovery = classifyFolderDiscovery(discovered, folder);
    setFolderActionError(null);
    setFolderUnclear(null);
    setRevealKey(null);
    if (discovery.kind === 'none') {
      setFolderScope(null);
      setFolderHoldsNoRepository(true);
      setFolderNotice(
        origin === 'local'
          ? `Added ${folder} as a workspace root, but it holds no git repository yet.`
          : `The server lists no repository at or below ${folder}.`,
      );
      return;
    }
    setFolderHoldsNoRepository(false);
    if (origin === 'local') setFolderCandidate(null);
    setFolderScope(folder);
    const verb = origin === 'local' ? 'Added' : 'Found';
    switch (discovery.kind) {
      case 'single-ready': {
        const selected = selectDiscovered(discovery.repository);
        if (selected) {
          setFolderNotice(`${verb} ${discovery.repository.name} and selected it.`);
          setFocusRepoKey(discovery.repository.name);
        }
        return;
      }
      case 'single-unborn':
        setFolderNotice(
          `${verb} ${discovery.repository.name}, but it has no commits yet. Create its initial commit to use it, or choose another repository.`,
        );
        setInitializeExpandedKey(discovery.repository.name);
        return;
      case 'single-blocked':
        setFolderNotice(
          `${verb} ${discovery.repository.name}, but it can’t be selected: ${discovery.reason}`,
        );
        return;
      case 'several':
        setFolderNotice(
          `${verb} ${discovery.repositories.length} repositories in ${folder}. Choose the ones this feature needs.`,
        );
        requestAnimationFrame(() => scopeHeadingRef.current?.focus());
        return;
    }
  };

  const folderSave = useReviewedFolderSave({
    connection,
    onSaved: (snapshot, path) => {
      setCatalogRefreshError(null);
      applyCatalogSnapshot(snapshot);
      presentFolderDiscovery(path, snapshot.repositories, 'local');
    },
  });

  // A review belongs to the server it was opened on: a switch drops it
  // before it could save the path anywhere else.
  const reviewServerRef = useRef(serverKey);
  useEffect(() => {
    if (reviewServerRef.current === serverKey) return;
    reviewServerRef.current = serverKey;
    if (folderCandidate !== null && !folderHoldsNoRepository) {
      setFolderCandidate(null);
      folderSave.reset();
    }
  }, [serverKey, folderCandidate, folderHoldsNoRepository, folderSave]);

  const browseDirectory = async (): Promise<void> => {
    const startKey = serverKey;
    try {
      const picked = await window.agentico.pickWorkspaceDirectory();
      if (serverKeyRef.current !== startKey) return;
      // Cancelling the picker keeps every earlier input and selection.
      if (picked.path === null) return;
      folderSave.reset();
      setFolderCandidate(picked.path);
      setFolderHoldsNoRepository(false);
      setFolderActionError(null);
      setFolderNotice('');
    } catch (err) {
      setFormError(parseIpcError(err));
    }
  };

  const cancelFolderReview = (): void => {
    folderSave.reset();
    setFolderCandidate(null);
    setFolderHoldsNoRepository(false);
    setFolderActionError(null);
    requestAnimationFrame(() => browseButtonRef.current?.focus());
  };

  /**
   * Remote lookup: the typed path is matched against the server's fresh,
   * authorized catalog — the folder itself and everything below it at
   * directory boundaries. Nothing is sent as a mutation and roots never
   * change: they belong to the server administrator.
   */
  const findTypedFolder = (): void => {
    if (folderBusyRef.current) return;
    const checked = checkServerPath(folderDraft);
    if (!checked.ok) {
      setFolderError(checked.message);
      folderPathRef.current?.focus();
      return;
    }
    const folder = checked.path;
    const startKey = serverKey;
    folderBusyRef.current = true;
    setFolderPending(true);
    setFolderError(null);
    setFolderActionError(null);
    setFolderNotice('');
    void window.agentico.getReadiness().then(
      (snapshot) => {
        folderBusyRef.current = false;
        setFolderPending(false);
        if (serverKeyRef.current !== startKey) return;
        setCatalogRefreshError(null);
        applyCatalogSnapshot(snapshot);
        setFolderCandidate(folder);
        presentFolderDiscovery(folder, snapshot.repositories, 'remote');
      },
      (err: unknown) => {
        folderBusyRef.current = false;
        setFolderPending(false);
        if (serverKeyRef.current !== startKey) return;
        // A failed read never implies an empty folder.
        setFolderActionError(parseIpcError(err));
      },
    );
  };

  /** Leaves the folder-scoped list, restoring the earlier search. */
  const showAllRepositories = (): void => {
    setFolderScope(null);
    setRevealKey(null);
  };

  /** Reveals a background adoption on request: never on its own. */
  const revealRepository = (key: string): void => {
    setFolderScope(null);
    setRepoQuery('');
    setRevealKey(null);
    setFocusRepoKey(key);
  };

  /**
   * Server-owned `git init` after one explicit confirmation. The sequence
   * (temporary parent, initialization, removal, fresh read) lives in
   * folderInitialization; here only the verified target is selected, and a
   * cleanup that cannot be proved stays visible instead of being retried.
   */
  const initializeFolder = async (): Promise<void> => {
    const folder = folderCandidate;
    if (folder === null || folderBusyRef.current) return;
    folderBusyRef.current = true;
    const startKey = serverKey;
    setFolderPending(true);
    setFolderActionError(null);
    setFolderUnclear(null);
    try {
      const outcome = await initializeLocalFolder(folder);
      if (serverKeyRef.current !== startKey) return;
      if (outcome.snapshot !== null) {
        setCatalogRefreshError(null);
        applyCatalogSnapshot(outcome.snapshot);
      }
      if (outcome.cleanup.kind === 'unverified') setCleanupParent(outcome.cleanup.parent);
      if (outcome.result === 'failed') {
        setFolderActionError(outcome.error);
        return;
      }
      if (outcome.result === 'unclear') {
        setFolderUnclear(folder);
        setFolderNotice(
          `Agentico couldn’t confirm whether ${folder} was initialized. Refresh before trying anything else.`,
        );
        return;
      }
      const repo =
        outcome.snapshot === null ? undefined : repositoryAt(outcome.snapshot.repositories, folder);
      setFolderHoldsNoRepository(false);
      setFolderCandidate(null);
      if (repo === undefined) {
        setFolderUnclear(folder);
        setFolderNotice('Initialized the folder; the runtime has not discovered it yet. Refresh.');
        return;
      }
      setFolderScope(folder);
      // Only the verified target itself is ever selected — never a sibling
      // the temporary parent exposed, nor a same-name replacement.
      if (repositoryBlocker(repo) === null && selectDiscovered(repo)) {
        setFolderNotice(`Initialized ${repo.name} and selected it.`);
        setFocusRepoKey(repo.name);
      } else {
        setFolderNotice(
          `Initialized ${repo.name}, but it can’t be selected yet: ${repositoryBlocker(repo) ?? ''}`,
        );
      }
    } finally {
      folderBusyRef.current = false;
      setConsentOpen(false);
      setFolderPending(false);
    }
  };

  /** Re-reads current state after an unclear outcome; never repeats the write. */
  const refreshUnclearFolder = (): void => {
    const folder = folderUnclear;
    if (folder === null || folderBusyRef.current) return;
    folderBusyRef.current = true;
    setFolderPending(true);
    const startKey = serverKey;
    void window.agentico.getReadiness().then(
      (snapshot) => {
        folderBusyRef.current = false;
        setFolderPending(false);
        if (serverKeyRef.current !== startKey) return;
        setCatalogRefreshError(null);
        applyCatalogSnapshot(snapshot);
        setFolderUnclear(null);
        presentFolderDiscovery(folder, snapshot.repositories, remoteServer ? 'remote' : 'local');
      },
      (err: unknown) => {
        folderBusyRef.current = false;
        setFolderPending(false);
        if (serverKeyRef.current !== startKey) return;
        setFolderActionError(parseIpcError(err));
      },
    );
  };

  /** Check again / Remove for a temporary parent whose removal was not proved. */
  const settleCleanup = (remove: boolean): void => {
    const parent = cleanupParent;
    if (parent === null || cleanupPending) return;
    setCleanupPending(true);
    void (remove ? removeTemporaryParent(parent) : recheckTemporaryParent(parent)).then(
      (status) => {
        setCleanupPending(false);
        if (status.kind === 'removed') {
          setCleanupParent(null);
          refreshCatalog();
        }
      },
    );
  };

  type FocusTarget =
    'name' | 'description' | 'repos' | 'confirm' | 'exit' | 'form' | 'outcome' | 'changes';
  const [focusRequest, setFocusRequest] = useState<{ target: FocusTarget; seq: number } | null>(
    null,
  );
  const focusSeq = useRef(0);
  /** Focus lands once the step that holds the target has rendered. */
  const requestFocus = useCallback((target: FocusTarget) => {
    focusSeq.current += 1;
    setFocusRequest({ target, seq: focusSeq.current });
  }, []);
  const defaultsChangesRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (focusRequest === null) return;
    const { target } = focusRequest;
    const element: HTMLElement | null =
      target === 'name'
        ? nameRef.current
        : target === 'description'
          ? document.getElementById('feature-description')
          : target === 'repos'
            ? repoGroupRef.current
            : target === 'confirm'
              ? confirmHeadingRef.current
              : target === 'exit'
                ? exitCriteriaRef.current
                : target === 'outcome'
                  ? outcomeRef.current
                  : target === 'changes'
                    ? defaultsChangesRef.current
                    : formErrorRef.current;
    if (element === null) return;
    element.focus();
    setFocusRequest(null);
  }, [focusRequest, stepIndex, settingsExpanded, repoEditing, submission, defaultsChanges]);

  // Once the defaults first render: a fresh sheet focuses Name; a restored
  // one returns to its scroll offset and its focused control, or the
  // logical start of its step. Nested dialogs keep their own initial focus.
  const initialFocusDone = useRef(false);
  useLayoutEffect(() => {
    if (initialFocusDone.current || state.phase !== 'loaded') return;
    initialFocusDone.current = true;
    if (bodyRef.current !== null && scrollRef.current > 0) {
      bodyRef.current.scrollTop = scrollRef.current;
    }
    if (discardOpen || consentOpen || cloneOpen || createOpen) return;
    const restoredId = focusIdRef.current;
    const restored = restoredId === null ? null : document.getElementById(restoredId);
    if (restored !== null && sheetRef.current?.contains(restored) === true) {
      restored.focus({ preventScroll: true });
      return;
    }
    if (submission !== null) outcomeRef.current?.focus({ preventScroll: true });
    else if (stepIndex === 1) confirmHeadingRef.current?.focus({ preventScroll: true });
    else nameRef.current?.focus({ preventScroll: true });
  }, [state.phase]);
  // Name renders while defaults load, so a fresh sheet focuses it at once —
  // after the modal hook has recorded the opener to restore on close.
  useEffect(() => {
    if (initialFocusDone.current || state.phase !== 'loading') return;
    initialFocusDone.current = true;
    nameRef.current?.focus({ preventScroll: true });
  }, []);

  /**
   * Validates Describe, marking every invalid field and focusing the first
   * in reading order: Name, Description, then repositories.
   */
  const validateDescribe = (): boolean => {
    const nextName =
      name.trim() === ''
        ? 'Enter a feature name.'
        : name.length > NAME_LIMIT
          ? `Use ${NAME_LIMIT} characters or fewer.`
          : null;
    const nextDescription =
      description.length > DESCRIPTION_LIMIT
        ? `Shorten the description to ${DESCRIPTION_LIMIT.toLocaleString('en-US')} characters or fewer.`
        : null;
    let nextRepo: string | null = null;
    if (hasUnresolvedSelection(reconciledSelections)) {
      nextRepo =
        'Resolve or remove the repositories marked as needing reselection before continuing.';
    } else if (selectedKeys.length === 0) {
      nextRepo = 'Select at least one repository.';
    } else if (selectedKeys.length > REPOSITORY_LIMIT) {
      nextRepo = `Select at most ${REPOSITORY_LIMIT} repositories.`;
    } else if (sourceState.phase !== 'loaded') {
      nextRepo =
        sourceState.phase === 'loading'
          ? 'Wait for the selected repository sources to finish loading.'
          : 'Refresh or reselect repositories whose local source could not be resolved.';
    }
    setNameError(nextName);
    setDescriptionError(nextDescription);
    setRepoError(nextRepo);
    if (nextRepo !== null) setRepoEditing(true);
    const first: FocusTarget | null =
      nextName !== null
        ? 'name'
        : nextDescription !== null
          ? 'description'
          : nextRepo !== null
            ? 'repos'
            : null;
    if (first === null) return true;
    setStepIndex(0);
    requestFocus(first);
    return false;
  };

  const goToConfirm = (): void => {
    if (!frozen && !validateDescribe()) return;
    setStepIndex(1);
    setSelectionReview(null);
    if (!frozen) {
      setSourceChanges([]);
      setReviewedSources(
        sourceState.phase === 'loaded' ? [...sourceState.value.repositories] : null,
      );
    }
    setAnnouncement('Step 2 of 2, Confirm.');
    requestFocus('confirm');
  };

  const goToDescribe = (focus: FocusTarget = 'name'): void => {
    setStepIndex(0);
    setAnnouncement('Step 1 of 2, Describe.');
    // Back reveals a repository adopted while confirming.
    if (revealKey !== null) {
      revealRepository(revealKey);
      return;
    }
    // A repository row waiting for focus (an adoption) takes precedence.
    if (focusRepoKey === null) requestFocus(focus);
  };

  /** Enter in Name moves forward; composition and key repeat never do. */
  const onNameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (event.repeat) return;
    goToConfirm();
  };

  /**
   * A single-line field never submits implicitly: only the final action's
   * own activation creates. Multiline fields and nested controls keep their
   * own Enter handling.
   */
  const blockImplicitSubmit = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== 'Enter' || event.defaultPrevented) return;
    const target = event.target;
    if (
      target instanceof HTMLInputElement &&
      target.type !== 'button' &&
      target.type !== 'submit' &&
      target.type !== 'reset'
    ) {
      event.preventDefault();
    }
  };

  // The source a reviewed draft relied on moved (a stale rejection, or a
  // refresh while confirming or after returning): its Describe row shows
  // both commits and takes focus, and Confirm must be visited again.
  useEffect(() => {
    if (sourceState.phase !== 'loaded') return;
    const baseline =
      staleBaseline ??
      (stepIndex === 1 && !frozen && reviewedSources !== null ? reviewedSources : null);
    if (baseline === null) return;
    if (staleBaseline !== null) setStaleBaseline(null);
    const moved = changedSources(baseline, sourceState.value.repositories);
    if (moved.length === 0) return;
    setSourceChanges(moved);
    setReviewedSources(null);
    setStepIndex(0);
    const first = moved[0];
    if (first !== undefined) {
      setFocusRepoKey(first.repoKey);
      setAnnouncement(
        `${first.repoKey} changed since you reviewed it. Check its source, then continue to Confirm again.`,
      );
    }
  }, [sourceState]);

  const buildRequest = (): CreateFeatureInput => {
    const models: Record<string, string> = {};
    const effort: Record<string, EffortLevel> = {};
    for (const field of applicablePhaseFields(pipeline, false)) {
      const chosen = modelChoices[field.key] ?? '';
      if (chosen !== '') models[field.key] = chosen;
      const chosenEffort = effortChoices[field.key];
      if (chosenEffort !== undefined) effort[field.key] = chosenEffort;
    }
    const createdImageRefs = submittableReferences(imageUploads, 'image', serverKey);
    const createdAttachmentRefs = submittableReferences(attachmentUploads, 'attachment', serverKey);
    return {
      name: name.trim(),
      description,
      repoKeys: [...selectedKeys],
      useCurrentBranch,
      repositorySources: sourceState.phase === 'loaded' ? [...sourceState.value.repositories] : [],
      images: [...images],
      attachments: [...attachments],
      ...(createdImageRefs.length === 0 ? {} : { imageUploads: createdImageRefs }),
      ...(createdAttachmentRefs.length === 0 ? {} : { attachmentUploads: createdAttachmentRefs }),
      repositoryFiles: [...repositoryFiles],
      pipeline,
      riskLevel,
      inquireness,
      exitCriteria,
      models,
      effort,
      checkpoints: { ...checkpoints },
      idempotencyKey: creationKey.current,
    };
  };

  /** Maps a definite rejection back to the step and field that must change. */
  const showRejection = (parsed: CanonicalError, request: CreateFeatureInput): void => {
    if (parsed.code === 'local_source_stale') {
      setStaleBaseline(request.repositorySources ?? []);
      setStepIndex(0);
      setRepoError(null);
      setFormError(parsed);
      setSourceRefreshRevision((revision) => revision + 1);
      requestFocus('form');
      return;
    }
    // An unresolved repository-file reference surfaces where its chips are.
    if (parsed.code === 'E_REPOSITORY_FILE_UNRESOLVED') {
      setStepIndex(0);
      setFormError(parsed);
      requestFocus('form');
      return;
    }
    const detail = `${parsed.summary}\n${parsed.diagnostics ?? ''}`;
    if (/exit[ _]criteria/i.test(detail)) {
      setStepIndex(1);
      setSettingsExpanded(true);
      setExitCriteriaError(parsed.summary);
      requestFocus('exit');
      return;
    }
    const field = fieldForCreationError(parsed);
    if (field === 'name') {
      setStepIndex(0);
      setNameError(parsed.summary);
      requestFocus('name');
    } else if (field === 'repos') {
      setStepIndex(0);
      setRepoError(parsed.summary);
      setRepoEditing(true);
      requestFocus('repos');
    } else {
      setFormError(parsed);
      requestFocus('form');
    }
  };

  /** Sends one reviewed request and settles its outcome exactly once. */
  const send = (request: CreateFeatureInput, followUpStart: boolean): void => {
    const keyUsed = creationKeyUsed;
    const submitted: SubmittedCreation = {
      request,
      autoStart: followUpStart,
      sentAt: new Date().toISOString(),
      serverKey,
    };
    setSubmission({ status: 'sending', submitted });
    setFormError(null);
    setCancelNotice('');
    setAnnouncement('Creating the feature…');
    window.agentico.createFeature(request).then(
      (created) => {
        submitInFlightRef.current = false;
        // A sheet that is gone hands the record to its retained draft as an
        // unknown outcome; a late reply never navigates for it.
        if (!mountedRef.current) return;
        handleCreated({
          featureId: created.featureId,
          name: request.name.trim(),
          ...defined('warnings', created.warnings),
          followUp: followUpStart ? 'start' : 'setup',
        });
      },
      (err: unknown) => {
        submitInFlightRef.current = false;
        if (!mountedRef.current) return;
        const parsed = parseIpcError(err);
        // A lost reply, or a key the server already holds for different
        // input (possible only after an earlier unknown outcome), both mean
        // the feature may exist: check before any retry.
        const keyConflict = keyUsed && parsed.code === 'conflict';
        if (isUncertainCreationError(parsed) || keyConflict) {
          setCreationKeyUsed(true);
          setSubmission({
            status: 'uncertain',
            submitted,
            continuity: keyConflict ? 'unknown' : continuityAfter(parsed),
            error: parsed,
            noneMatch: false,
          });
          setAnnouncement('The creation result is unknown. Nothing was resent.');
          requestFocus('outcome');
          return;
        }
        setSubmission(null);
        showRejection(parsed, request);
      },
    );
  };

  /**
   * Rechecks the inherited values this run relies on. Changed values are
   * adopted (explicit changes are kept) and returned for review; null means
   * the check itself failed.
   */
  const recheckDefaults = async (): Promise<readonly InheritedChange[] | null> => {
    const held = loadedDefaults?.defaults;
    if (held === undefined) return null;
    let fresh: CreationDefaults;
    try {
      fresh = await window.agentico.getCreationDefaults();
    } catch (err) {
      if (mountedRef.current) setCheckError(parseIpcError(err));
      return null;
    }
    const changes = inheritedChanges(held, fresh.defaults, {
      pipeline,
      inquireness,
      checkpointOverrides,
      modelChoices,
      effortChoices,
    });
    if (changes.length > 0 && mountedRef.current) {
      setState((current) =>
        current.phase === 'loaded'
          ? { phase: 'loaded', defaults: { ...current.defaults, defaults: fresh.defaults } }
          : current,
      );
      if (pipeline === held.pipeline && isPipeline(fresh.defaults.pipeline)) {
        setPipeline(fresh.defaults.pipeline);
      }
      if (inquireness === normalizeInquireness(held.inquireness)) {
        setInquireness(normalizeInquireness(fresh.defaults.inquireness));
      }
    }
    return changes;
  };

  // An open Confirm step shows inherited values that change on the server
  // meanwhile, so the run is confirmed again against what it will use.
  const recheckDefaultsRef = useRef(recheckDefaults);
  recheckDefaultsRef.current = recheckDefaults;
  const confirmOpen = stepIndex === 1 && state.phase === 'loaded' && submission === null;
  useEffect(() => {
    if (!confirmOpen) return;
    return window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      const defaultsMoved =
        event.kind === 'resync' ||
        (event.kind === 'config.updated' && event.featureId === undefined);
      if (!defaultsMoved || submitInFlightRef.current) return;
      void recheckDefaultsRef.current().then((changes) => {
        if (changes === null || changes.length === 0 || !mountedRef.current) return;
        setDefaultsChanges(changes);
        setAnnouncement(
          'Workspace defaults changed. Review the highlighted values, then create again.',
        );
      });
    });
  }, [confirmOpen]);

  /** The deliberate activation of the final action. */
  const startSubmit = async (): Promise<void> => {
    if (submitInFlightRef.current || frozen || blockedReason !== null) return;
    if (state.phase !== 'loaded') return;
    if (!validateDescribe()) return;
    if (exitCriteria.length > EXIT_CRITERIA_LIMIT) {
      setSettingsExpanded(true);
      setExitCriteriaError(
        `Shorten the exit criteria to ${EXIT_CRITERIA_LIMIT.toLocaleString('en-US')} characters or fewer.`,
      );
      requestFocus('exit');
      return;
    }
    submitInFlightRef.current = true;
    setChecking(true);
    setCheckError(null);
    setFormError(null);
    const changes = await recheckDefaults();
    if (!mountedRef.current) return;
    setChecking(false);
    if (changes === null) {
      submitInFlightRef.current = false;
      requestFocus('form');
      return;
    }
    if (changes.length > 0) {
      submitInFlightRef.current = false;
      setDefaultsChanges(changes);
      setAnnouncement(
        'Workspace defaults changed. Review the highlighted values, then create again.',
      );
      requestFocus('changes');
      return;
    }
    setDefaultsChanges([]);
    send(buildRequest(), autoStart);
  };

  /**
   * An explicit identical retry of an uncertain submission with the same
   * key. Inputs are rechecked first: anything that moved returns the draft
   * to review with the original values shown, and the same key goes with
   * the next confirmation.
   */
  const retryCreation = async (): Promise<void> => {
    if (submission?.status !== 'uncertain' || submitInFlightRef.current) return;
    if (submission.continuity === 'unknown' && !submission.noneMatch) return;
    const { submitted } = submission;
    submitInFlightRef.current = true;
    setChecking(true);
    setCheckError(null);
    const expected = submitted.request.repositorySources ?? [];
    let sources: RepositorySourcesResult | null = null;
    try {
      sources =
        expected.length === 0
          ? null
          : await window.agentico.inspectRepositorySources({
              mode: submitted.request.useCurrentBranch ? 'current' : 'default',
              repositories: expected.map((source) => ({
                repoKey: source.repoKey,
                identity: source.identity,
              })),
            });
    } catch (err) {
      if (!mountedRef.current) return;
      setCheckError(parseIpcError(err));
      setChecking(false);
      submitInFlightRef.current = false;
      requestFocus('form');
      return;
    }
    const changes = await recheckDefaults();
    if (!mountedRef.current) return;
    setChecking(false);
    if (changes === null) {
      submitInFlightRef.current = false;
      requestFocus('form');
      return;
    }
    const moved = sources === null ? [] : changedSources(expected, sources.repositories);
    if (moved.length > 0 || changes.length > 0) {
      submitInFlightRef.current = false;
      setSubmission(null);
      setDefaultsChanges(changes);
      if (moved.length > 0 && sources !== null) {
        setSourceState({ phase: 'loaded', value: sources });
        setSourceChanges(moved);
        setReviewedSources(null);
        setStepIndex(0);
        setFocusRepoKey(moved[0]?.repoKey ?? null);
        setAnnouncement('A source changed since the request. Review it, then confirm again.');
      } else {
        setAnnouncement(
          'Workspace defaults changed since the request. Review them, then create again.',
        );
        requestFocus('changes');
      }
      return;
    }
    send(submitted.request, submitted.autoStart);
  };

  // Possible matches for an uncertain creation whose server continuity is
  // unknown: a fresh read on every entry and refresh, never a cached list.
  const [matchesRevision, setMatchesRevision] = useState(0);
  const matchesNeeded =
    submission?.status === 'uncertain' && submission.continuity === 'unknown'
      ? submission.submitted
      : null;
  useEffect(() => {
    if (matchesNeeded === null) {
      setMatches({ phase: 'idle' });
      return;
    }
    let alive = true;
    setMatches({ phase: 'loading' });
    window.agentico.listFeatures().then(
      (result) => {
        if (!alive) return;
        // A list missing features it could not read is incomplete: the lost
        // creation could be among them, so nothing is concluded from it.
        const incomplete = result.warnings[0];
        if (incomplete !== undefined) {
          setMatches({ phase: 'error', error: incomplete });
          return;
        }
        setMatches({ phase: 'loaded', features: possibleMatches(result.features, matchesNeeded) });
      },
      (err: unknown) => {
        if (alive) setMatches({ phase: 'error', error: parseIpcError(err) });
      },
    );
    return () => {
      alive = false;
    };
  }, [matchesNeeded, matchesRevision]);

  /** The user identified their creation: open it, dispatching nothing. */
  const openExisting = (featureId: string): void => {
    retire();
    if (onOpenExisting === undefined) onClose();
    else onOpenExisting(featureId);
  };

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    // The discard prompt is open: nothing behind it may create a feature.
    if (discardOpen) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter ?? null;
    if (stepIndex !== 1 || submitter === null || submitter !== createButtonRef.current) return;
    void startSubmit();
  };

  const loadedDefaults = loadedDefaultsEarly;
  const filteredRepositories = useMemo(() => {
    // A folder scope narrows to that folder's discoveries; the search is
    // kept untouched for the return to the full list.
    if (folderScope !== null) return repositoriesUnder(repositories, folderScope);
    const query = repoQuery.trim().toLowerCase();
    if (query === '') return repositories;
    return repositories.filter(
      (repo) => repo.name.toLowerCase().includes(query) || repo.path.toLowerCase().includes(query),
    );
  }, [repoQuery, repositories, folderScope]);

  const gates = applicableGates(pipeline);
  const visibleGates = GATE_FIELDS.filter((gate) => gates.has(gate.key));
  const modelDefaults = loadedDefaults === null ? {} : defaultModelsByKey(loadedDefaults.defaults);
  const effortDefaults = loadedDefaults === null ? {} : defaultEffortByKey(loadedDefaults.defaults);
  const inherited = inheritedCheckpoints(loadedDefaults?.defaults ?? null, pipeline);
  const checkpoints = effectiveCheckpoints(inherited.values, checkpointOverrides, pipeline);
  const overriddenGates = visibleGates.filter(
    (gate) => checkpointOverrides[gate.key] !== undefined,
  );
  const modelGroups = groupModelEffort(
    pipeline,
    modelChoices,
    effortChoices,
    modelDefaults,
    effortDefaults,
  );
  const publishing = publishingSummary(
    checkpoints,
    selectedKeys,
    originState.phase === 'loaded' ? originState.value.repositories : null,
  );
  const changedLabels = new Set(defaultsChanges.map((change) => change.label));
  const profile = PIPELINES.find((entry) => entry.id === pipeline);

  /** Why the final action cannot run right now, or null when it can. */
  /**
   * The draft's clone, as far as Confirm is concerned. While it runs the
   * submission waits by default; a resolved problem keeps the decision on
   * Confirm. Leaving it out, an earlier Cancel or Not now end the wait.
   */
  const pendingClone = useMemo((): {
    kind: 'waiting' | 'problem' | 'unborn';
    target: string;
    state: string;
  } | null => {
    if (
      cloneAssociation === null ||
      cloneAssociation.adopted ||
      cloneAssociation.leftOut === true ||
      cloneAssociation.cancelRequested === true
    ) {
      return null;
    }
    const op = cloneOperation;
    if (op !== null && op.idempotencyKey !== cloneAssociation.idempotencyKey) return null;
    const target =
      op === null
        ? 'the repository you are cloning'
        : `${op.rootPath.replace(/\/+$/, '')}/${op.destination}`;
    if (op === null || CLONE_ACTIVE_STATES.includes(op.state)) {
      return {
        kind: 'waiting',
        target,
        state: op === null ? 'Starting' : CLONE_STATE_LABELS[op.state],
      };
    }
    if (op.state === 'succeeded') {
      if (op.published?.hasHead === false) {
        return declinedInitializeOperations.has(op.id)
          ? null
          : { kind: 'unborn', target, state: 'Cloned without commits' };
      }
      return { kind: 'waiting', target, state: 'Adding it to this feature' };
    }
    return { kind: 'problem', target, state: CLONE_STATE_LABELS[op.state] };
  }, [cloneAssociation, cloneOperation, declinedInitializeOperations]);

  /** Ends automatic inclusion; the server keeps working on the clone. */
  const leaveCloneOut = (): void => {
    if (cloneAssociation === null) return;
    setCloneAssociation({ ...cloneAssociation, leftOut: true });
    setAnnouncement('The clone was left out of this feature. It keeps running on the server.');
    requestFocus('confirm');
  };

  const pendingClonePanel =
    pendingClone === null ? null : (
      <section
        className="pending-clone"
        aria-labelledby="creation-pending-clone"
        {...(pendingClone.kind === 'waiting' ? {} : { 'data-tone': 'warning' })}
      >
        <h3 id="creation-pending-clone" className="pending-clone__title">
          {pendingClone.kind === 'waiting'
            ? 'Waiting for a clone to join this feature'
            : pendingClone.kind === 'unborn'
              ? 'The clone has no commits yet'
              : `The clone did not finish: ${pendingClone.state}`}
        </h3>
        <p className="pending-clone__body">
          <code>{pendingClone.target}</code>
          {pendingClone.kind === 'waiting' ? (
            <>
              {' '}
              — <span className="pending-clone__state">{pendingClone.state}</span>. Creating waits
              until it is added. You can create without it instead; the clone keeps running on the
              server.
            </>
          ) : pendingClone.kind === 'unborn' ? (
            ' — a feature needs at least one commit to branch from. Create its initial commit, or leave it out of this feature.'
          ) : (
            ' — open the clone to recover it, or leave it out of this feature.'
          )}
        </p>
        <div className="pending-clone__actions">
          {pendingClone.kind === 'waiting' ? null : (
            <button
              type="button"
              className="creation-sheet__button"
              disabled={frozen}
              onClick={() => setCloneOpen(true)}
            >
              {pendingClone.kind === 'unborn' ? 'Create initial commit…' : 'Open clone'}
            </button>
          )}
          <button
            type="button"
            className="creation-sheet__button"
            disabled={frozen}
            onClick={leaveCloneOut}
          >
            {pendingClone.kind === 'waiting' ? 'Create without it' : 'Leave it out'}
          </button>
        </div>
      </section>
    );

  const selectionReviewPanel =
    selectionReview === null ? null : (
      <section className="pending-clone" aria-labelledby="creation-selection-review">
        <h3 id="creation-selection-review" className="pending-clone__title">
          The repositories changed while you reviewed
        </h3>
        <p className="pending-clone__body">
          {selectionReview} Check the updated sources below before creating.
        </p>
        <div className="pending-clone__actions">
          <button
            type="button"
            className="creation-sheet__button"
            onClick={() => {
              setSelectionReview(null);
              setReviewedSources(
                sourceState.phase === 'loaded' ? [...sourceState.value.repositories] : null,
              );
            }}
          >
            I’ve reviewed the update
          </button>
          <button type="button" className="creation-sheet__button" onClick={() => goToDescribe()}>
            Back to Describe
          </button>
        </div>
      </section>
    );

  const blockedReason: string | null = uploadsBlocking
    ? STAGED_ITEMS_BLOCK_SUBMIT
    : sourceUpdate.phase === 'active'
      ? 'Wait for the source update to finish before creating.'
      : uncertainBlocked
        ? 'A source update’s outcome is unknown. Resolve it on Describe before creating.'
        : pendingClone?.kind === 'waiting'
          ? 'Waiting for the clone to finish. Create without it to go ahead now.'
          : pendingClone !== null
            ? 'Decide what to do with the clone before creating.'
            : selectionReview !== null
              ? 'Review the updated repositories before creating.'
              : null;
  const footerNote =
    cancelNotice !== ''
      ? cancelNotice
      : checking
        ? 'Checking workspace defaults…'
        : pending
          ? 'Creating the feature…'
          : (blockedReason ??
            (stepIndex === 1
              ? `${plural(selectedKeys.length, 'repository', 'repositories')} · ${
                  autoStart ? 'starts immediately' : 'setup only'
                }`
              : ''));

  /** The three depth profiles, each naming what the run does. */
  const depthProfiles = (
    <div className="creation-sheet__profiles">
      {PIPELINES.map((entry) => (
        <label
          key={entry.id}
          className="creation-sheet__profile"
          data-selected={pipeline === entry.id}
        >
          <input
            type="radio"
            name="pipeline"
            checked={pipeline === entry.id}
            onChange={() => setPipeline(entry.id)}
          />
          <span className="creation-sheet__profile-body">
            <b className="creation-sheet__profile-title">{entry.title}</b>
            <span className="creation-sheet__profile-note">{entry.note}</span>
          </span>
        </label>
      ))}
    </div>
  );

  const fileCount =
    images.length + attachments.length + imageUploads.length + attachmentUploads.length;
  const fileNames = [
    ...images,
    ...attachments,
    ...imageUploads.map((item) => item.name),
    ...attachmentUploads.map((item) => item.name),
  ].map(baseName);

  const renderSources = () =>
    sourceState.phase !== 'loaded' ? (
      <span className="creation-sheet__ledger-muted creation-sheet__ledger-note">
        Not resolved yet.
      </span>
    ) : (
      <ul className="creation-sheet__ledger-list">
        {sourceState.value.repositories.map((source) => {
          const originRow =
            originState.phase === 'loaded'
              ? originState.value.repositories.find((row) => row.repoKey === source.repoKey)
              : undefined;
          const uncertain = uncertaintyFor(activeUncertainty, source.identity);
          const notice = noticeFor(updateNotices, source.identity);
          return (
            <li key={source.repoKey}>
              <span className="creation-sheet__ledger-strong">{source.repoKey}</span>{' '}
              <code className="creation-sheet__ledger-code">{sourceSpec(source)}</code>
              <span className="creation-sheet__ledger-muted creation-sheet__ledger-note">
                {originRow === undefined ? 'Origin not checked yet.' : originReviewText(originRow)}
              </span>
              {notice === undefined ? null : (
                <span
                  className="creation-sheet__ledger-muted creation-sheet__ledger-note"
                  data-tone={notice.tone}
                >
                  {notice.text}
                </span>
              )}
              {uncertain === undefined ? null : (
                <span
                  className="creation-sheet__ledger-muted creation-sheet__ledger-note"
                  data-tone="warning"
                >
                  {updateUncertainText(uncertain, serverLabel)}{' '}
                  <button
                    type="button"
                    className="creation-sheet__link"
                    disabled={frozen}
                    onClick={() => {
                      setStepIndex(0);
                      setFocusRepoKey(source.repoKey);
                    }}
                  >
                    Show {source.repoKey} on Describe
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    );

  const uncertainPanel = (record: Extract<SubmissionRecord, { status: 'uncertain' }>) => (
    <>
      <h3 id="creation-outcome" className="creation-sheet__subheading">
        Creation result unknown
      </h3>
      <p className="creation-sheet__outcome-text">
        {record.error.summary} No feature has been confirmed and nothing was resent. The details
        below are exactly what was sent.
      </p>
      <dl className="creation-sheet__outcome-facts">
        <div>
          <dt>Name</dt>
          <dd>{record.submitted.request.name}</dd>
        </div>
        <div>
          <dt>Repositories</dt>
          <dd>{record.submitted.request.repoKeys.join(', ')}</dd>
        </div>
        <div>
          <dt>After creating</dt>
          <dd>{record.submitted.autoStart ? 'Start immediately' : 'Set up only'}</dd>
        </div>
        <div>
          <dt>Sent</dt>
          <dd>{formatClock(record.submitted.sentAt)}</dd>
        </div>
      </dl>
      {record.continuity === 'same' ? (
        <p className="creation-sheet__outcome-text">
          The connection to this server never dropped, so it still remembers the request. Retrying
          sends the identical request with the same creation key; if the feature was already
          created, the server returns it instead of creating another.
        </p>
      ) : (
        <>
          <p className="creation-sheet__outcome-text">
            The server may have restarted or changed since the request, so it can’t confirm whether
            it created the feature. Check the recent features on this server first.
          </p>
          {matches.phase === 'error' ? (
            <ErrorSurface
              error={matches.error}
              variant="compact"
              caption="The feature list could not be read completely"
              localAction={retryAction(() => setMatchesRevision((revision) => revision + 1))}
            />
          ) : matches.phase !== 'loaded' ? (
            <p className="creation-sheet__outcome-text">
              Looking for recent features that share these repositories…
            </p>
          ) : matches.features.length === 0 ? (
            <p className="creation-sheet__outcome-text">
              No feature on this server created since the request shares these repositories.
            </p>
          ) : (
            <ul className="creation-sheet__matches" aria-label="Possible matches">
              {matches.features.map((feature) => (
                <li key={feature.id} className="creation-sheet__match">
                  <span className="creation-sheet__match-body">
                    <b className="creation-sheet__match-name">{feature.name}</b>
                    <span className="creation-sheet__match-meta">
                      {feature.repos.join(', ')} · created {formatClock(feature.createdAt)} ·{' '}
                      {feature.status}
                    </span>
                    <code className="creation-sheet__match-id">{feature.id}</code>
                  </span>
                  <button
                    type="button"
                    className="creation-sheet__button"
                    aria-label={`Open ${feature.name} (${feature.id})`}
                    onClick={() => openExisting(feature.id)}
                  >
                    Open this feature
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="creation-sheet__outcome-actions">
            <button
              type="button"
              className="creation-sheet__button"
              disabled={matches.phase === 'loading'}
              onClick={() => setMatchesRevision((revision) => revision + 1)}
            >
              Refresh list
            </button>
          </div>
          <label className="creation-sheet__row creation-sheet__row--choice creation-sheet__none-match">
            <input
              type="checkbox"
              checked={record.noneMatch}
              disabled={matches.phase !== 'loaded'}
              onChange={(event) =>
                setSubmission((current) =>
                  current?.status === 'uncertain'
                    ? { ...current, noneMatch: event.target.checked }
                    : current,
                )
              }
            />
            <span className="creation-sheet__row-name">
              None of these is the feature I submitted
            </span>
          </label>
        </>
      )}
      <div className="creation-sheet__outcome-actions">
        <button
          type="button"
          className="creation-sheet__button creation-sheet__button--primary"
          disabled={checking || (record.continuity === 'unknown' && !record.noneMatch)}
          onClick={() => void retryCreation()}
        >
          Retry creation
        </button>
      </div>
    </>
  );

  const outcomePanel =
    submission === null ? null : (
      <section
        ref={outcomeRef}
        tabIndex={-1}
        className="creation-sheet__outcome"
        data-status={submission.status}
        aria-labelledby="creation-outcome"
      >
        {submission.status === 'sending' ? (
          <>
            <h3 id="creation-outcome" className="creation-sheet__subheading">
              Creating “{submission.submitted.request.name}”
            </h3>
            <p className="creation-sheet__outcome-text">
              The request is with the server. Cancel and Escape can’t take it back; its result
              appears here.
            </p>
          </>
        ) : (
          uncertainPanel(submission)
        )}
      </section>
    );

  const ledgerRow = (key: string, label: string, value: ReactNode, changed = false) => (
    <div className="creation-sheet__ledger-row" data-row={key} data-changed={changed || undefined}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );

  const summaryLedger = (
    <dl className="creation-sheet__ledger" aria-label="Run summary">
      {ledgerRow('name', 'Name', name.trim())}
      {ledgerRow(
        'work',
        'Work',
        description.trim() === '' ? (
          <span className="creation-sheet__ledger-muted">No description</span>
        ) : (
          <FoldedText text={description.trim()} label="Show the full description" />
        ),
      )}
      {ledgerRow(
        'files',
        'Included files',
        fileCount === 0 && repositoryFiles.length === 0 ? (
          <span className="creation-sheet__ledger-muted">None</span>
        ) : (
          <>
            {fileCount === 0 ? null : (
              <span className="creation-sheet__ledger-text">
                {plural(fileCount, 'attachment', 'attachments')}: {fileNames.join(', ')}
              </span>
            )}
            {repositoryFiles.length === 0 ? null : (
              <span className="creation-sheet__ledger-text">
                {plural(repositoryFiles.length, 'file reference', 'file references')}:{' '}
                {repositoryFiles.map((file) => `${file.repoKey}/${file.path}`).join(', ')}
              </span>
            )}
          </>
        ),
      )}
      {ledgerRow(
        'sources',
        useCurrentBranch ? 'Sources (current branches)' : 'Sources (default branches)',
        renderSources(),
      )}
      {ledgerRow(
        'depth',
        'Depth',
        `${profile?.title ?? pipeline} — ${profile?.note ?? ''}`,
        changedLabels.has('Depth'),
      )}
      {ledgerRow(
        'stops',
        'Review stops',
        <>
          <span className="creation-sheet__ledger-text">
            {reviewStopsText(checkpoints, pipeline)}
          </span>
          <span className="creation-sheet__ledger-muted">
            {overriddenGates.length > 0
              ? `Changed for this run: ${overriddenGates.map((gate) => gate.label).join(', ')}`
              : inherited.source === 'workspace'
                ? 'From workspace defaults'
                : 'Depth preset — workspace values unavailable'}
          </span>
        </>,
        GATE_FIELDS.some((gate) => gate.key !== 'manualPublish' && changedLabels.has(gate.label)),
      )}
      {ledgerRow(
        'models',
        'Models',
        <ul className="creation-sheet__ledger-list">
          {modelGroups.map((group) => (
            <li key={group.phases.join()}>
              <span className="creation-sheet__ledger-strong">
                {group.model === '' ? 'Server default model' : group.model}
              </span>
              {' · '}
              {group.effort === undefined ? 'automatic effort' : `${group.effort} effort`}
              {' — '}
              {group.phases.join(', ')}
              {group.overridden ? (
                <span className="creation-sheet__tag">changed</span>
              ) : (
                <span className="creation-sheet__ledger-muted"> (inherited)</span>
              )}
            </li>
          ))}
        </ul>,
        defaultsChanges.some((change) => / (model|effort)$/.test(change.label)),
      )}
      {ledgerRow('risk', 'Risk', capitalize(riskLevel))}
      {ledgerRow(
        'questions',
        'Planning questions',
        capitalize(inquireness),
        changedLabels.has('Planning questions'),
      )}
      {ledgerRow(
        'exit',
        'Exit criteria',
        exitCriteria.trim() === '' ? (
          <span className="creation-sheet__ledger-muted">Server default</span>
        ) : (
          <FoldedText text={exitCriteria.trim()} label="Show all exit criteria" />
        ),
      )}
      {ledgerRow(
        'publishing',
        'Publishing',
        <>
          <span className="creation-sheet__ledger-text" data-kind={publishing.kind}>
            {publishing.text}
          </span>
          {publishing.draftText === null ? null : (
            <span className="creation-sheet__ledger-muted">{publishing.draftText}</span>
          )}
        </>,
        changedLabels.has('Manual publish') || changedLabels.has('Draft pull requests'),
      )}
      {ledgerRow(
        'start',
        'After creating',
        autoStart
          ? 'Starts immediately: setup, then the first phase.'
          : 'Waits for you to start it. Setup still runs.',
      )}
    </dl>
  );

  const settingsPanel = (
    <div id="creation-settings" className="creation-sheet__settings">
      <fieldset className="creation-sheet__group">
        <legend className="creation-sheet__group-label">Depth</legend>
        {depthProfiles}
      </fieldset>
      <fieldset className="creation-sheet__group">
        <legend className="creation-sheet__group-label">Where the run stops for you</legend>
        <p className="creation-sheet__group-desc">
          Checkpoints pause the run for your review before it continues. {profile?.title} offers the
          checkpoints below.
        </p>
        <div className="creation-sheet__rows">
          {visibleGates.map((gate) => (
            <label key={gate.key} className="creation-sheet__row">
              <span className="creation-sheet__row-body">
                <b className="creation-sheet__row-name">{gate.label}</b>
                <span className="creation-sheet__row-hint">
                  {gate.hint}
                  {checkpointOverrides[gate.key] === undefined ? ' · inherited' : ' · changed'}
                </span>
              </span>
              <input
                className="creation-sheet__row-control"
                type="checkbox"
                checked={checkpoints[gate.key]}
                onChange={(event) =>
                  setCheckpointOverrides((current) =>
                    withCheckpointChange(current, inherited.values, gate.key, event.target.checked),
                  )
                }
              />
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="creation-sheet__group">
        <legend className="creation-sheet__group-label">Models</legend>
        <p className="creation-sheet__group-desc">
          Only models available from provider discovery can be selected. Default keeps the workspace
          model for that phase.
        </p>
        <div className="config-editor__phase-rows">
          {applicablePhaseFields(pipeline, false).map((field) => (
            <ModelEffortRow
              key={field.key}
              field={field}
              modelValue={modelChoices[field.key] ?? ''}
              defaultModel={modelDefaults[field.key] ?? ''}
              effortValue={effortChoices[field.key]}
              defaultEffort={effortDefaults[field.key]}
              catalogue={catalogue}
              pipeline={pipeline}
              onModelChange={(model, resetEffort) => {
                setModelChoices((choices) => ({ ...choices, [field.key]: model }));
                if (resetEffort !== undefined) {
                  setEffortChoices((choices) => ({ ...choices, [field.key]: resetEffort }));
                }
              }}
              onEffortChange={(effort) =>
                setEffortChoices((choices) => {
                  const next = { ...choices };
                  if (effort === undefined) delete next[field.key];
                  else next[field.key] = effort;
                  return next;
                })
              }
            />
          ))}
        </div>
      </fieldset>
      <div className="creation-sheet__knobs">
        <div className="creation-sheet__knob-pair">
          <label className="creation-sheet__field">
            <span className="creation-sheet__field-label">Risk</span>
            <select
              className="creation-sheet__select"
              value={riskLevel}
              onChange={(e) => setRiskLevel(e.target.value as typeof riskLevel)}
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
          <label className="creation-sheet__field">
            <span className="creation-sheet__field-label">Planning questions</span>
            <select
              className="creation-sheet__select"
              value={inquireness}
              onChange={(e) => setInquireness(e.target.value as typeof inquireness)}
            >
              <option value="none">None</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
        </div>
        <label className="creation-sheet__field">
          <span className="creation-sheet__field-label">Exit criteria</span>
          <textarea
            ref={exitCriteriaRef}
            id="feature-exit-criteria"
            className="creation-sheet__input creation-sheet__input--multiline"
            value={exitCriteria}
            maxLength={EXIT_CRITERIA_LIMIT}
            rows={3}
            placeholder="Leave empty to use the server’s default exit criteria."
            aria-invalid={fieldAriaInvalid(exitCriteriaError !== null)}
            aria-describedby={fieldAriaDescribedBy(
              'feature-exit-criteria-error',
              exitCriteriaError !== null,
            )}
            onChange={(event) => {
              setExitCriteria(event.target.value);
              setExitCriteriaError(null);
            }}
          />
          <span className="creation-sheet__counter" aria-hidden="true">
            {exitCriteria.length.toLocaleString('en-US')} /{' '}
            {EXIT_CRITERIA_LIMIT.toLocaleString('en-US')}
          </span>
          <FieldError id="feature-exit-criteria-error" message={exitCriteriaError} />
        </label>
      </div>
    </div>
  );

  const confirmStep = (
    <section
      className="creation-sheet__step creation-sheet__confirm"
      aria-labelledby="creation-confirm"
    >
      <h2
        id="creation-confirm"
        ref={confirmHeadingRef}
        tabIndex={-1}
        className="creation-sheet__heading"
      >
        Confirm the run
      </h2>
      {pendingClonePanel}
      {selectionReviewPanel}
      {defaultsChanges.length > 0 ? (
        <div
          ref={defaultsChangesRef}
          tabIndex={-1}
          className="creation-sheet__changes"
          role="group"
          aria-labelledby="creation-defaults-changed"
        >
          <h3 id="creation-defaults-changed" className="creation-sheet__subheading">
            Workspace defaults changed
          </h3>
          <p className="creation-sheet__outcome-text">
            These inherited values changed after you reviewed them. Your own changes are kept.
            Review the run below, then create again.
          </p>
          <ul className="creation-sheet__ledger-list">
            {defaultsChanges.map((change) => (
              <li key={change.label}>
                <span className="creation-sheet__ledger-strong">{change.label}:</span>{' '}
                <del>{change.before}</del> <span aria-hidden="true">→</span>
                <span className="visually-hidden">now</span> <ins>{change.after}</ins>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {outcomePanel}
      {summaryLedger}
      <label className="creation-sheet__row creation-sheet__start">
        <span className="creation-sheet__row-body">
          <b className="creation-sheet__row-name">Start immediately</b>
          <span className="creation-sheet__row-hint">
            {autoStart
              ? 'Runs setup and begins the first phase as soon as the feature exists.'
              : 'Creates the feature and runs setup; you start the run later.'}
          </span>
        </span>
        <input
          className="creation-sheet__row-control"
          type="checkbox"
          checked={autoStart}
          disabled={frozen}
          onChange={(event) => setAutoStart(event.target.checked)}
        />
      </label>
      <button
        type="button"
        className="creation-sheet__disclosure"
        aria-expanded={settingsExpanded && !frozen}
        aria-controls="creation-settings"
        disabled={frozen}
        onClick={() => setSettingsExpanded((current) => !current)}
      >
        <span className="creation-sheet__disclosure-mark" aria-hidden="true" />
        Customize run
      </button>
      {settingsExpanded && !frozen ? settingsPanel : null}
    </section>
  );

  const selectedSummary = reconciledSelections.flatMap((selection) =>
    selection.status === 'selected' ? [selection.key] : [],
  );
  const compactRepositories = narrow && !repoEditing && repoSelections.length > 0;

  /** Loaded, readable and truly empty — not loading and not a failed read. */
  const emptyWorkspace =
    state.phase === 'loaded' && repositories.length === 0 && catalogRefreshError === null;
  const describeStep = (
    <section
      className="creation-sheet__step creation-sheet__describe"
      aria-labelledby="creation-describe"
    >
      <h2 id="creation-describe" className="creation-sheet__heading">
        Describe the work
      </h2>
      <div className="creation-sheet__columns">
        <div className="creation-sheet__writing">
          <label className="creation-sheet__field">
            <span className="creation-sheet__field-label">Name</span>
            <input
              ref={nameRef}
              id="feature-name"
              className="creation-sheet__input"
              value={name}
              maxLength={NAME_LIMIT}
              autoComplete="off"
              aria-invalid={fieldAriaInvalid(nameError !== null)}
              aria-describedby={fieldAriaDescribedBy('feature-name-error', nameError !== null)}
              onKeyDown={onNameKeyDown}
              onChange={(event) => {
                setName(event.target.value);
                setNameError(null);
              }}
            />
            <FieldError id="feature-name-error" message={nameError} />
          </label>
          <DescriptionComposer
            id="feature-description"
            label="Description"
            placeholder="Describe the work. Type @ to reference files in the selected repositories; paste or drop images and files to attach them."
            value={description}
            searchRepositories={searchRepositories}
            images={images}
            attachments={attachments}
            imageUploads={imageUploads}
            attachmentUploads={attachmentUploads}
            repositoryFiles={repositoryFiles}
            onValueChange={(value) => {
              setDescription(value);
              setDescriptionError(null);
            }}
            onImagesChange={setImages}
            onAttachmentsChange={setAttachments}
            onImageUploadsChange={setImageUploads}
            onAttachmentUploadsChange={setAttachmentUploads}
            onRepositoryFilesChange={setRepositoryFiles}
            onError={(error) => {
              setFormError(error);
              requestFocus('form');
            }}
          />
          <FieldError id="feature-description-error" message={descriptionError} />
        </div>
        <section className="creation-sheet__sources" aria-labelledby="creation-repositories">
          <h3 id="creation-repositories" className="creation-sheet__subheading">
            Repositories
          </h3>
          {compactRepositories ? (
            <div className="creation-sheet__repo-summary">
              <ul className="creation-sheet__ledger-list">
                {selectedSummary.map((key) => {
                  const source =
                    sourceState.phase === 'loaded'
                      ? sourceState.value.repositories.find((entry) => entry.repoKey === key)
                      : undefined;
                  return (
                    <li key={key}>
                      <span className="creation-sheet__ledger-strong">{key}</span>{' '}
                      {source === undefined ? null : (
                        <code className="creation-sheet__ledger-code">{sourceSpec(source)}</code>
                      )}
                    </li>
                  );
                })}
                {unresolvedSelections.map((selection) => (
                  <li key={`unresolved:${selection.key}`} data-tone="warning">
                    {selection.key} needs reselection
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="creation-sheet__button"
                onClick={() => setRepoEditing(true)}
              >
                Edit repositories
              </button>
            </div>
          ) : (
            <>
              {narrow && repoSelections.length > 0 ? (
                <button
                  type="button"
                  className="creation-sheet__button creation-sheet__repo-done"
                  onClick={() => setRepoEditing(false)}
                >
                  Done choosing
                </button>
              ) : null}
              {state.phase === 'loading' ? (
                <p role="status" className="creation-sheet__status">
                  Loading creation defaults from the runtime… You can keep writing meanwhile.
                </p>
              ) : null}
              {catalogRefreshError !== null ? (
                <ErrorSurface
                  error={catalogRefreshError}
                  variant="compact"
                  caption={
                    repositories.length === 0
                      ? 'The repository list could not be loaded'
                      : 'Showing the last repository list the server returned'
                  }
                  localAction={retryAction(refreshCatalog)}
                />
              ) : null}
              {folderScope !== null ? (
                <div className="folder-matches">
                  <h4
                    ref={scopeHeadingRef}
                    tabIndex={-1}
                    id="creation-folder-scope-title"
                    className="folder-matches__title"
                  >
                    {plural(filteredRepositories.length, 'repository', 'repositories')} in{' '}
                    <code className="folder-matches__path">{folderScope}</code>
                  </h4>
                  <p className="folder-matches__note">
                    {(() => {
                      const ready = filteredRepositories.filter(
                        (repo) => repositoryBlocker(repo) === null,
                      ).length;
                      const elsewhere = selectedSummary.filter(
                        (key) => !filteredRepositories.some((repo) => repo.name === key),
                      );
                      return [
                        `${ready} ready to use.`,
                        elsewhere.length === 0 ? null : `Also selected: ${elsewhere.join(', ')}.`,
                        `${repoSelections.length} of ${REPOSITORY_LIMIT} selected.`,
                      ]
                        .filter((part) => part !== null)
                        .join(' ');
                    })()}
                  </p>
                  <div className="folder-matches__actions">
                    <button
                      type="button"
                      className="creation-sheet__button"
                      onClick={showAllRepositories}
                    >
                      Show all repositories
                    </button>
                  </div>
                </div>
              ) : null}
              {repositories.length > 0 && folderScope === null ? (
                <label className="creation-sheet__field">
                  <span className="creation-sheet__field-label">Search repositories</span>
                  <input
                    className="creation-sheet__input"
                    type="search"
                    value={repoQuery}
                    placeholder="Filter by name or path"
                    onChange={(event) => setRepoQuery(event.target.value)}
                  />
                </label>
              ) : null}
              <fieldset
                ref={repoGroupRef}
                tabIndex={-1}
                className="creation-sheet__group"
                aria-invalid={fieldAriaInvalid(repoError !== null)}
                aria-describedby={fieldAriaDescribedBy(
                  'creation-repositories-error',
                  repoError !== null,
                )}
              >
                <legend className="creation-sheet__group-label">
                  {state.phase === 'loading'
                    ? 'Loading repositories'
                    : repositories.length === 0
                      ? catalogRefreshError !== null
                        ? 'Repository list unavailable'
                        : 'No repositories yet'
                      : catalogRefreshError !== null
                        ? 'Last known workspace discovery'
                        : 'Fresh workspace discovery'}
                </legend>
                {repositories.length === 0 && unresolvedSelections.length === 0 ? (
                  <p className="creation-sheet__group-desc">
                    {state.phase === 'loading'
                      ? 'Repositories appear here once the server answers.'
                      : catalogRefreshError !== null
                        ? 'Agentico couldn’t read the server’s repositories, so this is not an empty workspace. Retry above.'
                        : remoteServer
                          ? 'Enter a folder path on the server below, or create or clone a repository.'
                          : 'Browse for a folder below: an existing repository, a folder that holds several, or an empty folder to start something new. Or create or clone one.'}
                  </p>
                ) : (
                  <ul
                    className="creation-sheet__rows"
                    {...(folderScope === null
                      ? {}
                      : {
                          'data-scoped': 'true',
                          'aria-labelledby': 'creation-folder-scope-title',
                        })}
                  >
                    {unresolvedSelections.map((selection) => (
                      <li key={`unresolved:${selection.key}`} className="creation-sheet__row-item">
                        <div
                          className="creation-sheet__row"
                          data-valid={false}
                          data-unresolved="true"
                        >
                          <span className="creation-sheet__row-body">
                            <b className="creation-sheet__row-name">{selection.key}</b>
                            <span className="creation-sheet__row-issue">
                              Needs reselection — this repository is no longer available on the
                              server. Reselect it below, or remove it.
                            </span>
                          </span>
                          <button
                            type="button"
                            className="creation-sheet__row-control creation-sheet__button"
                            disabled={frozen}
                            onClick={() => {
                              setRepoSelections((current) =>
                                current.filter(
                                  (item) => !sameRepoIdentity(item.identity, selection.identity),
                                ),
                              );
                              setRepositoryFiles((files) =>
                                files.filter((file) => file.repoKey !== selection.key),
                              );
                              setRepoError(null);
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      </li>
                    ))}
                    {filteredRepositories.map((repo) => {
                      const repoSelected =
                        repo.identity !== undefined &&
                        reconciledSelections.some(
                          (selection) =>
                            selection.status === 'selected' &&
                            sameRepoIdentity(
                              selection.identity,
                              repo.identity as NonNullable<RepositoryState['identity']>,
                            ),
                        );
                      const originRow =
                        originState.phase === 'loaded' && repoSelected
                          ? originState.value.repositories.find((row) => row.repoKey === repo.name)
                          : undefined;
                      const updateTarget =
                        originRow === undefined ? null : updateTargetFor(originRow);
                      const updateBlockedText =
                        originRow === undefined || updateTarget !== null
                          ? null
                          : updateBlockedExplanation(originRow, serverLabel);
                      // One selected update at a time: the active
                      // repository's own row and any common-directory
                      // alias of it (the same git store under another
                      // catalog entry) cannot start a conflicting
                      // action through a second row.
                      const rowUpdateActive =
                        sourceUpdate.phase === 'active' &&
                        repo.identity !== undefined &&
                        (sameRepoIdentity(sourceUpdate.record.identity, repo.identity) ||
                          sharesCommonDirectory(sourceUpdate.record.identity, repo.identity));
                      // An uncertain attempt on this row's repository
                      // (or its common-directory alias) blocks a new
                      // mutation against expectations the settlement
                      // has not validated; only its own server's
                      // records reach this sheet.
                      const rowIdentity = repo.identity;
                      const rowUncertain =
                        rowIdentity !== undefined &&
                        activeUncertainty.some(
                          (record) =>
                            sameRepoIdentity(record.identity, rowIdentity) ||
                            sharesCommonDirectory(record.identity, rowIdentity),
                        );
                      const rowUncertainRecord =
                        repo.identity === undefined
                          ? undefined
                          : uncertaintyFor(activeUncertainty, repo.identity);
                      const updateNotice =
                        repo.identity === undefined
                          ? undefined
                          : noticeFor(updateNotices, repo.identity);
                      const sourceChange = sourceChanges.find(
                        (change) => change.repoKey === repo.name,
                      );
                      return (
                        <li
                          key={repo.name}
                          className="creation-sheet__row-item"
                          data-repo-key={repo.name}
                        >
                          <label className="creation-sheet__row" data-valid={repo.valid}>
                            <span className="creation-sheet__row-body">
                              <b className="creation-sheet__row-name">{repo.name}</b>
                              <code className="creation-sheet__row-path">{repo.path}</code>
                              {!repo.valid || repo.issue !== undefined ? (
                                <span className="creation-sheet__row-issue">
                                  {repo.issue?.summary ?? 'Unavailable'}
                                </span>
                              ) : !repo.featureReady ? (
                                <span className="creation-sheet__row-issue">
                                  No commits yet — an initial commit is required before feature work
                                  can start.
                                </span>
                              ) : repo.identity === undefined ? (
                                <span className="creation-sheet__row-issue">
                                  The server could not resolve this repository's identity, so it
                                  cannot be selected.
                                </span>
                              ) : null}
                              {sourceState.phase === 'loaded'
                                ? sourceState.value.repositories
                                    .filter((source) => source.repoKey === repo.name)
                                    .map((source) => (
                                      <span
                                        key={source.observedSha}
                                        className="creation-sheet__row-hint"
                                      >
                                        {sourceText(source)}
                                      </span>
                                    ))
                                : null}
                              {sourceChange === undefined ? null : (
                                <span className="creation-sheet__row-changed" data-tone="warning">
                                  {sourceChangeText(sourceChange)}
                                </span>
                              )}
                              {originRow === undefined ? null : (
                                <span className="creation-sheet__row-hint creation-sheet__row-origin-hint">
                                  {originStatusText(originRow)}
                                </span>
                              )}
                            </span>
                            <input
                              className="creation-sheet__row-control"
                              type="checkbox"
                              checked={repoSelected}
                              disabled={!isSelectableRepository(repo) || frozen || rowUpdateActive}
                              onChange={() => {
                                if (repo.identity === undefined) return;
                                const identity = repo.identity;
                                const isSelected = repoSelections.some((selection) =>
                                  sameRepoIdentity(selection.identity, identity),
                                );
                                const nextSelections = isSelected
                                  ? repoSelections.filter(
                                      (selection) =>
                                        !sameRepoIdentity(selection.identity, identity),
                                    )
                                  : [...repoSelections, { key: repo.name, identity }];
                                setRepoSelections(nextSelections);
                                // Choosing keeps the full list open on a
                                // narrow sheet until Done choosing.
                                setRepoEditing(true);
                                // Deselecting a repository retires its
                                // row-scoped update notices with it.
                                if (isSelected) {
                                  setUpdateNotices((current) =>
                                    withoutNoticesFor(current, identity),
                                  );
                                }
                                const nextKeys = resolvedSelectionKeys(
                                  reconcileRepoSelections(nextSelections, repositories),
                                );
                                setRepositoryFiles((files) =>
                                  files.filter((file) => nextKeys.includes(file.repoKey)),
                                );
                                setRepoError(null);
                              }}
                            />
                          </label>
                          {originRow !== undefined && originRow.status !== 'checking' ? (
                            <div className="creation-sheet__row-origin-actions">
                              {updateTarget !== null ? (
                                <span className="creation-sheet__row-update-copy">
                                  {updateImpactText(updateTarget, serverLabel)}
                                </span>
                              ) : updateBlockedText !== null ? (
                                <span className="creation-sheet__row-update-copy creation-sheet__row-update-copy--blocked">
                                  {updateBlockedText}
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className="creation-sheet__button"
                                disabled={frozen || rowUpdateActive}
                                onClick={() => {
                                  requestOriginRecheck(repo.name);
                                  // On an uncertain row, Check again also
                                  // re-triggers the settlement read.
                                  if (rowUncertain) {
                                    setReconcileRevision((revision) => revision + 1);
                                  }
                                }}
                              >
                                Check again
                              </button>
                              {updateTarget !== null ? (
                                <button
                                  type="button"
                                  className="creation-sheet__button"
                                  disabled={frozen || rowUpdateActive || rowUncertain}
                                  onClick={() => requestSourceUpdate(originRow)}
                                >
                                  {rowUpdateActive ? 'Updating…' : 'Update from origin'}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                          {rowUncertainRecord !== undefined ? (
                            <p
                              className="creation-sheet__row-update-notice"
                              role="status"
                              data-tone="warning"
                            >
                              {updateUncertainText(rowUncertainRecord, serverLabel)}
                            </p>
                          ) : updateNotice === undefined ? null : (
                            <p
                              className="creation-sheet__row-update-notice"
                              role="status"
                              data-tone={updateNotice.tone}
                            >
                              {updateNotice.text}
                            </p>
                          )}
                          {repo.valid && !repo.featureReady && repo.identity !== undefined ? (
                            <div className="creation-sheet__row-initialize">
                              <button
                                type="button"
                                className="creation-sheet__button"
                                aria-expanded={initializeExpandedKey === repo.name}
                                aria-controls={`repo-${encodeURIComponent(repo.name)}-initialize-copy`}
                                disabled={initializeSuppressed(repo) || frozen}
                                onClick={() =>
                                  setInitializeExpandedKey((current) =>
                                    current === repo.name ? null : repo.name,
                                  )
                                }
                              >
                                Create initial commit…
                              </button>
                              {initializeExpandedKey === repo.name ? (
                                <InitializeOffer
                                  idPrefix={`repo-${encodeURIComponent(repo.name)}`}
                                  controller={{
                                    pending: initializeSuppressed(repo),
                                    error: initializeError,
                                    onInitialize: () => {
                                      const identity = repo.identity;
                                      if (identity === undefined) return;
                                      // The rejection is already surfaced as the scoped
                                      // offer error; this catch only keeps the discarded
                                      // promise quiet.
                                      void handleInitialize({
                                        repoKey: repo.name,
                                        identity,
                                        path: repo.path,
                                      }).catch(() => undefined);
                                    },
                                    onDecline: () => setInitializeExpandedKey(null),
                                  }}
                                />
                              ) : null}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                    {filteredRepositories.length === 0 &&
                    unresolvedSelections.length === 0 &&
                    folderScope === null ? (
                      <li className="creation-sheet__row-item creation-sheet__row-empty">
                        No repositories match “{repoQuery.trim()}”.
                      </li>
                    ) : null}
                  </ul>
                )}
                <FieldError id="creation-repositories-error" message={repoError} />
              </fieldset>
              <section
                className="creation-sheet__browser"
                aria-label="Add a repository to the workspace"
                {...(emptyWorkspace ? { 'data-primary': 'true' } : {})}
              >
                <div className="creation-sheet__browser-head">
                  <h3 className="creation-sheet__browser-title">
                    {emptyWorkspace
                      ? 'Add your first repository'
                      : remoteServer
                        ? 'Find a repository on the server'
                        : 'Bring in another folder'}
                  </h3>
                  {remoteServer ? null : (
                    <button
                      ref={browseButtonRef}
                      type="button"
                      className="creation-sheet__button"
                      disabled={folderPending || frozen}
                      onClick={() => void browseDirectory()}
                    >
                      Browse for folder
                    </button>
                  )}
                </div>
                {remoteServer ? (
                  <div className="creation-sheet__path-entry">
                    <label className="creation-sheet__field">
                      <span className="creation-sheet__field-label">Folder path on the server</span>
                      <input
                        ref={folderPathRef}
                        id="creation-folder-path"
                        className="creation-sheet__input"
                        type="text"
                        value={folderDraft}
                        placeholder="/srv/work/my-repo"
                        spellCheck={false}
                        autoComplete="off"
                        disabled={folderPending || frozen}
                        aria-invalid={fieldAriaInvalid(folderError !== null)}
                        aria-describedby={fieldAriaDescribedBy(
                          'creation-folder-path-error',
                          folderError !== null,
                        )}
                        onChange={(event) => {
                          setFolderDraft(event.target.value);
                          setFolderError(null);
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key === 'Enter' &&
                            !event.nativeEvent.isComposing &&
                            event.keyCode !== 229
                          ) {
                            event.preventDefault();
                            findTypedFolder();
                          }
                        }}
                      />
                    </label>
                    <p className="creation-sheet__browser-hint">
                      Agentico looks for repositories at or below this path among the workspace
                      roots the server administrator configured. Nothing on the server changes.
                    </p>
                    <div className="creation-sheet__browser-actions">
                      <button
                        type="button"
                        className="creation-sheet__button"
                        disabled={folderPending || frozen || folderDraft.trim() === ''}
                        onClick={findTypedFolder}
                      >
                        {folderPending ? 'Looking…' : 'Find repositories'}
                      </button>
                    </div>
                    <FieldError id="creation-folder-path-error" message={folderError} />
                  </div>
                ) : null}
                <p className="creation-sheet__browser-notice" role="status" aria-live="polite">
                  {folderNotice}
                </p>
                {revealKey !== null ? (
                  <div className="creation-sheet__browser-actions">
                    <button
                      type="button"
                      className="creation-sheet__button"
                      onClick={() => revealRepository(revealKey)}
                    >
                      Show {revealKey}
                    </button>
                  </div>
                ) : null}
                {folderActionError !== null ? (
                  <ErrorSurface
                    error={folderActionError}
                    variant="compact"
                    caption={
                      folderCandidate === null
                        ? undefined
                        : `Nothing was changed at ${folderCandidate}`
                    }
                  />
                ) : null}
                {folderUnclear !== null ? (
                  <div className="creation-sheet__browser-actions">
                    <button
                      type="button"
                      className="creation-sheet__button"
                      disabled={folderPending}
                      onClick={refreshUnclearFolder}
                    >
                      Refresh
                    </button>
                  </div>
                ) : null}
                {cleanupParent !== null ? (
                  <div className="preparation-warning" role="status">
                    <h4 className="preparation-warning__title">
                      A temporary workspace root may still be configured
                    </h4>
                    <p className="preparation-warning__body">
                      Agentico added <code>{cleanupParent}</code> only to initialize a folder inside
                      it, and couldn’t confirm it was removed afterwards. Other repositories in it
                      may appear in discovery until it is. Your initialized repository is
                      unaffected.
                    </p>
                    <div className="preparation-warning__actions">
                      <button
                        type="button"
                        className="creation-sheet__button"
                        disabled={cleanupPending}
                        onClick={() => settleCleanup(false)}
                      >
                        Check again
                      </button>
                      <button
                        type="button"
                        className="creation-sheet__button"
                        disabled={cleanupPending}
                        onClick={() => settleCleanup(true)}
                      >
                        Remove {cleanupParent}
                      </button>
                    </div>
                  </div>
                ) : null}
                {!remoteServer && folderCandidate !== null && !folderHoldsNoRepository ? (
                  <FolderReview
                    idPrefix="creation"
                    path={folderCandidate}
                    serverLabel={computer}
                    confirmLabel="Use this folder"
                    state={folderSave.state}
                    onConfirm={() => folderSave.save(folderCandidate)}
                    onRecheck={() => folderSave.recheck(folderCandidate)}
                    onChooseAnother={() => void browseDirectory()}
                    onCancel={cancelFolderReview}
                  />
                ) : null}
                {folderCandidate !== null && folderHoldsNoRepository ? (
                  <section className="folder-next" aria-labelledby="creation-folder-next-title">
                    <h4 id="creation-folder-next-title" className="folder-next__title">
                      {remoteServer ? 'No repository found' : 'No repository in this folder'}
                    </h4>
                    <code className="creation-sheet__browser-path">{folderCandidate}</code>
                    <p className="folder-next__body">
                      {remoteServer
                        ? 'The server lists only repositories inside the workspace roots its administrator configured. Check the path, refresh, or ask the administrator to add a root that contains this folder. You can also create or clone a repository below.'
                        : 'The folder stays saved as a workspace root. Initialize it as a new repository if it is empty, choose another folder, or create or clone a repository below.'}
                    </p>
                    <div className="folder-next__actions">
                      {remoteServer ? (
                        <>
                          <button
                            type="button"
                            className="creation-sheet__button"
                            onClick={() => {
                              setFolderCandidate(null);
                              setFolderHoldsNoRepository(false);
                              requestAnimationFrame(() => folderPathRef.current?.focus());
                            }}
                          >
                            Edit path
                          </button>
                          <button
                            type="button"
                            className="creation-sheet__button"
                            disabled={folderPending}
                            onClick={findTypedFolder}
                          >
                            Refresh
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="creation-sheet__button creation-sheet__button--primary"
                            disabled={folderPending || frozen}
                            onClick={() => setConsentOpen(true)}
                          >
                            Initialize it as a repository…
                          </button>
                          <button
                            type="button"
                            className="creation-sheet__button"
                            disabled={folderPending}
                            onClick={() => void browseDirectory()}
                          >
                            Choose another folder…
                          </button>
                        </>
                      )}
                    </div>
                  </section>
                ) : null}
                {folderCandidate === null && folderNotice === '' ? (
                  <p className="creation-sheet__browser-hint">
                    {remoteServer
                      ? 'Or create or clone a repository in a workspace root the administrator configured.'
                      : 'Choosing a folder changes nothing until you review it and choose Use this folder.'}
                  </p>
                ) : null}
                <div className="creation-sheet__browser-actions">
                  <button
                    type="button"
                    className="creation-sheet__button"
                    disabled={frozen}
                    onClick={() => {
                      setCreateOpen(true);
                      setFolderNotice('');
                    }}
                  >
                    Create a repository…
                  </button>
                  <button
                    type="button"
                    className="creation-sheet__button"
                    disabled={frozen}
                    onClick={() => {
                      setCloneOpen(true);
                      setFolderNotice('');
                    }}
                  >
                    Clone a repository…
                  </button>
                </div>
              </section>
              <fieldset className="creation-sheet__group">
                <legend className="creation-sheet__group-label">Local source</legend>
                <div className="creation-sheet__rows">
                  <label className="creation-sheet__row creation-sheet__row--choice">
                    <input
                      type="radio"
                      name="branch"
                      checked={!useCurrentBranch}
                      disabled={sourceUpdate.phase === 'active'}
                      onChange={() => setUseCurrentBranch(false)}
                    />
                    <span className="creation-sheet__row-name">Default branches</span>
                  </label>
                  <label className="creation-sheet__row creation-sheet__row--choice">
                    <input
                      type="radio"
                      name="branch"
                      checked={useCurrentBranch}
                      disabled={sourceUpdate.phase === 'active'}
                      onChange={() => setUseCurrentBranch(true)}
                    />
                    <span className="creation-sheet__row-name">Current branches</span>
                  </label>
                </div>
                {sourceState.phase === 'loading' ? (
                  <p className="creation-sheet__row-hint" role="status">
                    Resolving local sources…
                  </p>
                ) : sourceState.phase === 'error' ? (
                  <ErrorSurface error={sourceState.error} />
                ) : null}
                <p className="creation-sheet__row-hint">
                  Selected sources are compared with their origin branches automatically. Checks
                  only fetch from origin — they never change your repositories — and creation always
                  starts from the local source you accept. Update from origin fast-forwards exactly
                  one branch in the original repository on the connected server: an unoccupied
                  branch moves only its ref, while a branch checked out there also advances the
                  repository's files and requires a clean checkout with no untracked files. Incoming
                  files never overwrite ignored content, branches checked out in other linked
                  worktrees must be updated in those worktrees, and ahead or diverged branches are
                  never rewound. Resolve local work outside Agentico before checking again; a valid
                  local commit can still be accepted with a warning after a refused update or a
                  failed check.
                </p>
              </fieldset>
            </>
          )}
        </section>
      </div>
    </section>
  );

  return (
    <div className="sheet-scrim creation-sheet__scrim">
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="creation-sheet-title"
        className="sheet creation-sheet"
        data-step={stepIndex === 0 ? 'describe' : 'confirm'}
        data-layout={narrow ? 'narrow' : 'wide'}
        tabIndex={-1}
        onFocus={(event) => {
          const target = event.target;
          focusIdRef.current = target instanceof HTMLElement && target.id !== '' ? target.id : null;
        }}
      >
        <header className="creation-sheet__head" inert={discardOpen}>
          <h1 id="creation-sheet-title" className="creation-sheet__title">
            New feature
          </h1>
          {loadedDefaults === null ? null : (
            <nav className="creation-sheet__rail" aria-label="Creation steps">
              {STEPS.map((step, index) => {
                const railState =
                  index < stepIndex ? 'done' : index === stepIndex ? 'current' : 'upcoming';
                return (
                  <button
                    key={step}
                    type="button"
                    className="creation-sheet__rail-step"
                    data-state={railState}
                    aria-current={index === stepIndex ? 'step' : undefined}
                    // Describe is reachable from Confirm until the request is
                    // sent; Confirm is reached only through validation.
                    disabled={index !== 0 || stepIndex === 0 || frozen}
                    onClick={() => goToDescribe()}
                  >
                    <span className="creation-sheet__rail-number" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="creation-sheet__rail-label">{step}</span>
                  </button>
                );
              })}
            </nav>
          )}
        </header>

        <form
          className="creation-sheet__form"
          aria-label="Create a feature"
          // Behind the discard prompt the form takes no focus or input.
          inert={discardOpen}
          noValidate
          onSubmit={submit}
          onKeyDown={blockImplicitSubmit}
        >
          <div
            ref={bodyRef}
            className="sheet__body creation-sheet__body"
            onScroll={(event) => {
              scrollRef.current = event.currentTarget.scrollTop;
            }}
          >
            {state.phase === 'error' ? (
              <ErrorSurface
                error={state.error}
                variant="compact"
                localAction={retryAction(loadInitialDefaults)}
              />
            ) : (
              <>
                {formError !== null ? (
                  <ErrorSurface
                    error={formError}
                    variant="compact"
                    rootRef={formErrorRef}
                    rootTabIndex={-1}
                  />
                ) : checkError !== null ? (
                  <ErrorSurface
                    error={checkError}
                    variant="compact"
                    caption="The run could not be rechecked before creating"
                    rootRef={formErrorRef}
                    rootTabIndex={-1}
                    localAction={retryAction(() => {
                      setCheckError(null);
                      if (submission?.status === 'uncertain') void retryCreation();
                      else void startSubmit();
                    })}
                  />
                ) : null}
                {stepIndex === 0 ? describeStep : confirmStep}
              </>
            )}
          </div>

          <footer className="sheet__footer creation-sheet__footer">
            <button type="button" className="sheet__footer-secondary" onClick={requestCancel}>
              Cancel
            </button>
            <span className="sheet__footer-note" id="creation-footer-note">
              {footerNote}
            </span>
            {loadedDefaults === null ? null : (
              <div className="creation-sheet__footer-trailing">
                {stepIndex === 1 && !frozen ? (
                  <button
                    type="button"
                    className="sheet__footer-secondary"
                    onClick={() => goToDescribe()}
                  >
                    Back
                  </button>
                ) : null}
                {stepIndex === 0 ? (
                  <button
                    key="next-step"
                    type="button"
                    className="sheet__footer-primary"
                    disabled={!frozen && selectedKeys.length > 0 && sourceState.phase === 'loading'}
                    onClick={(event) => {
                      // React can reuse this DOM node for the final action
                      // when the click advances; the browser default must
                      // never become a submission.
                      event.preventDefault();
                      goToConfirm();
                    }}
                  >
                    Next: Confirm
                  </button>
                ) : submission === null ? (
                  <button
                    key="create-feature"
                    ref={createButtonRef}
                    type="submit"
                    className="sheet__footer-primary"
                    aria-describedby="creation-footer-note"
                    disabled={checking || blockedReason !== null}
                    onKeyDown={(event) => {
                      // A held key never repeats a creation.
                      if (event.repeat) event.preventDefault();
                    }}
                  >
                    {autoStart ? 'Create and start' : 'Create feature'}
                  </button>
                ) : null}
              </div>
            )}
          </footer>
          <p className="visually-hidden" role="status" aria-live="polite">
            {announcement}
          </p>
        </form>

        {cloneOpen ? (
          <PickerCloneDialog
            connection={connection}
            workspaceRoots={cloneableRoots}
            association={cloneAssociation}
            operation={cloneOperation}
            onAssociate={(association) => setCloneAssociation(association)}
            onRefresh={resolveCloneOperation}
            onReadinessChanged={applyCatalogSnapshot}
            initializeOffer={cloneInitializeOffer}
            onClose={() => setCloneOpen(false)}
          />
        ) : null}

        {createOpen ? (
          <PickerCreateDialog
            connection={connection}
            workspaceRoots={cloneableRoots}
            onCreate={handleCreate}
            onReadinessChanged={applyCatalogSnapshot}
            repositories={repositories}
            onPossibleMatch={(repo) => {
              // A deliberate choice by the author; identity was not proved.
              if (selectDiscovered(repo)) {
                setFolderScope(null);
                setRepoQuery('');
                setFocusRepoKey(repo.name);
                setCreateOpen(false);
                setFolderNotice(`Selected ${repo.name}.`);
              }
            }}
            onClose={() => setCreateOpen(false)}
          />
        ) : null}

        {discardOpen ? (
          <DiscardDialog onKeepEditing={() => setDiscardOpen(false)} onDiscard={handleClose} />
        ) : null}

        {consentOpen && folderCandidate !== null ? (
          <ConsentDialog
            path={folderCandidate}
            computer={computer}
            temporaryParent={(() => {
              const plan = planInitialization(folderCandidate, workspaceRoots);
              return plan.kind === 'temporary-parent' ? plan.parent : null;
            })()}
            busy={folderPending}
            onConfirm={() => void initializeFolder()}
            onCancel={() => setConsentOpen(false)}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The unsaved-work confirmation, rendered as the innermost dialog inside the
 * sheet so the shared modal-dismiss hook hands Escape to it while it is open.
 * Focus lands on the safe action first.
 */
function DiscardDialog({ onKeepEditing, onDiscard }: { onKeepEditing(): void; onDiscard(): void }) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    keepRef.current?.focus();
    // Tab and Shift+Tab cycle the dialog's own actions, wherever focus is:
    // the sheet's focus trap yields to a nested dialog, so this one owns it.
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return;
      const node = dialogRef.current;
      if (node === null) return;
      const items = Array.from(node.querySelectorAll<HTMLElement>('button:not([disabled])'));
      event.preventDefault();
      if (items.length === 0) return;
      const index =
        document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
      const next = event.shiftKey
        ? index <= 0
          ? items.length - 1
          : index - 1
        : index === -1 || index === items.length - 1
          ? 0
          : index + 1;
      items[next]?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="impact-dialog__backdrop">
      <div
        ref={dialogRef}
        className="impact-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Discard feature draft"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            onKeepEditing();
          }
        }}
      >
        <h2>Discard this feature draft?</h2>
        <p>Your entered feature details have not been created.</p>
        <div className="impact-dialog__actions">
          <button type="button" ref={keepRef} onClick={onKeepEditing}>
            Keep editing
          </button>
          <button type="button" className="cockpit__stop" onClick={onDiscard}>
            Discard draft
          </button>
        </div>
      </div>
    </div>
  );
}

function normalizeInquireness(value: string | undefined): 'none' | 'medium' | 'high' {
  return value === 'none' || value === 'high' ? value : 'medium';
}

/** The accepted source, as the branch or detached revision plus its commit. */
function sourceSpec(source: RepositorySourceExpectation): string {
  return source.kind === 'detached'
    ? `detached @ ${shortSha(source.observedSha)}`
    : `${source.branch ?? ''} @ ${shortSha(source.observedSha)}`;
}

function sourceText(source: RepositorySourceExpectation): string {
  return `Source: ${sourceSpec(source)}`;
}

function sourceChangeText(change: { before: string; after: string | null }): string {
  return change.after === null
    ? `Source changed since you reviewed it: was ${shortSha(change.before)}, now unavailable.`
    : `Source changed since you reviewed it: was ${shortSha(change.before)}, now ${shortSha(
        change.after,
      )}. Review it, then continue to Confirm again.`;
}

function capitalize(value: string): string {
  return value === '' ? value : `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}`;
}

function baseName(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut < 0 ? path : path.slice(cut + 1);
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'at an unknown time';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * Long text folds its remainder into a native disclosure, so the summary
 * stays compact while every word remains available in place.
 */
function FoldedText({ text, label }: { text: string; label: string }) {
  if (text.length <= SUMMARY_PREVIEW_CHARS) {
    return <span className="creation-sheet__ledger-text creation-sheet__prose">{text}</span>;
  }
  return (
    <details className="creation-sheet__fold">
      <summary>
        <span className="creation-sheet__ledger-text creation-sheet__prose">
          {text.slice(0, SUMMARY_PREVIEW_CHARS).trimEnd()}…
        </span>{' '}
        <span className="creation-sheet__link">{label}</span>
      </summary>
      <span className="creation-sheet__ledger-text creation-sheet__prose">{text}</span>
    </details>
  );
}

/** Tracks whether the sheet is narrow enough to stack and compact. */
function useNarrowSheet(ref: RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const measure = (width: number) => setNarrow(width > 0 && width < NARROW_SHEET_PX);
    measure(node.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) measure(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return narrow;
}
