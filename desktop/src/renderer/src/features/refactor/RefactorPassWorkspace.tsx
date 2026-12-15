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

import { attentionOccurrenceKey } from '../attention/attentionModel';
import { RequestSequenceHeader, useRequestSequence } from '../attention/RequestSequence';
import {
  useCallback,
  useEffect,
  useRef,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  attentionOwnerFeatureId,
  isPendingReviewStatus,
  type AttentionItem,
  type FeatureActionView,
  type FeatureSnapshot,
  type RelationshipChildView,
  type ReviewFeedbackCommentView,
} from '../../../../shared/ipc';
import { ErrorSurface, type ErrorSurfaceAction } from '../../components/ErrorSurface';
import {
  focusErrorCardWhenRegistered,
  useRegisteredErrorCard,
} from '../../components/errorCardRegistry';
import { retryAction, type LoadState } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import type { CanonicalError } from '../../../../shared/ipc';
import {
  AttentionDetail,
  OwnerAwareAttention,
  attentionErrorMessage,
  runAttentionSubmit,
  unsentAttentionText,
  type AttentionDrafts,
} from '../AttentionInbox';
import {
  QuestionComposer,
  QuestionConversationTurn,
  questionAnswersRequest,
} from '../QuestionTurn';
import { CurrentRunInspection, type RunMetrics } from '../CurrentRunInspection';
import { ReviewSurface } from '../ReviewSurface';
import { ReviewSpaceClaim } from '../sidebar/reviewSpace';
import { ReviewClosedMarker } from '../reviewDraft/ReviewDraftNotices';
import { InspectorContent } from '../CockpitInspector';
import { InspectorDrawer } from '../InspectorDrawer';
import { classifyHold, railSegments, railTrio } from '../phaseRail';
import { PhaseRail } from '../PhaseRailRow';
import {
  catalogErrorAction,
  displayStatusLabel,
  featureBranch,
  showsRun,
} from '../featureView';
import {
  armAutoStart as armPassAutoStart,
  cancelAutoStart,
  checkAutoStart,
  supersedeAutoStart,
  useAutoStartIntent,
  type AutoStartIntent,
} from './passAutoStart';
import { DiscardPassSheet, type DiscardPassOutcome } from './DiscardPassSheet';
import {
  custodyStations,
  relationshipMismatch,
  passActions,
  passNextStep,
  passKindLabel,
  passState,
  relationshipWarningExplain,
  COMMENT_TYPE_LABEL,
  commentKey,
  type PassAction,
} from './refactorPassModel';
import { type RefreshAttention } from '../attention/attentionRead';

type ChildState = LoadState<{ phase: 'loaded'; child: FeatureSnapshot }>;

/**
 * The pass's post-action notice: an informational receipt (discard outcome,
 * attention result, a stale click explained) or a rejected server action
 * carried as the parsed error for the canonical error surface.
 */
type PassNotice = { kind: 'info'; text: string } | { kind: 'error'; error: CanonicalError };

export interface RefactorPassController {
  view: RelationshipChildView | undefined;
  childState: ChildState;
  child: FeatureSnapshot | null;
  /**
   * Why the loaded child and the parent disagree about their relationship,
   * or null. While set, every pass command is withheld.
   */
  mismatch: string | null;
  /** Catalogue-enabled verbs only — the action bar renders exactly these. */
  actions: PassAction[];
  discardAction: FeatureActionView | undefined;
  busy: boolean;
  notice: PassNotice | null;
  discardOpen: boolean;
  /**
   * Dispatches a catalogue verb (or setup) through the shared action route,
   * after a fresh read confirms the same child, run and enabled action.
   */
  dispatch(action: PassAction['id'] | 'setup'): Promise<void>;
  /** Launch-time auto-start: start this exact child once it becomes startable. */
  armAutoStart(childId: string): void;
  openDiscard(): void;
  closeDiscard(): void;
  reload(): void;
}

/**
 * Owns the active pass: the authoritative child snapshot, the contextual verb
 * set, and the discard entry. Lifted out of the workspace so the cockpit
 * action bar can carry the pass verbs exactly like any feature tab. No-ops
 * when the parent has no active child. Reads are scoped to the server: a
 * reply from a previous server, child or request generation is ignored.
 */
export function useRefactorPass(
  parent: FeatureSnapshot | null,
  onChanged: () => void,
  active = true,
  serverKey = 'local',
): RefactorPassController {
  const view = parent?.activeChild;
  const parentId = parent?.id;
  const childId = view?.id;
  const [childState, setChildState] = useState<ChildState>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<PassNotice | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const loadRequestRef = useRef(0);
  const ownerRef = useRef<string | undefined>(undefined);
  const owner = childId === undefined ? undefined : `${serverKey}\u0000${childId}`;
  const ownerNow = useRef(owner);
  ownerNow.current = owner;

  const loadChild = useCallback(() => {
    if (childId === undefined) return;
    const request = ++loadRequestRef.current;
    window.agentico
      .getFeature(childId)
      .then((snapshot) => {
        if (request !== loadRequestRef.current) return;
        setChildState({ phase: 'loaded', child: snapshot });
      })
      .catch((err: unknown) => {
        if (request !== loadRequestRef.current) return;
        setChildState({ phase: 'error', error: parseIpcError(err) });
      });
  }, [childId]);

  useEffect(() => {
    if (ownerRef.current !== owner) {
      ownerRef.current = owner;
      loadRequestRef.current += 1;
      setChildState({ phase: 'loading' });
      setNotice(null);
      setDiscardOpen(false);
    }
    if (!active) {
      loadRequestRef.current += 1;
      return;
    }
    loadChild();
    return () => {
      loadRequestRef.current += 1;
    };
  }, [active, owner, loadChild]);

  useEffect(() => {
    if (!active || childId === undefined) return;
    return window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      if (
        event.kind === 'resync' ||
        event.parentId === parentId ||
        event.childId === childId ||
        event.featureId === childId ||
        event.resourceId === childId
      ) {
        loadChild();
      }
    });
  }, [active, loadChild, childId, parentId]);

  const refreshBoth = useCallback(() => {
    loadChild();
    onChanged();
  }, [loadChild, onChanged]);

  const loaded = childState.phase === 'loaded' ? childState.child : null;
  // A child read that belongs to another pass is never shown as this one.
  const child = loaded !== null && loaded.id === childId ? loaded : null;
  const mismatch = child === null || parent === null ? null : relationshipMismatch(parent, child);
  const discardAction = child?.actions.find((action) => action.id === 'discard');

  const dispatch = useCallback(
    async (action: PassAction['id'] | 'setup') => {
      if (child === null || parent === null || busy || mismatch !== null) return;
      const dispatchOwner = ownerNow.current;
      setBusy(true);
      setNotice(null);
      try {
        // Revalidate immediately before acting: the same child, still the
        // parent's pass, on the same run, with the action still offered.
        const [freshChild, freshParent] = await Promise.all([
          window.agentico.getFeature(child.id),
          window.agentico.getFeature(parent.id),
        ]);
        if (ownerNow.current !== dispatchOwner) return;
        const changed =
          relationshipMismatch(freshParent, freshChild) ??
          (freshChild.activeRun !== child.activeRun
            ? `${child.name} moved to Run ${freshChild.activeRun}.`
            : freshChild.actions.some((entry) => entry.id === action && entry.enabled)
              ? null
              : `${actionLabel(action)} is no longer available for ${child.name}.`);
        if (changed !== null) {
          setChildState({ phase: 'loaded', child: freshChild });
          setNotice({ kind: 'info', text: `${changed} Nothing was sent.` });
          onChanged();
          return;
        }
        if (action === 'start') supersedeAutoStart(serverKey, child.id);
        await window.agentico.dispatchFeatureAction({ featureId: child.id, action });
        if (ownerNow.current !== dispatchOwner) return;
        refreshBoth();
      } catch (err) {
        if (ownerNow.current !== dispatchOwner) return;
        setNotice({ kind: 'error', error: parseIpcError(err) });
      } finally {
        setBusy(false);
      }
    },
    [busy, child, mismatch, onChanged, parent, refreshBoth, serverKey],
  );

  const armAutoStart = useCallback(
    (id: string) => {
      if (parentId === undefined) return;
      armPassAutoStart(serverKey, parentId, id);
      void checkAutoStart(serverKey, id);
    },
    [parentId, serverKey],
  );

  return {
    view,
    childState,
    child,
    mismatch,
    actions: child === null || mismatch !== null ? [] : passActions(child),
    discardAction: mismatch === null ? discardAction : undefined,
    busy,
    notice,
    discardOpen,
    dispatch,
    armAutoStart,
    openDiscard: useCallback(() => setDiscardOpen(true), []),
    closeDiscard: useCallback(() => setDiscardOpen(false), []),
    reload: refreshBoth,
  };
}

function actionLabel(action: PassAction['id'] | 'setup'): string {
  switch (action) {
    case 'pause-stop':
      return 'Stop';
    case 'setup':
      return 'Retry setup';
    default:
      return action.charAt(0).toUpperCase() + action.slice(1);
  }
}

interface RefactorPassWorkspaceProps {
  parent: FeatureSnapshot;
  pass: RefactorPassController;
  /** Whether retained live pass effects may fetch or subscribe. */
  active?: boolean;
  /**
   * Launch receipt from a review-feedback pass (e.g. "2 changed, 1 omitted,
   * 3 deferred since review"); informational only, never blocks the pass.
   */
  launchReceipt?: string | null;
  attentionItems: AttentionItem[];
  /** The inbox's exact choice of one of this pass's requests, routed through the parent. */
  attentionRequest?: { requestId: number; attentionId?: string } | null;
  refreshAttention: RefreshAttention;
  attentionDrafts: AttentionDrafts;
  setAttentionDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  /** Whether the shell is at the narrow (drawer) width; mirrors the cockpit. */
  isNarrow?: boolean;
  /**
   * Whether the inspector is shown: the trailing split-view pane when wide,
   * the slide-over drawer when narrow. Owned by the cockpit so the toolbar's
   * inspector toggle controls this workspace exactly like any feature tab.
   */
  inspectorOpen?: boolean;
  /** Closes the inspector (drawer dismissal); owned by the cockpit. */
  onCloseInspector?(): void;
  /**
   * Opens the cockpit's Restart sheet for this pass. Restart is consequential,
   * so the error card never dispatches it directly.
   */
  onRestart?(): void;
  /** The connected server; scopes automatic start and the discard check. */
  serverKey?: string;
  /** Opens the parent's full delivery summary from the pass. */
  onOpenParentSummary?(): void;
  /** The discard was answered by the server; the owner refreshes both records. */
  onDiscardSettled?(outcome: DiscardPassOutcome): void;
}

/**
 * The parent tab while a refactor pass (child feature) is active. The pass is
 * the thing that is running, so the tab reads like any feature tab — stage on
 * the left, inspector ladder on the right — with the custody strip above for
 * the relationship, and the locked parent reduced to a quiet inspector card.
 * Children never become top-level tabs.
 */
export function RefactorPassWorkspace({
  parent,
  pass,
  active = true,
  launchReceipt = null,
  attentionItems,
  attentionRequest = null,
  refreshAttention,
  attentionDrafts,
  setAttentionDrafts,
  isNarrow = false,
  inspectorOpen = false,
  onCloseInspector,
  onRestart,
  serverKey = 'local',
  onOpenParentSummary,
  onDiscardSettled,
}: RefactorPassWorkspaceProps): React.ReactElement | null {
  const [attentionBusy, setAttentionBusy] = useState<string | null>(null);
  const [runMetrics, setRunMetrics] = useState<RunMetrics | null>(null);
  const [attentionNotice, setAttentionNotice] = useState<string | null>(null);
  // Stage-bar slots the live surface's view toggle, refresh, and expand
  // controls portal into, exactly like the cockpit's stage bar.
  const [liveControlsHost, setLiveControlsHost] = useState<HTMLDivElement | null>(null);
  const [liveExpandHost, setLiveExpandHost] = useState<HTMLDivElement | null>(null);

  const view = pass.view;
  const passId = view?.id;
  // The pass's own sequence: a child pass and its parent never share one.
  const passAttentionItems = useMemo(
    () =>
      attentionItems.filter(
        (item) => item.kind !== 'recovery' && item.kind !== 'review' && item.featureId === passId,
      ),
    [attentionItems, passId],
  );
  const requestSequence = useRequestSequence(
    passAttentionItems,
    attentionRequest,
    (item) => unsentAttentionText(item, attentionDrafts),
    passId !== undefined,
  );
  const registeredInlineError = attentionItems.find(
    (item) => item.kind === 'error' && item.featureId === view?.id,
  );
  const inlineAttentionOwnerIsVisible = useRegisteredErrorCard(
    registeredInlineError?.kind === 'error' ? registeredInlineError.ref : undefined,
  );
  const autoStart = useAutoStartIntent(serverKey, passId);
  if (view === undefined) return null;
  const { child, childState } = pass;
  const openRequests = passAttentionItems.length;
  const state = child === null ? null : passState(child, openRequests);
  const stations = custodyStations(parent, child, view, openRequests);
  const stopEnabled =
    child?.actions.some((action) => action.id === 'pause-stop' && action.enabled) === true;

  const inlineAttention: AttentionItem | undefined =
    requestSequence.active ??
    (requestSequence.outcome === null
      ? passAttentionItems.find((item) => item.kind === 'error')
      : undefined);
  const questionsAttention = inlineAttention?.kind === 'questions' ? inlineAttention : undefined;
  const pendingQuestion = questionsAttention?.questions[0];
  const suppressQuestion =
    pendingQuestion === undefined
      ? undefined
      : {
          prompt: pendingQuestion.question,
          optionLabels: pendingQuestion.options.map((option) => option.label),
        };
  const showsLiveSurface =
    child !== null && !isPendingReviewStatus(child.status) && showsRun(child);

  // The pass's own phase rail, computed exactly like the cockpit's: the hold
  // looks at every open item this child owns (including review items — the
  // question list above filters those out), the segments come from the
  // child's own pipeline, and the trio reads the live run metrics.
  const railOpenAttentionItems = attentionItems.filter(
    (item) => attentionOwnerFeatureId(item) === view.id,
  );
  const railHold = child === null ? null : classifyHold(child.status, railOpenAttentionItems);
  const railSegmentsList = child === null ? [] : railSegments(child, railHold);
  const railTrioEntries = railTrio({
    totalSeconds: runMetrics?.totalSeconds,
    totalUsd: runMetrics?.totalUsd,
    contextPercentage: runMetrics?.contextPercentage,
    hold: railHold,
  });

  const submitAttention = async (
    item: AttentionItem,
    action: Parameters<typeof runAttentionSubmit>[1],
    options?: Parameters<typeof runAttentionSubmit>[3],
  ) => {
    if (attentionBusy !== null) return;
    setAttentionBusy(item.id);
    requestSequence.beginAnswer(item);
    try {
      const { notice: submitted, latest } = await runAttentionSubmit(
        attentionOccurrenceKey(item),
        action,
        async () => {
          const latest = await refreshAttention();
          pass.reload();
          return latest;
        },
        options,
      );
      setAttentionNotice(submitted);
      requestSequence.afterAnswer(item, latest);
    } catch (error) {
      setAttentionNotice(attentionErrorMessage(error));
    } finally {
      setAttentionBusy(null);
    }
  };

  // A rejected server action renders through the canonical error surface;
  // informational receipts (discard outcome, attention result) stay quiet text.
  const actionErrorNotice =
    pass.notice !== null && pass.notice.kind === 'error' ? pass.notice.error : null;
  const infoNotice =
    (pass.notice !== null && pass.notice.kind === 'info' ? pass.notice.text : null) ??
    attentionNotice;

  // The parked integration condition renders exactly once, as one full
  // ErrorSurface fed by the child snapshot's canonical transaction attention.
  // The card's retry action resolves against the child's action catalog and
  // dispatches through the pass dispatch.
  const integrationAttention = child?.transaction?.attention ?? null;
  const resolveIntegrationAction = (actionId: string): ErrorSurfaceAction | undefined => {
    if (child === null) return undefined;
    return catalogErrorAction(child, actionId, 'Retry integration');
  };

  // A failed child setup renders exactly once, as one full ErrorSurface fed
  // by the owning setup task's canonical error: the run's thin record names
  // the task, and the task carries the full canonical object. The card's
  // setup action resolves against the child's action catalog and dispatches
  // through the pass dispatch.
  const failedSetupTask = (() => {
    if (child?.setup?.status !== 'failed') return null;
    const tasks = child.setup?.tasks ?? [];
    const owningKey = child.failure?.context?.setup_task?.key;
    const task =
      owningKey === undefined
        ? tasks.find((candidate) => candidate.error !== undefined)
        : tasks.find((candidate) => candidate.key === owningKey && candidate.error !== undefined);
    return task ?? null;
  })();
  const failedSetupTaskError = failedSetupTask?.error ?? null;
  const resolveSetupAction = (actionId: string): ErrorSurfaceAction | undefined => {
    if (child === null) return undefined;
    return catalogErrorAction(child, actionId, 'Retry setup');
  };

  const runFailure = failedSetupTaskError === null ? child?.failure : undefined;
  const openAttentionOwner =
    inlineAttention?.kind === 'error'
      ? () => focusErrorCardWhenRegistered(inlineAttention.ref)
      : undefined;

  const submitQuestionAnswers = () => {
    if (questionsAttention === undefined) return;
    void submitAttention(questionsAttention, () =>
      window.agentico.answerQuestions(questionAnswersRequest(questionsAttention, attentionDrafts)),
    );
  };

  // One inspector body for both presentations: the trailing split-view pane
  // when wide, the slide-over drawer when narrow — mirroring the cockpit.
  const inspectorContent = (
    <>
      {child !== null ? (
        <InspectorContent
          snapshot={child}
          branch={featureBranch(child)}
          stale={false}
          runMetrics={runMetrics}
          onOpenPullRequest={(url) => {
            void window.agentico.openExternal({ url });
          }}
        />
      ) : (
        <header className="cockpit__header">
          <div className="cockpit__identity">
            <h2 className="cockpit__title">{view.name}</h2>
            <p className="refactor-pass__state">{view.displayState}</p>
          </div>
        </header>
      )}
      <section className="refactor-pass__parent-card" aria-label="Parent feature">
        <p className="feature-facts__eyebrow">Parent</p>
        <strong>{parent.name}</strong>
        <p>
          Locked while the pass runs. Review settings stay editable through Edit configuration… —
          changes apply to both records, and each keeps its own pipeline.
        </p>
      </section>
    </>
  );

  return (
    <section
      className="refactor-pass"
      aria-label={passKindLabel(view.kind)}
      data-state={state?.id ?? 'loading'}
      data-kind={view.kind}
    >
      {child !== null ? (
        <PhaseRail
          segments={railSegmentsList}
          trio={railTrioEntries}
          hold={railHold}
          tone={child.status === 'Failed' ? 'error' : 'progress'}
          label="Pass phases"
        />
      ) : null}

      <ol className="refactor-pass__custody" aria-label="Custody of the work">
        {stations.map((station) => (
          <li
            key={station.id}
            className="refactor-pass__station"
            data-station={station.id}
            data-state={station.state}
            aria-current={station.state === 'live' ? 'step' : undefined}
          >
            <p className="refactor-pass__station-eyebrow">{station.eyebrow}</p>
            <strong className="refactor-pass__station-title">{station.title}</strong>
            <span className="refactor-pass__station-detail">
              <span className="refactor-pass__station-dot" aria-hidden="true" />
              {station.detail}
            </span>
          </li>
        ))}
      </ol>

      <PassIdentity
        parent={parent}
        view={view}
        child={child}
        nextStep={
          state === null
            ? 'Loading the pass'
            : pass.mismatch !== null
              ? 'Refresh to confirm the pass'
              : passNextStep(state, pass.actions)
        }
        {...(onOpenParentSummary === undefined ? {} : { onOpenParentSummary })}
      />

      {pass.mismatch !== null ? (
        <div className="refactor-pass__mismatch" role="status">
          <p>
            <strong>Commands are held.</strong> {pass.mismatch} The last confirmed details stay
            shown until a fresh read agrees.
          </p>
          <button type="button" className="operation-sheet__button" onClick={pass.reload}>
            Retry
          </button>
        </div>
      ) : null}

      {autoStart !== undefined ? <AutoStartNotice intent={autoStart} /> : null}

      {launchReceipt !== null ? (
        <p className="refactor-pass__state" role="status" data-tone="quiet">
          {launchReceipt}
        </p>
      ) : null}

      {child?.reviewFeedback !== undefined && child.reviewFeedback.length > 0 ? (
        <SelectedCommentSummary comments={child.reviewFeedback} />
      ) : null}

      {isNarrow && inspectorOpen ? (
        <InspectorDrawer title="Pass inspector" onClose={() => onCloseInspector?.()}>
          {inspectorContent}
        </InspectorDrawer>
      ) : null}

      <div
        className={
          !isNarrow && inspectorOpen
            ? 'cockpit__content cockpit__content--inspector-open'
            : 'cockpit__content'
        }
      >
        <main className="cockpit__stage">
          {childState.phase === 'loading' ? (
            <p className="refactor-pass__state" role="status">
              Loading the pass from the runtime…
            </p>
          ) : childState.phase === 'error' ? (
            <ErrorSurface
              error={childState.error}
              variant="compact"
              localAction={retryAction(pass.reload)}
            />
          ) : state !== null &&
            state.id !== 'working' &&
            runFailure === undefined &&
            state.sentence !== '' ? (
            <p className="refactor-pass__state" role="status" data-tone={state.tone}>
              {state.sentence}
            </p>
          ) : null}

          {failedSetupTaskError !== null && failedSetupTask !== null ? (
            <ErrorSurface
              error={failedSetupTaskError}
              variant="full"
              resolveAction={resolveSetupAction}
              onAction={(actionId) => {
                if (actionId === 'setup') void pass.dispatch('setup');
              }}
              explain={{
                reference: {
                  scope: 'setup',
                  code: failedSetupTaskError.code,
                  featureId: view.id,
                  taskKey: failedSetupTask.key,
                },
                featureName: view.name,
              }}
            />
          ) : null}

          {runFailure !== undefined && child !== null ? (
            <ErrorSurface
              error={runFailure}
              variant="full"
              expandDiagnostics={runFailure.code === 'safety_rail_tripped'}
              resolveAction={(actionId) =>
                catalogErrorAction(
                  child,
                  actionId,
                  actionId === 'setup' ? 'Retry setup' : actionId === 'retry' ? 'Retry' : 'Restart',
                )
              }
              onAction={(actionId) => {
                if (actionId === 'restart') {
                  if (onRestart !== undefined) onRestart();
                } else if (actionId === 'retry' || actionId === 'setup') {
                  void pass.dispatch(actionId);
                }
              }}
              explain={{
                reference: { scope: 'run', code: runFailure.code, featureId: child.id },
                featureName: child.name,
              }}
            />
          ) : null}

          {integrationAttention !== null ? (
            <ErrorSurface
              error={integrationAttention}
              variant="full"
              caption="Integration is parked"
              resolveAction={resolveIntegrationAction}
              onAction={(actionId) => {
                if (actionId === 'retry') void pass.dispatch('retry');
              }}
              explain={{
                reference: {
                  scope: 'transaction',
                  code: integrationAttention.code,
                  featureId: view.id,
                },
                featureName: view.name,
              }}
            />
          ) : null}

          {actionErrorNotice !== null ? (
            <ErrorSurface
              error={actionErrorNotice}
              variant="compact"
              caption="The pass action was rejected"
            />
          ) : infoNotice !== null ? (
            <p className="refactor-pass__state" role="status" data-tone="quiet">
              {infoNotice}
            </p>
          ) : null}

          {/* The question joins the live conversation instead of stacking a
           * form above it; standalone only when there is no live surface. */}
          {inlineAttention !== undefined && !showsLiveSurface && childState.phase !== 'loading' ? (
            <OwnerAwareAttention item={inlineAttention}>
              <section className="live-preview__attention" aria-label="Agent request">
                {inlineAttention.kind === 'error' ? null : (
                  <RequestSequenceHeader state={requestSequence} />
                )}
                <AttentionDetail
                  key={`${inlineAttention.kind}:${inlineAttention.id}`}
                  item={inlineAttention}
                  onJump={openAttentionOwner}
                  busy={attentionBusy === inlineAttention.id}
                  drafts={attentionDrafts}
                  setDrafts={setAttentionDrafts}
                  submit={(action, options) =>
                    void submitAttention(inlineAttention, action, options)
                  }
                />
              </section>
            </OwnerAwareAttention>
          ) : null}

          {/* The live surface's Conversation/Signal-trace toggle, refresh, and
           * expand ride a trailing-only stage bar, exactly like the cockpit's
           * stage-bar hosts (the pass has no surface switcher or run popup,
           * so the leading zone stays empty). */}
          {showsLiveSurface ? (
            <div className="cockpit__stage-bar cockpit__stage-bar--aftercare">
              <div className="cockpit__stage-bar-trailing">
                <div className="cockpit__stage-bar-controls" ref={setLiveControlsHost} />
                <div className="cockpit__stage-bar-expand" ref={setLiveExpandHost} />
              </div>
            </div>
          ) : null}

          {child !== null && !isPendingReviewStatus(child.status) ? (
            <ReviewClosedMarker featureId={child.id} />
          ) : null}
          {child !== null && isPendingReviewStatus(child.status) ? (
            <div className="cockpit__surface cockpit__surface--document">
              <ReviewSpaceClaim
                visitKey={`child-review:${parent.id}:${child.id}:${child.activeRun}:${child.status}`}
              />
              <ReviewSurface
                featureId={child.id}
                destinationFeatureId={parent.id}
                onResolved={async () => {
                  pass.reload();
                }}
              />
            </div>
          ) : child !== null && showsRun(child) ? (
            <div className="cockpit__surface cockpit__surface--live">
              <CurrentRunInspection
                featureId={child.id}
                runNumber={child.activeRun}
                active={active}
                currentPhase={child.currentPhase}
                currentRoadmapPhase={child.currentRoadmapPhase}
                currentIteration={child.currentIteration}
                reviewGate={child.reviewGate}
                shouldStream={stopEnabled}
                expandHost={liveExpandHost}
                controlsHost={liveControlsHost}
                onRunMetrics={setRunMetrics}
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
                  inlineAttention === undefined ||
                  inlineAttentionOwnerIsVisible ? undefined : questionsAttention !== undefined ? (
                    <QuestionComposer
                      item={questionsAttention}
                      busy={attentionBusy === questionsAttention.id}
                      drafts={attentionDrafts}
                      setDrafts={setAttentionDrafts}
                      onSubmit={submitQuestionAnswers}
                    />
                  ) : (
                    <OwnerAwareAttention item={inlineAttention}>
                      {inlineAttention.kind === 'error' ? null : (
                        <RequestSequenceHeader state={requestSequence} />
                      )}
                      <AttentionDetail
                        key={`${inlineAttention.kind}:${inlineAttention.id}`}
                        item={inlineAttention}
                        onJump={openAttentionOwner}
                        busy={attentionBusy === inlineAttention.id}
                        drafts={attentionDrafts}
                        setDrafts={setAttentionDrafts}
                        submit={(action, options) =>
                          void submitAttention(inlineAttention, action, options)
                        }
                      />
                    </OwnerAwareAttention>
                  )
                }
              />
            </div>
          ) : state?.id === 'ready' ? (
            <div className="cockpit__empty-state" role="status">
              <span aria-hidden="true">●</span> Ready to start
              <p>Start runs the {child?.currentPhase ?? 'first'} phase for this pass.</p>
            </div>
          ) : null}

          {view.warnings.map((warning, index) => (
            <ErrorSurface
              key={`${warning.code}:${index}`}
              error={warning}
              variant="compact"
              explain={relationshipWarningExplain(view, warning)}
            />
          ))}
        </main>

        {!isNarrow && inspectorOpen ? (
          <aside className="cockpit__inspector" aria-label="Pass inspector">
            {inspectorContent}
          </aside>
        ) : null}
      </div>

      {pass.discardOpen && pass.discardAction !== undefined ? (
        <DiscardPassSheet
          serverKey={serverKey}
          parentId={parent.id}
          parentName={parent.name}
          childId={view.id}
          childName={view.name}
          pendingRequests={openRequests}
          onClose={pass.closeDiscard}
          onSettled={(outcome) => {
            pass.reload();
            onDiscardSettled?.(outcome);
          }}
        />
      ) : null}
    </section>
  );
}

/**
 * The pass at a glance, under the custody strip: where it works, which phase
 * it is in and what the reader can do next. Every fact — including the full
 * parent and repository identities the strip truncates — is also in the
 * keyboard-reachable Pass details disclosure.
 */
function PassIdentity({
  parent,
  view,
  child,
  nextStep,
  onOpenParentSummary,
}: {
  parent: FeatureSnapshot;
  view: RelationshipChildView;
  child: FeatureSnapshot | null;
  nextStep: string;
  onOpenParentSummary?(): void;
}): React.ReactElement {
  const repos = child?.repos ?? parent.repos;
  const branch = child === null ? null : featureBranch(child);
  const lead = repos[0];
  const repositoryText =
    lead === undefined
      ? 'No repositories'
      : repos.length === 1
        ? lead
        : `${lead} and ${repos.length - 1} more`;
  return (
    <section className="pass-identity" aria-label="Pass at a glance">
      <dl className="pass-identity__facts">
        <div className="pass-identity__fact">
          <dt>Repository</dt>
          <dd>
            {repositoryText}
            {branch === null ? null : (
              <>
                {' · '}
                <code>{branch}</code>
              </>
            )}
          </dd>
        </div>
        <div className="pass-identity__fact">
          <dt>Phase</dt>
          <dd>{child?.currentPhase ?? view.displayState}</dd>
        </div>
        <div className="pass-identity__fact" data-role="next">
          <dt>Next</dt>
          <dd>{nextStep}</dd>
        </div>
      </dl>
      <details className="pass-identity__details">
        <summary>Pass details</summary>
        <dl>
          <div>
            <dt>Parent</dt>
            <dd>
              {parent.name} · {displayStatusLabel(parent.status)} · Locked while the pass runs
            </dd>
          </div>
          <div>
            <dt>{passKindLabel(view.kind)}</dt>
            <dd>
              {view.name} · {view.displayState}
            </dd>
          </div>
          <div>
            <dt>Pipeline</dt>
            <dd>{view.pipeline}</dd>
          </div>
          <div>
            <dt>Repositories</dt>
            <dd>
              <ul>
                {repos.map((repo) => (
                  <li key={repo}>
                    {repo}
                    {branch === null ? null : (
                      <>
                        {' · '}
                        <code>{branch}</code>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
      </details>
      {onOpenParentSummary === undefined ? null : (
        <button type="button" className="pass-identity__parent" onClick={onOpenParentSummary}>
          {parent.name} summary
        </button>
      )}
    </section>
  );
}

const CANCELED_TEXT: Readonly<Record<string, string>> = {
  user: 'Automatic start is canceled. Setup continues; start the pass when you are ready.',
  connection:
    'Automatic start was canceled when the connection changed. Start the pass yourself if it is still wanted.',
  'setup-failed':
    'Automatic start was canceled because setup failed. After repairing setup, start the pass yourself.',
  closed: 'Automatic start was canceled because the pass is no longer waiting to start.',
  replaced: 'Automatic start was canceled because the parent now lists a different pass.',
};

/** The launch's automatic start, kept apart from any command already sent. */
function AutoStartNotice({ intent }: { intent: AutoStartIntent }): React.ReactElement | null {
  if (intent.status === 'sent') return null;
  if (intent.status === 'failed' && intent.error !== undefined) {
    return (
      <ErrorSurface
        error={intent.error}
        variant="compact"
        caption="Automatic start was not accepted. The pass is unchanged; start it yourself when ready"
      />
    );
  }
  if (intent.status === 'canceled') {
    const text = intent.reason === undefined ? undefined : CANCELED_TEXT[intent.reason];
    return text === undefined ? null : (
      <p className="pass-autostart" role="status" data-state="canceled">
        {text}
      </p>
    );
  }
  return (
    <div className="pass-autostart" role="status" data-state={intent.status}>
      <p>
        {intent.status === 'starting'
          ? 'Starting the pass…'
          : intent.held
            ? 'Automatic start is waiting while you review the discard. Keeping the pass resumes it after a fresh check.'
            : 'Starts automatically when setup finishes.'}
      </p>
      {intent.status === 'armed' ? (
        <button
          type="button"
          className="operation-sheet__button"
          onClick={() => cancelAutoStart(intent.serverKey, intent.childId, 'user')}
        >
          Cancel automatic start
        </button>
      ) : null}
    </div>
  );
}

function SelectedCommentSummary({
  comments,
}: {
  comments: ReviewFeedbackCommentView[];
}): React.ReactElement {
  const repos = new Map<string, ReviewFeedbackCommentView[]>();
  for (const comment of comments) {
    const group = repos.get(comment.repo);
    if (group === undefined) {
      repos.set(comment.repo, [comment]);
    } else {
      group.push(comment);
    }
  }
  const repoCount = repos.size;
  const commentCount = comments.length;

  return (
    <details className="refactor-pass__comments">
      <summary className="refactor-pass__comments-rollup">
        {commentCount} {commentCount === 1 ? 'comment' : 'comments'} across {repoCount}{' '}
        {repoCount === 1 ? 'repo' : 'repos'}
      </summary>
      <div className="refactor-pass__comments-groups">
        {Array.from(repos.entries()).map(([repo, group]) => (
          <section key={repo} className="refactor-pass__comments-group">
            <h4 className="refactor-pass__comments-group-title">{repo}</h4>
            <ul className="refactor-pass__comments-list">
              {group.map((comment) => (
                <li key={commentKey(comment)} className="refactor-pass__comment-row">
                  <span className="refactor-pass__comment-author">
                    {comment.author ?? 'unknown'}
                  </span>
                  <span className="refactor-pass__comment-type">
                    {COMMENT_TYPE_LABEL[comment.type]}
                  </span>
                  {comment.path !== undefined ? (
                    <span className="refactor-pass__comment-location">
                      {comment.path}
                      {comment.line !== undefined ? `:${comment.line}` : ''}
                    </span>
                  ) : null}
                  {comment.body !== undefined ? (
                    <p className="refactor-pass__comment-body">{comment.body}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </details>
  );
}
