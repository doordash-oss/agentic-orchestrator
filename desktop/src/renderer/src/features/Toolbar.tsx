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
 * The 52px translucent toolbar spanning the content side of the shell (never
 * the sidebar): a leading slot (empty while the sidebar is visible — the
 * sidebar header owns the window-chrome control cluster then — and hosting
 * that cluster once the sidebar collapses), a center-leading title
 * block (feature name or "Supervisor", plus a `repo · branch` mono sub-line),
 * and a trailing group carrying the always-visible Recovery button and
 * attention bell, the
 * transient update button, the cockpit's ⋯ overflow-menu slot and an
 * inspector-toggle slot (only while a feature is selected, per the mock), and
 * the "New feature" button that closes the group on every page. A shell-owned
 * page-action slot sits where the cockpit's actions slot would: the shell
 * fills it for a non-feature page (the Supervisor's "New conversation").
 * Both cockpit slots are chrome-owned mount points the cockpit portals its own controls
 * into: at wide widths the cockpit mounts a toggle button here for its
 * trailing split-view pane, and mounts nothing at narrow widths, where the
 * cockpit's own in-content "Inspector" button opens its drawer instead — so
 * exactly one inspector control ever shows at a time.
 *
 * The bell is a permanent fixture on every selection (Supervisor or a
 * feature) so its popover always has an anchor and ⌘⇧A, the tray, and
 * attention deep links work from anywhere. The toolbar owns which of the two
 * popovers is open, which is what makes them mutually exclusive: opening one
 * closes the other, so at most one transient surface hangs off the toolbar.
 *
 * On macOS this bar is the traffic-light-clearing drag region, same pattern
 * as the header it replaces: the bar itself is draggable, every interactive
 * child opts out via `-webkit-app-region: no-drag` (app.css).
 */
import {
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { AttentionItem, UpdateState } from '../../../shared/ipc';
import { AttentionInbox, type AttentionDrafts } from './AttentionInbox';
import { UpdatePopover } from '../components/UpdatePopover';
import { ChevronLeftIcon, ChevronRightIcon, RecoveryIcon } from '../components/icons';

export interface ToolbarAttentionProps {
  items: AttentionItem[];
  refresh(): Promise<AttentionItem[]>;
  featureLabel(featureId: string | undefined): string;
  drafts: AttentionDrafts;
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  onJump(featureId: string, attentionId?: string): void;
  openRequest?: { id: number; attentionId?: string } | null;
}

export interface ToolbarUpdateProps {
  update: UpdateState | null;
  dismissedVersion: string | null;
  scheduling: boolean;
  onDismiss(version: string): void;
  onOpenSettings(): void;
  onInstallWhenIdle(): Promise<void>;
}

interface ToolbarRecoveryProps {
  /** True while the server reports orphaned sessions; tints the button. */
  attention: boolean;
  /** Opens the Recovery sheet (recovery workspace above bulk resume/retry). */
  onOpen(): void;
}

/** One history direction as the title controls show it. */
export interface ToolbarHistoryDirection {
  /** The destination's name for the tooltip, or null when there is no stop. */
  targetLabel: string | null;
  /** Why the direction is unavailable when it has a stop but cannot move now. */
  blockedReason?: string;
  onMove(): void;
}

interface ToolbarProps {
  /**
   * The shell-owned leading content. While the sidebar is collapsed the shell
   * moves its window-chrome control cluster (sidebar toggle + palette search)
   * here so the buttons stay anchored beside the traffic lights; while the
   * sidebar is visible its own header hosts them and this stays empty.
   */
  leading?: ReactNode;
  title: string;
  subline?: string;
  /** Back and Forward beside the title; omitted where there is no session history. */
  history?: { back: ToolbarHistoryDirection; forward: ToolbarHistoryDirection };
  /** Gates the cockpit-owned slots, which only exist while a feature is open. */
  showTrailing: boolean;
  attention?: ToolbarAttentionProps;
  /** The Recovery sheet's entry point, rendered just before the bell on every page. */
  recovery?: ToolbarRecoveryProps;
  update?: ToolbarUpdateProps;
  /**
   * Shell-owned actions for the selected non-feature page (the Supervisor's
   * "New conversation"), rendered where the cockpit's actions slot sits.
   */
  pageActions?: ReactNode;
  /** The cockpit-owned status chip, primary verbs, and completion controls portal into this node once mounted. */
  actionsSlotRef?(node: HTMLDivElement | null): void;
  /** The cockpit-owned overflow menu portals into this node once mounted. */
  overflowSlotRef?(node: HTMLDivElement | null): void;
  /** The cockpit-owned inspector-toggle button portals into this node once mounted. */
  inspectorSlotRef?(node: HTMLDivElement | null): void;
  /**
   * The toolbar's "New feature" entry point, rendered on every page whenever
   * the shell hands it a handler; it stays mounted beneath the creation sheet
   * so closing the sheet restores focus to it.
   */
  onNewFeature?(): void;
  newFeatureButtonRef?: RefObject<HTMLButtonElement | null>;
}

export function Toolbar({
  leading,
  title,
  subline,
  history,
  showTrailing,
  attention,
  recovery,
  update,
  pageActions,
  actionsSlotRef,
  overflowSlotRef,
  inspectorSlotRef,
  onNewFeature,
  newFeatureButtonRef,
}: ToolbarProps) {
  const [openPopover, setOpenPopover] = useState<'attention' | 'update' | null>(null);

  return (
    <header className="toolbar" aria-label="Workspace toolbar">
      <div className="toolbar__leading">{leading}</div>
      {history !== undefined ? (
        <div className="toolbar__history" role="group" aria-label="History">
          <HistoryButton direction="Back" state={history.back} icon={<ChevronLeftIcon />} />
          <HistoryButton direction="Forward" state={history.forward} icon={<ChevronRightIcon />} />
        </div>
      ) : null}
      <div className="toolbar__title">
        <p className="toolbar__title-name">{title}</p>
        {subline !== undefined ? <p className="toolbar__title-subline">{subline}</p> : null}
      </div>
      <div className="toolbar__trailing">
        {recovery !== undefined ? (
          <button
            type="button"
            className="toolbar__recovery"
            aria-label="Recovery"
            aria-haspopup="dialog"
            title="Recovery"
            data-attention={recovery.attention}
            onClick={() => {
              // The sheet is modal: no toolbar popover stays open beneath it.
              setOpenPopover(null);
              recovery.onOpen();
            }}
          >
            <RecoveryIcon />
          </button>
        ) : null}
        {attention !== undefined ? (
          <AttentionInbox
            {...attention}
            open={openPopover === 'attention'}
            onOpenChange={(next) => setOpenPopover(next ? 'attention' : null)}
          />
        ) : null}
        {update !== undefined ? (
          <UpdatePopover
            {...update}
            open={openPopover === 'update'}
            onOpenChange={(next) => setOpenPopover(next ? 'update' : null)}
          />
        ) : null}
        {pageActions !== undefined ? (
          <div className="toolbar__page-actions">{pageActions}</div>
        ) : null}
        {showTrailing ? (
          <>
            <div className="toolbar__actions-slot" ref={actionsSlotRef} />
            <div className="toolbar__overflow-slot" ref={overflowSlotRef} />
            <div className="toolbar__inspector-slot" ref={inspectorSlotRef} />
          </>
        ) : null}
        {onNewFeature !== undefined ? (
          <button
            ref={newFeatureButtonRef}
            type="button"
            className="toolbar__new-feature"
            onClick={onNewFeature}
          >
            New feature
          </button>
        ) : null}
      </div>
    </header>
  );
}

/**
 * One title history control. An unavailable direction stays focusable with
 * `aria-disabled` (a native `disabled` would drop it from the tab order and
 * hide its reason), and its tooltip says why.
 */
function HistoryButton({
  direction,
  state,
  icon,
}: {
  direction: 'Back' | 'Forward';
  state: ToolbarHistoryDirection;
  icon: ReactNode;
}) {
  const unavailable = state.targetLabel === null || state.blockedReason !== undefined;
  const tooltip =
    state.targetLabel === null
      ? direction === 'Back'
        ? 'Nothing to go back to'
        : 'Nothing to go forward to'
      : (state.blockedReason ?? `${direction} to ${state.targetLabel}`);
  return (
    <button
      type="button"
      className="toolbar__history-button"
      aria-label={direction}
      aria-disabled={unavailable ? 'true' : undefined}
      title={tooltip}
      onClick={() => {
        if (!unavailable) state.onMove();
      }}
    >
      {icon}
    </button>
  );
}
