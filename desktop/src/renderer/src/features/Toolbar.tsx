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
 * The quiet 52px band spanning the content side of the shell (never the
 * sidebar), read left to right: a leading slot (empty while the sidebar is
 * visible — the sidebar header owns the window-chrome control cluster then —
 * and hosting that cluster once the sidebar is hidden), Back and Forward,
 * the title block (feature name or "Supervisor", plus a `repo · branch` mono
 * sub-line; the full text shows on hover), then the window-wide commands:
 * the server control while the list is hidden, the page's own action (the
 * Supervisor's "New conversation"), Recovery, the attention inbox, the
 * transient update button and "New feature" closing the group on every page.
 *
 * A feature's run commands are not here: they sit in the feature's own status
 * row at the top of the cockpit, so the toolbar stays the same on every page.
 *
 * The bell is a permanent fixture on every selection (Supervisor or a
 * feature) so its popover always has an anchor and ⌘⇧A, the tray, and
 * attention deep links work from anywhere. The toolbar owns which of its two
 * popovers is open; across the window `transientPopover` keeps any other
 * transient surface (server switcher, row details, menus) from staying open
 * beside them.
 *
 * At the minimum window (400 × 480) the band takes two compact lines: the
 * navigation and title on the first, the commands on the second, keeping
 * "New feature" in words, the inbox count and the short server identity.
 *
 * On macOS this bar is the traffic-light-clearing drag region: the bar itself
 * is draggable, every interactive child opts out via
 * `-webkit-app-region: no-drag` (app.css).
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
import { PlusIcon, ChevronLeftIcon, ChevronRightIcon, RecoveryIcon } from '../components/icons';
import { focusTip } from '../components/focusTip';
import { type AttentionView, type RefreshAttention } from './attention/attentionRead';

export interface ToolbarAttentionProps {
  items: AttentionItem[];
  /** The shared read's freshness; omitted, the rows are taken as current. */
  view?: Pick<AttentionView, 'state' | 'loading' | 'failure' | 'confirmedAt'>;
  refresh: RefreshAttention;
  /** Opens the Recovery sheet from the inbox's separate, uncounted link. */
  onOpenRecovery?(): void;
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
  /**
   * The server control, rendered first among the commands. The shell passes
   * it only while the list (and with it the sidebar footer) is hidden, so
   * exactly one server control is visible at a time.
   */
  server?: ReactNode;
  attention?: ToolbarAttentionProps;
  /** The Recovery sheet's entry point, rendered just before the bell on every page. */
  recovery?: ToolbarRecoveryProps;
  update?: ToolbarUpdateProps;
  /** Shell-owned actions for the selected non-feature page (the Supervisor's "New conversation"). */
  pageActions?: ReactNode;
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
  server,
  attention,
  recovery,
  update,
  pageActions,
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
      <div
        className="toolbar__title"
        title={subline === undefined ? title : `${title}\n${subline}`}
      >
        <p className="toolbar__title-name">{title}</p>
        {subline !== undefined ? <p className="toolbar__title-subline">{subline}</p> : null}
      </div>
      <div className="toolbar__trailing">
        {server !== undefined ? <div className="toolbar__server">{server}</div> : null}
        {pageActions !== undefined ? (
          <div className="toolbar__page-actions">{pageActions}</div>
        ) : null}
        {recovery !== undefined ? (
          <button
            type="button"
            className="toolbar__recovery"
            aria-label="Recovery"
            aria-haspopup="dialog"
            {...focusTip('Recovery')}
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
        {onNewFeature !== undefined ? (
          <button
            ref={newFeatureButtonRef}
            type="button"
            className="toolbar__new-feature"
            aria-label="New feature"
            title="New feature"
            onClick={onNewFeature}
          >
            <PlusIcon /> <span>New feature</span>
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
      {...focusTip(tooltip)}
      onClick={() => {
        if (!unavailable) state.onMove();
      }}
    >
      {icon}
    </button>
  );
}
