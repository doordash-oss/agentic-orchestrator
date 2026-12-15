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
 * One owner's waiting decisions as a sequence: one active inline form, a
 * compact picker with the position, and the rules for which request is
 * shown after a jump, an arrival or an answer.
 *
 * - A routed jump selects its exact request; a missing target is explained,
 *   never replaced by the first request.
 * - The selection is kept by identity through arrivals and reorderings.
 * - After the reader's answer resolves on a current read, the next request
 *   down the refreshed order (wrapping) is selected and its heading focused
 *   once; with none left the result is focused. Focus moves only when it is
 *   still inside this sequence (or nowhere), never from another control.
 * - A request that disappears without the reader's answer is announced
 *   once; the reader stays put until they choose.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  isSubagentAttentionItem,
  SUBAGENT_ORIGIN_LABEL,
  type AttentionItem,
} from '../../../../shared/ipc';
import {
  attentionIdentifyingLine,
  attentionKey,
  attentionKindLabel,
  isInlineItem,
  nextInSequence,
  ownerSequenceKey,
  type InlineItem,
} from './attentionModel';
import type { AttentionRefreshResult } from './attentionRead';

export interface RoutedRequest {
  readonly requestId: number;
  readonly attentionId?: string;
  /** Ids are only unique within a kind: a kind-qualified jump never matches another. */
  readonly attentionKind?: AttentionItem['kind'];
}

export type SequenceOutcome =
  | { readonly kind: 'missing'; readonly label: string }
  | {
      readonly kind: 'resolved-elsewhere';
      readonly label: string;
      /** The reader's displaced unsent text, offered only through Copy. */
      readonly unsent?: string;
    }
  | { readonly kind: 'done'; readonly label: string };

export interface RequestSequence {
  /** The owner's inline requests, in inbox order. */
  readonly sequence: readonly InlineItem[];
  /** The request whose form is shown, if any. */
  readonly active: InlineItem | undefined;
  /** One-based position of the active request. */
  readonly position: number;
  /** The active request is the one a jump chose: its heading is the initial focus. */
  readonly initialFocus: boolean;
  readonly outcome: SequenceOutcome | null;
  /** The reader has answered at least one request in this sequence. */
  readonly answered: boolean;
  select(key: string): void;
  dismissOutcome(): void;
  /** Call before sending: the answered request's disappearance is the reader's own. */
  beginAnswer(item: AttentionItem): void;
  /** Call after an answer was sent and the attention read refreshed. */
  afterAnswer(answered: AttentionItem, latest: AttentionRefreshResult): void;
  /** Attach to the active request's heading. */
  headingRef(node: HTMLElement | null): void;
  /** Attach to the result line focused when nothing is left. */
  outcomeRef(node: HTMLElement | null): void;
  /** Attach to the region holding the picker and form. */
  regionRef(node: HTMLElement | null): void;
}

function isTextEntry(node: Element): boolean {
  return (
    node instanceof HTMLTextAreaElement ||
    (node instanceof HTMLInputElement && node.type !== 'radio' && node.type !== 'checkbox') ||
    (node instanceof HTMLElement && node.isContentEditable)
  );
}

/** A modal other than the one holding `node` owns focus. */
function blockedByModal(node: HTMLElement): boolean {
  const modals = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  return [...modals].some((modal) => !modal.contains(node));
}

function describe(item: AttentionItem): string {
  return `${attentionKindLabel(item)}: ${attentionIdentifyingLine(item).replace(/[.!?…]+$/, '')}`;
}

export function useRequestSequence(
  ownerItems: readonly AttentionItem[],
  routed: RoutedRequest | null,
  unsentText: (item: AttentionItem) => string = () => '',
  /** False while the owner's requests are still loading: a jump waits. */
  ready = true,
): RequestSequence {
  const unsentRef = useRef(unsentText);
  unsentRef.current = unsentText;
  const sequence = useMemo(() => ownerItems.filter(isInlineItem), [ownerItems]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<SequenceOutcome | null>(null);
  const [answered, setAnswered] = useState(false);
  /** `routed`: the reader chose this request elsewhere, so landing on it may move focus. */
  const [focusTarget, setFocusTarget] = useState<{
    kind: 'heading' | 'outcome';
    n: number;
    routed: boolean;
  } | null>(null);
  const heading = useRef<HTMLElement | null>(null);
  const outcomeNode = useRef<HTMLElement | null>(null);
  const region = useRef<HTMLElement | null>(null);
  const handledRoute = useRef<number | null>(null);
  /** The request a jump landed on: a surface opening around it focuses its heading. */
  const [routedKey, setRoutedKey] = useState<string | null>(null);
  /** The occurrence the reader just answered: its disappearance is theirs. */
  const answering = useRef<string | null>(null);
  const previous = useRef<readonly InlineItem[]>(sequence);

  const focusSoon = useCallback((kind: 'heading' | 'outcome', routed = false) => {
    setFocusTarget((current) => ({ kind, n: (current?.n ?? 0) + 1, routed }));
  }, []);

  // A routed jump selects its exact request once.
  useEffect(() => {
    if (routed === null || routed.attentionId === undefined || !ready) return;
    if (handledRoute.current === routed.requestId) return;
    const target = ownerItems.find(
      (item) =>
        item.id === routed.attentionId &&
        (routed.attentionKind === undefined || item.kind === routed.attentionKind),
    );
    if (target !== undefined && !isInlineItem(target)) {
      // Reviews and errors have their own surfaces.
      handledRoute.current = routed.requestId;
      return;
    }
    handledRoute.current = routed.requestId;
    if (target === undefined) {
      setSelectedKey(null);
      setOutcome({ kind: 'missing', label: 'The request you chose is no longer waiting.' });
      focusSoon('outcome', true);
      return;
    }
    setOutcome(null);
    setSelectedKey(attentionKey(target));
    setRoutedKey(attentionKey(target));
    // Already working in this very request: its field, selection and
    // scroll stay exactly where the reader left them.
    const focused = document.activeElement;
    const editingHere =
      activeKeyRef.current === attentionKey(target) &&
      focused !== null &&
      region.current !== null &&
      region.current.contains(focused);
    if (!editingHere) focusSoon('heading', true);
  }, [focusSoon, ownerItems, ready, routed]);

  // A selected request that vanished without the reader's answer.
  useEffect(() => {
    const before = previous.current;
    previous.current = sequence;
    if (selectedKey === null) return;
    if (sequence.some((item) => attentionKey(item) === selectedKey)) return;
    if (answering.current === selectedKey) return;
    const gone = before.find((item) => attentionKey(item) === selectedKey);
    setSelectedKey(null);
    if (gone !== undefined) {
      setOutcome({
        kind: 'resolved-elsewhere',
        label: `Resolved elsewhere: ${describe(gone)}.`,
        ...(unsentRef.current(gone) === '' ? {} : { unsent: unsentRef.current(gone) }),
      });
    }
  }, [selectedKey, sequence]);

  const active = useMemo(() => {
    if (selectedKey !== null) {
      const chosen = sequence.find((item) => attentionKey(item) === selectedKey);
      if (chosen !== undefined) return chosen;
    }
    // After a missing target or an outside resolution, nothing is chosen
    // for the reader; otherwise the oldest request leads.
    if (outcome !== null) return undefined;
    return sequence[0];
  }, [outcome, selectedKey, sequence]);

  const position = active === undefined ? 0 : sequence.indexOf(active) + 1;
  const activeKeyRef = useRef<string | null>(null);
  activeKeyRef.current = active === undefined ? null : attentionKey(active);

  useLayoutEffect(() => {
    if (focusTarget === null) return;
    const node = focusTarget.kind === 'heading' ? heading.current : outcomeNode.current;
    if (node === null) return;
    setFocusTarget(null);
    if (blockedByModal(node) || document.hidden) return;
    // Never take focus from another control: only from this region, or
    // nowhere — except when landing on the request the reader just chose,
    // focused once after layout. Text entry elsewhere is never interrupted.
    const current = document.activeElement;
    const free =
      current === null ||
      current === document.body ||
      (region.current !== null && region.current.contains(current)) ||
      (focusTarget.routed && !isTextEntry(current));
    if (!free) return;
    node.focus({ preventScroll: false });
    node.scrollIntoView?.({ block: 'nearest' });
  }, [focusTarget, active, outcome]);

  const select = useCallback(
    (key: string) => {
      setOutcome(null);
      setSelectedKey(key);
      setRoutedKey(null);
      focusSoon('heading');
    },
    [focusSoon],
  );

  const beginAnswer = useCallback((item: AttentionItem) => {
    answering.current = attentionKey(item);
  }, []);

  const afterAnswer = useCallback(
    (answered: AttentionItem, latest: AttentionRefreshResult) => {
      const key = attentionKey(answered);
      if (latest.state !== 'current') return;
      if (latest.items.some((item) => attentionKey(item) === key)) return;
      answering.current = key;
      setAnswered(true);
      // Down the refreshed order from the answered request, wrapping, on
      // this owner only: a child pass and its parent never share a sequence.
      const next = nextInSequence(latest.items, answered, ownerSequenceKey(answered));
      if (next !== null) {
        setOutcome(null);
        setSelectedKey(attentionKey(next));
        focusSoon('heading');
      } else {
        setSelectedKey(null);
        setOutcome({
          kind: 'done',
          label: `Answered: ${describe(answered)}. Nothing else is waiting here.`,
        });
        focusSoon('outcome');
      }
    },
    [focusSoon],
  );

  return {
    sequence,
    active,
    position,
    initialFocus: active !== undefined && attentionKey(active) === routedKey,
    outcome,
    answered,
    select,
    dismissOutcome: () => setOutcome(null),
    beginAnswer,
    afterAnswer,
    headingRef: (node) => {
      heading.current = node;
    },
    outcomeRef: (node) => {
      outcomeNode.current = node;
    },
    regionRef: (node) => {
      region.current = node;
    },
  };
}

export function RequestSequenceHeader({
  state,
  showHeading = true,
  outcomeAction,
  answeredAction,
  children,
}: {
  state: RequestSequence;
  /** False when the owner renders its own heading (attached to `headingRef`). */
  showHeading?: boolean;
  /** Offered beside a final result only, e.g. a way back to the run the reader left. */
  outcomeAction?: ReactNode;
  /**
   * Offered beside the next request once the reader has answered one, e.g.
   * the way back to the comparison they left. Never focused on its own.
   */
  answeredAction?: ReactNode;
  children?: ReactNode;
}) {
  const { sequence, active, position } = state;
  return (
    <div className="request-sequence" ref={state.regionRef}>
      {state.outcome === null ? null : (
        <p
          className="request-sequence__outcome"
          data-kind={state.outcome.kind}
          role="status"
          tabIndex={-1}
          ref={state.outcomeRef}
        >
          {state.outcome.label}
        </p>
      )}
      {state.outcome === null || outcomeAction === undefined ? null : outcomeAction}
      {state.outcome === null && active !== undefined && state.answered ? answeredAction : null}
      {state.outcome?.kind === 'resolved-elsewhere' && state.outcome.unsent !== undefined ? (
        <DisplacedText text={state.outcome.unsent} onDismiss={state.dismissOutcome} />
      ) : null}
      {sequence.length > 1 || (active === undefined && sequence.length > 0) ? (
        <nav className="request-sequence__picker" aria-label="Waiting requests">
          <span className="request-sequence__position">
            {active === undefined
              ? `${sequence.length} waiting`
              : `${position} of ${sequence.length}`}
          </span>
          <ol className="request-sequence__list">
            {sequence.map((item, index) => {
              const key = attentionKey(item);
              const current = active !== undefined && attentionKey(active) === key;
              return (
                <li key={key}>
                  <button
                    type="button"
                    className="request-sequence__entry"
                    aria-current={current ? 'step' : undefined}
                    aria-label={`${index + 1}. ${describe(item)}${
                      isSubagentAttentionItem(item) ? `, ${SUBAGENT_ORIGIN_LABEL}` : ''
                    }`}
                    onClick={() => state.select(key)}
                  >
                    <span aria-hidden="true">{index + 1}</span>
                    <span className="request-sequence__entry-label">
                      {attentionKindLabel(item)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
      {active === undefined || !showHeading ? null : (
        <h3
          className="request-sequence__heading"
          tabIndex={-1}
          ref={state.headingRef}
          data-initial-focus={state.initialFocus ? '' : undefined}
        >
          {describe(active)}
        </h3>
      )}
      {children}
    </div>
  );
}

/** Unsent text displaced by an outside resolution: kept out of view, Copy only. */
function DisplacedText({ text, onDismiss }: { text: string; onDismiss(): void }) {
  const [status, setStatus] = useState('');
  return (
    <div className="request-sequence__displaced" role="group" aria-label="Unsent text">
      <span>Your unsent text was not sent.</span>
      <button
        type="button"
        className="attention-button"
        onClick={() => {
          void window.agentico.writeClipboardText(text).then(
            (result) => setStatus(result.ok ? 'Copied.' : 'Could not copy.'),
            () => setStatus('Could not copy.'),
          );
        }}
      >
        Copy
      </button>
      <button type="button" className="attention-button" onClick={onDismiss}>
        Dismiss
      </button>
      <span role="status">{status}</span>
    </div>
  );
}
