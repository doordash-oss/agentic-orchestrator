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

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type {
  LivePreviewView,
  ReviewGateView,
  RunArtifactsListResult,
  RunLogView,
  SessionSummary,
  TranscriptMessage,
} from '../../../shared/ipc';
import { parseIpcError } from '../wizard/ipcError';
import type { CanonicalError } from '../../../shared/api/parse';
import { ErrorSurface } from '../components/ErrorSurface';
import {
  orderedReviewStatuses,
  reviewAxisShortName,
  reviewStatusSymbol,
  reviewStatusTone,
} from './reviewModel';
import { buildConversation, type BuildConversationOptions } from './transcript/conversation';
import { ConversationTranscript } from './transcript/ConversationTranscript';
import { HistoricalTimeline } from './RunTimeline';
import { stripUnsafeAnsi } from './timelineModel';
import { useCohortTranscripts } from './useCohortTranscripts';
import {
  cohortSections,
  cohortTabLabels,
  cohortTabStatus,
  isTerminalSessionStatus,
} from './liveCohort';
import { CloseIcon, MaximizeIcon, MinimizeIcon } from '../components/icons';
import { useModalDismiss } from '../components/useModalDismiss';
import { defined } from '../../../shared/defined';
import { SourceViewer } from './evidence/SourceViewer';
import { WithoutSourceDetailHost } from './sourceDetailHost';
import {
  LogChannelGroup,
  artifactStageLabel,
  formatBytes,
  groupLogsByChannel,
  orderRunArtifacts,
} from './evidence/runFiles';

const IDLE_ACTIVITY_LABEL = 'Thinking through the next step';
const LIVE_METRICS_REFRESH_MS = 1000;

/**
 * The Live surface's own small toggle: the conversation, or the raw
 * per-session signal trace. Files is a top-level cockpit segment now, not a
 * view here — except in the record presentation (the aftercare "Run
 * record" modal, standalone with no stage bar of its own), which keeps its
 * original three-way toggle unchanged.
 */
type PreviewView = 'conversation' | 'trace' | 'files';

interface CurrentRunInspectionProps {
  featureId: string;
  runNumber: number;
  /** Whether retained work for this inspection may fetch or subscribe. */
  active?: boolean;
  currentPhase: string;
  currentRoadmapPhase?: number;
  /** Implement-loop iteration within the current roadmap phase. */
  currentIteration?: number;
  reviewGate: ReviewGateView;
  /** Only open live SSE while the run is actually streaming. */
  shouldStream?: boolean;
  /** Opens the conversation overlay for a newly routed attention item. */
  attentionRequestId?: number;
  /** Response controls docked beneath the expanded conversation. */
  attentionFooter?: ReactNode;
  /** Pending question rendered as the newest turn inside the transcript. */
  attentionTurn?: ReactNode;
  /** Pending structured question whose raw transcript prose should be hidden. */
  suppressQuestion?: BuildConversationOptions['suppressQuestion'];
  onAttentionPreviewClose?(): void;
  /** Reports this run's totals up so the inspector sidebar can show them. */
  onRunMetrics?(metrics: RunMetrics | null): void;
  onSessionSettled?(): void;
  /** Record view supplies its own header label and hides live controls. */
  presentation?: 'regular' | 'record';
  /**
   * Which top-level cockpit segment this instance renders: the conversation
   * column with its trace toggle, or just the run's files (artifacts and
   * logs, with their open-file overlay). Defaults to 'live'.
   */
  mode?: 'live' | 'files';
  /**
   * Host node for the restyled full-screen expand icon, supplied by the
   * stage-bar row's trailing side. Falls back to rendering inline above the
   * transcript when absent (record presentation, tests).
   */
  expandHost?: HTMLElement | null;
  /**
   * Host node for the view toggle and refresh controls, also supplied by the
   * stage-bar row. The transcript itself is frameless — it reads directly in
   * the content pane — so these controls live in the chrome around it and only
   * fall back to an inline row when no host is given.
   */
  controlsHost?: HTMLElement | null;
  /** The reader's remembered preview: cohort session, view and expansion. */
  initialView?: PreviewMemory;
  /** Reports the reader's changes to the preview's session, view or expansion. */
  onViewChange?(patch: PreviewMemory): void;
}

/** The part of a feature's remembered run view the live preview owns. */
export interface PreviewMemory {
  sessionId?: string;
  previewView?: PreviewView;
  expanded?: boolean;
}

/** This run's cumulative totals, surfaced to the inspector sidebar and rail. */
export interface RunMetrics {
  totalSeconds: number;
  totalUsd: number;
  /** Live context percentage (0-100); omitted when there is no live session. */
  contextPercentage?: number;
}

/**
 * The live preview's context reading, falling back to the active session's
 * when the preview hasn't populated its own yet. Omitted (not -1) when
 * neither is available — the rail's trio never invents a number.
 */
function liveContextPercentage(preview: LivePreviewView): number | undefined {
  if (preview.contextPercentage >= 0) return preview.contextPercentage;
  const sessionPercentage = preview.session?.contextPercentage;
  return sessionPercentage !== undefined && sessionPercentage >= 0 ? sessionPercentage : undefined;
}

/** The file the reader opened; the named viewer reads it in bounded sections. */
interface OpenedContent {
  kind: 'artifact' | 'log';
  id: string;
  label: string;
  size?: number;
  modifiedAt?: string;
}

/**
 * A failed file open, kept with the request that failed so the surface's
 * Refresh can re-invoke exactly that open.
 */
interface FailedOpen {
  error: CanonicalError;
  request: { kind: 'artifact' | 'log'; id: string; size?: number; label: string };
}

/**
 * The "Files" preview view: the artifact spine and log channels side by side.
 * It shares the transcript's pane, so browsing files never pushes the live
 * activity down the page; an opened file floats in a modal (see FileOverlay).
 */
function FilesSurface({
  artifacts,
  logs,
  logListError,
  loadingContent,
  contentError,
  onOpen,
  onRefresh,
}: {
  artifacts: RunArtifactsListResult['artifacts'];
  logs: RunLogView[];
  logListError: CanonicalError | null;
  loadingContent: boolean;
  contentError: FailedOpen | null;
  onOpen(kind: 'artifact' | 'log', id: string, size?: number, label?: string): void;
  /** Re-invokes the run-resource refresh that carries the log listing. */
  onRefresh(): void;
}): React.ReactElement {
  const channels = logs.length === 0 ? [] : groupLogsByChannel(logs);
  return (
    <div className="current-inspection__files" aria-label="Run files">
      {contentError !== null ? (
        <ErrorSurface
          error={contentError.error}
          variant="compact"
          localAction={{
            label: 'Refresh',
            onAction: () =>
              onOpen(
                contentError.request.kind,
                contentError.request.id,
                contentError.request.size,
                contentError.request.label,
              ),
          }}
        />
      ) : null}
      <div className="current-inspection__files-columns">
        <section className="current-inspection__files-column" aria-label="Run artifacts">
          <h4 className="current-inspection__files-heading">
            <span>Run artifacts</span>
            <span className="current-inspection__resource-count">{artifacts.length}</span>
          </h4>
          {artifacts.length === 0 ? (
            <p className="setup-step__empty">No current-run artifacts yet.</p>
          ) : (
            <ol className="current-inspection__spine">
              {artifacts.map((artifact) => (
                <li key={artifact.id}>
                  <button
                    type="button"
                    className="current-inspection__spine-node"
                    disabled={artifact.contentAvailable === false || loadingContent}
                    aria-label={`Open artifact ${artifact.id}`}
                    onClick={() => onOpen('artifact', artifact.id)}
                  >
                    <span className="current-inspection__spine-dot" aria-hidden="true" />
                    <span className="current-inspection__spine-stage">
                      {artifactStageLabel(artifact.id)}
                    </span>
                    <span className="current-inspection__spine-meta">
                      <span className="current-inspection__spine-id">{artifact.id}</span>
                      {artifact.size === undefined ? null : (
                        <span className="current-inspection__spine-size">
                          {' · '}
                          {formatBytes(artifact.size)}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
        <section className="current-inspection__files-column" aria-label="Bounded logs">
          <h4 className="current-inspection__files-heading">
            <span>Bounded logs</span>
            <span className="current-inspection__resource-count">{logs.length}</span>
          </h4>
          {logListError !== null ? (
            <ErrorSurface
              error={logListError}
              variant="compact"
              localAction={{ label: 'Refresh', onAction: onRefresh }}
            />
          ) : logs.length === 0 ? (
            <p className="setup-step__empty">No run logs yet.</p>
          ) : (
            <ul className="current-inspection__channels" aria-label="Available run logs">
              {channels.map((group) => (
                <LogChannelGroup
                  key={group.channel}
                  channel={group.channel}
                  logs={group.logs}
                  share={Math.round((group.logs.length / logs.length) * 100)}
                  defaultExpanded={channels.length === 1}
                  disabled={loadingContent}
                  onOpen={(log) => onOpen('log', log.id, log.size, log.path)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function activityLabel(activity: string) {
  if (activity === 'WaitingPermission') return 'Waiting for permission';
  return activity === 'WaitingHelp' ? 'Waiting for your response' : activity;
}

export function CurrentRunInspection({
  featureId,
  runNumber,
  active = true,
  currentPhase,
  currentRoadmapPhase,
  currentIteration,
  reviewGate,
  shouldStream = true,
  attentionRequestId,
  attentionFooter,
  attentionTurn,
  suppressQuestion,
  onAttentionPreviewClose,
  onRunMetrics,
  onSessionSettled,
  presentation = 'regular',
  mode = 'live',
  expandHost = null,
  controlsHost = null,
  initialView,
  onViewChange,
}: CurrentRunInspectionProps): React.ReactElement {
  const [preview, setPreview] = useState<LivePreviewView | null>(null);
  const [artifacts, setArtifacts] = useState<RunArtifactsListResult['artifacts']>([]);
  const [logs, setLogs] = useState<RunLogView[]>([]);
  const [content, setContent] = useState<OpenedContent | null>(null);
  // The named viewer reads opened files itself; the lists never wait on it.
  const loadingContent = false;
  const [error, setError] = useState<CanonicalError | null>(null);
  const [logListError, setLogListError] = useState<CanonicalError | null>(null);
  const [contentError, setContentError] = useState<FailedOpen | null>(null);
  // An attention request opens the conversation expanded; it outranks the
  // remembered preview.
  const [fullscreen, setFullscreenState] = useState(
    () => attentionRequestId === undefined && initialView?.expanded === true,
  );
  const [view, setViewState] = useState<PreviewView>(() =>
    attentionRequestId === undefined
      ? (initialView?.previewView ?? 'conversation')
      : 'conversation',
  );
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const setFullscreen = useCallback((next: boolean) => {
    setFullscreenState(next);
    onViewChangeRef.current?.({ expanded: next });
  }, []);
  const setView = useCallback((next: PreviewView) => {
    setViewState(next);
    onViewChangeRef.current?.({ previewView: next });
  }, []);
  const requestRef = useRef(0);

  const currentReviewAxes = useMemo(
    () =>
      reviewGate.reviewingGate
        ? orderedReviewStatuses(reviewGate.validatorStatuses).map(([name]) => name)
        : undefined,
    [reviewGate.reviewingGate, reviewGate.validatorStatuses],
  );
  const live = useCohortTranscripts(
    featureId,
    runNumber,
    currentPhase,
    shouldStream,
    currentIteration,
    currentReviewAxes,
    active,
    onSessionSettled,
    initialView?.sessionId,
  );
  const presentedCohort = live.cohort;
  const { selectSession: selectLiveSession } = live;
  const selectSession = useCallback(
    (id: string) => {
      selectLiveSession(id);
      onViewChangeRef.current?.({ sessionId: id });
    },
    [selectLiveSession],
  );
  // A deliberately chosen agent that left the group stays readable outside
  // the roster until the reader follows the live group.
  const readingDeparted =
    live.departed !== null && live.departed.id === live.selectedId ? live.departed : null;
  const selectedSession =
    presentedCohort.find((session) => session.id === live.selectedId) ??
    readingDeparted ??
    presentedCohort[0] ??
    null;
  const metricPhase = currentPhase;
  const metricRoadmapPhase = currentRoadmapPhase;
  const baseStage = useTranscriptStage(
    presentedCohort,
    live.transcripts,
    selectedSession,
    preview,
    suppressQuestion,
  );
  const { retrySaved, followLiveGroup } = live;
  const selectedRecordState =
    selectedSession === null ? undefined : live.recordStates[selectedSession.id];
  const departedLabel =
    readingDeparted === null
      ? undefined
      : stripUnsafeAnsi(readingDeparted.label ?? readingDeparted.repo ?? 'This agent');
  const stage = useMemo<TranscriptStageModel>(() => {
    let next = baseStage;
    if (selectedSession !== null && selectedRecordState !== undefined) {
      next = {
        ...next,
        recordState: selectedRecordState,
        onRetrySaved: () => retrySaved(selectedSession.id),
      };
    }
    if (departedLabel !== undefined) {
      next = {
        ...next,
        departed: { label: departedLabel, hasLiveGroup: presentedCohort.length > 0 },
        onFollowLiveGroup: followLiveGroup,
      };
    }
    return next;
  }, [
    baseStage,
    departedLabel,
    followLiveGroup,
    presentedCohort.length,
    retrySaved,
    selectedRecordState,
    selectedSession,
  ]);
  const initialLoading =
    preview === null &&
    presentedCohort.length === 0 &&
    attentionFooter === undefined &&
    attentionTurn === undefined;
  const closeFullscreen = useCallback(() => {
    setFullscreen(false);
    onAttentionPreviewClose?.();
  }, [onAttentionPreviewClose, setFullscreen]);

  useEffect(() => {
    if (attentionRequestId === undefined) return;
    setView('conversation');
    setFullscreen(true);
  }, [attentionRequestId, setFullscreen, setView]);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    setError(null);
    try {
      const [nextPreview, nextArtifacts, logResult, nextRunDetail] = await Promise.all([
        window.agentico.getLivePreview(featureId),
        window.agentico.listRunArtifacts({ featureId, runNumber }),
        window.agentico
          .listRunLogs({ featureId, runNumber })
          .then((value) => ({ value, error: null }))
          .catch((cause: unknown) => ({
            value: { logs: [] as RunLogView[] },
            error: parseIpcError(cause),
          })),
        // Per-phase timing/cost. Absent for runs without recorded detail; a
        // failure must not blank the whole inspection, so it degrades to null.
        runNumber >= 1
          ? window.agentico.getRun({ featureId, runNumber }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (request !== requestRef.current) return;
      setPreview(nextPreview);
      setArtifacts(orderRunArtifacts(nextArtifacts.artifacts));
      setLogs(logResult.value.logs);
      setLogListError(logResult.error);
      onRunMetrics?.(
        nextRunDetail === null
          ? {
              totalSeconds: nextPreview.totalSeconds,
              totalUsd: nextPreview.totalUsd,
              contextPercentage: liveContextPercentage(nextPreview),
            }
          : {
              totalSeconds: nextRunDetail.timing?.totalSeconds ?? nextPreview.totalSeconds,
              totalUsd: nextRunDetail.cost?.totalUsd ?? nextPreview.totalUsd,
              contextPercentage: liveContextPercentage(nextPreview),
            },
      );
    } catch (cause) {
      if (request === requestRef.current) setError(parseIpcError(cause));
    }
  }, [featureId, runNumber, onRunMetrics]);

  // Clear the sidebar totals when the live surface goes away.
  useEffect(() => () => onRunMetrics?.(null), [onRunMetrics]);

  useEffect(() => {
    if (!active) return;
    void refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [active, refresh, metricPhase, metricRoadmapPhase]);

  useEffect(() => {
    if (!active || !shouldStream || presentation === 'record' || runNumber < 1) return;
    let disposed = false;
    let inFlight = false;
    const poll = async (): Promise<void> => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const [nextRunDetail, nextPreview] = await Promise.all([
          window.agentico.getRun({ featureId, runNumber }),
          window.agentico.getLivePreview(featureId),
        ]);
        if (disposed) return;
        setPreview(nextPreview);
        onRunMetrics?.({
          totalSeconds: nextRunDetail.timing?.totalSeconds ?? nextPreview.totalSeconds,
          totalUsd: nextRunDetail.cost?.totalUsd ?? nextPreview.totalUsd,
          contextPercentage: liveContextPercentage(nextPreview),
        });
      } catch {
        // Keep the last good snapshot; the next tick or manual refresh can recover.
      } finally {
        inFlight = false;
      }
    };
    const interval = setInterval(() => void poll(), LIVE_METRICS_REFRESH_MS);
    return () => {
      disposed = true;
      clearInterval(interval);
    };
  }, [active, featureId, onRunMetrics, presentation, runNumber, shouldStream]);

  // Switching runs must not leak the previous run's opened file into the new one.
  useEffect(() => {
    setContent(null);
    setContentError(null);
  }, [featureId, runNumber]);

  const openContent = useCallback(
    (kind: 'artifact' | 'log', id: string, size?: number, label = id) => {
      setContentError(null);
      const listed =
        kind === 'artifact'
          ? artifacts.find((artifact) => artifact.id === id)?.modifiedAt
          : logs.find((log) => log.id === id)?.modifiedAt;
      setContent({
        kind,
        id,
        label,
        ...defined('size', size),
        ...defined('modifiedAt', listed),
      });
    },
    [artifacts, logs],
  );

  const filesSurface = (
    <FilesSurface
      artifacts={artifacts}
      logs={logs}
      logListError={logListError}
      loadingContent={loadingContent}
      contentError={contentError}
      onOpen={(kind, id, size, label) => openContent(kind, id, size, label)}
      onRefresh={() => {
        void refresh();
      }}
    />
  );

  if (mode === 'files') {
    return (
      <section className="current-inspection current-inspection--files" aria-label="Run files">
        {error !== null ? (
          <ErrorSurface
            error={error}
            variant="compact"
            localAction={{
              label: 'Refresh',
              onAction: () => {
                void refresh();
              },
            }}
          />
        ) : null}
        {initialLoading ? <p className="setup-step__empty">Loading run files…</p> : filesSurface}
        {content !== null ? (
          <FileOverlay
            content={content}
            featureId={featureId}
            runNumber={runNumber}
            onClose={() => setContent(null)}
          />
        ) : null}
      </section>
    );
  }

  const expandButton = (
    <button
      type="button"
      className="live-preview__icon-button"
      aria-label="Expand live preview to full screen"
      data-hint="Full screen"
      onClick={() => setFullscreen(true)}
    >
      <MaximizeIcon />
    </button>
  );

  // View toggle and refresh, portalled into the stage bar when it offers a
  // host. The transcript below carries no frame, bar, or caption of its own.
  const livePreviewControls = (
    <>
      <ViewToggle view={view} onChange={setView} showFiles={presentation === 'record'} />
      <button
        type="button"
        className="live-preview__icon-button"
        aria-label="Refresh current run inspection"
        data-hint="Refresh"
        onClick={() => {
          void refresh();
          live.refresh();
        }}
      >
        <span aria-hidden="true">↻</span>
      </button>
    </>
  );

  const liveTranscript = (
    <>
      {controlsHost === null ? (
        <div className="live-preview__bar-controls">
          {livePreviewControls}
          {expandHost === null ? expandButton : null}
        </div>
      ) : null}
      {view === 'files' ? (
        filesSurface
      ) : (
        <TranscriptStage
          stage={stage}
          view={view}
          selectedId={live.selectedId}
          selectSession={selectSession}
          attentionTurn={attentionTurn}
        />
      )}
    </>
  );

  return (
    <section
      className="current-inspection"
      aria-label="Current run inspection"
      data-presentation={presentation}
    >
      {error !== null ? (
        <ErrorSurface
          error={error}
          variant="compact"
          localAction={{
            label: 'Refresh',
            onAction: () => {
              void refresh();
            },
          }}
        />
      ) : null}

      {initialLoading && presentation === 'record' ? (
        <RunRecordSkeleton />
      ) : initialLoading ? (
        <p className="setup-step__empty">Loading current run inspection…</p>
      ) : (
        <div className="current-inspection__preview">
          {liveTranscript}
          {preview !== null ? (
            <p className="current-inspection__activity">{activityLabel(preview.activity)}</p>
          ) : null}
          {attentionFooter !== undefined && !fullscreen ? (
            <section className="live-preview__attention" aria-label="Agent request">
              {attentionFooter}
            </section>
          ) : null}
        </div>
      )}

      {presentation === 'record' && !initialLoading ? (
        <ReviewGateSummary
          gate={reviewGate}
          currentPhase={currentPhase}
          currentRoadmapPhase={currentRoadmapPhase}
        />
      ) : null}

      {fullscreen ? (
        <LivePreviewOverlay
          onClose={closeFullscreen}
          stage={stage}
          view={view}
          onChangeView={setView}
          selectedId={live.selectedId}
          selectSession={selectSession}
          preview={preview}
          attentionFooter={attentionFooter}
          attentionTurn={attentionTurn}
          showFiles={presentation === 'record'}
          filesSurface={filesSurface}
        />
      ) : null}

      {content !== null ? (
        <FileOverlay
          content={content}
          featureId={featureId}
          runNumber={runNumber}
          onClose={() => setContent(null)}
        />
      ) : null}
      {controlsHost !== null ? createPortal(livePreviewControls, controlsHost) : null}
      {expandHost !== null ? createPortal(expandButton, expandHost) : null}
    </section>
  );
}

function RunRecordSkeleton(): React.ReactElement {
  return (
    <div
      className="current-inspection__record-skeleton"
      aria-label="Loading run record"
      role="status"
    >
      <div className="current-inspection__record-skeleton-activity">
        <strong>Loading run record…</strong>
        <span />
        <span />
        <span />
      </div>
      <div className="current-inspection__record-skeleton-archive">
        <span />
        <span />
        <span />
        <span />
        <span />
      </div>
    </div>
  );
}

/**
 * An opened file floats above everything so it stays visible no matter where
 * the run list has scrolled. It hosts the same named, paged viewer as sealed
 * evidence: inert text in 64 KiB sections, artifacts from the start and logs
 * from the tail.
 */
function FileOverlay({
  content,
  featureId,
  runNumber,
  onClose,
}: {
  content: OpenedContent;
  featureId: string;
  runNumber: number;
  onClose(): void;
}): React.ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDismiss(dialogRef, onClose);
  const isArtifact = content.kind === 'artifact';

  return (
    <div className="live-preview__overlay-backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${isArtifact ? 'Run artifact' : 'Run log'} ${content.label}`}
        className="current-inspection__artifact-overlay"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <SourceViewer
          ownerLabel="Current run"
          featureId={featureId}
          runNumber={runNumber}
          source={{
            kind: content.kind,
            id: content.id,
            label: content.label,
            ...defined('size', content.size),
            ...defined('modifiedAt', content.modifiedAt),
          }}
          onClose={onClose}
        />
      </div>
    </div>
  );
}

interface TranscriptStageModel {
  cohort: SessionSummary[];
  /**
   * For a finished selection: `saved` once its saved transcript replaced the
   * live rows, `incomplete` while that read failed (the rows are its last
   * live lines). Absent while live or not yet verified.
   */
  recordState?: 'saved' | 'incomplete';
  onRetrySaved?(): void;
  /** The selected agent left the group while being read. */
  departed?: { label: string; hasLiveGroup: boolean };
  onFollowLiveGroup?(): void;
  rows: TranscriptMessage[];
  items: ReturnType<typeof buildConversation>;
  waiting: boolean;
  labels: Map<string, string>;
  assistantName: string;
}

const EMPTY_ROWS: TranscriptMessage[] = [];

function useTranscriptStage(
  cohort: SessionSummary[],
  transcripts: Record<string, TranscriptMessage[]>,
  selectedSession: SessionSummary | null,
  preview: LivePreviewView | null,
  suppressQuestion?: BuildConversationOptions['suppressQuestion'],
): TranscriptStageModel {
  const usesFallback = cohort.length === 0;
  const rows = usesFallback
    ? (preview?.transcript ?? EMPTY_ROWS)
    : (transcripts[selectedSession?.id ?? ''] ?? EMPTY_ROWS);
  const activeSession = selectedSession ?? preview?.session ?? null;
  const items = useMemo(
    () =>
      buildConversation(rows, {
        mode: 'assistant-only',
        taskActivities: activeSession?.taskActivities ?? [],
        suppressQuestion,
      }),
    [activeSession?.taskActivities, rows, suppressQuestion],
  );
  const labels = useMemo(() => cohortTabLabels(cohort), [cohort]);
  const waiting = activeSession !== null && !isTerminalSessionStatus(activeSession.status);
  const assistantName =
    (selectedSession !== null ? labels.get(selectedSession.id) : undefined) ??
    activeSession?.label ??
    activeSession?.repo ??
    'Agentico';
  return { cohort, rows, items, waiting, labels, assistantName };
}

function ViewToggle({
  view,
  onChange,
  showFiles = false,
}: {
  view: PreviewView;
  onChange(next: PreviewView): void;
  /** Record presentation only — it has no top-level Files segment of its own. */
  showFiles?: boolean;
}): React.ReactElement {
  return (
    <div className="live-preview__views" role="group" aria-label="Preview view">
      <button
        type="button"
        className="live-preview__view"
        aria-pressed={view === 'conversation'}
        onClick={() => onChange('conversation')}
      >
        Conversation
      </button>
      <button
        type="button"
        className="live-preview__view"
        aria-pressed={view === 'trace'}
        onClick={() => onChange('trace')}
      >
        Signal trace
      </button>
      {showFiles ? (
        <button
          type="button"
          className="live-preview__view"
          aria-pressed={view === 'files'}
          onClick={() => onChange('files')}
        >
          Files
        </button>
      ) : null}
    </div>
  );
}

function TranscriptStage({
  stage,
  view,
  selectedId,
  selectSession,
  attentionTurn,
}: {
  stage: TranscriptStageModel;
  view: PreviewView;
  selectedId: string | null;
  selectSession(id: string): void;
  attentionTurn?: ReactNode;
}): React.ReactElement {
  const emptyState = <p className="setup-step__empty">Waiting for the agent to respond…</p>;

  const withRoster = stage.cohort.length > 1;
  const items = stage.items;
  const className = [
    'live-preview',
    withRoster ? 'live-preview--cohort' : null,
    stage.recordState === undefined && stage.departed === undefined ? null : 'live-preview--noted',
  ]
    .filter((part) => part !== null)
    .join(' ');
  return (
    <div className={className}>
      {withRoster ? (
        <CohortStrip
          cohort={stage.cohort}
          labels={stage.labels}
          selectedId={selectedId}
          selectSession={selectSession}
        />
      ) : null}
      {stage.recordState === undefined && stage.departed === undefined ? null : (
        <div className="live-preview__notes">
          {stage.departed === undefined ? null : (
            <DepartedNote departed={stage.departed} onFollow={stage.onFollowLiveGroup} />
          )}
          <SavedRecordNote state={stage.recordState} onRetry={stage.onRetrySaved} />
        </div>
      )}
      {view === 'conversation' ? (
        <ConversationTranscript
          className="live-preview__transcript"
          ariaLabel="Live agent transcript"
          items={items}
          waiting={stage.waiting}
          idleLabel={IDLE_ACTIVITY_LABEL}
          assistantName={stage.assistantName}
          emptyState={emptyState}
          trailing={attentionTurn}
        />
      ) : (
        <div className="live-preview__trace">
          <HistoricalTimeline
            messages={stage.rows}
            sessionId={selectedId ?? ''}
            sourceGeneration={stage.recordState ?? 'live'}
          />
        </div>
      )}
    </div>
  );
}

/** Keeps a departed agent's passage readable with a way to the live group. */
function DepartedNote({
  departed,
  onFollow,
}: {
  departed: NonNullable<TranscriptStageModel['departed']>;
  onFollow?(): void;
}): React.ReactElement {
  return (
    <div className="live-preview__record-note" data-record-state="departed">
      <p>
        {departed.label} left the active group. You’re reading its recorded passage
        {departed.hasLiveGroup ? '; the group continues without it.' : '.'}
      </p>
      {departed.hasLiveGroup && onFollow !== undefined ? (
        <button type="button" onClick={onFollow}>
          Go to the live group
        </button>
      ) : null}
    </div>
  );
}

/**
 * Tells a finished session's final record apart from live output: the saved
 * transcript once verified, or the last live lines marked incomplete with a
 * Retry until it is.
 */
function SavedRecordNote({
  state,
  onRetry,
}: {
  state: TranscriptStageModel['recordState'];
  onRetry?(): void;
}): React.ReactElement | null {
  if (state === undefined) return null;
  if (state === 'saved') {
    return (
      <p className="live-preview__record-note" data-record-state="saved">
        Saved record · this session finished
      </p>
    );
  }
  return (
    <div className="live-preview__record-note" data-record-state="incomplete" role="status">
      <p>
        Incomplete · the saved record couldn’t be read, so these are this session’s last live lines.
      </p>
      {onRetry === undefined ? null : (
        <button type="button" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

/**
 * Horizontal cohort strip above the transcript: the implementer, then the
 * review panel in its durable axis order, plus a right-pinned tally that
 * never scrolls away. One leading mark per tab — a pulsing pip while
 * running, a check once complete, a triangle (with a red label) once
 * failed. The section grouping stays a non-visual wrapper only.
 */
function CohortStrip({
  cohort,
  labels,
  selectedId,
  selectSession,
}: {
  cohort: SessionSummary[];
  labels: Map<string, string>;
  selectedId: string | null;
  selectSession(id: string): void;
}): React.ReactElement {
  const sections = useMemo(() => cohortSections(cohort), [cohort]);
  const tally = useMemo(() => {
    let running = 0;
    let done = 0;
    let failed = 0;
    for (const session of cohort) {
      const status = cohortTabStatus(session);
      if (status === 'running') running += 1;
      else if (status === 'failed') failed += 1;
      else done += 1;
    }
    return { running, done, failed };
  }, [cohort]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    if (tabs.length === 0) return;
    const current = tabs.findIndex((tab) => tab === document.activeElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : event.key === 'ArrowRight'
            ? (current + 1) % tabs.length
            : (Math.max(current, 0) - 1 + tabs.length) % tabs.length;
    event.preventDefault();
    const target = tabs[next];
    if (target === undefined) return;
    target.focus();
    const id = target.dataset['sessionId'];
    if (id !== undefined) selectSession(id);
  };

  return (
    <div className="live-preview__strip-row">
      <div
        className="live-preview__strip"
        role="tablist"
        aria-label="Live agents"
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
      >
        {sections.map((section) => (
          <div key={section.key} className="live-preview__strip-group" role="presentation">
            {section.sessions.map((session) => {
              const status = cohortTabStatus(session);
              const label = labels.get(session.id) ?? session.id;
              return (
                <button
                  key={session.id}
                  type="button"
                  role="tab"
                  aria-selected={session.id === selectedId}
                  aria-label={`${label} — ${status}`}
                  tabIndex={session.id === selectedId ? 0 : -1}
                  className="live-preview__agent"
                  data-status={status}
                  data-session-id={session.id}
                  title={`${label} — ${status}`}
                  onClick={() => selectSession(session.id)}
                >
                  <span className="live-preview__agent-state" aria-hidden="true">
                    {status === 'running' ? (
                      <span className="live-preview__agent-pip" />
                    ) : status === 'completed' ? (
                      '✓'
                    ) : (
                      '▲'
                    )}
                  </span>
                  <span className="live-preview__agent-name">{label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <p className="live-preview__strip-tally">
        {tally.running} running · {tally.done} done
        {tally.failed > 0 ? (
          <span className="live-preview__strip-tally-issues"> · {tally.failed} found issues</span>
        ) : null}
      </p>
    </div>
  );
}

function LivePreviewOverlay({
  onClose,
  stage,
  view,
  onChangeView,
  selectedId,
  selectSession,
  preview,
  attentionFooter,
  attentionTurn,
  showFiles = false,
  filesSurface,
}: {
  onClose(): void;
  stage: TranscriptStageModel;
  view: PreviewView;
  onChangeView(next: PreviewView): void;
  selectedId: string | null;
  selectSession(id: string): void;
  preview: LivePreviewView | null;
  attentionFooter?: ReactNode;
  attentionTurn?: ReactNode;
  showFiles?: boolean;
  filesSurface?: ReactNode;
}): React.ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDismiss(dialogRef, onClose);
  return (
    <div className="live-preview__overlay-backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Live agent preview"
        className="live-preview__overlay"
        data-view={view}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <WithoutSourceDetailHost>
          <header className="live-preview__overlay-header">
            <p className="cockpit__caption">Live activity</p>
            <div className="live-preview__overlay-controls">
              <ViewToggle view={view} onChange={onChangeView} showFiles={showFiles} />
              <button
                type="button"
                className="live-preview__icon-button"
                aria-label="Exit full screen"
                data-hint="Exit full screen"
                onClick={onClose}
              >
                <MinimizeIcon />
              </button>
              <button
                type="button"
                className="live-preview__icon-button"
                aria-label="Close live preview"
                data-hint="Close"
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>
          </header>
          {view === 'files' ? (
            filesSurface
          ) : (
            <TranscriptStage
              stage={stage}
              view={view}
              selectedId={selectedId}
              selectSession={selectSession}
              attentionTurn={attentionTurn}
            />
          )}
          {preview !== null || attentionFooter !== undefined ? (
            <footer className="live-preview__overlay-footer">
              {preview !== null ? (
                <div className="live-preview__overlay-status">
                  <p className="current-inspection__activity">{activityLabel(preview.activity)}</p>
                </div>
              ) : null}
              {attentionFooter !== undefined ? (
                <section className="live-preview__attention" aria-label="Agent request">
                  {attentionFooter}
                </section>
              ) : null}
            </footer>
          ) : null}
        </WithoutSourceDetailHost>
      </div>
    </div>
  );
}

function ReviewGateSummary({
  gate,
  currentPhase,
  currentRoadmapPhase,
}: {
  gate: ReviewGateView;
  currentPhase: string;
  currentRoadmapPhase?: number;
}): React.ReactElement | null {
  const statuses = orderedReviewStatuses(gate.validatorStatuses);
  if (!gate.reviewingGate && !gate.validatingPlan && statuses.length === 0) return null;

  const target = reviewGateTarget(gate.reviewingGate, currentPhase, currentRoadmapPhase);
  const counts = statuses.reduce(
    (result, [, status]) => {
      result[reviewStatusTone(status)] += 1;
      return result;
    },
    { passed: 0, failed: 0, running: 0, pending: 0 },
  );

  return (
    <section className="review-gate" aria-label="Review gate">
      <div className="review-gate__heading">
        <div>
          <span className="review-gate__eyebrow">Review gate</span>
          <h4>{target}</h4>
        </div>
        {gate.reviewFixing ? <span className="review-gate__fixing">Fix pass active</span> : null}
      </div>
      {statuses.length > 0 ? (
        <>
          <ul className="review-gate__axes" aria-label="Review axes">
            {statuses.map(([name, status]) => (
              <li
                key={name}
                data-status={reviewStatusTone(status)}
                title={reviewAxisTitle(name, status, gate.validatorErrors?.[name])}
              >
                <span>{reviewAxisShortName(name)}</span>
                <span aria-hidden="true">{reviewStatusSymbol(status)}</span>
              </li>
            ))}
          </ul>
          <p className="review-gate__counts">
            {counts.passed} passed · {counts.failed} changes requested · {counts.running} running
          </p>
        </>
      ) : (
        <p className="review-gate__counts">Review session is starting…</p>
      )}
    </section>
  );
}

/** Hover text for one review axis: its state plus the last error, if any. */
function reviewAxisTitle(name: string, status: string, lastError?: string): string {
  return lastError ? `${name}: ${status} — ${lastError}` : `${name}: ${status}`;
}

function reviewGateTarget(
  reviewingGate: boolean,
  currentPhase: string,
  currentRoadmapPhase?: number,
): string {
  if (reviewingGate) {
    return currentPhase.trim().toLocaleLowerCase() === 'implement'
      ? 'Reviewing implementation'
      : 'Final review';
  }
  return currentRoadmapPhase === undefined
    ? 'Validating plan'
    : `Validating Phase ${currentRoadmapPhase} plan`;
}
