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
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { SessionSummary, SessionTranscript } from '../../../../shared/ipc';
import type { CanonicalError } from '../../../../shared/api/parse';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { HistoricalTimeline } from '../RunTimeline';
import { displayPhaseLabel, displayStatusLabel } from '../featureView';
import { semanticTimeline, stripUnsafeAnsi, MAX_RENDERED_ENTRIES } from '../timelineModel';
import { buildConversation } from '../transcript/conversation';
import { ConversationMarkdown } from '../transcript/ConversationMarkdown';
import {
  RENDER_STEP,
  createRecordedWindow,
  earlier,
  fail,
  focusFrom,
  later,
  openAt,
  openNearEnd,
  receive,
  recordRangeLabel,
  recordedFacts,
  retry,
  shiftSlice,
  sliceEntries,
  transcriptRequest,
  type RecordedRequest,
  type RecordedStep,
  type RecordedWindow,
  type SliceFocus,
} from './recordedWindow';

export type RecordedView = 'timeline' | 'conversation';

export interface RecordedPosition {
  view: RecordedView;
  /** The record index nearest the top of the visible passage. */
  anchorIndex?: number;
}

export interface RecordedSessionReaderProps {
  featureId: string;
  runNumber: number;
  session: SessionSummary;
  ownerLabel?: string;
  initialView?: RecordedView;
  /** A record index to restore; wins over the fresh-open "near the end" default. */
  initialAnchor?: number;
  onPositionChange?(position: RecordedPosition): void;
  /** When provided, the header offers "Return to active agents". */
  onReturnToActive?: () => void;
}

type ScrollRequest =
  { kind: 'bottom' } | { kind: 'index'; index: number; block: 'start' | 'center' };

type Window = RecordedWindow<CanonicalError>;

const VIEWS: readonly { id: RecordedView; label: string }[] = [
  { id: 'timeline', label: 'Timeline' },
  { id: 'conversation', label: 'Conversation' },
];

function firstIndex(entry: { records: readonly { index: number }[] }): number {
  return entry.records[0]?.index ?? 0;
}

function lastIndex(entry: { records: readonly { index: number }[] }): number {
  return entry.records.at(-1)?.index ?? 0;
}

/**
 * A bounded reader for one saved session, read from outcome to cause.
 *
 * Recorded only: it reads persisted transcript pages through
 * `getSessionTranscript` and never attaches to live output. It holds at most
 * one bounded window of records (see recordedWindow.ts) and renders at most
 * MAX_RENDERED_ENTRIES timeline entries of it.
 */
export function RecordedSessionReader({
  featureId,
  runNumber,
  session,
  ownerLabel,
  initialView = 'timeline',
  initialAnchor,
  onPositionChange,
  onReturnToActive,
}: RecordedSessionReaderProps) {
  const sessionId = session.id;
  const [view, setView] = useState<RecordedView>(initialView);
  const [win, setWin] = useState<Window>(() =>
    createRecordedWindow({ sessionId, featureId, runNumber }),
  );
  const [focus, setFocus] = useState<SliceFocus>(
    initialAnchor === undefined ? { kind: 'tail' } : { kind: 'around', index: initialAnchor },
  );
  const winRef = useRef(win);
  const focusRef = useRef(focus);
  const viewRef = useRef(view);
  viewRef.current = view;
  const mounted = useRef(true);
  const readingIndex = useRef<number | undefined>(initialAnchor);
  const scrollRequest = useRef<ScrollRequest | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const initialAnchorRef = useRef(initialAnchor);
  initialAnchorRef.current = initialAnchor;
  const positionListener = useRef(onPositionChange);
  positionListener.current = onPositionChange;
  const baseId = useId();

  const applyWindow = useCallback((next: Window) => {
    winRef.current = next;
    setWin(next);
  }, []);
  const applyFocus = useCallback((next: SliceFocus, scroll: ScrollRequest) => {
    focusRef.current = next;
    scrollRequest.current = scroll;
    setFocus(next);
  }, []);

  const report = useCallback(() => {
    const anchorIndex = readingIndex.current;
    positionListener.current?.(
      anchorIndex === undefined
        ? { view: viewRef.current }
        : { view: viewRef.current, anchorIndex },
    );
  }, []);

  const run = useCallback(
    (request: RecordedRequest) => {
      const onError = (error: unknown) => {
        if (!mounted.current) return;
        const failed = fail(winRef.current, request.token, parseIpcError(error));
        if (failed.accepted) applyWindow(failed.window);
      };
      const onTranscript = (transcript: SessionTranscript) => {
        if (!mounted.current) return;
        const previous = winRef.current;
        const result = receive(previous, request.token, transcript);
        if (!result.accepted) return;
        applyWindow(result.window);
        if (result.request !== null) {
          run(result.request);
          return;
        }
        const entries = semanticTimeline(result.window.records);
        if (request.intent === 'earlier') {
          applyFocus(focusFrom(entries, previous.start, -RENDER_STEP), {
            kind: 'index',
            index: previous.start,
            block: 'start',
          });
        } else if (request.intent === 'later') {
          applyFocus(focusFrom(entries, previous.end, -(MAX_RENDERED_ENTRIES - RENDER_STEP)), {
            kind: 'index',
            index: previous.end,
            block: 'start',
          });
        } else if (request.target.kind === 'anchor') {
          const index = request.target.index;
          readingIndex.current = index;
          applyFocus({ kind: 'around', index }, { kind: 'index', index, block: 'center' });
        } else {
          applyFocus({ kind: 'tail' }, { kind: 'bottom' });
        }
      };
      window.agentico
        .getSessionTranscript(transcriptRequest(request.token))
        .then(onTranscript, onError);
    },
    [applyFocus, applyWindow],
  );

  const start = useCallback(
    (step: RecordedStep<CanonicalError> | null) => {
      if (step === null) return;
      applyWindow(step.window);
      if (step.request !== null) run(step.request);
    },
    [applyWindow, run],
  );

  // A fresh selection (or reselection) opens near the end, or at the anchor.
  useEffect(() => {
    mounted.current = true;
    const anchor = initialAnchorRef.current;
    const base = createRecordedWindow<CanonicalError>(
      { sessionId, featureId, runNumber },
      // Generations keep rising across selections so a reopened session
      // still rejects responses addressed to its previous opening.
      { generation: winRef.current.generation },
    );
    readingIndex.current = anchor;
    focusRef.current = anchor === undefined ? { kind: 'tail' } : { kind: 'around', index: anchor };
    setFocus(focusRef.current);
    start(anchor === undefined ? openNearEnd(base) : openAt(base, anchor));
    return () => {
      mounted.current = false;
    };
  }, [featureId, runNumber, sessionId, start]);

  const facts = recordedFacts(win);
  const entries = useMemo(() => semanticTimeline(win.records), [win.records]);
  const slice = useMemo(() => sliceEntries(entries, focus), [entries, focus]);
  const sliceRecords = useMemo(
    () => entries.slice(slice.first, slice.last).flatMap((entry) => entry.records),
    [entries, slice],
  );
  const entryStarts = useMemo(() => {
    const starts = new Map<string, number>();
    for (const entry of entries.slice(slice.first, slice.last)) {
      if (!starts.has(entry.id)) starts.set(entry.id, firstIndex(entry));
    }
    return starts;
  }, [entries, slice]);
  const prose = useMemo(
    () =>
      buildConversation(sliceRecords, { mode: 'assistant-only' })
        .flatMap((item) => {
          if (item.kind !== 'message' || item.role !== 'assistant') return [];
          const match = /^message-(\d+):/.exec(item.key);
          return match === null
            ? []
            : [{ key: item.key, index: Number(match[1]), text: item.text }];
        })
        .slice(0, MAX_RENDERED_ENTRIES),
    [sliceRecords],
  );

  /** Rendered passages of the current view with the record index each starts at. */
  const passages = useCallback((): { element: HTMLElement; index: number }[] => {
    const body = bodyRef.current;
    if (body === null) return [];
    if (viewRef.current === 'conversation') {
      return [...body.querySelectorAll<HTMLElement>('[data-record-index]')].map((element) => ({
        element,
        index: Number(element.dataset['recordIndex']),
      }));
    }
    return [...body.querySelectorAll<HTMLElement>('[data-anchor-key]')].flatMap((element) => {
      const index = entryStarts.get(element.dataset['anchorKey'] ?? '');
      return index === undefined ? [] : [{ element, index }];
    });
  }, [entryStarts]);

  const scrollRegion = useCallback((): HTMLElement | null => {
    const body = bodyRef.current;
    if (body === null) return null;
    return viewRef.current === 'conversation'
      ? body.querySelector<HTMLElement>('.recorded-session__prose-viewport')
      : body.querySelector<HTMLElement>('.run-timeline__viewport');
  }, []);

  /** The record index of the first passage whose bottom is below the region's top. */
  const measureReadingIndex = useCallback(() => {
    const region = scrollRegion();
    if (region === null) return;
    const top = region.getBoundingClientRect().top;
    const visible = passages().find(({ element }) => element.getBoundingClientRect().bottom > top);
    if (visible !== undefined) readingIndex.current = visible.index;
  }, [passages, scrollRegion]);

  // Apply a pending scroll once the passage it names has rendered.
  useLayoutEffect(() => {
    const request = scrollRequest.current;
    if (request === null || !win.loaded || win.pending !== null) return;
    const region = scrollRegion();
    if (region === null) return;
    scrollRequest.current = null;
    if (request.kind === 'bottom') {
      region.scrollTop = region.scrollHeight;
      return;
    }
    const candidates = passages();
    const target = candidates.filter(({ index }) => index <= request.index).at(-1) ?? candidates[0];
    target?.element.scrollIntoView?.({ block: request.block });
  }, [win, focus, view, passages, scrollRegion]);

  const switchView = (next: RecordedView) => {
    if (next === viewRef.current) return;
    measureReadingIndex();
    const index = readingIndex.current;
    scrollRequest.current =
      index === undefined ? { kind: 'bottom' } : { kind: 'index', index, block: 'start' };
    viewRef.current = next;
    setView(next);
    report();
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const position = VIEWS.findIndex((candidate) => candidate.id === view);
    let next: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown')
      next = (position + 1) % VIEWS.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
      next = (position - 1 + VIEWS.length) % VIEWS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = VIEWS.length - 1;
    if (next === null) return;
    event.preventDefault();
    const target = VIEWS[next]!;
    switchView(target.id);
    document.getElementById(`${baseId}-tab-${target.id}`)?.focus();
  };

  const showEarlier = () => {
    const visibleFirst = entries[slice.first];
    const shifted = shiftSlice(entries, focusRef.current, 'earlier');
    if (shifted !== null && visibleFirst !== undefined) {
      applyFocus(shifted, { kind: 'index', index: firstIndex(visibleFirst), block: 'start' });
      return;
    }
    start(earlier(winRef.current));
  };

  const showLater = () => {
    const visibleLast = entries[slice.last - 1];
    const shifted = shiftSlice(entries, focusRef.current, 'later');
    if (shifted !== null && visibleLast !== undefined) {
      applyFocus(shifted, { kind: 'index', index: lastIndex(visibleLast) + 1, block: 'start' });
      return;
    }
    start(later(winRef.current));
  };

  const onRetry = () => start(retry(winRef.current));

  const firstShown = entries[slice.first];
  const lastShown = entries[slice.last - 1];
  const atBeginning = facts.atBeginning && slice.first === 0;
  const atEnd = facts.atEnd && slice.last >= entries.length;
  const busy = win.pending !== null;
  const hasContent = win.loaded && entries.length > 0;

  let statusText: string;
  if (facts.failedRange !== null) {
    const { offset, limit } = facts.failedRange;
    statusText = `Couldn't load records ${recordRangeLabel(offset, offset + limit)}`;
  } else if (facts.opening) {
    statusText = 'Loading recorded session…';
  } else if (facts.pendingRange !== null) {
    const { offset, limit } = facts.pendingRange;
    statusText = `Loading records ${recordRangeLabel(offset, offset + limit)}…`;
  } else if (facts.phase === 'empty') {
    statusText = 'No records were saved for this session.';
  } else if (firstShown !== undefined && lastShown !== undefined && win.total !== null) {
    statusText = `Records ${recordRangeLabel(firstIndex(firstShown), lastIndex(lastShown) + 1)} of ${win.total.toLocaleString('en-US')}`;
  } else {
    statusText = '';
  }

  const phaseLabel = stripUnsafeAnsi(displayPhaseLabel(session.phase));
  const agent = session.label ?? session.kind;
  const harness = [session.provider, session.model].filter(
    (part): part is string => part !== undefined && part.trim() !== '',
  );
  const details: { term: string; value: string }[] = [];
  if (agent.trim() !== '') details.push({ term: 'Agent', value: agent });
  if (harness.length > 0) details.push({ term: 'Harness', value: harness.join(' · ') });
  if (session.status.trim() !== '')
    details.push({ term: 'Status', value: displayStatusLabel(session.status) });
  details.push({ term: 'Session', value: session.id });

  return (
    <section
      className="recorded-session"
      aria-label={`Recorded session ${stripUnsafeAnsi(session.id)}`}
      data-view={view}
    >
      <header className="recorded-session__header">
        <div className="recorded-session__identity">
          <p className="recorded-session__eyebrow">
            Recorded session
            {ownerLabel !== undefined && ownerLabel.trim() !== ''
              ? ` · ${stripUnsafeAnsi(ownerLabel)}`
              : ''}
          </p>
          <h3 className="recorded-session__title">
            {phaseLabel}
            {session.iteration !== undefined ? ` · Iteration ${session.iteration}` : ''}
          </h3>
          <dl className="recorded-session__facts">
            {details.map((detail) => (
              <div key={detail.term} className="recorded-session__fact">
                <dt>{detail.term}</dt>
                <dd>{stripUnsafeAnsi(detail.value)}</dd>
              </div>
            ))}
          </dl>
        </div>
        {onReturnToActive !== undefined ? (
          <button type="button" className="recorded-session__return" onClick={onReturnToActive}>
            Return to active agents
          </button>
        ) : null}
      </header>

      <div
        className="recorded-session__views"
        role="tablist"
        aria-label="Recorded session view"
        aria-orientation="horizontal"
        onKeyDown={onTabKeyDown}
      >
        {VIEWS.map((candidate) => (
          <button
            key={candidate.id}
            id={`${baseId}-tab-${candidate.id}`}
            type="button"
            role="tab"
            aria-selected={candidate.id === view}
            aria-controls={`${baseId}-panel`}
            tabIndex={candidate.id === view ? 0 : -1}
            className="recorded-session__view"
            onClick={() => switchView(candidate.id)}
          >
            {candidate.label}
          </button>
        ))}
      </div>

      <div className="recorded-session__status-row">
        <p className="recorded-session__status" role="status" aria-live="polite">
          {statusText}
        </p>
        {win.failure !== null ? (
          <ErrorSurface
            error={win.failure.error}
            variant="compact"
            localAction={retryAction(onRetry)}
          />
        ) : null}
      </div>

      <div
        id={`${baseId}-panel`}
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${view}`}
        className="recorded-session__body"
        ref={bodyRef}
        onScrollCapture={() => {
          const before = readingIndex.current;
          measureReadingIndex();
          if (readingIndex.current !== before) report();
        }}
      >
        {hasContent ? (
          <div className="recorded-session__edge" data-edge="start">
            {atBeginning ? (
              <p className="recorded-session__edge-note">Beginning of session</p>
            ) : (
              <button
                type="button"
                className="recorded-session__page"
                onClick={showEarlier}
                disabled={busy}
              >
                Show earlier
              </button>
            )}
          </div>
        ) : null}

        {!hasContent ? null : view === 'timeline' ? (
          <HistoricalTimeline
            messages={sliceRecords}
            sessionId={sessionId}
            sourceGeneration="saved"
          />
        ) : (
          <div
            className="recorded-session__prose-viewport"
            tabIndex={0}
            aria-label="Assistant conversation"
          >
            {prose.length === 0 ? (
              <p className="recorded-session__empty">
                No assistant prose in these records. Show earlier or later to keep reading.
              </p>
            ) : (
              <ol className="recorded-session__prose">
                {prose.map((passage) => (
                  <li
                    key={passage.key}
                    className="recorded-session__passage"
                    data-record-index={passage.index}
                  >
                    <ConversationMarkdown text={stripUnsafeAnsi(passage.text)} />
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {hasContent ? (
          <div className="recorded-session__edge" data-edge="end">
            {atEnd ? (
              <p className="recorded-session__edge-note">End of session</p>
            ) : (
              <button
                type="button"
                className="recorded-session__page"
                onClick={showLater}
                disabled={busy}
              >
                Show later
              </button>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
