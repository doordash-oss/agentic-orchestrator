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
  useId,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  actionableAttentionCount,
  ATTENTION_ALREADY_RESOLVED_NOTICE,
  ATTENTION_SUBMITTED_NOTICE,
  attentionOwnerFeatureId,
  ERROR_CLASS_LABELS,
  isSubagentAttentionItem,
  isSupervisorAttentionItem,
  isSupervisorSessionId,
  LOOK_REVIEW_KIND,
  PICK_A_LOOK,
  SUBAGENT_ORIGIN_LABEL,
  SUPERVISOR_FEATURE_ID,
  type AttentionActionResult,
  type AttentionItem,
  type AutoApproveScope,
  type CanonicalError,
} from '../../../shared/ipc';
import { ChevronDownIcon, BellIcon } from '../components/icons';
import { parseIpcError } from '../wizard/ipcError';
import { ErrorSurface } from '../components/ErrorSurface';
import { useRegisteredErrorCard } from '../components/errorCardRegistry';
import { ToolbarPopover, ToolbarPopoverAnchor } from '../components/ToolbarPopover';
import { formatWaitingDuration } from './phaseRail';
import { defined } from '../../../shared/defined';
import { buildCanonicalError, CanonicalErrorException } from '../../../shared/errors';
import { focusTip } from '../components/focusTip';
import { attentionSubmissionGate, busyReason, useSubmissionGate } from './attention/submissionGate';
import {
  ConfidenceValue,
  isDeliberateKey,
  isTextEntryTarget,
  recommendedOptionIndex,
} from './attention/questionKeys';
import {
  AttentionReadContext,
  type AttentionRefreshResult,
  type AttentionView,
  type RefreshAttention,
} from './attention/attentionRead';
import {
  attentionIdentifyingLine,
  attentionKey,
  attentionKindLabel,
  attentionOccurrenceKey,
  attentionOwner,
  attentionOwnerLabel,
  attentionPhase,
  attentionProvenance,
  inboxItems,
  nextRowAfterRemoval,
  type InboxItem,
} from './attention/attentionModel';

interface QuestionAnswerDraft {
  selected: number[];
  freeText: string;
}

export interface AttentionDrafts {
  /** Per attention item, the answer drafts keyed by each question's one-based index. */
  questions: Record<string, Record<number, QuestionAnswerDraft>>;
  help: Record<string, string>;
}

/** Omits a projected error when its owning card is already mounted in this view. */
export function OwnerAwareAttention({
  item,
  children,
}: {
  item: AttentionItem;
  children: ReactNode;
}) {
  const ownerIsVisible = useRegisteredErrorCard(item.kind === 'error' ? item.ref : undefined);
  return ownerIsVisible ? null : children;
}

/**
 * The shell route sentinel a supervisor item jumps through, like the
 * recovery jump's `__recovery__` (which the shell resolves to the Recovery
 * sheet): the shell resolves this one to the Supervisor page.
 */
export const SUPERVISOR_ATTENTION_ROUTE = SUPERVISOR_FEATURE_ID;

export function emptyAttentionDrafts(): AttentionDrafts {
  return { questions: {}, help: {} };
}

interface AttentionInboxProps {
  items: AttentionItem[];
  /** The shared read's freshness; omitted, the rows are taken as current. */
  view?: Pick<AttentionView, 'state' | 'loading' | 'failure' | 'confirmedAt'>;
  refresh: RefreshAttention;
  featureLabel(featureId: string | undefined): string;
  drafts: AttentionDrafts;
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  onJump(featureId: string, attentionId?: string, kind?: AttentionItem['kind']): void;
  /** Opens the Recovery sheet: offered as a separate, uncounted link. */
  onOpenRecovery?(): void;
  /**
   * Opens the inbox on a row. `expand` (a notification click on an ownerless
   * request) also expands that row's detail; otherwise choosing stays the
   * reader's act.
   */
  openRequest?: { id: number; attentionId?: string; expand?: boolean } | null;
  /**
   * Lifts the popover's open state to the toolbar, which enforces the
   * one-popover-at-a-time rule against the update popover. Omit both to let
   * the inbox own its own state (focused tests).
   */
  open?: boolean;
  onOpenChange?(open: boolean): void;
}

export interface AttentionSubmitOptions {
  collapseOnSuccess?: boolean;
  successNotice?: string;
  /**
   * Recheck the exact occurrence on a fresh read before sending (default).
   * Off only where the owner verifies against its own live state.
   */
  verify?: boolean;
}

export type AttentionAction = () => Promise<AttentionActionResult>;

/**
 * Sends one answer through the shared submission gate (one send at a time;
 * an unacknowledged occurrence is held against replay), then refreshes.
 * `occurrence` is the request's `attentionKey`.
 */
export async function runAttentionSubmit(
  occurrence: string,
  action: AttentionAction,
  refresh: RefreshAttention,
  options: AttentionSubmitOptions = {},
): Promise<{ latest: AttentionRefreshResult; notice: string; result: AttentionActionResult }> {
  const result = await attentionSubmissionGate.run(occurrence, async () => {
    if (options.verify !== false) {
      // Immediately before dispatch: the exact occurrence must still wait.
      // A failed read cannot confirm either way, so it does not block.
      const before = await refresh();
      if (
        before.state === 'current' &&
        !before.items.some((item) => attentionOccurrenceKey(item) === occurrence)
      ) {
        throw new CanonicalErrorException(buildCanonicalError('E_ATTENTION_REQUEST_CHANGED'));
      }
    }
    return action();
  });
  const latest = await refresh();
  if (latest.state === 'current') {
    attentionSubmissionGate.prune(new Set(latest.items.map(attentionOccurrenceKey)));
  }
  return {
    latest,
    notice: attentionActionNotice(result, options),
    result,
  };
}

export function attentionActionNotice(
  result: AttentionActionResult,
  options: AttentionSubmitOptions = {},
): string {
  return (
    result.notice ??
    options.successNotice ??
    (result.alreadyResolved === true
      ? ATTENTION_ALREADY_RESOLVED_NOTICE
      : ATTENTION_SUBMITTED_NOTICE)
  );
}

export function attentionErrorMessage(error: unknown): string {
  return attentionError(error).title;
}

/**
 * The canonical object behind a rejected inbox action: the catalog owns the
 * text, and the notice slot renders the whole canonical through a compact
 * ErrorSurface instead of a bare title line.
 */
export function attentionError(error: unknown): CanonicalError {
  return parseIpcError(error);
}

/** How the inbox reads its rows when no shared read store is mounted. */
const CONFIRMED_VIEW: Pick<AttentionView, 'state' | 'loading' | 'failure' | 'confirmedAt'> = {
  state: 'current',
  loading: false,
  failure: null,
  confirmedAt: null,
};

/** The bell's accessible total: the same words the tooltip shows. */
export function attentionBellLabel(count: number, state: AttentionView['state']): string {
  if (state === 'unknown') return 'Attention inbox, count unknown';
  const total = `Attention inbox, ${count} pending`;
  return state === 'stale' ? `${total}, out of date` : total;
}

/**
 * Global blocking-input inbox, presented as a transient popover anchored
 * under the toolbar bell. It lists requests oldest first and lets the reader
 * tell one from another before leaving their work: a row is a deliberate
 * jump to the request's owner, or, for a request no feature or Supervisor
 * owns, a disclosure answered in place. Draft text stays in renderer
 * session state until submitted.
 */
export function AttentionInbox({
  items: allItems,
  view,
  refresh,
  featureLabel,
  drafts,
  setDrafts,
  onJump,
  onOpenRecovery,
  openRequest = null,
  open: controlledOpen,
  onOpenChange,
}: AttentionInboxProps) {
  const read = view ?? CONFIRMED_VIEW;
  // Requests only: recovery is a separate uncounted link, and a coordination
  // wait is never a row. Memoized: effects key on the list's identity.
  const items = useMemo(() => inboxItems(allItems), [allItems]);
  const recoveryWaiting = useMemo(
    () => allItems.some((item) => item.kind === 'recovery'),
    [allItems],
  );
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const bell = useRef<HTMLButtonElement>(null);
  /** Focus before the inbox opened: Escape and a departing jump return to it. */
  const priorFocus = useRef<HTMLElement | null>(null);
  const setOpen = useCallback(
    (next: boolean) => {
      if (next && !open) {
        const active = document.activeElement;
        priorFocus.current =
          active instanceof HTMLElement && active !== document.body && active !== bell.current
            ? active
            : null;
      }
      setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange, open],
  );
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  // The notice slot's failure branch: a canonical error rendered as a compact
  // ErrorSurface. Success notices stay the plain status line.
  const [noticeError, setNoticeError] = useState<CanonicalError | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const itemButtons = useRef(new Map<string, HTMLButtonElement>());
  const emptyResult = useRef<HTMLParagraphElement>(null);
  const openedRequestId = useRef<number | null>(null);
  const focusedRow = useRef<string | null>(null);
  const rowOrder = useRef<string[]>([]);

  /** Back to where the reader was, or the bell when that control is gone. */
  const restorePriorFocus = useCallback(() => {
    const prior = priorFocus.current;
    priorFocus.current = null;
    if (prior !== null && prior.isConnected && !prior.hasAttribute('disabled')) {
      prior.focus({ preventScroll: true });
      return;
    }
    bell.current?.focus();
  }, []);

  const dismiss = useCallback(() => {
    setOpen(false);
    restorePriorFocus();
  }, [restorePriorFocus, setOpen]);

  /** The row a routed open expands once the inbox is open. */
  const expandOnOpen = useRef<string | null>(null);
  useEffect(() => {
    if (openRequest === null) return;
    if (openedRequestId.current === openRequest.id) return;
    openedRequestId.current = openRequest.id;
    if (!open) setOpen(true);
    // A routed id is focused, never opened or expanded: choosing stays the
    // reader's act — except a verified ownerless notification click, whose
    // detail is the destination itself.
    if (openRequest.expand === true && openRequest.attentionId !== undefined) {
      expandOnOpen.current = openRequest.attentionId;
    }
    setPendingFocus(openRequest.attentionId ?? FIRST_ROW);
  }, [open, openRequest, setOpen]);

  // A pointer or shortcut open hands focus to the list so arrows work at once.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open && !wasOpen.current && pendingFocus === null) setPendingFocus(FIRST_ROW);
    if (!open) setExpanded(null);
    if (open && expandOnOpen.current !== null) {
      setExpanded(expandOnOpen.current);
      expandOnOpen.current = null;
    }
    wasOpen.current = open;
  }, [open, pendingFocus]);

  useEffect(() => {
    if (!open || pendingFocus === null) return;
    setPendingFocus(null);
    if (hasActiveModalDialog()) return;
    const target =
      pendingFocus === FIRST_ROW
        ? itemButtons.current.get(items[0]?.id ?? '')
        : itemButtons.current.get(pendingFocus);
    if (target !== undefined) target.focus({ preventScroll: false });
    else emptyResult.current?.focus();
  }, [items, open, pendingFocus]);

  // Rows come and go while the list is open: a focused row that leaves hands
  // focus to the row now at its place (wrapping), or to the empty result.
  useEffect(() => {
    const previous = rowOrder.current;
    const current = items.map((item) => item.id);
    rowOrder.current = current;
    const focused = focusedRow.current;
    if (!open || focused === null || current.includes(focused)) return;
    focusedRow.current = null;
    const active = document.activeElement;
    const orphaned = active === null || active === document.body;
    if (!orphaned || hasActiveModalDialog()) return;
    setPendingFocus(nextRowAfterRemoval(previous, current, focused) ?? EMPTY_RESULT);
  }, [items, open]);

  // An expanded ownerless request resolved elsewhere: say so and collapse,
  // leaving the reader on a row rather than opening another request.
  useEffect(() => {
    if (!open || expanded === null || busy !== null) return;
    if (read.state !== 'current') return;
    if (items.some((item) => item.id === expanded)) return;
    setExpanded(null);
    setNoticeError(null);
    setNotice(ATTENTION_ALREADY_RESOLVED_NOTICE);
  }, [busy, expanded, items, open, read.state]);

  // ⌘⇧A is the bell click's keyboard twin: it toggles, and closing returns
  // focus to where the reader was. Escape and the outside pointer live in
  // ToolbarPopover.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        if (open) dismiss();
        else if (!hasActiveModalDialog()) setOpen(true);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [dismiss, open, setOpen]);

  const submit = async (
    item: InboxItem,
    action: AttentionAction,
    options: AttentionSubmitOptions = {},
  ) => {
    const id = item.id;
    if (busy !== null) return;
    setBusy(id);
    setNotice('');
    setNoticeError(null);
    try {
      const { latest, notice: nextNotice } = await runAttentionSubmit(
        attentionOccurrenceKey(item),
        action,
        refresh,
        options,
      );
      setNoticeError(null);
      setNotice(nextNotice);
      // Only a current read may say the request resolved; a failed refresh
      // keeps it where it is.
      const stillPending =
        latest.state !== 'current' || latest.items.some((item) => item.id === id);
      if (options.collapseOnSuccess !== false && !stillPending) {
        // Stay in the inbox on the next row, collapsed: never open another
        // request on the reader's behalf.
        const remaining = inboxItems(latest.items).map((item) => item.id);
        setExpanded(null);
        setPendingFocus(nextRowAfterRemoval(rowOrder.current, remaining, id) ?? EMPTY_RESULT);
      }
    } catch (error) {
      setNotice('');
      setNoticeError(attentionError(error));
    } finally {
      setBusy(null);
    }
  };

  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, id: string) => {
    if (event.nativeEvent.isComposing) return;
    const index = items.findIndex((item) => item.id === id);
    let target: AttentionItem | undefined;
    if (event.key === 'ArrowDown') target = items[(index + 1) % items.length];
    else if (event.key === 'ArrowUp') target = items[(index - 1 + items.length) % items.length];
    else if (event.key === 'Home') target = items[0];
    else if (event.key === 'End') target = items[items.length - 1];
    else return;
    event.preventDefault();
    if (target !== undefined) itemButtons.current.get(target.id)?.focus();
  };

  /** Escape inside an expanded request closes that request before the inbox. */
  const onDetailKeyDown = (event: ReactKeyboardEvent<HTMLElement>, id: string) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    setExpanded(null);
    itemButtons.current.get(id)?.focus();
  };

  /**
   * Bumped whenever a pending jump must not complete: the inbox closed, or
   * the reader chose again. A jump compares its token after revalidating.
   */
  const jumpToken = useRef(0);
  const [checking, setChecking] = useState<string | null>(null);
  useEffect(() => {
    if (!open) {
      jumpToken.current += 1;
      setChecking(null);
    }
  }, [open]);

  const depart = (item: InboxItem) => {
    // Focus goes back to the reader's own control before the jump, so the
    // place they leave is remembered as they left it, not as an inbox row.
    setOpen(false);
    restorePriorFocus();
    if (attentionOwner(item).kind === 'supervisor') {
      onJump(SUPERVISOR_ATTENTION_ROUTE, item.id, item.kind);
      return;
    }
    // Reviews carry their id too: the owner matches the exact checkpoint.
    onJump(attentionOwnerFeatureId(item)!, item.id, item.kind);
  };

  const choose = async (item: InboxItem) => {
    const owner = attentionOwner(item);
    if (owner.kind === 'ownerless') {
      setExpanded(expanded === item.id ? null : item.id);
      return;
    }
    jumpToken.current += 1;
    const token = jumpToken.current;
    setChecking(attentionKey(item));
    setNotice('');
    setNoticeError(null);
    // Revalidate before leaving: a request that resolved meanwhile keeps
    // the reader here, on the next row, without adding history.
    const latest = await refresh();
    if (token !== jumpToken.current) return;
    setChecking(null);
    if (latest.state === 'obsolete') return;
    if (hasActiveModalDialog()) return;
    const key = attentionKey(item);
    if (latest.state === 'current' && !latest.items.some((other) => attentionKey(other) === key)) {
      setNotice(
        `${attentionKindLabel(item)} no longer waiting: ${attentionIdentifyingLine(item)}.`,
      );
      const remaining = inboxItems(latest.items).map((other) => other.id);
      setPendingFocus(nextRowAfterRemoval(rowOrder.current, remaining, item.id) ?? EMPTY_RESULT);
      return;
    }
    // A stale read cannot confirm the request; the owner explains on arrival.
    depart(item);
  };

  const count = actionableAttentionCount(allItems);
  const bellLabel = attentionBellLabel(count, read.state);
  const quiet = read.state === 'current' && count === 0;
  const stale = read.state !== 'current';

  return (
    <ToolbarPopoverAnchor>
      <button
        ref={bell}
        type="button"
        className="attention-bell"
        data-empty={quiet}
        data-state={read.state}
        aria-label={bellLabel}
        {...focusTip(quiet ? 'Attention inbox' : bellLabel)}
        aria-expanded={open}
        aria-controls="attention-popover"
        onClick={() => {
          if (open) dismiss();
          else setOpen(true);
        }}
      >
        <BellIcon />
        {/* Quiet at a confirmed zero: no badge at all, rather than one reading "0". */}
        {quiet ? null : (
          <span className="attention-bell__count" data-state={read.state} aria-hidden="true">
            {read.state === 'unknown' ? '?' : count}
          </span>
        )}
      </button>
      {(notice !== '' || noticeError !== null) && !open ? (
        <p className="sr-only" role="status">
          {noticeError !== null ? noticeError.title : notice}
        </p>
      ) : null}
      <ToolbarPopover
        open={open}
        as="aside"
        id="attention-popover"
        className="attention-popover"
        label="Attention inbox"
        anchorRef={bell}
        onDismiss={() => setOpen(false)}
        onEscape={restorePriorFocus}
      >
        <header className="attention-popover__header">
          <h2>Attention inbox</h2>
          <span className="attention-popover__count">
            {read.state === 'unknown' ? 'count unknown' : `${count} waiting`}
          </span>
        </header>
        {stale && (read.failure !== null || read.state === 'unknown') ? (
          <div className="attention-popover__freshness" role="status" data-state={read.state}>
            <p>
              {read.state === 'unknown'
                ? read.loading
                  ? 'Loading requests…'
                  : 'Requests could not be loaded.'
                : `Could not refresh. Showing requests as of ${formatConfirmedAt(read.confirmedAt)}.`}
            </p>
            {read.loading ? null : (
              <button
                type="button"
                className="attention-button"
                onClick={() => {
                  void refresh();
                }}
              >
                Retry
              </button>
            )}
          </div>
        ) : null}
        {noticeError !== null ? (
          // A rejected inbox action renders the whole canonical error; a
          // success notice stays the plain polite status line.
          <ErrorSurface error={noticeError} variant="compact" />
        ) : notice !== '' ? (
          <p className="attention-status" role="status" aria-live="polite">
            {notice}
          </p>
        ) : null}
        {items.length === 0 ? (
          read.state === 'unknown' ? null : (
            <p ref={emptyResult} className="attention-popover__empty" role="status" tabIndex={-1}>
              {read.state === 'stale'
                ? 'Nothing was waiting at the last refresh.'
                : 'No blocking input is waiting.'}
            </p>
          )
        ) : (
          <ul className="attention-popover__list" aria-label="Requests, oldest first">
            {items.map((item) => {
              const ownerless = attentionOwner(item).kind === 'ownerless';
              const identity = attentionIdentifyingLine(item);
              const owner = attentionOwnerLabel(item, { featureLabel });
              const phase = attentionPhase(item);
              const provenance = attentionProvenance(item);
              const ageId = `attention-age-${attentionKey(item)}`;
              return (
                <li
                  key={attentionKey(item)}
                  className="attention-popover__row"
                  data-expanded={expanded === item.id ? true : undefined}
                >
                  <button
                    ref={(node) => {
                      if (node === null) itemButtons.current.delete(item.id);
                      else itemButtons.current.set(item.id, node);
                    }}
                    type="button"
                    className="attention-popover__item"
                    aria-label={`${attentionKindLabel(item)}: ${identity}, ${owner}`}
                    aria-describedby={ageId}
                    aria-expanded={ownerless ? expanded === item.id : undefined}
                    onFocus={() => {
                      focusedRow.current = item.id;
                    }}
                    aria-busy={checking === attentionKey(item) ? true : undefined}
                    onClick={() => void choose(item)}
                    onKeyDown={(event) => onRowKeyDown(event, item.id)}
                  >
                    <span className="attention-popover__item-main">
                      <span className="attention-popover__line">
                        <span className="attention-popover__kind">{attentionKindLabel(item)}</span>
                        <span className="attention-popover__identity">{identity}</span>
                      </span>
                      <span className="attention-popover__feature">
                        <span className="attention-popover__owner">{owner}</span>
                        {phase === null ? null : (
                          <span className="attention-popover__phase">{phase}</span>
                        )}
                        {provenance === null ? null : (
                          <span className="attention-popover__provenance">{provenance}</span>
                        )}
                        {isSubagentAttentionItem(item) ? <SubagentTag /> : null}
                      </span>
                    </span>
                    <span id={ageId} className="attention-popover__waiting">
                      {formatWaitingSince(item.waitingSince)}
                    </span>
                  </button>
                  {expanded === item.id ? (
                    <div onKeyDown={(event) => onDetailKeyDown(event, item.id)}>
                      <AttentionDetail
                        item={item}
                        busy={busy === item.id}
                        {...(stale ? { blockedReason: 'Refresh the inbox before answering.' } : {})}
                        submit={(action, options) => submit(item, action, options)}
                        onJump={(featureId, attentionId) => {
                          setExpanded(null);
                          setOpen(false);
                          restorePriorFocus();
                          onJump(featureId, attentionId);
                        }}
                        drafts={drafts}
                        setDrafts={setDrafts}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {recoveryWaiting && onOpenRecovery !== undefined ? (
          <p className="attention-popover__recovery">
            <span>Recovery work is waiting. It is not a request.</span>
            <button
              type="button"
              className="attention-popover__recovery-link"
              onClick={() => {
                setOpen(false);
                restorePriorFocus();
                onOpenRecovery();
              }}
            >
              Open Recovery
            </button>
          </p>
        ) : null}
      </ToolbarPopover>
    </ToolbarPopoverAnchor>
  );
}

const FIRST_ROW = '\u0000first';
const EMPTY_RESULT = '\u0000empty';

function formatConfirmedAt(confirmedAt: number | null): string {
  if (confirmedAt === null) return 'an earlier read';
  return new Date(confirmedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * Auto mode, offered on a Bash prompt when it is off but would have handled
 * the request. It is a separate, deliberate grant: the scope starts
 * unselected even with one choice, and only the labeled action allows this
 * command and turns auto mode on for the chosen scope. Allow once and Deny
 * stay apart from it; cancelling or moving on grants nothing.
 */
function AutoModeChoice({
  item,
  busy,
  submit,
}: {
  item: Extract<AttentionItem, { kind: 'permission' }>;
  busy: boolean;
  submit(action: AttentionAction, options?: AttentionSubmitOptions): void;
}) {
  const [scope, setScope] = useState<AutoApproveScope | null>(null);
  const name = useId();
  const offer = item.autoApprove;
  if (offer === undefined) return null;
  const featureScoped = item.featureId !== undefined;
  const choices: { scope: AutoApproveScope; label: string; detail: string }[] = [
    ...(featureScoped
      ? [
          {
            scope: 'feature' as const,
            label: 'This feature only',
            detail: 'Applies to commands this feature runs from now on.',
          },
        ]
      : []),
    {
      scope: 'workspace',
      label: 'All features',
      detail: 'Applies to commands every feature in this workspace runs from now on.',
    },
  ];
  const why = offer.wouldFastPath
    ? 'Auto mode would have allowed this command on its own: it matches the safe build and test commands.'
    : 'Auto mode would have sent this command to a reviewer model, which allows it or hands it back to you.';

  return (
    <fieldset className="attention-auto" aria-describedby={`${name}:how`}>
      <legend className="attention-auto__legend">Also turn on auto mode</legend>
      <p className="attention-auto__why">{why}</p>
      <p id={`${name}:how`} className="attention-auto__how">
        With auto mode on, safe build and test commands run without asking, and other commands go to
        a reviewer model first. Running sessions pick the change up on their next command.
      </p>
      <div className="attention-auto__choices" role="radiogroup" aria-label="Auto mode scope">
        {choices.map((choice) => (
          <label key={choice.scope} className="attention-auto__choice">
            <input
              type="radio"
              name={name}
              value={choice.scope}
              checked={scope === choice.scope}
              disabled={busy}
              onChange={() => setScope(choice.scope)}
            />
            <span>
              <span className="attention-auto__label">{choice.label}</span>
              <span className="attention-auto__detail">{choice.detail}</span>
            </span>
          </label>
        ))}
      </div>
      <button
        type="button"
        className="attention-button"
        disabled={busy || scope === null}
        title={scope === null ? 'Choose where auto mode applies first.' : undefined}
        onClick={() => {
          if (scope === null) return;
          submit(
            () =>
              window.agentico.answerPermission({
                requestId: item.id,
                ...defined('sessionId', item.sessionId),
                decision: 'allow_once',
                autoApproveScope: scope,
              }),
            {
              successNotice:
                scope === 'feature'
                  ? 'Allowed. Auto mode is on for this feature.'
                  : 'Allowed. Auto mode is on for all features.',
            },
          );
        }}
      >
        Allow and turn on auto mode
      </button>
      {scope === null ? (
        <p className="attention-auto__hint">Choose where auto mode applies to continue.</p>
      ) : null}
    </fieldset>
  );
}

interface AttentionDetailProps {
  item: AttentionItem;
  busy: boolean;
  /** Why answering is unavailable right now; the controls stay visible, disabled. */
  blockedReason?: string;
  submit(action: AttentionAction, options?: AttentionSubmitOptions): void;
  /** Jumps to the feature, optionally carrying the attention item id. */
  onJump?: (featureId: string, attentionId?: string) => void;
  drafts: AttentionDrafts;
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
}

export function AttentionDetail({ blockedReason, busy, ...props }: AttentionDetailProps) {
  const occurrence = attentionOccurrenceKey(props.item);
  const gate = useSubmissionGate();
  const held = gate.held.has(occurrence);
  // Another surface's send in flight: this one waits, and says why.
  const otherBusy = gate.busy !== null && gate.busy !== occurrence;
  const reason =
    blockedReason ?? (otherBusy && !busy ? (busyReason(gate, occurrence) ?? undefined) : undefined);
  return (
    <>
      {held ? <HeldAnswerNotice item={props.item} drafts={props.drafts} /> : null}
      {reason === undefined ? null : (
        <p className="attention-detail__blocked" role="note">
          {reason}
        </p>
      )}
      <AttentionDetailBody busy={busy || held || reason !== undefined} {...props} />
    </>
  );
}

/** The reader's unsent text for a request, for Copy: never command input. */
export function unsentAttentionText(item: AttentionItem, drafts: AttentionDrafts): string {
  const key = attentionKey(item);
  if (item.kind === 'help') return drafts.help[attentionOccurrenceKey(item)] ?? '';
  if (item.kind === 'questions') {
    const draft = drafts.questions[key] ?? {};
    return item.questions
      .map((question) => draft[question.index]?.freeText.trim() ?? '')
      .filter((text) => text !== '')
      .join('\n\n');
  }
  return '';
}

/**
 * An earlier send of this exact request ended without an acknowledgment. It
 * may have arrived, so the controls stay locked until a deliberate status
 * check shows the request is still waiting; Copy keeps unsent text.
 */
function HeldAnswerNotice({ item, drafts }: { item: AttentionItem; drafts: AttentionDrafts }) {
  const store = useContext(AttentionReadContext);
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState('');
  const occurrence = attentionOccurrenceKey(item);
  const unsent = unsentAttentionText(item, drafts);
  const checkStatus = async () => {
    if (store === null || checking) return;
    setChecking(true);
    setStatus('');
    try {
      const latest = await store.refresh();
      if (latest.state !== 'current') {
        setStatus('Status could not be checked. Try again.');
        return;
      }
      if (latest.items.some((candidate) => attentionOccurrenceKey(candidate) === occurrence)) {
        attentionSubmissionGate.release(occurrence);
        setStatus('');
        return;
      }
      // Gone from a current read: the request is no longer waiting. Whose
      // answer resolved it is not known, so none is claimed.
      setStatus('This request is no longer waiting.');
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="attention-held" role="group" aria-label="Answer may have arrived">
      <p className="attention-held__title">An earlier answer may have arrived.</p>
      <p className="attention-held__body">
        The last send ended without a reply. Check status before answering again.
      </p>
      <div className="attention-held__actions">
        {store === null ? null : (
          <button
            type="button"
            className="attention-button"
            disabled={checking}
            onClick={() => void checkStatus()}
          >
            {checking ? 'Checking…' : 'Check status'}
          </button>
        )}
        {unsent === '' ? null : (
          <button
            type="button"
            className="attention-button"
            onClick={() => {
              void window.agentico.writeClipboardText(unsent).then(
                (result) => setStatus(result.ok ? 'Copied.' : 'Could not copy.'),
                () => setStatus('Could not copy.'),
              );
            }}
          >
            Copy
          </button>
        )}
      </div>
      <p className="attention-held__status" role="status">
        {status}
      </p>
    </div>
  );
}

type PermissionItem = Extract<AttentionItem, { kind: 'permission' }>;

function PermissionInput({ item }: { item: PermissionItem }) {
  const [raw, setRaw] = useState(false);
  const input = item.input ?? {};
  const command = input['command'];
  // Only replace JSON when a single plain command accounts for the entire
  // payload. Keep additional arguments and control characters inspectable.
  const simple =
    item.toolName === 'Bash' &&
    typeof command === 'string' &&
    command.trim() !== '' &&
    Object.keys(input).length === 1 &&
    !/\p{Cf}/u.test(command);
  const showSummary = item.summary && item.summary !== command;
  return (
    <div className="permission-input">
      {showSummary && <p className="permission-input__summary">{item.summary}</p>}
      <div className="permission-input__body">
        <span className="permission-input__tool">
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m3 5 5 5-5 5m7 0h7" />
          </svg>
          {item.toolName}
        </span>
        <pre dir="ltr" aria-label={simple && !raw ? 'Command' : 'Structured tool input'}>
          {simple && !raw ? command : JSON.stringify(input, null, 2)}
        </pre>
        {simple && (
          <button
            className="permission-input__raw"
            type="button"
            aria-label="View raw input"
            aria-pressed={raw}
            title={raw ? 'Show command' : 'View raw input'}
            onClick={() => setRaw(!raw)}
          >
            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 20 20"
              strokeWidth="1.6"
              stroke="currentColor"
              fill="none"
              strokeLinecap="round"
            >
              <path d="M7 3Q4.5 3 4.5 6v1Q4.5 10 2 10q2.5 0 2.5 3v1q0 3 2.5 3M13 3q2.5 0 2.5 3v1q0 3 2.5 3-2.5 0-2.5 3v1q0 3-2.5 3" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

// Keep a one-time decision separate from changing future approvals. The
// disclosure itself never grants access, even for a single available rule.
function PermissionRequest({
  item,
  busy,
  submit,
  onJump,
}: {
  item: PermissionItem;
  busy: boolean;
  submit(action: AttentionAction, options?: AttentionSubmitOptions): void;
  onJump?: (featureId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const optionsId = useId();
  const optionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (expanded) optionsRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [expanded]);
  const request = { requestId: item.id, ...defined('sessionId', item.sessionId) };
  const answer = (decision: 'deny' | 'allow_once') =>
    submit(() => window.agentico.answerPermission({ ...request, decision }));
  const remember = item.remember;
  const offer = item.autoApprove;
  return (
    <div
      className="attention-detail attention-detail--permission"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && expanded) {
          event.stopPropagation();
          event.preventDefault();
          setExpanded(false);
          moreRef.current?.focus();
        }
      }}
    >
      <AttentionContextMeta item={item} />
      <PermissionInput item={item} />
      {item.automaticReview !== undefined ? (
        <section aria-label="Automatic review status" className="permission-review">
          <p>
            {item.automaticReview.paused
              ? 'Automatic review paused after two failures; permissions require your approval.'
              : 'Automatic review could not approve this request; your permission is required.'}
          </p>
          <p>
            Reviewer: {item.automaticReview.provider || 'Unavailable'}
            {item.automaticReview.model ? ` / ${item.automaticReview.model}` : ''}
          </p>
          <p>{item.automaticReview.reason}</p>
          {item.automaticReview.paused ? (
            <p>
              New requests can retry automatically after the cooldown. You can retry this request
              now.
            </p>
          ) : null}
          <button
            type="button"
            className="permission-link"
            disabled={busy}
            onClick={() =>
              submit(
                () =>
                  window.agentico.answerPermission({
                    ...request,
                    decision: 'retry_auto_review',
                  }),
                {
                  successNotice:
                    'Automatic review retried. Requests still requiring approval remain here.',
                },
              )
            }
          >
            Retry automatic review
          </button>
        </section>
      ) : null}

      <div className="permission-actions">
        {(remember !== undefined || offer !== undefined) && (
          <button
            type="button"
            ref={moreRef}
            disabled={busy}
            className="permission-link"
            aria-expanded={expanded}
            aria-controls={expanded ? optionsId : undefined}
            onClick={() => setExpanded(!expanded)}
          >
            More options <ChevronDownIcon />
          </button>
        )}
        <AttentionJumpAction item={item} onJump={onJump} />
        <div className="permission-actions__decision">
          <button
            type="button"
            className="attention-button"
            disabled={busy}
            onClick={() => answer('deny')}
          >
            Deny
          </button>
          <button
            type="button"
            className="attention-button attention-button--primary"
            disabled={busy}
            onClick={() => answer('allow_once')}
          >
            Allow once
          </button>
        </div>
      </div>
      {expanded && (
        <div
          id={optionsId}
          ref={optionsRef}
          className="permission-options"
          role="group"
          aria-label="Future approvals"
        >
          {remember !== undefined && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                submit(() =>
                  window.agentico.answerPermission({
                    ...request,
                    decision: 'allow_remember',
                    rememberPattern: remember.pattern,
                    rememberScope: remember.scope,
                  }),
                )
              }
            >
              <span>Allow and remember</span>{' '}
              <small>
                <code>{remember.pattern}</code> · {remember.scopeDisplay}
              </small>
            </button>
          )}
          {offer !== undefined && <AutoModeChoice item={item} busy={busy} submit={submit} />}
        </div>
      )}
    </div>
  );
}

function AttentionDetailBody({
  item,
  busy,
  submit,
  onJump,
  drafts,
  setDrafts,
}: {
  item: AttentionItem;
  busy: boolean;
  submit(action: AttentionAction, options?: AttentionSubmitOptions): void;
  /** Jumps to the feature, optionally carrying the attention item id. */
  onJump?: (featureId: string, attentionId?: string) => void;
  drafts: AttentionDrafts;
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
}) {
  const detailKey = `${item.kind}:${item.id}`;
  // A help address is reused across prompts: its draft belongs to this prompt.
  const helpKey = attentionOccurrenceKey(item);
  const helpText = drafts.help[helpKey] ?? '';
  const questionDraft = drafts.questions[detailKey] ?? {};

  if (item.kind === 'permission')
    return (
      <PermissionRequest
        key={attentionOccurrenceKey(item)}
        item={item}
        busy={busy}
        submit={submit}
        onJump={onJump}
      />
    );
  if (item.kind === 'questions') {
    const complete = item.questions.every(
      (question) => questionAnswer(questionDraft[question.index]) !== '',
    );
    const submitAnswers = () =>
      submit(() =>
        window.agentico.answerQuestions({
          requestId: item.id,
          ...defined('sessionId', item.sessionId),
          answers: Object.fromEntries(
            item.questions.map((question) => [
              String(question.index),
              questionAnswer(questionDraft[question.index]),
            ]),
          ),
        }),
      );
    return (
      <div className="attention-detail attention-detail--questions">
        <AttentionContextMeta item={item} />
        <QuestionFields
          key={attentionOccurrenceKey(item)}
          item={item}
          busy={busy}
          drafts={drafts}
          setDrafts={setDrafts}
          complete={complete}
          submitAnswers={submitAnswers}
        />
        <div className="attention-detail__actions">
          <AttentionJumpAction item={item} onJump={onJump} />
          <button
            className="attention-button attention-button--primary"
            disabled={busy || !complete}
            onClick={submitAnswers}
          >
            Submit <span aria-hidden="true">↵</span>
          </button>
        </div>
      </div>
    );
  }

  if (item.kind === 'help') {
    // A harness wait is not a question: the turn ended and the runtime is
    // coordinating. The reply box stays — a message is a legitimate unblock.
    const waiting = item.waitingKind === 'coordinating';
    return (
      <div className="attention-detail">
        <AttentionContextMeta item={item} />
        {waiting ? (
          <>
            <p className="attention-detail__summary">Agent is waiting</p>
            <p className="attention-detail__hint">
              The agent finished its turn; the runtime is coordinating next steps.
            </p>
            {item.runningTasks !== undefined && item.runningTasks.length > 0 ? (
              <ul className="attention-detail__tasks" aria-label="Running background tasks">
                {item.runningTasks.map((task) => (
                  <li key={task}>{task}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <p className="attention-detail__summary">{item.prompt}</p>
        )}
        <textarea
          aria-label={waiting ? 'Message to the agent' : 'Help reply'}
          value={helpText}
          onChange={(event) =>
            setDrafts((current) => ({
              ...current,
              help: { ...current.help, [helpKey]: event.target.value },
            }))
          }
        />
        <div className="attention-detail__actions">
          <button
            className="attention-button attention-button--primary"
            disabled={busy || helpText.trim() === ''}
            onClick={() =>
              submit(
                () =>
                  window.agentico.sendHelp({
                    ...defined('featureId', item.featureId),
                    ...defined('sessionId', item.sessionId),
                    message: helpText,
                  }),
                {
                  // Delivery is confirmed; the agent resolves the request when it continues.
                  successNotice: waiting
                    ? 'Message sent to the agent.'
                    : 'Reply sent. The request closes when the agent continues.',
                },
              )
            }
          >
            {waiting ? 'Send message' : 'Send reply'}
          </button>
          <AttentionJumpAction item={item} onJump={onJump} />
        </div>
      </div>
    );
  }

  if (item.kind === 'review')
    return (
      <div className="attention-detail">
        <AttentionContextMeta item={item} />
        <p className="attention-detail__summary">
          {item.reviewKind === LOOK_REVIEW_KIND
            ? 'The mockups are ready. Pick the look you want before the design is written.'
            : `${item.reviewKind} review is waiting at ${item.phase}.`}
        </p>
        <div className="attention-detail__actions">
          <button
            type="button"
            className="attention-button attention-button--primary"
            onClick={() => onJump?.(item.featureId)}
          >
            {item.reviewKind === LOOK_REVIEW_KIND ? PICK_A_LOOK : 'Open review'}
          </button>
        </div>
      </div>
    );

  if (item.kind === 'recovery')
    return (
      <div className="attention-detail">
        <p className="attention-detail__summary">
          {item.liveCount > 0
            ? `${item.liveCount} live orphan process${item.liveCount === 1 ? '' : 'es'} need recovery.`
            : `${item.deadCount} dead orphan session${item.deadCount === 1 ? '' : 's'} need cleanup.`}
        </p>
        <p className="attention-detail__hint">
          Recovery is contextual priority — unrelated features remain usable.
        </p>
        <div className="attention-detail__actions">
          <button
            type="button"
            className="attention-button attention-button--primary"
            onClick={() => onJump?.('__recovery__')}
          >
            Open recovery
          </button>
        </div>
      </div>
    );

  if (item.kind === 'error')
    return (
      <div className="attention-detail" data-class={item.class}>
        {/* The class label as eyebrow, the catalog title, and one way to the
         * owning card — never summary, remediation, diagnostics, or actions,
         * which belong to the card alone. */}
        <AttentionContextMeta item={item} />
        <p className="attention-detail__summary">{item.title}</p>
        <div className="attention-detail__actions">
          <button
            type="button"
            className="attention-button attention-button--primary"
            onClick={() => onJump?.(item.featureId, item.id)}
          >
            Open
          </button>
        </div>
      </div>
    );

  const exhaustive: never = item;
  throw new Error(`Unhandled attention item: ${JSON.stringify(exhaustive)}`);
}

/** Header for every blocking banner: what the agent needs, plus provenance
 * (session, phase, and since-when). */
function AttentionContextMeta({ item }: { item: AttentionItem }) {
  if (item.kind === 'recovery') return null;
  const entries: string[] = [];
  // The supervisor is a singleton: its session ids name a generation, not
  // anything a person tells apart.
  if (
    'sessionId' in item &&
    item.sessionId !== undefined &&
    !isSupervisorSessionId(item.sessionId)
  ) {
    entries.push(`session ${shortSessionId(item.sessionId)}`);
  }
  // A supervisor session runs outside any feature phase; the phase its
  // session carries is a placeholder, not context.
  if ('phase' in item && item.phase !== undefined && !isSupervisorAttentionItem(item)) {
    entries.push(item.phase);
  }
  entries.push(formatWaitingSince(item.waitingSince));
  return (
    <header className="attention-ask">
      <span className="attention-ask__eyebrow">
        {attentionAskLabel(item)}
        {isSubagentAttentionItem(item) ? <SubagentTag /> : null}
      </span>
      <div className="attention-detail__meta" aria-label="Attention context">
        {entries.map((entry, index) => (
          <span key={`${index}:${entry}`}>{entry}</span>
        ))}
      </div>
    </header>
  );
}

/**
 * Marks a supervisor request a sub-agent raised, in the same hairline-chip
 * language as the other provenance badges.
 */
export function SubagentTag() {
  return <span className="origin-tag">{SUBAGENT_ORIGIN_LABEL}</span>;
}

function attentionAskLabel(item: Exclude<AttentionItem, { kind: 'recovery' }>): string {
  switch (item.kind) {
    case 'questions':
      return item.questions.length === 1 ? 'Agent question' : 'Agent questions';
    case 'permission':
      return 'Permission request';
    case 'help':
      return item.waitingKind === 'question' ? 'Help request' : 'Agent waiting';
    case 'review':
      return item.reviewKind === LOOK_REVIEW_KIND ? PICK_A_LOOK : 'Review waiting';
    case 'error':
      return ERROR_CLASS_LABELS[item.class];
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

function AttentionJumpAction({
  item,
  onJump,
}: {
  item: AttentionItem;
  onJump?: (featureId: string) => void;
}) {
  if (item.kind === 'recovery' || onJump === undefined) return null;
  if (item.featureId === undefined) return null;
  const featureId = item.featureId;
  return (
    <button className="attention-button attention-button--jump" onClick={() => onJump(featureId)}>
      Open feature
    </button>
  );
}

function hasActiveModalDialog(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

function shortSessionId(id: string): string {
  return id.length > 9 ? `${id.slice(0, 8)}…` : id;
}

/** Delegates to the rail's shared duration formatter, keeping one source of truth. */
function formatWaitingSince(value: string): string {
  const duration = formatWaitingDuration(value);
  return duration === null ? 'waiting time unknown' : `waiting ${duration}`;
}

export function displayQuestionOptionLabel(label: string): string {
  return label.replace(/\s+\(recommended\)\s*$/i, '').trim();
}

export function setQuestionDraft(
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>,
  detailKey: string,
  questionIndex: number,
  patch: Partial<QuestionAnswerDraft>,
): void {
  setDrafts((current) => {
    const itemDraft = current.questions[detailKey] ?? {};
    const existing = itemDraft[questionIndex] ?? { selected: [], freeText: '' };
    return {
      ...current,
      questions: {
        ...current.questions,
        [detailKey]: {
          ...itemDraft,
          [questionIndex]: { ...existing, ...patch },
        },
      },
    };
  });
}

export function questionAnswer(draft: QuestionAnswerDraft | undefined): string | number[] {
  if (draft === undefined) return '';
  return draft.freeText.trim() === ''
    ? draft.selected.length > 0
      ? draft.selected
      : ''
    : draft.freeText;
}

export function QuestionFields({
  item,
  busy,
  drafts,
  setDrafts,
  complete,
  submitAnswers,
  turn = false,
}: {
  item: Extract<AttentionItem, { kind: 'questions' }>;
  busy: boolean;
  drafts: AttentionDrafts;
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  complete: boolean;
  submitAnswers(): void;
  turn?: boolean;
}) {
  const instance = useId();
  const edited = useRef(false);
  const detailKey = `${item.kind}:${item.id}`;
  const questionDraft = drafts.questions[detailKey] ?? {};
  const subagent = isSubagentAttentionItem(item);
  return (
    <>
      {item.questions.map((question, questionIndex) => {
        const draft = questionDraft[question.index] ?? { selected: [], freeText: '' };
        const recommendedIndex = recommendedOptionIndex(question);
        const freeTextHintId = `${instance}:${questionIndex}:free-text-hint`;
        const chooseOption = (index: number, checked: boolean) => {
          edited.current = true;
          setQuestionDraft(setDrafts, detailKey, question.index, {
            selected: question.multiSelect
              ? checked
                ? [...new Set([...draft.selected, index])]
                : draft.selected.filter((value) => value !== index)
              : [index],
            freeText: '',
          });
        };
        const handleKeys = (event: ReactKeyboardEvent<HTMLFieldSetElement>) => {
          if (busy || !isDeliberateKey(event)) return;
          const typing = isTextEntryTarget(event.target);
          if (event.key === 'Enter') {
            // Only a form the reader edited here sends on Enter; a restored
            // draft, a heading or a recommendation needs the Submit button.
            if (!complete || busy || !edited.current) return;
            if (!(event.target instanceof HTMLInputElement)) return;
            event.preventDefault();
            edited.current = false;
            submitAnswers();
            return;
          }
          if (typing) return;
          const digit = Number.parseInt(event.key, 10);
          if (!Number.isInteger(digit) || digit < 1) return;
          if (digit <= question.options.length) {
            event.preventDefault();
            chooseOption(digit, !draft.selected.includes(digit));
          } else if (digit === question.options.length + 1) {
            event.preventDefault();
            event.currentTarget
              .querySelector<HTMLInputElement>('.attention-free-text__input')
              ?.focus();
          }
        };
        return (
          <fieldset
            key={question.index}
            className="attention-question"
            disabled={busy}
            onKeyDown={handleKeys}
          >
            <legend>
              <span className="question-turn__head">
                <span className="question-turn__lead">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    width="17"
                    height="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M6 15.5H5a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-5L6 18z" />
                    <path d="M8 7a2.1 2.1 0 1 1 3 2l-1 .6v.5M10 12.5v.1" />
                  </svg>
                  <span className="question-turn__topic">{question.header}</span>
                  {turn && subagent && questionIndex === 0 && <SubagentTag />}
                </span>
                {turn || item.questions.length > 1 ? (
                  <span className="question-turn__meta">
                    {turn && item.phase !== undefined ? `${item.phase} · ` : ''}
                    {item.questions.length === 1
                      ? 'waiting on you'
                      : `${turn ? 'question' : 'Question'} ${questionIndex + 1} of ${item.questions.length}`}
                  </span>
                ) : null}
              </span>
              <span
                className="question-turn__prompt"
                data-long={question.question.length > 180 || undefined}
                role="heading"
                aria-level={3}
              >
                {question.question}
              </span>
            </legend>
            {question.multiSelect ? (
              <p className="attention-question__cue">Choose every option that applies.</p>
            ) : null}
            {question.options.map((option, optionIndex) => {
              const recommended = optionIndex === recommendedIndex;
              const selected =
                draft.freeText.trim() === '' && draft.selected.includes(optionIndex + 1);
              return (
                <label
                  key={optionIndex}
                  className="attention-option"
                  data-recommended={recommended ? true : undefined}
                  data-selected={selected ? true : undefined}
                >
                  <input
                    className="sr-only"
                    type={question.multiSelect ? 'checkbox' : 'radio'}
                    name={`${instance}:${question.index}`}
                    value={optionIndex + 1}
                    checked={selected}
                    onChange={(event) => chooseOption(optionIndex + 1, event.currentTarget.checked)}
                  />
                  <span className="attention-option__number" aria-hidden="true">
                    {optionIndex + 1}
                  </span>
                  <span className="attention-option__copy">
                    <span className="attention-option__heading">
                      <span className="attention-option__label">
                        {displayQuestionOptionLabel(option.label)}
                      </span>
                      <ConfidenceValue confidence={option.confidence} />
                      {recommended ? (
                        <span className="attention-option__recommended">Recommended</span>
                      ) : null}
                    </span>
                    {option.description === undefined ? null : (
                      <span className="attention-option__description">{option.description}</span>
                    )}
                  </span>
                </label>
              );
            })}
            <label
              className="attention-option attention-option--other"
              data-selected={draft.freeText.trim() === '' ? undefined : true}
            >
              <svg
                className="attention-option__pen"
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.4"
                fill="none"
              >
                <path d="m2 14 3.6-.9 8.1-8.2a1.9 1.9 0 0 0-2.6-2.6l-8.2 8.1zM9.5 4l2.6 2.6" />
              </svg>
              <span className="attention-option__number" aria-hidden="true">
                {question.options.length + 1}
              </span>
              <span className="attention-option__copy">
                <span className="attention-option__label">{turn ? 'Your answer' : 'Other'}</span>
                <input
                  className="attention-free-text__input"
                  aria-label={`${question.header} free text`}
                  aria-describedby={turn ? undefined : freeTextHintId}
                  placeholder={
                    turn && draft.selected.length > 0
                      ? 'Type your own answer to replace the selected options'
                      : 'Type your own answer here'
                  }
                  value={draft.freeText}
                  onChange={(event) => {
                    edited.current = true;
                    setQuestionDraft(setDrafts, detailKey, question.index, {
                      freeText: event.target.value,
                    });
                  }}
                />
                {!turn && (
                  <span id={freeTextHintId} className="attention-free-text__hint">
                    Typing here replaces your selection.
                  </span>
                )}
              </span>
            </label>
          </fieldset>
        );
      })}
    </>
  );
}
