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
 * "Address review feedback" full-screen workspace. Replaces the old modal: it
 * swaps the cockpit content for a review inbox backed by the server-owned
 * durable pending draft. A repository/filter rail (wide) or drawer (narrow)
 * owns repository scope, author/type/path filters, and the visible-only bulk
 * actions; the feed renders one labelled section per repository in the
 * server's stable order, with comments oldest-first. `All feedback` shows
 * every section; a repository scope shows just that section.
 *
 * Selection semantics: toggles and bulk actions apply to the visible choice
 * immediately and are serialized through a single promise-queue lane — each
 * request carries the revision acknowledged by the previous successful
 * mutation, unacknowledged edits sit in an overlay the acknowledgement never
 * overwrites, and bulk targets are split into deterministic batches of at
 * most 512 reference-only updates, each chained onto the previous batch's
 * returned revision. That persistence protocol — queue, revision chaining,
 * overlay, epoch guard, and every recovery transition — lives in
 * `useReviewFeedbackDraft`; this component only composes view state around
 * it. A visible choice is therefore always committed, saving, or unsaved: a
 * non-conflict save failure keeps the failed batch and every unsent batch
 * visible as unsaved local choices over the last acknowledged revision, stops
 * the queue, freezes selection/bulk/gate/Launch/Back, and focuses a recovery
 * alert offering `Retry save` (outstanding stable references in their
 * original order, bounded batches, from the latest acknowledged revision) or
 * `Reload saved selections` (fetch the authoritative draft first, then
 * deliberately discard the overlay and reset the view). A typed revision
 * conflict never replays local choices over the other writer: it bumps the
 * epoch, refetches through an explicit reloading transition (polite status
 * only, never focused), and publishes the focused conflict explanation only
 * after the committed view has been adopted; a failed reload surfaces its own
 * focused, actionable alert with `Retry reload`, keeping mutations frozen
 * until reconciliation succeeds. Selections hidden by scope or filters are
 * never part of a bulk target set. Launch sends only
 * `{expected_revision, gate}` and stays disabled while a save is pending;
 * a replayed launch response (same child, original counts) is handled
 * identically to the original dispatch. Back waits for the pending save to
 * commit before leaving, so a fresh re-entry restores exactly the selection
 * the user last saw. Scope, filters, scroll, and the drawer reset to their
 * defaults on every fresh entry.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FeatureSnapshot } from '../../../../shared/ipc';
import { useConnectionState, useMediaQuery } from '../../hooks';
import { runPassLaunch } from '../refactor/passLaunch';
import { parseIpcError } from '../../wizard/ipcError';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ScopeDrawer } from './ScopeDrawer';
import { ScopePanel, type ScopeLedgerEntry } from './ScopePanel';
import { ReviewFeedbackFeed, type FeedSection } from './ReviewFeedbackFeed';
import { ReviewFeedbackDetailDialog } from './ReviewFeedbackDetailDialog';
import type { SelectionSaveState } from './ReviewFeedbackCard';
import { SelectionReview } from './SelectionReview';
import { LaunchGate, gateEffect, type GateState } from './LaunchGate';
import { useReviewFeedbackDraft } from './useReviewFeedbackDraft';
import {
  EMPTY_FILTERS,
  facetOptions,
  filtersActive,
  matchesFileScope,
  matchesFilters,
  pruneFiltersForScope,
  scopeGroups,
  type FeedbackFileScope,
  type ReviewFeedbackFilters,
} from './feedbackFilters';
import {
  launchReceiptText,
  launchReviewFeedbackDraft,
  type ReviewFeedbackDraftCommentView,
} from './reviewFeedbackDraftApi';

/**
 * The launch was structurally sound but every selected comment disappeared
 * since the workspace loaded (addressed or deleted upstream). This is its own
 * recovery transition — never the generic launch-failure path: the draft is
 * preserved server-side, so the workspace fetches and adopts the latest
 * authoritative feedback and only then focuses the explanatory notice.
 */
const ZERO_LAUNCHABLE_CODE = 'review_feedback_zero_launchable_selection';

/** Whether this parent may still take a review-feedback pass, as last read. */
type Eligibility =
  | { phase: 'checking' }
  | { phase: 'eligible' }
  | {
      phase: 'ineligible';
      reason: string;
      /**
       * The parent already carries a review-feedback pass: a launch whose
       * response was lost may still replay it, so dispatch defers to the
       * server's replay-or-reject decision.
       */
      replayable: boolean;
    }
  | { phase: 'failed' };

/** Reads the parent fresh and checks its identity and the feedback action. */
async function readEligibility(featureId: string): Promise<Eligibility> {
  let snapshot: FeatureSnapshot;
  try {
    snapshot = await window.agentico.getFeature(featureId);
  } catch {
    return { phase: 'failed' };
  }
  if (snapshot.id !== featureId) {
    return {
      phase: 'ineligible',
      reason: 'this view no longer matches the feature.',
      replayable: false,
    };
  }
  const replayable = snapshot.activeChild?.kind === 'review-feedback';
  const action = snapshot.actions.find((entry) => entry.id === 'review-feedback');
  if (action === undefined) {
    return {
      phase: 'ineligible',
      reason: 'this feature has no review feedback to address.',
      replayable,
    };
  }
  if (!action.enabled) {
    return {
      phase: 'ineligible',
      reason:
        action.disabledReasons[0]?.message ?? 'review feedback is not available for this feature.',
      replayable,
    };
  }
  return { phase: 'eligible' };
}

interface ReviewFeedbackWorkspaceProps {
  featureId: string;
  snapshot: FeatureSnapshot;
  /**
   * Entry from one file's comparison: the feed opens on that repository and
   * exact path, with the constraint visible and removable.
   */
  fileScope?: FeedbackFileScope;
  /** The Back control's label, naming where it returns (default `Back`). */
  backLabel?: string;
  /** Called only once every pending choice has been saved. */
  onBack(): void;
  onDispatched(launch: { childId: string; receipt?: string }): void;
  /** The connected server; defaults to the connection's own identity. */
  serverKey?: string;
}

const LIVE_CONNECTION = new Set(['ready', 'idle', 'resolving-runtime']);

export function ReviewFeedbackWorkspace({
  featureId,
  snapshot,
  fileScope: initialFileScope,
  backLabel = 'Back',
  onBack,
  onDispatched,
  serverKey: serverKeyProp,
}: ReviewFeedbackWorkspaceProps): React.ReactElement {
  const connection = useConnectionState();
  const serverKey =
    serverKeyProp ??
    (connection.status === 'ready' ? (connection.serverKey ?? null) : null) ??
    'local';
  const connectionRef = useRef(connection.status);
  connectionRef.current = connection.status;
  const [fileScope, setFileScope] = useState<FeedbackFileScope | null>(initialFileScope ?? null);
  const [includeOldPath, setIncludeOldPath] = useState(false);
  const [scope, setScope] = useState<string>(initialFileScope?.repo ?? 'all');
  const [filters, setFilters] = useState<ReviewFeedbackFilters>(EMPTY_FILTERS);
  // A launch dispatch that failed before durable creation; Launch re-enables.
  const [launchError, setLaunchError] = useState<CanonicalError | null>(null);
  const [gate, setGate] = useState<GateState>({ value: null, source: 'loading' });
  const [gateAck, setGateAck] = useState(false);
  // A launch whose reply was lost: the notice explains the read-only check.
  const [launchUncertain, setLaunchUncertain] = useState(false);
  const [eligibility, setEligibility] = useState<Eligibility>({ phase: 'checking' });
  const [launching, setLaunching] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detailComment, setDetailComment] = useState<ReviewFeedbackDraftCommentView | null>(null);
  /** The references a selection review opened with; null while the feed shows. */
  const [reviewRows, setReviewRows] = useState<ReadonlySet<string> | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const feedRef = useRef<HTMLElement | null>(null);
  const feedScrollRef = useRef(0);
  const restoreFeedRef = useRef(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const reviewOpenerRef = useRef<HTMLButtonElement | null>(null);
  const reloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const keepChoicesRef = useRef<HTMLButtonElement | null>(null);
  const saveFailureAlertRef = useRef<HTMLDivElement | null>(null);
  const conflictAlertRef = useRef<HTMLDivElement | null>(null);
  const conflictReloadAlertRef = useRef<HTMLDivElement | null>(null);
  const launchAlertRef = useRef<HTMLDivElement | null>(null);
  const launchingRef = useRef(false);
  const gateRef = useRef(gate);
  gateRef.current = gate;
  const fileScopeRef = useRef(fileScope);
  fileScopeRef.current = fileScope;

  // A freshly adopted server view resets view-only state. Ordinary entry
  // returns to All feedback; an exact-file entry keeps its repository and
  // file and drops only the extra filters. Stale detail and selection review
  // close, since their rows may no longer exist.
  const resetView = useCallback((): void => {
    setScope(fileScopeRef.current?.repo ?? 'all');
    setFilters(EMPTY_FILTERS);
    setDrawerOpen(false);
    setDetailComment(null);
    setReviewRows(null);
    setConfirmDiscard(false);
    feedRef.current?.scrollTo?.(0, 0);
  }, []);

  const draft = useReviewFeedbackDraft({ featureId, onAdoptView: resetView });
  const { lifecycle, recovery, pending } = draft;
  const saveFailure = recovery?.kind === 'saveFailed' ? recovery.error : null;
  const frozen = recovery !== null;

  // Actionable alerts own focus; background saving and the in-flight conflict
  // reload only announce politely.
  useEffect(() => {
    if (recovery?.kind === 'saveFailed') saveFailureAlertRef.current?.focus();
    if (recovery?.kind === 'conflictReloadFailed') conflictReloadAlertRef.current?.focus();
    if (recovery?.kind !== 'saveFailed') setConfirmDiscard(false);
  }, [recovery]);
  useEffect(() => {
    if (draft.conflictNotice !== null) conflictAlertRef.current?.focus();
  }, [draft.conflictNotice]);
  useEffect(() => {
    if (launchError !== null) launchAlertRef.current?.focus();
  }, [launchError]);
  // The discard confirmation opens on its safe option; cancelling it hands
  // focus back to the control that asked.
  const discardAskedRef = useRef(false);
  useEffect(() => {
    if (confirmDiscard) {
      discardAskedRef.current = true;
      keepChoicesRef.current?.focus();
    } else if (discardAskedRef.current) {
      discardAskedRef.current = false;
      reloadButtonRef.current?.focus();
    }
  }, [confirmDiscard]);
  const cancelDiscard = useCallback((): void => setConfirmDiscard(false), []);

  const isNarrow = useMediaQuery('(max-width: 900px)');

  // Any recovery overlay interrupts a pending leave: unsaved choices can
  // never leave, and the conflict transitions drop the queue definitionally.
  useEffect(() => {
    if (recovery !== null) setLeaving(false);
  }, [recovery]);

  /** Seeds the gate from the parent's setting unless the reader already chose. */
  const loadGate = useCallback((): void => {
    // A deliberate choice is kept; the read only refreshes what the parent holds.
    const update = (next: (current: GateState) => GateState): void => {
      const value = next(gateRef.current);
      gateRef.current = value;
      setGate(value);
    };
    update((current) =>
      current.source === 'chosen'
        ? { value: current.value, source: 'chosen' }
        : { value: null, source: 'loading' },
    );
    window.agentico
      .getFeatureConfig(featureId)
      .then((config) => {
        const parent = config.current.checkpoints.roadmapReview;
        update((current) =>
          current.source === 'chosen'
            ? { ...current, parent }
            : { value: parent, source: 'inherited', parent },
        );
      })
      .catch(() => {
        update((current) =>
          current.source === 'chosen'
            ? { ...current, parent: null }
            : { value: null, source: 'unavailable', parent: null },
        );
      });
  }, [featureId]);
  useEffect(loadGate, [loadGate]);

  const chooseGate = useCallback((value: boolean): void => {
    const next: GateState = { ...gateRef.current, value, source: 'chosen' };
    gateRef.current = next;
    setGate(next);
  }, []);

  const checkEligibility = useCallback((): Promise<Eligibility> => {
    setEligibility({ phase: 'checking' });
    return readEligibility(featureId).then((result) => {
      setEligibility(result);
      return result;
    });
  }, [featureId]);
  useEffect(() => {
    void checkEligibility();
  }, [checkEligibility]);

  // Widening the window dismisses the drawer; its state resets next entry.
  useEffect(() => {
    if (!isNarrow) setDrawerOpen(false);
  }, [isNarrow]);

  const selectedOf = draft.selectedOf;
  const saveStateOf = useCallback(
    (comment: ReviewFeedbackDraftCommentView): SelectionSaveState => {
      if (pending.has(comment.stableRef)) return saveFailure !== null ? 'unsaved' : 'saving';
      if (draft.conflicted.has(comment.stableRef)) return 'conflict';
      return 'saved';
    },
    [pending, saveFailure, draft.conflicted],
  );

  const counts = useMemo(() => {
    let selected = 0;
    let total = 0;
    for (const group of draft.repos) {
      for (const comment of group.comments) {
        total += 1;
        if (selectedOf(comment)) selected += 1;
      }
    }
    return { selected, total };
  }, [draft.repos, selectedOf]);

  const ledger = useMemo<ScopeLedgerEntry[]>(
    () => [
      { scope: 'all', label: 'All feedback', selected: counts.selected, total: counts.total },
      ...draft.repos.map((group) => ({
        scope: group.repo,
        label: group.repo,
        total: group.comments.length,
        selected: group.comments.filter(selectedOf).length,
      })),
    ],
    [draft.repos, counts, selectedOf],
  );

  /** Groups in the active repository scope, before filters. */
  const scopedGroups = useMemo(() => scopeGroups(draft.repos, scope), [draft.repos, scope]);
  const scopedCount = useMemo(
    () => scopedGroups.reduce((sum, group) => sum + group.comments.length, 0),
    [scopedGroups],
  );
  const options = useMemo(() => facetOptions(scopedGroups), [scopedGroups]);

  /** Per-section matches: filtering never reorders what it keeps. */
  const matchedSections = useMemo<FeedSection[]>(
    () =>
      scopedGroups
        .map((group) => ({
          group,
          comments: group.comments.filter(
            (comment) =>
              (fileScope === null || matchesFileScope(comment, fileScope, includeOldPath)) &&
              matchesFilters(comment, filters),
          ),
        }))
        .filter((section) => section.comments.length > 0),
    [scopedGroups, filters, fileScope, includeOldPath],
  );

  const visibleComments = useMemo(
    () => matchedSections.flatMap((section) => section.comments),
    [matchedSections],
  );
  const visibleCount = visibleComments.length;

  // Bulk targets are exactly the visible comments whose state must change.
  const selectTargets = useMemo(
    () => visibleComments.filter((comment) => !selectedOf(comment)),
    [visibleComments, selectedOf],
  );
  const clearTargets = useMemo(
    () => visibleComments.filter((comment) => selectedOf(comment)),
    [visibleComments, selectedOf],
  );
  const selectedOutside = counts.selected - clearTargets.length;

  /** Repository scope is view state; selections in any scope remain untouched. */
  const changeScope = useCallback(
    (nextScope: string): void => {
      setScope(nextScope);
      setFilters((prev) => pruneFiltersForScope(scopeGroups(draft.repos, nextScope), prev));
    },
    [draft.repos],
  );

  /** Broadens an exact-file entry to the whole draft. */
  const removeFileScope = useCallback((): void => {
    setFileScope(null);
    setIncludeOldPath(false);
    setScope('all');
    setFilters(EMPTY_FILTERS);
  }, []);

  const toggleAuthor = useCallback((author: string): void => {
    setFilters((prev) => ({
      ...prev,
      authors: prev.authors.includes(author)
        ? prev.authors.filter((value) => value !== author)
        : [...prev.authors, author],
    }));
  }, []);

  const toggleType = useCallback((type: ReviewFeedbackDraftCommentView['type']): void => {
    setFilters((prev) => ({
      ...prev,
      types: prev.types.includes(type)
        ? prev.types.filter((value) => value !== type)
        : [...prev.types, type],
    }));
  }, []);

  const onPathChange = useCallback((path: string): void => {
    setFilters((prev) => ({ ...prev, path }));
  }, []);

  /** Clears filter constraints only: scope, selections, and focus are kept. */
  const clearFilters = useCallback((): void => {
    setFilters(EMPTY_FILTERS);
  }, []);

  const closeDrawer = useCallback((): void => {
    setDrawerOpen(false);
    openerRef.current?.focus();
  }, []);

  const openSelectionReview = useCallback((): void => {
    const rows = new Set<string>();
    for (const group of draft.repos) {
      for (const comment of group.comments) {
        if (selectedOf(comment)) rows.add(comment.stableRef);
      }
    }
    feedScrollRef.current = feedRef.current?.scrollTop ?? 0;
    setReviewRows(rows);
  }, [draft.repos, selectedOf]);

  const closeSelectionReview = useCallback((): void => {
    restoreFeedRef.current = true;
    setReviewRows(null);
  }, []);

  // Returning from the selection review puts the feed back where it was and
  // focus on the control that opened the review.
  useLayoutEffect(() => {
    if (reviewRows !== null || !restoreFeedRef.current) return;
    restoreFeedRef.current = false;
    if (feedRef.current !== null) feedRef.current.scrollTop = feedScrollRef.current;
    reviewOpenerRef.current?.focus({ preventScroll: true });
  }, [reviewRows]);

  const saving = pending.size > 0;

  // Back waits for the pending save: the effect fires once the queue drains
  // successfully. A failed save clears `leaving` via the recovery effect
  // above instead, and unresolved unsaved choices can never leave.
  useEffect(() => {
    if (leaving && pending.size === 0 && recovery === null) onBack();
  }, [leaving, pending, recovery, onBack]);

  const requestBack = useCallback((): void => {
    if (saveFailure !== null || launchingRef.current) return;
    if (pending.size === 0) {
      onBack();
      return;
    }
    setLeaving(true);
  }, [pending, saveFailure, onBack]);

  // Any change to what the gate does to both records withdraws consent.
  const effect = gateEffect(gate, snapshot.name);
  const effectKey = `${String(gate.value)}|${String(gate.parent)}`;
  const [ackFor, setAckFor] = useState(effectKey);
  if (ackFor !== effectKey) {
    setAckFor(effectKey);
    setGateAck(false);
  }

  /** Repositories with at least one selected comment, in the server's order. */
  const affectedRepos = useMemo(
    () =>
      draft.repos
        .filter((group) => group.comments.some((comment) => selectedOf(comment)))
        .map((group) => group.repo),
    [draft.repos, selectedOf],
  );

  /** The first reason the launch action cannot run now, in plain words. */
  const launchBlocker = ((): string | null => {
    if (lifecycle.phase !== 'ready') return 'Feedback is still loading.';
    if (eligibility.phase === 'checking') return 'Checking that this feature can take feedback…';
    if (eligibility.phase === 'failed') return 'Couldn’t confirm this feature can take feedback.';
    if (eligibility.phase === 'ineligible') return `Can’t address feedback: ${eligibility.reason}`;
    if (recovery?.kind === 'saveFailed') return 'Retry or reload your unsaved choices first.';
    if (recovery !== null) return 'Waiting for selections to reload.';
    if (leaving) return 'Saving before going back.';
    if (saving) return 'Waiting for your choices to save.';
    if (gate.value === null) return 'Choose whether to pause for review.';
    if (counts.selected === 0) return 'Select at least one comment to address.';
    if (launchUncertain) return 'The last launch is being checked. Nothing more is sent.';
    if (effect?.needsAck === true && !gateAck) return 'Confirm the review-pause change first.';
    return null;
  })();
  // A pending or active feedback pass may be the reply a lost launch never
  // received: the identical parent, revision and gate can be recovered once,
  // deliberately. The server decides; a different revision or gate is refused.
  const recoverable =
    eligibility.phase === 'ineligible' &&
    eligibility.replayable &&
    !launching &&
    recovery === null &&
    !saving &&
    gate.value !== null;

  const latestRef = useRef({ draft, gate, saving, selected: counts.selected });
  latestRef.current = { draft, gate, saving, selected: counts.selected };

  const dispatch = useCallback(
    (replay: boolean): void => {
      if (launchingRef.current) return;
      if (!replay && launchBlocker !== null) return;
      launchingRef.current = true;
      setLaunching(true);
      setLaunchError(null);
      draft.dismissNotices();
      const finish = (): void => {
        launchingRef.current = false;
        setLaunching(false);
      };
      // Recheck at dispatch: the parent may have changed since entry.
      void checkEligibility()
        .then(async (result) => {
          const latest = latestRef.current;
          const dispatchable = replay
            ? result.phase === 'ineligible' && result.replayable
            : result.phase === 'eligible';
          if (
            !dispatchable ||
            latest.saving ||
            latest.draft.recovery !== null ||
            latest.gate.value === null
          ) {
            return;
          }
          const gateValue = latest.gate.value;
          const selected = latest.selected;
          const outcome = await runPassLaunch({
            serverKey,
            parent: snapshot,
            effect: 'launch-feedback',
            replay,
            currentServerKey: () => (LIVE_CONNECTION.has(connectionRef.current) ? serverKey : null),
            send: () =>
              launchReviewFeedbackDraft({
                parentId: featureId,
                expectedRevision: latest.draft.getRevision(),
                gate: gateValue,
              }).then((reply) => ({ ...reply, result: replay ? 'replayed' : 'launched' })),
          });
          switch (outcome.kind) {
            case 'launched': {
              // A replayed response carries the original child and counts.
              const counted = launchReceiptText(outcome.reply);
              const included = replay
                ? 'Recovered the earlier launch'
                : `${selected} ${selected === 1 ? 'comment' : 'comments'} included`;
              const receipt = counted === undefined ? included : `${included} · ${counted}`;
              onDispatched({ childId: outcome.reply.childId, receipt });
              onBack();
              return;
            }
            case 'rejected':
            case 'save-failed':
            case 'up-to-date': {
              const parsed = outcome.error;
              // A stale view, a missing draft or nothing left to launch all
              // reconcile through the authoritative reload; the next launch is
              // a new deliberate action.
              if (
                parsed.code === 'review_feedback_revision_conflict' ||
                parsed.code === 'review_feedback_draft_not_found' ||
                parsed.code === ZERO_LAUNCHABLE_CODE
              ) {
                draft.recoverFromConflict(parsed);
                return;
              }
              setLaunchError(parsed);
              return;
            }
            case 'uncertain':
              setLaunchUncertain(true);
              setLaunchError(outcome.error);
              return;
            case 'refused':
            case 'changed':
            case 'mismatch':
              setLaunchError({
                code: 'launch_target_changed',
                class: 'needs_action',
                title: 'Nothing was sent',
                summary: outcome.reason,
              } as CanonicalError);
              return;
          }
        })
        .catch((err: unknown) => setLaunchError(parseIpcError(err)))
        .finally(finish);
    },
    [launchBlocker, draft, checkEligibility, featureId, onDispatched, onBack, serverKey, snapshot],
  );
  const launch = useCallback((): void => dispatch(false), [dispatch]);

  const launchLabel =
    saveFailure !== null
      ? 'Unsaved choices — retry or reload'
      : launching
        ? 'Addressing…'
        : counts.selected === 0
          ? 'Select comments to address'
          : `Address comments (${counts.selected})`;

  const activeFilters = filtersActive(filters);

  const selectVisible = useCallback(
    (): void =>
      draft.applyBulk(
        selectTargets.map((comment) => ({ stableRef: comment.stableRef, selected: true })),
      ),
    [draft, selectTargets],
  );
  const clearVisible = useCallback(
    (): void =>
      draft.applyBulk(
        clearTargets.map((comment) => ({ stableRef: comment.stableRef, selected: false })),
      ),
    [draft, clearTargets],
  );

  // Escape leaves through the same guarded path as Back, after any inner
  // surface (detail, drawer, discard confirmation, selection review) closes.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (detailComment !== null || drawerOpen) return;
    event.preventDefault();
    if (confirmDiscard) {
      cancelDiscard();
      return;
    }
    if (reviewRows !== null) {
      closeSelectionReview();
      return;
    }
    if (!launching && !leaving) requestBack();
  };

  const panel = (
    <ScopePanel
      ledger={ledger}
      scope={scope}
      onScope={changeScope}
      authors={options.authors}
      types={options.types}
      filters={filters}
      onToggleAuthor={toggleAuthor}
      onToggleType={toggleType}
      onPathChange={onPathChange}
      visibleCount={visibleCount}
      scopedCount={scopedCount}
      selectVisibleCount={selectTargets.length}
      clearVisibleCount={clearTargets.length}
      onSelectVisible={selectVisible}
      onClearVisible={clearVisible}
      launching={launching}
      mutationsDisabled={frozen}
      fileScope={fileScope}
      onRemoveFileScope={removeFileScope}
    />
  );

  const feed = (
    <ReviewFeedbackFeed
      sections={matchedSections}
      filters={filters}
      activeFilters={activeFilters}
      visibleCount={visibleCount}
      scopedCount={scopedCount}
      selectedOf={selectedOf}
      saveStateOf={saveStateOf}
      fileScope={fileScope}
      onRemoveFileScope={removeFileScope}
      includeOldPath={includeOldPath}
      onIncludeOldPath={setIncludeOldPath}
      selectionDisabled={launching || frozen}
      onToggle={draft.toggle}
      onOpen={setDetailComment}
      onToggleAuthor={toggleAuthor}
      onToggleType={toggleType}
      onPathChange={onPathChange}
      onClearFilters={clearFilters}
      feedRef={feedRef}
    />
  );

  const unsavedCount = pending.size;

  return (
    <div
      className="review-feedback-workspace"
      role="dialog"
      aria-modal="true"
      aria-label="Address review feedback"
      aria-busy={launching}
      onKeyDown={onKeyDown}
    >
      <header className="review-feedback-workspace__header">
        <button
          type="button"
          className="review-feedback-workspace__back"
          onClick={requestBack}
          disabled={launching || leaving || saveFailure !== null}
        >
          {leaving ? 'Saving…' : backLabel}
        </button>
        <div className="review-feedback-workspace__heading">
          <h2 className="review-feedback-workspace__title">Address review feedback</h2>
          <p className="review-feedback-workspace__subtitle">
            Review unaddressed pull-request feedback across {snapshot.name}&rsquo;s repositories and
            address the comments you keep selected in a new child pass.
          </p>
        </div>
        <p className="review-feedback-workspace__ledger" aria-live="polite">
          {counts.selected} of {counts.total} selected
          {saving && saveFailure === null ? ' · saving…' : ''}
          {saveFailure !== null ? ' · includes unsaved choices' : ''}
        </p>
      </header>

      {launching ? (
        <p className="sr-only" role="status">
          Addressing selected comments…
        </p>
      ) : null}

      {saveFailure !== null ? (
        <>
          {/* The frozen recovery card: the canonical error owns the text, the
           * hardcoded lead rides as the caption, Retry save is the primary
           * in-card action, and Reload saved selections stays a sibling that
           * first confirms what it discards. */}
          <ErrorSurface
            error={saveFailure}
            variant="compact"
            caption="Choices not saved"
            rootRef={saveFailureAlertRef}
            rootTabIndex={-1}
            localAction={
              draft.retrying
                ? { label: 'Retry save', disabledReason: 'Retrying…' }
                : { label: 'Retry save', onAction: draft.retrySave }
            }
          />
          {confirmDiscard ? (
            <div
              className="review-feedback-confirm"
              role="group"
              aria-labelledby="review-feedback-confirm-title"
            >
              <p id="review-feedback-confirm-title" className="review-feedback-confirm__title">
                Discard {unsavedCount} unsaved {unsavedCount === 1 ? 'choice' : 'choices'}?
              </p>
              <p className="review-feedback-confirm__detail">
                Reloading replaces them with the selections saved for this feature. They stay here
                until the reload succeeds.
              </p>
              <div className="review-feedback-confirm__actions">
                <button ref={keepChoicesRef} type="button" onClick={cancelDiscard}>
                  Keep my choices
                </button>
                <button
                  type="button"
                  className="review-feedback-confirm__discard"
                  disabled={draft.retrying}
                  onClick={() => {
                    setConfirmDiscard(false);
                    setLaunchError(null);
                    draft.reloadSavedSelections();
                  }}
                >
                  Discard and reload
                </button>
              </div>
            </div>
          ) : (
            <button
              ref={reloadButtonRef}
              type="button"
              disabled={draft.retrying}
              onClick={() => setConfirmDiscard(true)}
            >
              Reload saved selections
            </button>
          )}
        </>
      ) : null}

      {recovery?.kind === 'conflictReloading' ? (
        <p role="status" className="review-feedback-workspace__status">
          Reloading selections…
        </p>
      ) : null}

      {recovery?.kind === 'conflictReloadFailed' ? (
        <ErrorSurface
          error={recovery.error}
          variant="compact"
          caption="Selections could not be reloaded"
          rootRef={conflictReloadAlertRef}
          rootTabIndex={-1}
          localAction={{ label: 'Retry reload', onAction: draft.retryConflictReload }}
        />
      ) : null}

      {draft.conflictNotice !== null ? (
        <ErrorSurface
          error={draft.conflictNotice}
          variant="compact"
          caption={
            draft.conflictNotice.code === ZERO_LAUNCHABLE_CODE
              ? 'Selected feedback is gone'
              : 'Selections reloaded'
          }
          rootRef={conflictAlertRef}
          rootTabIndex={-1}
        />
      ) : null}

      {launchError !== null ? (
        /* The footer's Address comments button is the retry; it stays where
         * the user already is instead of being duplicated in the card. */
        <ErrorSurface
          error={launchError}
          variant="compact"
          caption="Comments could not be addressed"
          rootRef={launchAlertRef}
          rootTabIndex={-1}
        />
      ) : null}

      {draft.reloaded ? (
        <p role="status" className="review-feedback-workspace__status">
          {fileScope === null
            ? 'Saved selections reloaded; view reset to All feedback.'
            : `Saved selections reloaded; showing feedback for ${fileScope.path}.`}
        </p>
      ) : null}

      {lifecycle.phase === 'loading' ? (
        <p role="status" className="review-feedback-workspace__status">
          Fetching review feedback…
        </p>
      ) : null}

      {lifecycle.phase === 'error' ? (
        <ErrorSurface
          error={lifecycle.error}
          variant="compact"
          caption="Review feedback could not be loaded"
          localAction={{
            label: 'Retry',
            onAction: () => {
              setLaunchError(null);
              draft.reload();
            },
          }}
        />
      ) : null}

      {lifecycle.phase === 'ready' ? (
        counts.total === 0 ? (
          <div className="review-feedback-empty">
            <p className="review-feedback-empty__title" role="status">
              No unaddressed comments. Every repository is up to date.
            </p>
            <p className="review-feedback-empty__hint">
              Feedback can arrive at any time — refresh to check the pull requests again, or go back
              to the feature.
            </p>
            <div className="review-feedback-empty__actions">
              <button
                type="button"
                className="launcher-modal__primary"
                disabled={launching}
                onClick={() => {
                  setLaunchError(null);
                  draft.reload();
                }}
              >
                Refresh feedback
              </button>
              <button
                type="button"
                className="review-feedback-empty__back"
                disabled={launching || leaving}
                onClick={requestBack}
              >
                {leaving ? 'Saving…' : backLabel}
              </button>
            </div>
          </div>
        ) : (
          <>
            {reviewRows !== null ? (
              <SelectionReview
                repos={draft.repos}
                rows={reviewRows}
                selectedCount={counts.selected}
                selectedOf={selectedOf}
                saveStateOf={saveStateOf}
                selectionDisabled={launching || frozen}
                onToggle={draft.toggle}
                onOpen={setDetailComment}
                onClose={closeSelectionReview}
              />
            ) : null}
            <div
              className="review-feedback-workspace__body"
              data-narrow={isNarrow}
              hidden={reviewRows !== null}
            >
              {isNarrow ? (
                <>
                  <button
                    ref={openerRef}
                    type="button"
                    className="review-feedback-workspace__opener"
                    aria-expanded={drawerOpen}
                    aria-controls="review-feedback-scope-drawer"
                    onClick={() => setDrawerOpen(true)}
                  >
                    Repositories and filters
                  </button>
                  {feed}
                  {drawerOpen ? (
                    <ScopeDrawer title="Repositories and filters" onClose={closeDrawer}>
                      {panel}
                    </ScopeDrawer>
                  ) : null}
                </>
              ) : (
                <>
                  <nav className="review-feedback-workspace__rail" aria-label="Feedback scope">
                    {panel}
                  </nav>
                  {feed}
                </>
              )}
            </div>
            <footer className="review-feedback-workspace__footer">
              <div className="review-feedback-selection-ledger" role="group" aria-label="Selection">
                <p className="review-feedback-selection-ledger__counts" aria-live="polite">
                  <span>
                    {visibleCount} of {counts.total} comments match
                  </span>
                  <span>{counts.selected} selected across all repositories</span>
                  <span data-emphasis={selectedOutside > 0}>
                    {selectedOutside} selected outside this view
                  </span>
                </p>
                {reviewRows === null ? (
                  <button
                    ref={reviewOpenerRef}
                    type="button"
                    className="review-feedback-selection-ledger__review"
                    disabled={counts.selected === 0}
                    onClick={openSelectionReview}
                  >
                    Review selected ({counts.selected})
                  </button>
                ) : null}
              </div>
              <LaunchGate
                gate={gate}
                parentName={snapshot.name}
                disabled={launching || frozen}
                acknowledged={gateAck}
                onAcknowledge={setGateAck}
                onChoose={chooseGate}
                onRetry={loadGate}
              />
              <div className="review-feedback-launch">
                <details
                  className="review-feedback-launch__effects"
                  aria-label="What launching does"
                >
                  <summary>
                    {affectedRepos.length === 0
                      ? 'No repository selected yet'
                      : `Affects ${affectedRepos.join(', ')}`}
                  </summary>
                  <p>
                    The pass uses each comment’s latest text, omits comments deleted before launch
                    and leaves newer comments for a later pass. After integration the server can
                    push to the existing pull requests and reply to and resolve the addressed
                    threads, even when {snapshot.name} publishes manually.
                  </p>
                </details>
                <button
                  type="button"
                  className="launcher-modal__primary"
                  disabled={launching || launchBlocker !== null}
                  aria-describedby={
                    launchBlocker === null ? undefined : 'review-feedback-launch-blocker'
                  }
                  onClick={launch}
                >
                  {launchLabel}
                </button>
                {launchBlocker !== null && !launching ? (
                  <p id="review-feedback-launch-blocker" className="review-feedback-launch__reason">
                    {launchBlocker}
                    {recoverable ? (
                      <button
                        type="button"
                        className="review-feedback-launch__recheck"
                        onClick={() => dispatch(true)}
                      >
                        Recover the earlier launch
                      </button>
                    ) : null}
                    {eligibility.phase === 'failed' ? (
                      <button
                        type="button"
                        className="review-feedback-launch__recheck"
                        onClick={() => void checkEligibility()}
                      >
                        Check again
                      </button>
                    ) : null}
                  </p>
                ) : null}
              </div>
            </footer>
          </>
        )
      ) : null}
      {detailComment !== null ? (
        <ReviewFeedbackDetailDialog
          comment={detailComment}
          onClose={() => setDetailComment(null)}
        />
      ) : null}
    </div>
  );
}
