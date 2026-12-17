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

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { StageIcon } from '../components/icons';

export type StageSurfaceId = 'live' | 'changes' | 'document' | 'files';

export interface StageTab {
  id: StageSurfaceId;
  label: string;
  available: boolean;
  /** Why an unavailable tab cannot open now, read on focus and on hover. */
  reason?: string;
}

/** The DOM ids that link each tab to the one stage panel. */
export function stageTabIds(prefix: string, id: StageSurfaceId): { tab: string; panel: string } {
  return { tab: `${prefix}-tab-${id}`, panel: `${prefix}-panel` };
}

/**
 * The run view's four work tabs, always in the same order. One tab stop:
 * the arrow keys, Home and End only move focus — browsing never switches,
 * fetches or moves the reader — and Enter, Space or a click opens the focused
 * tab when it is available. An unavailable tab stays visible and focusable
 * and says why.
 */
export function StageTabs({
  tabs,
  selected,
  idPrefix,
  onSelect,
  decoration,
}: {
  tabs: readonly StageTab[];
  selected: StageSurfaceId | null;
  idPrefix: string;
  onSelect(id: StageSurfaceId): void;
  /** Extra inline content for a tab, e.g. the live-activity dot. */
  decoration?: (id: StageSurfaceId) => ReactNode;
}) {
  const [focusedId, setFocusedId] = useState<StageSurfaceId | null>(null);
  const tabRefs = useRef(new Map<StageSurfaceId, HTMLButtonElement>());
  // The single tab stop: the focused tab while browsing, else the open one.
  const stop = focusedId ?? selected ?? tabs.find((tab) => tab.available)?.id ?? tabs[0]?.id;

  useEffect(() => {
    if (focusedId === null) return;
    const element = tabRefs.current.get(focusedId);
    if (element === undefined) return;
    if (document.activeElement !== element) element.focus();
    // Keep the focused tab in view when the list scrolls at narrow widths.
    element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [focusedId]);

  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = tabs.findIndex((tab) => tab.id === (focusedId ?? stop));
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    setFocusedId(tabs[next]!.id);
  };

  return (
    <div
      className="cockpit__segmented"
      role="tablist"
      aria-label="Stage view"
      onKeyDown={move}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusedId(null);
      }}
    >
      {tabs.map((tab) => {
        const ids = stageTabIds(idPrefix, tab.id);
        const reasonId = `${ids.tab}-reason`;
        const isSelected = selected === tab.id;
        return (
          <span key={tab.id} className="cockpit__segment-slot">
            <button
              ref={(element) => {
                if (element === null) tabRefs.current.delete(tab.id);
                else tabRefs.current.set(tab.id, element);
              }}
              id={ids.tab}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={isSelected ? ids.panel : undefined}
              aria-disabled={tab.available ? undefined : true}
              aria-describedby={!tab.available && tab.reason !== undefined ? reasonId : undefined}
              tabIndex={tab.id === stop ? 0 : -1}
              className="cockpit__segment"
              data-active={isSelected}
              data-available={tab.available}
              onFocus={() => setFocusedId(tab.id)}
              onClick={() => {
                if (tab.available) onSelect(tab.id);
              }}
            >
              <StageIcon stage={tab.id} />
              {tab.label}
              {decoration?.(tab.id)}
            </button>
            {!tab.available && tab.reason !== undefined ? (
              <span id={reasonId} role="tooltip" className="cockpit__segment-reason">
                {tab.reason}
              </span>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
