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
import type { CanonicalError } from '../../../../shared/api/parse';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { stripUnsafeAnsi } from '../timelineModel';
import {
  applyFailure,
  applyMetadata,
  applyResponse,
  beginRequest,
  canResume,
  createPagingState,
  openTarget,
  pagingView,
  reloadOffset,
  retryTarget,
  sourceKey,
  sourcePositions,
  tailOffset,
  type PageRequest,
  type PagingState,
  type RequestIntent,
  type SourceKind,
  type SourcePositionStore,
  type SourceResponse,
} from './sourcePaging';

export interface SourceViewerSource {
  kind: SourceKind;
  /** Artifact id or log id passed to the content IPC. */
  id: string;
  /** Human name: artifact name or log path. */
  label: string;
  /** Total byte size from the list, when known. */
  size?: number;
  modifiedAt?: string;
  /** `false` when the server says the artifact body is not readable. */
  contentAvailable?: boolean;
}

export interface SourceViewerProps {
  serverKey?: string;
  /** Feature name (or id) that owns the run. */
  ownerLabel: string;
  featureId: string;
  runNumber: number;
  source: SourceViewerSource;
  /** Renders the unavailable state without reading. */
  unavailableReason?: string;
  /**
   * Closes the viewer (Close button or Escape). The parent owns focus
   * return: it must move focus back to the row that opened the viewer.
   */
  onClose(): void;
  /** Position store override (tests); defaults to the renderer-wide store. */
  positionStore?: SourcePositionStore;
}

const SOURCE_CHANGED_ERROR: CanonicalError = {
  code: 'E_SOURCE_CHANGED',
  class: 'warning',
  title: 'Source changed',
  summary: 'The server answered for a different source, so its content was not shown.',
};

const numberFormat = new Intl.NumberFormat('en-US');

function formatBytes(value: number): string {
  return numberFormat.format(value);
}

function formatSize(value: number): string {
  if (value < 1024) return `${formatBytes(value)} bytes`;
  const kb = value / 1024;
  if (kb < 1024) return `${formatBytes(value)} bytes (${kb.toFixed(1)} KB)`;
  return `${formatBytes(value)} bytes (${(kb / 1024).toFixed(1)} MB)`;
}

function formatGrowth(value: number): string {
  if (value < 1024) return `${formatBytes(value)} bytes`;
  return `${(value / 1024).toFixed(1)} KB`;
}

/**
 * A named, paged, inert viewer for one run artifact or log. Remounts per
 * source identity so no state crosses between files.
 */
export function SourceViewer(props: SourceViewerProps) {
  const key = sourceKey({
    ...(props.serverKey === undefined ? {} : { serverKey: props.serverKey }),
    featureId: props.featureId,
    runNumber: props.runNumber,
    kind: props.source.kind,
    id: props.source.id,
  });
  return <SourceViewerBody key={key} {...props} />;
}

function SourceViewerBody({
  serverKey,
  ownerLabel,
  featureId,
  runNumber,
  source,
  unavailableReason,
  onClose,
  positionStore = sourcePositions,
}: SourceViewerProps) {
  const titleId = useId();
  const kindWord = source.kind === 'artifact' ? 'Artifact' : 'Log';
  const unavailable =
    unavailableReason !== undefined ||
    (source.kind === 'artifact' && source.contentAvailable === false);

  const [state, setState] = useState<PagingState>(() =>
    createPagingState({
      ...(serverKey === undefined ? {} : { serverKey }),
      featureId,
      runNumber,
      kind: source.kind,
      id: source.id,
      ...(source.size === undefined ? {} : { size: source.size }),
      ...(source.modifiedAt === undefined ? {} : { modifiedAt: source.modifiedAt }),
    }),
  );
  const stateRef = useRef(state);
  const mountedRef = useRef(false);
  const preRef = useRef<HTMLPreElement | null>(null);
  /** How the next applied section positions its scroll region. */
  const scrollPlanRef = useRef<{ intent: RequestIntent; scrollTop?: number } | null>(null);
  const modifiedAtRef = useRef(source.modifiedAt);
  modifiedAtRef.current = source.modifiedAt;

  const commit = useCallback((next: PagingState) => {
    stateRef.current = next;
    if (mountedRef.current) setState(next);
  }, []);

  function start(
    offset: number,
    intent: RequestIntent,
    expectSize?: number,
    scrollTop?: number,
  ): void {
    const begun = beginRequest(stateRef.current, offset, intent, expectSize);
    commit(begun.state);
    void read(begun.request, scrollTop);
  }

  // The body is keyed by source identity, so featureId/runNumber/source.id
  // are fixed for every request this instance makes.
  async function read(request: PageRequest, scrollTop?: number): Promise<void> {
    let response: SourceResponse;
    try {
      response =
        source.kind === 'artifact'
          ? await window.agentico.getRunArtifactContent({
              featureId,
              runNumber,
              artifactId: source.id,
              offset: request.offset,
              limit: request.limit,
            })
          : await window.agentico.getRunLogContent({
              featureId,
              runNumber,
              logId: source.id,
              offset: request.offset,
              limit: request.limit,
            });
    } catch (error) {
      // Token check inside applyFailure drops late or unmounted results.
      if (!mountedRef.current) return;
      commit(applyFailure(stateRef.current, request, error));
      return;
    }
    if (!mountedRef.current) return;
    const before = stateRef.current;
    const result = applyResponse(before, request, response);
    if (result.state === before) return;
    if (result.state.section !== before.section) {
      scrollPlanRef.current = {
        intent: request.intent,
        ...(scrollTop === undefined ? {} : { scrollTop }),
      };
    }
    commit(result.state);
    if (result.followUp !== undefined) start(result.followUp.offset, result.followUp.intent);
  }

  // Open (or resume) once per mounted source.
  useEffect(() => {
    mountedRef.current = true;
    if (!unavailable) {
      const key = stateRef.current.key;
      const remembered = positionStore.get(key);
      if (canResume(remembered, source)) {
        start(remembered.offset, 'resume', remembered.size, remembered.scrollTop);
      } else {
        if (remembered !== undefined) positionStore.delete(key);
        const target = openTarget(source.kind, source.size);
        start(target.offset, target.intent);
      }
    }
    return () => {
      // Unmount: every pending result is dropped by the mounted guard, and
      // the generation bump retires outstanding tokens.
      mountedRef.current = false;
      stateRef.current = {
        ...stateRef.current,
        generation: stateRef.current.generation + 1,
        pending: null,
      };
    };
    // Deliberately once per source identity (the body is keyed by it).
  }, []);

  // Newer list facts (size, modification time) never move the section.
  const firstMetaRef = useRef(true);
  useEffect(() => {
    if (firstMetaRef.current) {
      firstMetaRef.current = false;
      return;
    }
    commit(
      applyMetadata(stateRef.current, {
        ...(source.size === undefined ? {} : { size: source.size }),
        ...(source.modifiedAt === undefined ? {} : { modifiedAt: source.modifiedAt }),
      }),
    );
  }, [commit, source.size, source.modifiedAt]);

  const section = state.section;

  // Position the scroll region for a freshly applied section and remember it.
  useLayoutEffect(() => {
    const plan = scrollPlanRef.current;
    const pre = preRef.current;
    if (section === null || plan === null) return;
    scrollPlanRef.current = null;
    if (pre !== null) {
      if (plan.intent === 'resume' && plan.scrollTop !== undefined) pre.scrollTop = plan.scrollTop;
      else if (plan.intent === 'earlier' || (source.kind === 'log' && plan.intent !== 'later'))
        pre.scrollTop = pre.scrollHeight;
      else pre.scrollTop = 0;
    }
    positionStore.set(state.key, {
      offset: section.offset,
      scrollTop: pre?.scrollTop ?? 0,
      size: section.size,
      ...(modifiedAtRef.current === undefined ? {} : { modifiedAt: modifiedAtRef.current }),
    });
  }, [section, positionStore, source.kind, state.key]);

  const onScroll = useCallback(() => {
    const current = stateRef.current.section;
    const pre = preRef.current;
    if (current === null || pre === null) return;
    positionStore.set(stateRef.current.key, {
      offset: current.offset,
      scrollTop: pre.scrollTop,
      size: current.size,
      ...(modifiedAtRef.current === undefined ? {} : { modifiedAt: modifiedAtRef.current }),
    });
  }, [positionStore]);

  const view = pagingView(state);
  const failure = state.failure;
  const failureError = useMemo<CanonicalError | null>(() => {
    if (failure === null) return null;
    if (failure.reason === 'source-changed') return SOURCE_CHANGED_ERROR;
    return parseIpcError(failure.error);
  }, [failure]);

  const retry = (): void => {
    const target = retryTarget(stateRef.current);
    if (target !== null) start(target.offset, target.intent, target.expectSize);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  };

  const totalSize = section?.size ?? state.knownSize ?? source.size;
  const rangeText =
    section === null
      ? null
      : `Bytes ${formatBytes(section.offset)}–${formatBytes(section.end)} of ${formatBytes(section.size)}`;
  const displayText = section === null ? '' : stripUnsafeAnsi(section.text);
  const pending = state.pending;
  const loadingText =
    pending === null
      ? null
      : `Loading bytes ${formatBytes(pending.offset)}–${formatBytes(
          pending.offset + pending.limit,
        )}…`;

  return (
    <section
      className="evidence-viewer"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      data-state={
        unavailable
          ? 'unavailable'
          : state.stale !== null
            ? 'stale'
            : failure !== null
              ? 'failed'
              : pending !== null
                ? 'loading'
                : view.empty
                  ? 'empty'
                  : 'content'
      }
    >
      <header className="evidence-viewer__header">
        <h3 className="evidence-viewer__title" id={titleId}>
          {kindWord} viewer: {source.label}
        </h3>
        <button type="button" className="evidence-viewer__button" onClick={onClose}>
          Close
        </button>
      </header>
      <dl className="evidence-viewer__facts">
        <div>
          <dt>Owner</dt>
          <dd>{ownerLabel}</dd>
        </div>
        <div>
          <dt>Run</dt>
          <dd>Run {runNumber}</dd>
        </div>
        <div>
          <dt>{source.kind === 'artifact' ? 'Artifact' : 'Path'}</dt>
          <dd className="evidence-viewer__mono">
            {source.label}
            {source.id !== source.label ? ` (${source.id})` : null}
          </dd>
        </div>
        {rangeText !== null ? (
          <div>
            <dt>Range</dt>
            <dd>{rangeText}</dd>
          </div>
        ) : null}
        {totalSize !== undefined && totalSize !== null ? (
          <div>
            <dt>Size</dt>
            <dd>{formatSize(totalSize)}</dd>
          </div>
        ) : null}
      </dl>

      {unavailable ? (
        <p className="evidence-viewer__notice" role="status">
          Content unavailable{unavailableReason !== undefined ? `: ${unavailableReason}` : '.'}
        </p>
      ) : (
        <>
          <div className="evidence-viewer__controls" role="group" aria-label="Sections">
            <button
              type="button"
              className="evidence-viewer__button"
              disabled={!view.canEarlier}
              onClick={() => {
                if (view.earlierOffset !== null) start(view.earlierOffset, 'earlier');
              }}
            >
              Earlier
            </button>
            <button
              type="button"
              className="evidence-viewer__button"
              disabled={!view.canLater}
              onClick={() => {
                if (view.laterOffset !== null) start(view.laterOffset, 'later');
              }}
            >
              Later
            </button>
            {section !== null && !view.empty ? (
              <span className="evidence-viewer__edge">
                {view.atStart ? 'Beginning of file' : null}
                {view.atStart && view.atEnd ? ' · ' : null}
                {view.atEnd ? 'End of file' : null}
              </span>
            ) : null}
          </div>

          {view.grewBy > 0 ? (
            <div className="evidence-viewer__notice" role="status">
              <span>Log grew by {formatGrowth(view.grewBy)} since this section was read.</span>
              <button
                type="button"
                className="evidence-viewer__button"
                disabled={pending !== null}
                onClick={() => start(tailOffset(state.knownSize ?? 0), 'latest')}
              >
                Latest
              </button>
            </div>
          ) : null}

          {state.stale !== null ? (
            <div className="evidence-viewer__notice evidence-viewer__notice--stale" role="status">
              <span>
                Out of date:{' '}
                {state.stale === 'rewritten'
                  ? 'this artifact changed after this section was read.'
                  : 'this log was truncated or rotated after this section was read.'}
              </span>
              <button
                type="button"
                className="evidence-viewer__button"
                disabled={pending !== null}
                onClick={() => start(reloadOffset(stateRef.current), 'reload')}
              >
                {source.kind === 'artifact' ? 'Reload from start' : 'Reload from tail'}
              </button>
            </div>
          ) : null}

          <p className="evidence-viewer__status" role="status" aria-live="polite">
            {loadingText}
          </p>

          {failure !== null && failureError !== null ? (
            <ErrorSurface error={failureError} variant="compact" localAction={retryAction(retry)} />
          ) : null}

          {section !== null && view.empty ? (
            <p className="evidence-viewer__notice">This {kindWord.toLowerCase()} is empty.</p>
          ) : null}

          {section !== null && !view.empty ? (
            <pre
              ref={preRef}
              className={
                state.stale !== null
                  ? 'evidence-viewer__content evidence-viewer__content--stale'
                  : 'evidence-viewer__content'
              }
              tabIndex={0}
              aria-label={`${source.label}, ${rangeText ?? ''}`}
              aria-busy={pending !== null}
              onScroll={onScroll}
            >
              {displayText}
            </pre>
          ) : null}
        </>
      )}
    </section>
  );
}
