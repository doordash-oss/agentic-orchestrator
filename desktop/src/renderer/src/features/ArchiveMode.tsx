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
 * Archive mode: the read-only record of one owner's sealed run. A persistent
 * heading names the owner and run and keeps Return to current outside the
 * inspector. A first visit leads with why the run ended and its last phase,
 * then offers Sessions, Artifacts and Logs, each loaded and retried on its
 * own. Only recorded facts appear: nothing from the current run, its holds
 * or its repositories is projected onto history, and no live output is
 * subscribed to or polled.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  RunDetailView,
  RunArtifactView,
  RunLogView,
  SessionSummary,
} from '../../../shared/ipc';
import { FEATURE_COMMAND_GATE_REASONS } from '../../../shared/commands';
import { parseIpcError } from '../wizard/ipcError';
import { ErrorSurface } from '../components/ErrorSurface';
import { retryAction, type LoadState } from '../hooks';
import { PhaseRail } from './PhaseRailRow';
import { archiveRailSegments, railTrio } from './phaseRail';
import {
  displayPhaseLabel,
  formatDuration,
  spineActiveIndexForPhase,
  spineStages,
} from './featureView';
import { stripUnsafeAnsi } from './timelineModel';
import { useEvidenceList, type EvidenceList } from './evidence/useEvidenceList';
import {
  LogChannelGroup,
  artifactStageLabel,
  formatBytes,
  groupLogsByChannel,
  orderRunArtifacts,
} from './evidence/runFiles';
import { SourceViewer } from './evidence/SourceViewer';
import { RecordedSessionReader } from './evidence/RecordedSessionReader';

export type ArchiveSection = 'sessions' | 'artifacts' | 'logs';

/** Where the reader was in one sealed run, remembered per run by the cockpit. */
export interface ArchivePlace {
  section?: ArchiveSection;
  sessionId?: string;
  view?: 'timeline' | 'conversation';
  anchorIndex?: number;
  source?: { kind: 'artifact' | 'log'; id: string };
}

interface ArchiveModeProps {
  featureId: string;
  /** The owner's name, shown in the heading and accessible labels. */
  ownerLabel?: string;
  serverKey?: string;
  selectedRunNumber: number;
  /** Whether this retained archive may perform authoritative refresh work. */
  active?: boolean;
  pipeline?: string;
  /** Non-disruptive notices from the live current run while history stays pinned. */
  currentRunBadges?: { changed: boolean; attention: boolean };
  onReturnToCurrent(): void;
  /**
   * The pass the reader came from into this parent's history. `open` false
   * means it closed or was replaced: explained, never silently retargeted.
   */
  passOrigin?: { label: string; open: boolean };
  onReturnToPass?(): void;
  /**
   * Set when the reader was watching this run live and it was sealed while
   * they were away: the view explains the change and offers Return to current.
   */
  sealedWhileAway?: boolean;
  /** The remembered place in this run, restored once against fresh lists. */
  initialPlace?: ArchivePlace;
  /** Reports the reader's place as it changes. */
  onPlaceChange?(place: ArchivePlace): void;
  /** The server has no record of this run (not_found): the evidence is gone. */
  onMissing?(runNumber: number): void;
}

type ArchiveState = LoadState<{ phase: 'loaded'; detail: RunDetailView }>;

const SECTION_LABEL: Record<ArchiveSection, string> = {
  sessions: 'Sessions',
  artifacts: 'Artifacts',
  logs: 'Logs',
};

export function ArchiveMode(props: ArchiveModeProps) {
  const {
    featureId,
    ownerLabel = 'This feature',
    serverKey = 'local',
    selectedRunNumber,
    active = true,
    pipeline,
    currentRunBadges = { changed: false, attention: false },
    onReturnToCurrent,
    passOrigin,
    onReturnToPass,
    sealedWhileAway = false,
    initialPlace,
    onPlaceChange,
    onMissing,
  } = props;
  const onMissingRef = useRef(onMissing);
  onMissingRef.current = onMissing;
  const onPlaceChangeRef = useRef(onPlaceChange);
  onPlaceChangeRef.current = onPlaceChange;

  const [state, setState] = useState<ArchiveState>({ phase: 'loading' });
  const loadRef = useRef(0);
  const selectionRef = useRef<string | null>(null);
  const identity = `${serverKey}\u0000${featureId}\u0000${selectedRunNumber}`;

  const [place, setPlace] = useState<ArchivePlace>(() => initialPlace ?? {});
  const updatePlace = useCallback((next: ArchivePlace) => {
    setPlace(next);
    onPlaceChangeRef.current?.(next);
  }, []);

  const load = useCallback(
    async (runNumber: number) => {
      const reqId = ++loadRef.current;
      try {
        const detail = await window.agentico.getRun({ featureId, runNumber });
        if (loadRef.current !== reqId) return;
        setState({ phase: 'loaded', detail });
      } catch (err) {
        if (loadRef.current !== reqId) return;
        const error = parseIpcError(err);
        setState({ phase: 'error', error });
        if (error.code === 'not_found') onMissingRef.current?.(runNumber);
      }
    },
    [featureId],
  );

  useEffect(() => {
    if (selectionRef.current !== identity) {
      selectionRef.current = identity;
      setState({ phase: 'loading' });
    }
    if (!active) {
      loadRef.current += 1;
      return;
    }
    void load(selectedRunNumber);
    return () => {
      loadRef.current += 1;
    };
  }, [active, identity, selectedRunNumber, load]);

  // Feature invalidations refresh the record in place; history stays pinned.
  useEffect(() => {
    if (!active) return;
    return window.agentico.onAppEvent((event) => {
      if (
        event.type === 'invalidated' &&
        (event.kind === 'resync' || event.featureId === featureId)
      ) {
        void load(selectedRunNumber);
      }
    });
  }, [active, featureId, selectedRunNumber, load]);

  const listsActive = active && state.phase === 'loaded';
  const sessions = useEvidenceList<SessionSummary>(identity, listsActive, () =>
    window.agentico
      .listRunSessions({ featureId, runNumber: selectedRunNumber })
      .then((result) => result.sessions),
  );
  const artifacts = useEvidenceList<RunArtifactView>(identity, listsActive, () =>
    window.agentico
      .listRunArtifacts({ featureId, runNumber: selectedRunNumber })
      .then((result) => orderRunArtifacts(result.artifacts)),
  );
  const logs = useEvidenceList<RunLogView>(identity, listsActive, () =>
    window.agentico
      .listRunLogs({ featureId, runNumber: selectedRunNumber })
      .then((result) => result.logs),
  );

  const heading = (
    <header className="archive-mode__heading" role="region" aria-label="Sealed run">
      <div className="archive-mode__heading-identity">
        <span className="archive-mode__band-label">Sealed run · Read only</span>
        <span className="archive-mode__run-meta">
          {ownerLabel} · Run {selectedRunNumber}
        </span>
      </div>
      {currentRunBadges.changed || currentRunBadges.attention ? (
        <div className="archive-mode__heading-badges">
          {currentRunBadges.changed ? (
            <span className="archive-mode__badge" data-tone="changed">
              Current run changed
            </span>
          ) : null}
          {currentRunBadges.attention ? (
            <span className="archive-mode__badge" data-tone="attention">
              Current run needs attention
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="archive-mode__heading-routes">
        {passOrigin !== undefined && passOrigin.open && onReturnToPass !== undefined ? (
          <button type="button" className="archive-mode__return" onClick={onReturnToPass}>
            Return to pass {passOrigin.label}
          </button>
        ) : null}
        <button type="button" className="archive-mode__return" onClick={onReturnToCurrent}>
          Return to current
        </button>
      </div>
      {passOrigin !== undefined && !passOrigin.open ? (
        <p className="archive-mode__hint archive-mode__pass-closed">
          The pass {passOrigin.label} has closed, so there is no pass to return to.
        </p>
      ) : null}
      {/* Announced once per change; the badges above stay quiet. */}
      <p className="visually-hidden" role="status">
        {currentRunBadges.attention
          ? 'Current run needs attention.'
          : currentRunBadges.changed
            ? 'Current run changed.'
            : ''}
      </p>
    </header>
  );

  const notice = sealedWhileAway ? (
    <div className="history-notice" role="status">
      <p className="history-notice__text">
        This run was sealed while you were away. Showing it read-only.
      </p>
    </div>
  ) : null;

  if (state.phase !== 'loaded') {
    return (
      <>
        {heading}
        {notice}
        <div className="cockpit__content archive-mode__content" data-state={state.phase}>
          <main className="archive-mode__main" aria-busy={state.phase === 'loading'}>
            {state.phase === 'loading' ? (
              <p className="archive-mode__loading">Loading run history…</p>
            ) : (
              <ErrorSurface
                error={state.error}
                variant="compact"
                localAction={retryAction(() => void load(selectedRunNumber))}
              />
            )}
          </main>
        </div>
      </>
    );
  }

  const { detail } = state;
  const stages = spineStages(pipeline);
  const activeIndex = detail.currentPhase
    ? spineActiveIndexForPhase(detail.currentPhase, stages)
    : 0;
  // Trio from the sealed run's own totals only — Context is never asked for
  // and there is never a hold in history, whatever status the run carried.
  const railTrioEntries = railTrio({
    totalSeconds: detail.timing?.totalSeconds,
    totalUsd: detail.cost?.totalUsd,
    contextPercentage: undefined,
    hold: null,
  });

  const section = place.section;
  const choose = (next: ArchiveSection) => updatePlace(next === section ? {} : { section: next });

  return (
    <>
      {heading}
      {notice}
      <PhaseRail
        segments={archiveRailSegments(stages, activeIndex)}
        trio={railTrioEntries}
        hold={null}
        tone="sealed"
        label="Historical pipeline"
      />

      <div className="cockpit__content archive-mode__content">
        <main className="archive-mode__main">
          <section className="archive-mode__outcome" aria-labelledby="archive-outcome-title">
            <h2 id="archive-outcome-title" className="archive-mode__outcome-title" tabIndex={-1}>
              {outcomeHeadline(detail)}
            </h2>
            <p className="archive-mode__outcome-detail">{outcomeDetail(detail)}</p>
            <p className="archive-mode__hint">{FEATURE_COMMAND_GATE_REASONS.sealed}</p>
            <div className="archive-mode__choices" role="group" aria-label="Run evidence">
              <EvidenceChoice
                section="sessions"
                list={sessions.list}
                selected={section === 'sessions'}
                onChoose={choose}
              />
              <EvidenceChoice
                section="artifacts"
                list={artifacts.list}
                knownCount={detail.artifactCount}
                selected={section === 'artifacts'}
                onChoose={choose}
              />
              <EvidenceChoice
                section="logs"
                list={logs.list}
                selected={section === 'logs'}
                onChoose={choose}
              />
            </div>
          </section>

          {section === 'sessions' ? (
            <SessionsEvidence
              key={identity}
              featureId={featureId}
              runNumber={selectedRunNumber}
              ownerLabel={ownerLabel}
              list={sessions.list}
              onRetry={sessions.retry}
              place={place}
              onPlaceChange={updatePlace}
            />
          ) : null}
          {section === 'artifacts' || section === 'logs' ? (
            <FilesEvidence
              key={`${identity}\u0000${section}`}
              kind={section === 'artifacts' ? 'artifact' : 'log'}
              serverKey={serverKey}
              featureId={featureId}
              runNumber={selectedRunNumber}
              ownerLabel={ownerLabel}
              artifacts={artifacts}
              logs={logs}
              place={place}
              onPlaceChange={updatePlace}
            />
          ) : null}
        </main>
        <aside
          className="cockpit__inspector archive-mode__inspector"
          aria-label="Historical inspector"
        >
          <h3 className="archive-mode__section-title">Recorded facts</h3>
          <RecordedFacts detail={detail} />
        </aside>
      </div>
    </>
  );
}

/** Why the run ended, from its recorded seal reason. */
function outcomeHeadline(detail: RunDetailView): string {
  const reason = detail.sealReason?.trim();
  if (reason === undefined || reason === '') return `Run ${detail.runNumber} was sealed`;
  return `Run ${detail.runNumber} ended: sealed by ${reason.toLowerCase()}`;
}

function outcomeDetail(detail: RunDetailView): string {
  return [
    detail.currentPhase ? `Last phase ${displayPhaseLabel(detail.currentPhase)}` : null,
    detail.iteration !== undefined && detail.iteration > 0 ? `Iteration ${detail.iteration}` : null,
    validDate(detail.sealedAt) ? `Sealed ${new Date(detail.sealedAt!).toLocaleString()}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

function validDate(value: string | undefined): boolean {
  return value !== undefined && Date.parse(value) > 0;
}

/** Only facts the run recorded; real zeros stay (a run that cost nothing says so). */
export function recordedFacts(detail: RunDetailView): Array<[string, string]> {
  const facts: Array<[string, string]> = [];
  if (detail.sealReason)
    facts.push(['Seal reason', `Sealed by ${detail.sealReason.toLowerCase()}`]);
  if (validDate(detail.sealedAt))
    facts.push(['Sealed', new Date(detail.sealedAt!).toLocaleString()]);
  if (validDate(detail.startedAt))
    facts.push(['Started', new Date(detail.startedAt!).toLocaleString()]);
  if (detail.currentPhase) facts.push(['Last phase', displayPhaseLabel(detail.currentPhase)]);
  if (detail.iteration !== undefined && detail.iteration > 0)
    facts.push(['Iteration', String(detail.iteration)]);
  if (detail.roadmapPhase !== undefined && detail.roadmapTotal !== undefined)
    facts.push(['Roadmap', `Phase ${detail.roadmapPhase} of ${detail.roadmapTotal}`]);
  if (detail.timing !== undefined)
    facts.push(['Duration', formatDuration(detail.timing.totalSeconds)]);
  if (detail.cost !== undefined) facts.push(['Cost', `$${detail.cost.totalUsd.toFixed(2)}`]);
  if (detail.isRewind === true || detail.rewindTarget !== undefined) {
    const parts = [
      detail.rewindTarget !== undefined ? `To ${displayPhaseLabel(detail.rewindTarget)}` : null,
      detail.rewindRoadmapPhase !== undefined ? `roadmap phase ${detail.rewindRoadmapPhase}` : null,
    ].filter((part): part is string => part !== null);
    facts.push(['Rewind', parts.length > 0 ? parts.join(', ') : 'Started by rewind']);
  }
  if (detail.carriedFromRun !== undefined && detail.carriedFromRun > 0)
    facts.push(['Carried from', `Run ${detail.carriedFromRun}`]);
  if (detail.carriedPhases !== undefined && detail.carriedPhases.length > 0)
    facts.push(['Carried phases', detail.carriedPhases.map(displayPhaseLabel).join(', ')]);
  if (detail.backupBranchRepos !== undefined && detail.backupBranchRepos.length > 0)
    facts.push(['Backup repos', detail.backupBranchRepos.join(', ')]);
  return facts;
}

function RecordedFacts({ detail }: { detail: RunDetailView }) {
  return (
    <dl className="archive-mode__inspector-facts">
      {recordedFacts(detail).map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{stripUnsafeAnsi(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function EvidenceChoice({
  section,
  list,
  knownCount,
  selected,
  onChoose,
}: {
  section: ArchiveSection;
  list: EvidenceList<unknown>;
  knownCount?: number;
  selected: boolean;
  onChoose(section: ArchiveSection): void;
}) {
  const count =
    list.phase === 'loaded' ? list.items.length : (list.items?.length ?? knownCount ?? null);
  const status =
    list.phase === 'failed'
      ? "Couldn't load"
      : list.phase === 'loaded' && count === 0
        ? 'None recorded'
        : count !== null
          ? String(count)
          : 'Loading…';
  return (
    <button
      type="button"
      className="archive-mode__choice"
      aria-pressed={selected}
      data-state={list.phase}
      aria-label={`${SECTION_LABEL[section]}: ${status}`}
      onClick={() => onChoose(section)}
    >
      <span className="archive-mode__choice-label">{SECTION_LABEL[section]}</span>
      <span className="archive-mode__choice-count">{status}</span>
    </button>
  );
}

function ListFailure({ list, onRetry }: { list: EvidenceList<unknown>; onRetry(): void }) {
  if (list.phase !== 'failed') return null;
  return <ErrorSurface error={list.error} variant="compact" localAction={retryAction(onRetry)} />;
}

function sessionDetail(session: SessionSummary): string {
  return [
    session.phase ? displayPhaseLabel(session.phase) : null,
    session.iteration !== undefined && session.iteration > 0
      ? `Iteration ${session.iteration}`
      : null,
    session.label ? stripUnsafeAnsi(session.label) : null,
    session.status || null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

function SessionsEvidence({
  featureId,
  runNumber,
  ownerLabel,
  list,
  onRetry,
  place,
  onPlaceChange,
}: {
  featureId: string;
  runNumber: number;
  ownerLabel: string;
  list: EvidenceList<SessionSummary>;
  onRetry(): void;
  place: ArchivePlace;
  onPlaceChange(place: ArchivePlace): void;
}) {
  const items = list.items ?? [];
  const selected = items.find((session) => session.id === place.sessionId);
  // A remembered session this run no longer lists is explained, not borrowed.
  const missing =
    place.sessionId !== undefined && list.phase === 'loaded' && selected === undefined;
  return (
    <section className="archive-mode__sessions" aria-label="Sessions">
      <h3 className="archive-mode__section-title">Sessions</h3>
      <ListFailure list={list} onRetry={onRetry} />
      {list.phase === 'pending' && list.items === null ? (
        <p className="archive-mode__loading">Loading sessions…</p>
      ) : list.phase === 'loaded' && items.length === 0 ? (
        <p className="archive-mode__empty">No completed sessions were recorded for this run.</p>
      ) : null}
      {missing ? (
        <p className="archive-mode__hint" role="status">
          The session you last read is no longer recorded in Run {runNumber}.
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul className="archive-mode__session-list" aria-label={`Sessions of Run ${runNumber}`}>
          {items.map((session) => (
            <li key={session.id} className="archive-mode__session-item">
              <button
                type="button"
                className="archive-mode__session-button"
                aria-pressed={session.id === place.sessionId}
                data-evidence-row={session.id}
                onClick={() => onPlaceChange({ section: 'sessions', sessionId: session.id })}
              >
                <span className="archive-mode__session-id">{stripUnsafeAnsi(session.id)}</span>
                <span className="archive-mode__session-detail">{sessionDetail(session)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {selected !== undefined ? (
        <RecordedSessionReader
          key={selected.id}
          featureId={featureId}
          runNumber={runNumber}
          session={selected}
          ownerLabel={ownerLabel}
          {...(place.view !== undefined ? { initialView: place.view } : {})}
          {...(place.anchorIndex !== undefined ? { initialAnchor: place.anchorIndex } : {})}
          onPositionChange={(position) =>
            onPlaceChange({
              section: 'sessions',
              sessionId: selected.id,
              view: position.view,
              ...(position.anchorIndex !== undefined ? { anchorIndex: position.anchorIndex } : {}),
            })
          }
        />
      ) : null}
    </section>
  );
}

function FilesEvidence({
  kind,
  serverKey,
  featureId,
  runNumber,
  ownerLabel,
  artifacts,
  logs,
  place,
  onPlaceChange,
}: {
  kind: 'artifact' | 'log';
  serverKey: string;
  featureId: string;
  runNumber: number;
  ownerLabel: string;
  artifacts: { list: EvidenceList<RunArtifactView>; retry(): void };
  logs: { list: EvidenceList<RunLogView>; retry(): void };
  place: ArchivePlace;
  onPlaceChange(place: ArchivePlace): void;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const lastSourceRef = useRef<string | null>(null);
  const section: ArchiveSection = kind === 'artifact' ? 'artifacts' : 'logs';
  const source = place.source?.kind === kind ? place.source : undefined;
  const { list, retry } = kind === 'artifact' ? artifacts : logs;
  const artifactItems = kind === 'artifact' ? (artifacts.list.items ?? []) : [];
  const logItems = kind === 'log' ? (logs.list.items ?? []) : [];
  const openArtifact = artifactItems.find((item) => item.id === source?.id);
  const openLog = logItems.find((item) => item.id === source?.id);
  // A remembered file this run no longer lists never borrows another's text.
  const missing =
    source !== undefined &&
    list.phase === 'loaded' &&
    openArtifact === undefined &&
    openLog === undefined;

  const open = (id: string) => {
    lastSourceRef.current = id;
    onPlaceChange({ section, source: { kind, id } });
    // The row is replaced by the viewer: move focus into it, never to the page.
    requestAnimationFrame(() =>
      sectionRef.current?.querySelector<HTMLElement>('.evidence-viewer__header button')?.focus(),
    );
  };
  const close = () => {
    const id = source?.id ?? lastSourceRef.current;
    onPlaceChange({ section });
    // Focus returns to the originating row, or the nearest row still listed.
    requestAnimationFrame(() => {
      const rows = Array.from(
        sectionRef.current?.querySelectorAll<HTMLElement>('[data-evidence-row]') ?? [],
      );
      (rows.find((row) => row.dataset.evidenceRow === id) ?? rows[0])?.focus();
    });
  };

  let viewer: React.ReactNode = null;
  if (openArtifact !== undefined) {
    viewer = (
      <SourceViewer
        serverKey={serverKey}
        ownerLabel={ownerLabel}
        featureId={featureId}
        runNumber={runNumber}
        source={{
          kind: 'artifact',
          id: openArtifact.id,
          label: openArtifact.id,
          ...(openArtifact.size !== undefined ? { size: openArtifact.size } : {}),
          ...(openArtifact.modifiedAt !== undefined ? { modifiedAt: openArtifact.modifiedAt } : {}),
          ...(openArtifact.contentAvailable !== undefined
            ? { contentAvailable: openArtifact.contentAvailable }
            : {}),
        }}
        onClose={close}
      />
    );
  } else if (openLog !== undefined) {
    viewer = (
      <SourceViewer
        serverKey={serverKey}
        ownerLabel={ownerLabel}
        featureId={featureId}
        runNumber={runNumber}
        source={{
          kind: 'log',
          id: openLog.id,
          label: openLog.path,
          size: openLog.size,
          modifiedAt: openLog.modifiedAt,
        }}
        onClose={close}
      />
    );
  }

  const noun = SECTION_LABEL[section].toLowerCase();
  return (
    <section ref={sectionRef} className="archive-mode__files" aria-label={SECTION_LABEL[section]}>
      <h3 className="archive-mode__section-title">{SECTION_LABEL[section]}</h3>
      <ListFailure list={list} onRetry={retry} />
      {missing ? (
        <p className="archive-mode__hint" role="status">
          The file you last opened is no longer recorded in Run {runNumber}.
        </p>
      ) : null}
      {viewer ?? (
        <>
          {list.phase === 'pending' && list.items === null ? (
            <p className="archive-mode__loading">Loading {noun}…</p>
          ) : null}
          {list.phase === 'loaded' && list.items.length === 0 ? (
            <p className="archive-mode__empty">No {noun} were recorded for this run.</p>
          ) : null}
          {artifactItems.length > 0 ? (
            <ol
              className="archive-mode__artifact-list"
              aria-label={`Artifacts of Run ${runNumber}`}
            >
              {artifactItems.map((artifact) => (
                <li key={artifact.id} className="archive-mode__artifact-item">
                  <button
                    type="button"
                    className="archive-mode__artifact-button"
                    data-evidence-row={artifact.id}
                    aria-label={`Open artifact ${artifact.id}`}
                    onClick={() => open(artifact.id)}
                  >
                    <span className="archive-mode__artifact-stage">
                      {artifact.phase
                        ? displayPhaseLabel(artifact.phase)
                        : artifactStageLabel(artifact.id)}
                    </span>
                    <span className="archive-mode__artifact-id">{artifact.id}</span>
                    <span className="archive-mode__artifact-size">
                      {artifact.contentAvailable === false
                        ? 'Content unavailable'
                        : artifact.size !== undefined
                          ? formatBytes(artifact.size)
                          : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : null}
          {logItems.length > 0 ? (
            <ul className="current-inspection__channels" aria-label="Available historical logs">
              {groupLogsByChannel(logItems).map((group, _index, groups) => (
                <LogChannelGroup
                  key={group.channel}
                  channel={group.channel}
                  logs={group.logs}
                  share={Math.round((group.logs.length / logItems.length) * 100)}
                  defaultExpanded={
                    groups.length === 1 ||
                    group.logs.some((log) => log.id === lastSourceRef.current)
                  }
                  disabled={false}
                  onOpen={(log) => open(log.id)}
                />
              ))}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}
