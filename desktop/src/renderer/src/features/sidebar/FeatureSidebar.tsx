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
 * The feature list: Supervisor pinned at the top, the three status groups
 * scrolling between it and the server identity at the foot.
 *
 * Rows follow stable feature identities as they move. A background update
 * keeps the first visible row (or a nearby survivor) where it was and never
 * jumps to a moved selection; only a deliberate navigation reveals the
 * selected row, or its heading when its group is closed. A focused row keeps
 * focus across groups; if its new group is closed, that heading takes focus
 * and names the row. Toggling a group never navigates.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { FeatureSnapshot } from '../../../../shared/ipc';
import { defined } from '../../../../shared/defined';
import { StackIcon, ChevronDownIcon } from '../../components/icons';
import { claimTransientPopover } from '../../components/transientPopover';
import type { Destination } from '../../navigation/sessionNavigation';
import { displayAccelerator, isMacPlatform } from '../../../../shared/commands';
import { PipRail } from '../../components/Pip';
import { pipelineDots, RowDetails } from './RowDetails';
import { RowStateGlyph } from './RowStateGlyph';
import { SidebarSupervisorRow } from './SupervisorRow';
import { useSidebarDisclosure } from './sidebarDisclosure';
import {
  groupLabel,
  rowPresentation,
  type SidebarGroup,
  type SidebarModel,
  type SidebarRow,
} from './sidebarGroups';

export { supervisorRowView } from './SupervisorRow';

/** How long a pointer rests on a row before its details open. */
const DETAILS_HOVER_DELAY_MS = 400;

const SUPERVISOR_KEY = 'supervisor';
const groupKey = (group: SidebarGroup): string => `group:${group}`;
const rowDomId = (featureId: string): string => `sidebar-row-${featureId}`;
const headingDomId = (group: SidebarGroup): string => `sidebar-group-${group}`;

function destinationOf(key: string): Destination | null {
  if (key === SUPERVISOR_KEY) return { kind: 'supervisor' };
  if (key === '' || key.startsWith('group:')) return null;
  return { kind: 'feature', featureId: key };
}

function countLabel(count: number): string {
  return `${count} ${count === 1 ? 'feature' : 'features'}`;
}

export interface FeatureSidebarProps {
  onCreate?(): void;
  serverKey: string;
  /** The grouped rows; an empty model while nothing is loaded. */
  model: SidebarModel;
  /** True once a list read confirmed the rows (an empty list is then really empty). */
  loaded: boolean;
  selection: Destination;
  /** Changes on each deliberate navigation: the selection is then revealed. */
  revealToken: number;
  /**
   * Click, Enter or Space on a destination; `keyboard` marks Enter or Space,
   * which may hand focus to the opened work's heading.
   */
  onActivate(destination: Destination, how?: 'keyboard'): void;
  /** An arrow, Home or End move: the docked list opens as you browse. */
  onPreview(destination: Destination): void;
  /** The scan is over (activation or leaving the list). */
  onEndScan(): void;
  /** One bounded detail read for a row's details. */
  loadDetail?(featureId: string): Promise<FeatureSnapshot>;
  /**
   * The rows are out of date: arrows, Home and End move focus only, and
   * opening waits for a fresh check (the owner's onActivate does it).
   */
  stale?: boolean;
  /**
   * The drawer's provisional browsing: arrows, Home and End move a highlight
   * only — nothing opens, no read state changes, history is untouched — until
   * Enter, Space or a click activates a destination.
   */
  browsing?: boolean;
  /** The list is out of view (hidden dock): row details close. */
  hidden?: boolean;
}

export function FeatureSidebar({
  onCreate,
  serverKey,
  model,
  loaded,
  selection,
  revealToken,
  onActivate,
  onPreview,
  onEndScan,
  loadDetail,
  stale = false,
  browsing = false,
  hidden = false,
}: FeatureSidebarProps) {
  const disclosure = useSidebarDisclosure();
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** The list element that has keyboard focus, by stable key. */
  const focusedKeyRef = useRef<string | null>(null);
  /** The first visible row or heading and its offset from the top of the scroller. */
  const anchorRef = useRef<{ key: string; offset: number } | null>(null);
  /** Every rendered key in order at the last layout, for finding a nearby survivor. */
  const lastKeysRef = useRef<string[]>([]);
  const revealedTokenRef = useRef(revealToken);
  const [details, setDetails] = useState<{ featureId: string; anchor: HTMLElement } | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const releaseDetails = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (loaded) disclosure.observe(serverKey, model);
  }, [disclosure, loaded, model, serverKey]);

  const isOpen = (group: SidebarGroup): boolean =>
    disclosure.isOpen(serverKey, group, loaded ? model : null);

  const selectedId = selection.kind === 'feature' ? selection.featureId : null;
  const selectedRow = selectedId === null ? undefined : model.rows.get(selectedId);

  // --- row details ---------------------------------------------------------

  const closeDetails = useCallback(() => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    releaseDetails.current?.();
    releaseDetails.current = null;
    setDetails(null);
  }, []);

  const openDetails = useCallback((featureId: string, anchor: HTMLElement) => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    if (releaseDetails.current === null) {
      releaseDetails.current = claimTransientPopover(() => {
        releaseDetails.current = null;
        setDetails(null);
      });
    }
    setDetails({ featureId, anchor });
  }, []);

  useEffect(() => closeDetails, [closeDetails]);
  // A displaced popover is dismissed, never reopened where it no longer fits.
  useEffect(() => {
    if (hidden) closeDetails();
  }, [closeDetails, hidden]);

  const hoverRow = (featureId: string, anchor: HTMLElement): void => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(
      () => openDetails(featureId, anchor),
      DETAILS_HOVER_DELAY_MS,
    );
  };

  const leaveRow = (featureId: string): void => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    // Keyboard focus keeps the details it opened.
    if (focusedKeyRef.current === featureId) return;
    if (details?.featureId === featureId) closeDetails();
  };

  // --- layout: anchoring, focus retention and reveal -----------------------

  const elementFor = (key: string): HTMLElement | null =>
    listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) ?? null;

  const captureAnchor = useCallback(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const top = scroller.getBoundingClientRect().top;
    const keyed = Array.from(scroller.querySelectorAll<HTMLElement>('[data-key]'));
    lastKeysRef.current = [SUPERVISOR_KEY, ...keyed.map((element) => element.dataset['key']!)];
    const first = keyed.find((element) => element.getBoundingClientRect().bottom > top + 1);
    anchorRef.current =
      first === undefined
        ? null
        : { key: first.dataset['key']!, offset: first.getBoundingClientRect().top - top };
  }, []);

  /** The nearest key that still renders, searching outward from where `key` was. */
  const nearestSurvivor = (key: string, previous: readonly string[]): HTMLElement | null => {
    const index = previous.indexOf(key);
    if (index === -1) return null;
    for (let distance = 1; distance < previous.length; distance += 1) {
      for (const candidate of [previous[index + distance], previous[index - distance]]) {
        if (candidate === undefined) continue;
        const element = elementFor(candidate);
        if (element !== null) return element;
      }
    }
    return null;
  };

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const list = listRef.current;
    if (scroller === null || list === null) return;
    const previousKeys = lastKeysRef.current;

    // 1. Keep the reading position: the anchor (or a survivor) stays put.
    const anchor = anchorRef.current;
    if (anchor !== null) {
      const element = elementFor(anchor.key) ?? nearestSurvivor(anchor.key, previousKeys);
      if (element !== null && scroller.contains(element)) {
        const offset = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        const wanted = element.dataset['key'] === anchor.key ? anchor.offset : 0;
        if (Math.abs(offset - wanted) >= 1) scroller.scrollTop += offset - wanted;
      }
    }

    // 2. A focused row that moved keeps focus, or hands it to a visible stand-in.
    const focusedKey = focusedKeyRef.current;
    const active = document.activeElement;
    if (focusedKey !== null && (active === null || active === document.body)) {
      let target = elementFor(focusedKey);
      const row = model.rows.get(focusedKey);
      if (target === null && row !== undefined && !isOpen(row.group)) {
        target = elementFor(groupKey(row.group));
      }
      target ??= nearestSurvivor(focusedKey, previousKeys) ?? elementFor(SUPERVISOR_KEY);
      if (target !== null) {
        focusedKeyRef.current = target.dataset['key'] ?? null;
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: 'nearest' });
      }
    } else if (focusedKey !== null && active instanceof HTMLElement && scroller.contains(active)) {
      // Only enough scrolling to keep the focused element visible.
      active.scrollIntoView?.({ block: 'nearest' });
    }

    // 3. A deliberate navigation reveals its row, or its closed heading.
    if (revealedTokenRef.current !== revealToken) {
      revealedTokenRef.current = revealToken;
      if (selectedId !== null) {
        const row = model.rows.get(selectedId);
        const target =
          elementFor(selectedId) ?? (row !== undefined ? elementFor(groupKey(row.group)) : null);
        target?.scrollIntoView?.({ block: 'nearest' });
      }
    }

    captureAnchor();
  });

  // --- keyboard -----------------------------------------------------------

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && details !== null) {
      event.preventDefault();
      event.stopPropagation();
      closeDetails();
      return;
    }
    const target = event.target as HTMLElement;
    const onOption = target.getAttribute('role') === 'option';
    if ((event.key === 'Enter' || event.key === ' ') && onOption) {
      event.preventDefault();
      const destination = destinationOf(target.dataset['key'] ?? '');
      if (destination !== null) onActivate(destination, 'keyboard');
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    if (options.length === 0) return;
    let next: HTMLElement | undefined;
    if (event.key === 'Home') next = options[0];
    else if (event.key === 'End') next = options.at(-1);
    else {
      const down = event.key === 'ArrowDown';
      const index = options.indexOf(target);
      if (index !== -1) {
        next = options[(index + (down ? 1 : -1) + options.length) % options.length];
      } else {
        // From a heading: the next destination after it, or the last before it.
        const follows = (option: HTMLElement): boolean =>
          (target.compareDocumentPosition(option) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        next = down
          ? (options.find(follows) ?? options[0])
          : (options.filter((option) => !follows(option)).at(-1) ?? options.at(-1));
      }
    }
    if (next === undefined) return;
    event.preventDefault();
    focusedKeyRef.current = next.dataset['key'] ?? null;
    next.focus();
    // An out-of-date list only moves focus: scanning never checks or opens.
    // The drawer's highlight is provisional in the same way.
    if (stale || browsing) return;
    const destination = destinationOf(next.dataset['key'] ?? '');
    if (destination !== null) onPreview(destination);
  };

  const onFocus = (event: ReactFocusEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement;
    const key = target.dataset['key'];
    focusedKeyRef.current = key ?? null;
    if (key !== undefined && destinationOf(key)?.kind === 'feature') openDetails(key, target);
    else if (details !== null) closeDetails();
  };

  const onBlur = (event: ReactFocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    const list = event.currentTarget;
    // A row moving between groups loses its node for a moment; the layout
    // pass puts focus back before this check runs.
    queueMicrotask(() => {
      if (list.contains(document.activeElement)) return;
      focusedKeyRef.current = null;
      closeDetails();
      onEndScan();
    });
  };

  const toggleGroup = (group: SidebarGroup): void => {
    disclosure.setOpen(serverKey, group, !isOpen(group));
  };

  // Roving tab stop: the selected row, or Supervisor when the selection is hidden.
  const selectedVisible =
    selection.kind === 'supervisor' || (selectedRow !== undefined && isOpen(selectedRow.group));
  const shortcuts = new Map(model.order.slice(0, 8).map((id, i) => [id, i + 2]));
  const detailsRow = details === null ? undefined : model.rows.get(details.featureId);

  return (
    <div
      ref={listRef}
      className="sidebar__list"
      role="listbox"
      aria-label="Features"
      data-stale={stale}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <div className="sidebar__pinned">
        <SidebarSupervisorRow
          selected={selection.kind === 'supervisor'}
          tabStop={!selectedVisible || selection.kind === 'supervisor'}
          onSelect={() => onActivate({ kind: 'supervisor' })}
        />
      </div>
      <div ref={scrollRef} className="sidebar__groups" role="presentation" onScroll={captureAnchor}>
        {model.groups.map(({ group, rows }) => {
          const open = isOpen(group);
          const hint = !open && selectedRow?.group === group ? selectedRow.feature.name : null;
          const label = groupLabel(group);
          return (
            <div key={group} className="sidebar__group" role="group" aria-label={label}>
              <button
                type="button"
                id={headingDomId(group)}
                className="sidebar__group-heading"
                data-key={groupKey(group)}
                aria-expanded={open}
                aria-controls={open ? `${headingDomId(group)}-rows` : undefined}
                aria-label={`${label}, ${countLabel(rows.length)}${
                  hint !== null ? `, includes selected ${hint}` : ''
                }`}
                onClick={() => toggleGroup(group)}
              >
                <ChevronDownIcon className="sidebar__group-chevron" data-open={open} />
                <span className="sidebar__group-label">{label}</span>
                {hint !== null ? <span className="sidebar__group-hint">{hint}</span> : null}
                <span className="sidebar__group-count">{rows.length}</span>
              </button>
              {open ? (
                <div id={`${headingDomId(group)}-rows`} className="sidebar__group-rows">
                  {rows.map((row) => (
                    <SidebarFeatureRow
                      key={row.feature.id}
                      row={row}
                      shortcut={shortcuts.get(row.feature.id)}
                      selected={selectedId === row.feature.id}
                      detailsId={
                        details?.featureId === row.feature.id
                          ? `sidebar-details-${row.feature.id}`
                          : undefined
                      }
                      onSelect={() => onActivate({ kind: 'feature', featureId: row.feature.id })}
                      onHover={hoverRow}
                      onLeave={leaveRow}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
        {loaded && model.groups.length === 0 ? (
          <div className="sidebar__empty">
            <StackIcon />
            <strong>No features yet</strong>
            <p className="sidebar__empty-text">
              Start a feature to track its progress and review decisions here.
            </p>
            {onCreate && (
              <button type="button" className="sidebar__create-first" onClick={onCreate}>
                Create first feature{' '}
                <kbd aria-hidden="true">{displayAccelerator('CommandOrControl+N')}</kbd>
              </button>
            )}
          </div>
        ) : null}
      </div>
      {details !== null && detailsRow !== undefined && details.anchor.isConnected ? (
        <RowDetails
          id={`sidebar-details-${details.featureId}`}
          row={detailsRow}
          anchor={details.anchor}
          {...defined('loadDetail', loadDetail)}
        />
      ) : null}
    </div>
  );
}

/**
 * Give the name its own line. The state and next action remain part of
 * the accessible description even when a long name or action is clipped.
 */
function SidebarFeatureRow({
  row,
  shortcut,
  selected,
  detailsId,
  onSelect,
  onHover,
  onLeave,
}: {
  row: SidebarRow;
  shortcut: number | undefined;
  selected: boolean;
  detailsId: string | undefined;
  onSelect(): void;
  onHover(featureId: string, anchor: HTMLElement): void;
  onLeave(featureId: string): void;
}) {
  const { feature, state } = row;
  const presentation = rowPresentation(row);
  const dots = row.group === 'ready' ? null : pipelineDots(feature);
  const stateId = `${rowDomId(feature.id)}-state`;
  const detailId = `${rowDomId(feature.id)}-detail`;
  const describedBy = [
    stateId,
    presentation.detail !== undefined ? detailId : undefined,
    detailsId,
  ].filter((id) => id !== undefined);
  return (
    <div
      id={rowDomId(feature.id)}
      data-key={feature.id}
      role="option"
      aria-label={feature.name}
      aria-describedby={describedBy.join(' ')}
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      className="sidebar__row"
      data-selected={selected}
      data-state={state}
      aria-keyshortcuts={
        shortcut === undefined
          ? undefined
          : (isMacPlatform(navigator.platform) ? 'Meta+' : 'Control+') + shortcut
      }
      onClick={onSelect}
      onPointerEnter={(event) => onHover(feature.id, event.currentTarget)}
      onPointerLeave={() => onLeave(feature.id)}
    >
      <RowStateGlyph state={state} />
      <span className="sidebar__row-body">
        <span className="sidebar__row-name">{feature.name}</span>
        <span className="sidebar__row-line">
          <span className="sidebar__row-state" id={stateId}>
            {presentation.compact}
          </span>
          {presentation.detail !== undefined ? (
            <span className="sidebar__row-subline" id={detailId}>
              {presentation.detail}
            </span>
          ) : null}
        </span>
        {dots && (
          <PipRail
            stageCount={dots.stageCount}
            activeIndex={dots.activeIndex}
            atRest={dots.atRest}
            tone={
              state === 'failed' ? 'danger' : row.group === 'needs-you' ? 'attention' : 'progress'
            }
            label={feature.name + ' progress'}
          />
        )}
      </span>
      {shortcut !== undefined && (
        <kbd className="sidebar__key" aria-hidden="true">
          {displayAccelerator('CommandOrControl+' + shortcut)}
        </kbd>
      )}
    </div>
  );
}
