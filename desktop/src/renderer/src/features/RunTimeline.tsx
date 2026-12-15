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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { TranscriptMessage } from '../../../shared/ipc';
import { useModalDismiss } from '../components/useModalDismiss';
import { useSourceDetailDock } from './sourceDetailHost';
import {
  MAX_RENDERED_ENTRIES,
  recordKey,
  routineRecordLabel,
  semanticTimeline,
  sourceFields,
  stripUnsafeAnsi,
  type SemanticEntry,
} from './timelineModel';

/** Below this width the source opens as a focused drawer instead of a pane. */
export const SOURCE_PANE_MIN_PX = 640;

/**
 * Which record the source pane shows: the session and source generation it
 * was chosen in (live rows and the saved record number differently), its
 * key, and the role and type it had, so a row number reused by a different
 * record is never shown as the same source.
 */
interface SourceSelection {
  sessionId: string;
  generation: string;
  key: string;
  role: string;
  type: string;
  index: number;
}

function matches(selection: SourceSelection, record: TranscriptMessage): boolean {
  return (
    recordKey(record) === selection.key &&
    record.role === selection.role &&
    record.type === selection.type
  );
}

function useElementWidth(element: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (element === null || typeof ResizeObserver === 'undefined') return;
    setWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

/**
 * The readable event timeline shared by live Signals and recorded sessions.
 * Choosing a record opens its validated source in the docked inspector's
 * place when a dock is visible, otherwise beside the timeline, or in a
 * focused drawer when the timeline is too narrow. Close or Escape restores
 * the inspector facts and focus to the event that opened it.
 */
export function HistoricalTimeline({
  messages,
  sessionId = '',
  sourceGeneration = 'live',
}: {
  messages: readonly TranscriptMessage[];
  /** The session these records belong to; named in the source pane. */
  sessionId?: string;
  /** Changes when the rows are durably replaced (live → saved record). */
  sourceGeneration?: string;
}) {
  const [layout, setLayout] = useState<HTMLDivElement | null>(null);
  const width = useElementWidth(layout);
  const [selection, setSelection] = useState<SourceSelection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const entries = useMemo(() => semanticTimeline(messages), [messages]);
  const rendered = entries.slice(-MAX_RENDERED_ENTRIES);

  const selected = useMemo(() => {
    if (selection === null) return null;
    if (selection.sessionId !== sessionId || selection.generation !== sourceGeneration) return null;
    return messages.find((record) => matches(selection, record)) ?? null;
  }, [messages, selection, sessionId, sourceGeneration]);

  const focusEvent = useCallback(
    (key: string) => {
      layout?.querySelector<HTMLElement>(`[data-record-key="${CSS.escape(key)}"]`)?.focus();
    },
    [layout],
  );

  const close = useCallback(() => {
    const origin = selection?.key;
    setSelection(null);
    if (origin !== undefined) requestAnimationFrame(() => focusEvent(origin));
  }, [focusEvent, selection]);

  // Ordinary updates keep a valid selection. When the source no longer
  // matches — another session, a durable replacement, an evicted row —
  // close it, say why and land on the nearest surviving event, unless the
  // reader has already moved on to something else.
  useEffect(() => {
    if (selection === null || selected !== null) return;
    const lost = selection;
    setSelection(null);
    setNotice('That record changed or left this view, so its source was closed.');
    const focusWasOurs =
      document.activeElement === null ||
      document.activeElement === document.body ||
      layout?.contains(document.activeElement) === true ||
      document.querySelector('[data-signal-source]')?.contains(document.activeElement) === true;
    if (!focusWasOurs) return;
    const survivors = rendered.flatMap((entry) => entry.records);
    const nearest =
      [...survivors].reverse().find((record) => record.index <= lost.index) ?? survivors[0];
    requestAnimationFrame(() => {
      if (nearest !== undefined) focusEvent(recordKey(nearest));
    });
  }, [focusEvent, layout, rendered, selected, selection]);

  const inspect = useCallback(
    (record: TranscriptMessage) => {
      setNotice(null);
      setSelection({
        sessionId,
        generation: sourceGeneration,
        key: recordKey(record),
        role: record.role,
        type: record.type,
        index: record.index,
      });
    },
    [sessionId, sourceGeneration],
  );

  const dock = useSourceDetailDock(selected !== null);
  // Another timeline's source took the dock: one detail pane at a time.
  useEffect(() => {
    if (dock.displaced) setSelection(null);
  }, [dock.displaced]);

  const presentation =
    selected === null
      ? null
      : dock.target !== null
        ? 'dock'
        : width > 0 && width < SOURCE_PANE_MIN_PX
          ? 'drawer'
          : 'pane';

  const pane =
    selected === null ? null : (
      <aside
        className="raw-inspector"
        aria-label="Validated source"
        data-signal-source={presentation === 'dock' ? 'dock' : 'pane'}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
      >
        <SourceBody record={selected} sessionId={sessionId} onClose={close} />
      </aside>
    );

  return (
    <div
      ref={setLayout}
      className="run-timeline__layout"
      data-history="true"
      data-detail={presentation ?? 'none'}
    >
      <div className="run-timeline__reader">
        {notice === null ? null : (
          <p className="run-timeline__notice" role="status">
            {notice}
          </p>
        )}
        <div
          className="run-timeline__viewport"
          tabIndex={0}
          aria-label="Semantic timeline"
          data-scroll-region="timeline"
        >
          {entries.length === 0 ? (
            <p className="setup-step__empty">This session has no transcript records yet.</p>
          ) : (
            <ol className="signal-trace">
              {rendered.map((entry) => (
                <TimelineEntry
                  key={entry.id}
                  entry={entry}
                  selectedKey={selected === null ? null : recordKey(selected)}
                  onInspect={inspect}
                />
              ))}
            </ol>
          )}
        </div>
      </div>
      {selected === null ? null : presentation === 'drawer' ? (
        <SourceDrawer onClose={close}>
          <SourceBody record={selected} sessionId={sessionId} onClose={close} />
        </SourceDrawer>
      ) : presentation === 'dock' && dock.target !== null ? (
        createPortal(pane, dock.target)
      ) : (
        pane
      )}
    </div>
  );
}

function SourceDrawer({ onClose, children }: { onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useModalDismiss(ref, onClose);
  return (
    <div className="signal-source__backdrop" onMouseDown={onClose}>
      <section
        ref={ref}
        className="raw-inspector signal-source__drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Validated source"
        data-signal-source="drawer"
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </section>
    </div>
  );
}

function SourceBody({
  record,
  sessionId,
  onClose,
}: {
  record: TranscriptMessage;
  sessionId: string;
  onClose(): void;
}) {
  const fields = sourceFields(record);
  return (
    <>
      <div className="raw-inspector__heading">
        <h4>Validated source</h4>
        <button type="button" onClick={onClose} aria-label="Close validated source">
          Close
        </button>
      </div>
      {sessionId === '' ? null : (
        <p className="raw-inspector__origin">
          Session <code>{stripUnsafeAnsi(sessionId)}</code>
        </p>
      )}
      <dl className="raw-inspector__fields">
        {fields.map((field) => (
          <div key={field.label} className="raw-inspector__field">
            <dt>{field.label}</dt>
            <dd>{field.value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function TimelineEntry({
  entry,
  selectedKey,
  onInspect,
}: {
  entry: SemanticEntry;
  selectedKey: string | null;
  onInspect(record: TranscriptMessage): void;
}) {
  if (entry.kind === 'routine-group') {
    return (
      <li className="signal-trace__entry" data-kind={entry.kind} data-anchor-key={entry.id}>
        <details>
          <summary>{entry.text}</summary>
          <ul>
            {entry.records.map((record) => {
              const key = recordKey(record);
              return (
                <li key={key}>
                  <button
                    type="button"
                    data-record-key={key}
                    aria-pressed={selectedKey === key}
                    onClick={() => onInspect(record)}
                  >
                    {routineRecordLabel(record)}
                  </button>
                </li>
              );
            })}
          </ul>
        </details>
      </li>
    );
  }
  const record = entry.records[0]!;
  const key = recordKey(record);
  return (
    <li className="signal-trace__entry" data-kind={entry.kind} data-anchor-key={entry.id}>
      <span className="signal-trace__label">{entry.label}</span>
      <p>{entry.text}</p>
      <button
        type="button"
        data-record-key={key}
        aria-pressed={selectedKey === key}
        onClick={() => onInspect(record)}
        aria-label={`Inspect raw record ${record.index}`}
      >
        source
      </button>
    </li>
  );
}
