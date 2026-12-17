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
 * The run switcher: one keyboard-operated popover wherever a run can be
 * inspected. Current is pinned with its run number; sealed predecessors
 * follow newest first, eight per Load older step. Choosing a run only
 * changes what is shown — it never runs a command. On a pass, a separate
 * labeled choice browses the shipped parent's own list without mixing rows.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { RunSummaryView } from '../../../shared/ipc';
import { ErrorSurface } from '../components/ErrorSurface';
import { useTransientPopover } from '../components/transientPopover';
import { retryAction } from '../hooks';
import { parseIpcError } from '../wizard/ipcError';
import { displayPhaseLabel } from './featureView';
import {
  RUN_SERVER_PAGE_SIZE,
  canRevealOlder,
  failRunPage,
  initialRunHistory,
  mergeRunPage,
  pageOutOfRange,
  pageToFetch,
  restartRunHistory,
  revealOlder,
  visibleRuns,
  type RunHistoryPages,
} from './runHistoryPages';

/** One feature or pass whose runs the switcher can list. */
export interface RunSwitcherOwner {
  featureId: string;
  /** Owner name shown when more than one owner is in play. */
  label: string;
  currentRunNumber: number;
  /** Current run's phase, when known. */
  currentPhase?: string;
  currentIteration?: number;
}

/** A run choice: `runNumber: null` means that owner's Current. */
export interface RunChoice {
  featureId: string;
  runNumber: number | null;
}

interface RunSwitcherProps {
  owner: RunSwitcherOwner;
  /** The shipped parent of a pass, browsed separately. */
  parent?: RunSwitcherOwner;
  selection: RunChoice;
  onSelect(choice: RunChoice): void;
  /**
   * Choosing the already-shown Current deliberately (on a delivery summary,
   * Current opens the completed run's record instead of doing nothing).
   */
  onChooseCurrentAgain?(): void;
}

/** Loads one owner's run history on demand, reconciling by identity. */
function useRunHistory(owner: RunSwitcherOwner, open: boolean, mustReveal: number | null) {
  // Each owner keeps its own pages: browsing a pass's parent never mixes rows.
  const [byOwner, setByOwner] = useState<Record<string, RunHistoryPages>>({});
  const state = byOwner[owner.featureId] ?? initialRunHistory(owner.currentRunNumber);
  const featureId = owner.featureId;
  const setState = useCallback(
    (update: (current: RunHistoryPages) => RunHistoryPages) =>
      setByOwner((all) => ({
        ...all,
        [featureId]: update(all[featureId] ?? initialRunHistory(owner.currentRunNumber)),
      })),
    [featureId, owner.currentRunNumber],
  );
  const [inFlight, setInFlight] = useState<number | null>(null);
  const generationRef = useRef(0);
  const featureRef = useRef(owner.featureId);
  if (featureRef.current !== owner.featureId) {
    featureRef.current = owner.featureId;
    generationRef.current += 1;
  }

  // Each opening (or a new current run) reads again from the first page,
  // keeping every loaded choice until the server says otherwise.
  useEffect(() => {
    if (!open) return;
    generationRef.current += 1;
    setInFlight(null);
    setState((current) => restartRunHistory(current, owner.currentRunNumber, mustReveal));
    // mustReveal is read at opening only: later selections do not restart paging.
  }, [open, owner.featureId, owner.currentRunNumber]);

  const page = open && inFlight === null ? pageToFetch(state) : null;
  useEffect(() => {
    if (page === null) return;
    const generation = generationRef.current;
    const featureId = owner.featureId;
    setInFlight(page);
    window.agentico
      .listRuns({ featureId, page, pageSize: RUN_SERVER_PAGE_SIZE })
      .then((result) => {
        if (generation !== generationRef.current) return;
        setState((current) => mergeRunPage(current, page, result));
      })
      .catch((err: unknown) => {
        if (generation !== generationRef.current) return;
        const error = parseIpcError(err);
        setState((current) =>
          error.code === 'bad_request' && page > 1
            ? pageOutOfRange(current)
            : failRunPage(current, page, error),
        );
      })
      .finally(() => {
        if (generation === generationRef.current) setInFlight(null);
      });
  }, [owner.featureId, page, setState]);

  useEffect(
    () => () => {
      generationRef.current += 1;
    },
    [],
  );

  const retry = useCallback(() => setState((current) => ({ ...current, error: null })), [setState]);
  const more = useCallback(() => setState(revealOlder), [setState]);
  return { state, loading: inFlight !== null, retry, more };
}

export function runChoiceLabel(run: RunSummaryView): string {
  return [
    `Run ${run.runNumber}`,
    run.currentPhase !== undefined && run.currentPhase !== ''
      ? displayPhaseLabel(run.currentPhase)
      : undefined,
    run.sealReason !== undefined && run.sealReason !== ''
      ? `sealed by ${run.sealReason.toLowerCase()}`
      : 'sealed',
  ]
    .filter((part): part is string => part !== undefined)
    .join(' · ');
}

function currentDetail(owner: RunSwitcherOwner): string {
  return [
    owner.currentRunNumber > 0 ? `Run ${owner.currentRunNumber}` : undefined,
    owner.currentPhase !== undefined && owner.currentPhase !== ''
      ? displayPhaseLabel(owner.currentPhase)
      : undefined,
    owner.currentIteration !== undefined && owner.currentIteration > 0
      ? `Iteration ${owner.currentIteration}`
      : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(' · ');
}

function runDate(run: RunSummaryView): string | undefined {
  const at = run.sealedAt ?? run.startedAt;
  if (at === undefined) return undefined;
  const time = Date.parse(at);
  if (!Number.isFinite(time) || time <= 0) return undefined;
  return new Date(time).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

const ITEM_SELECTOR = '[data-run-switcher-item]';

export function RunSwitcher({
  owner,
  parent,
  selection,
  onSelect,
  onChooseCurrentAgain,
}: RunSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [browsing, setBrowsing] = useState<'owner' | 'parent'>('owner');
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const committedRef = useRef(false);
  /** Index (among run choices) of the first choice a Load older step reveals. */
  const focusAfterRenderRef = useRef<number | null>(null);

  const browsed = browsing === 'parent' && parent !== undefined ? parent : owner;
  const selectedHere = selection.featureId === browsed.featureId ? selection.runNumber : null;
  const history = useRunHistory(browsed, open, selectedHere);
  const runs = visibleRuns(history.state);
  const browsedCurrent: RunSwitcherOwner =
    browsed.currentRunNumber > 0
      ? browsed
      : { ...browsed, currentRunNumber: history.state.currentRunNumber };
  const multiOwner = parent !== undefined;

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);
  useTransientPopover(open, () => setOpen(false));

  const openMenu = () => {
    committedRef.current = false;
    // Opening on the selection's owner shows its own list first.
    setBrowsing(
      parent !== undefined && selection.featureId === parent.featureId ? 'parent' : 'owner',
    );
    setOpen(true);
  };

  // The menu opens toward the trailing edge; near the leading edge it flips.
  const [alignStart, setAlignStart] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current?.getBoundingClientRect();
    setAlignStart(trigger !== undefined && trigger.right < Math.min(260, window.innerWidth / 2));
  }, [open]);

  // Outside pointer closes without moving focus.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const items = () =>
    Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);

  // On open (and after switching owners), focus the selection, else Current.
  const selectedKey = selectedHere === null ? 'current' : `run-${selectedHere}`;
  const [focusOnOpen, setFocusOnOpen] = useState(0);
  useEffect(() => {
    if (open) setFocusOnOpen((n) => n + 1);
  }, [open, browsing]);
  useLayoutEffect(() => {
    if (focusOnOpen === 0 || !open) return;
    const all = items();
    const target =
      all.find((item) => item.dataset.runSwitcherItem === selectedKey) ??
      all.find((item) => item.dataset.runSwitcherItem === 'current');
    if (target !== undefined) {
      target.focus();
      target.scrollIntoView?.({ block: 'nearest' });
    }
    // The selected run can arrive with a later page; focus it once it does.
  }, [focusOnOpen]);
  const selectedVisible = runs.some((run) => `run-${run.runNumber}` === selectedKey);
  useLayoutEffect(() => {
    if (!open || !selectedVisible) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.dataset.runSwitcherItem !== 'current') return;
    const target = items().find((item) => item.dataset.runSwitcherItem === selectedKey);
    target?.focus();
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [open, selectedVisible]);

  // Load older keeps focus on itself; when it disappears (the end), focus the
  // first newly revealed choice instead, so keyboard focus is never lost.
  useLayoutEffect(() => {
    const pending = focusAfterRenderRef.current;
    if (pending === null || !open) return;
    const more = menuRef.current?.querySelector<HTMLElement>('[data-run-switcher-item="more"]');
    if (more !== null && more !== undefined && !(more as HTMLButtonElement).disabled) {
      if (document.activeElement !== more) more.focus();
      return;
    }
    if (history.loading) return;
    focusAfterRenderRef.current = null;
    const choices = items().filter((item) => item.dataset.runSwitcherItem?.startsWith('run-'));
    const target = choices[pending] ?? choices.at(-1) ?? items().at(-1);
    target?.focus();
  });

  const commit = (choice: RunChoice) => {
    if (committedRef.current) return;
    committedRef.current = true;
    close(true);
    if (choice.featureId === selection.featureId && choice.runNumber === selection.runNumber) {
      if (choice.runNumber === null) onChooseCurrentAgain?.();
      return;
    }
    onSelect(choice);
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = items().filter((item) => !(item as HTMLButtonElement).disabled);
    const index = all.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    switch (event.key) {
      case 'ArrowDown':
        next = all[index < 0 ? 0 : Math.min(index + 1, all.length - 1)];
        break;
      case 'ArrowUp':
        next = all[index < 0 ? 0 : Math.max(index - 1, 0)];
        break;
      case 'Home':
        next = all[0];
        break;
      case 'End':
        next = all.at(-1);
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      case 'Tab':
        close(false);
        return;
      default:
        return;
    }
    event.preventDefault();
    next?.focus();
    next?.scrollIntoView?.({ block: 'nearest' });
  };

  const isSealedSelection = selection.runNumber !== null;
  const ownerOfSelection =
    parent !== undefined && selection.featureId === parent.featureId ? parent : owner;
  const triggerText = isSealedSelection
    ? `Run ${selection.runNumber} · sealed`
    : currentDetail(ownerOfSelection);
  const triggerName = `Switch run. Showing ${
    isSealedSelection
      ? `sealed Run ${selection.runNumber}`
      : `current Run ${ownerOfSelection.currentRunNumber}`
  }${multiOwner ? ` of ${ownerOfSelection.label}` : ''}`;
  const ownerSuffix = multiOwner ? ` · ${browsed.label}` : '';
  const exhausted = !canRevealOlder(history.state);
  const error = history.state.error;

  return (
    <div className="run-switcher" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="run-switcher__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerName}
        data-sealed={isSealedSelection}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            openMenu();
          }
        }}
      >
        {multiOwner ? (
          <span className="run-switcher__trigger-owner">{ownerOfSelection.label}</span>
        ) : null}
        <span className="run-switcher__trigger-text">{triggerText}</span>
        <span aria-hidden="true" className="run-switcher__chevron">
          ▾
        </span>
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="run-switcher__menu"
          data-align={alignStart ? 'start' : 'end'}
          role="menu"
          aria-label={multiOwner ? `Switch run of ${browsed.label}` : 'Switch run'}
          aria-busy={history.loading}
          onKeyDown={onMenuKeyDown}
        >
          {multiOwner ? (
            <button
              type="button"
              role="menuitem"
              className="run-switcher__owner-switch"
              data-run-switcher-item="owner"
              tabIndex={-1}
              onClick={() => setBrowsing((b) => (b === 'owner' ? 'parent' : 'owner'))}
            >
              {browsing === 'owner'
                ? `Browse runs of parent ${parent.label}`
                : `Back to runs of ${owner.label}`}
            </button>
          ) : null}
          {multiOwner ? (
            <p className="run-switcher__owner" aria-hidden="true">
              {browsed.label}
            </p>
          ) : null}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={selection.featureId === browsed.featureId && selection.runNumber === null}
            className="run-switcher__item"
            data-run-switcher-item="current"
            data-current="true"
            tabIndex={-1}
            aria-label={
              [`Current`, currentDetail(browsedCurrent)].filter(Boolean).join(' · ') + ownerSuffix
            }
            onClick={() => commit({ featureId: browsed.featureId, runNumber: null })}
          >
            <span className="run-switcher__item-main">
              <span className="run-switcher__item-tag">Current</span>
              {currentDetail(browsedCurrent)}
            </span>
          </button>
          {runs.length > 0 ? <div role="separator" className="run-switcher__rule" /> : null}
          {runs.map((run) => {
            const date = runDate(run);
            const label = runChoiceLabel(run);
            return (
              <button
                key={run.runNumber}
                type="button"
                role="menuitemradio"
                aria-checked={
                  selection.featureId === browsed.featureId && selection.runNumber === run.runNumber
                }
                className="run-switcher__item"
                data-run-switcher-item={`run-${run.runNumber}`}
                tabIndex={-1}
                aria-label={`${label}${date !== undefined ? ` · ${date}` : ''}${ownerSuffix}`}
                onClick={() => commit({ featureId: browsed.featureId, runNumber: run.runNumber })}
              >
                <span className="run-switcher__item-main">{label}</span>
                {date !== undefined ? (
                  <span className="run-switcher__item-date">{date}</span>
                ) : null}
              </button>
            );
          })}
          {error !== null ? (
            <div className="run-switcher__error">
              <ErrorSurface
                error={error.error}
                variant="compact"
                localAction={retryAction(() => {
                  focusAfterRenderRef.current = runs.length;
                  history.retry();
                })}
              />
            </div>
          ) : null}
          {history.loading ? (
            <p className="run-switcher__status" role="status">
              Loading older runs…
            </p>
          ) : null}
          {!exhausted ? (
            <button
              type="button"
              role="menuitem"
              className="run-switcher__more"
              data-run-switcher-item="more"
              tabIndex={-1}
              disabled={history.loading || error !== null}
              onClick={() => {
                focusAfterRenderRef.current = runs.length;
                history.more();
              }}
            >
              Load older
            </button>
          ) : error === null && !history.loading && history.state.exhausted ? (
            <p className="run-switcher__status">
              {runs.length === 0 ? 'No earlier runs.' : 'Oldest run reached.'}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
