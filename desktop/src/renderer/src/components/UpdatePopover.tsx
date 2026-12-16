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

import { useRef, useState } from 'react';
import type { UpdateState } from '../../../shared/ipc';
import {
  canInstallInApp,
  desktopImpactLines,
  desktopRestartEffect,
  desktopRestartEndsSupervisor,
  desktopStatusLabel,
  hasActiveWork,
  installWhenIdleLabel,
} from '../../../shared/updateState';
import { SupervisorUpdateCopy } from '../features/supervisor/SupervisorUpdateCopy';
import { UpdateIcon } from './icons';
import { ToolbarPopover, ToolbarPopoverAnchor } from './ToolbarPopover';
import { focusTip } from './focusTip';

/**
 * Whether an update is worth telling the user about right now: a target version
 * in a ready/scheduled/available status that this session has not dismissed.
 * The toolbar trigger, the sidebar footer dot, and the popover all read this one
 * predicate, so a notice never appears in one place and not the other. It
 * narrows so callers that go on to render the notice get `targetVersion` as a
 * string without re-checking it.
 */
export function updateNoticePending(
  update: UpdateState | null,
  dismissedVersion: string | null,
): update is UpdateState & { targetVersion: string } {
  return (
    update !== null &&
    update.targetVersion !== undefined &&
    dismissedVersion !== update.targetVersion &&
    ['ready', 'scheduled', 'available'].includes(update.status)
  );
}

/**
 * The update notice as a transient toolbar popover: an icon button with a dot
 * appears beside the attention bell while an update is pending, and clicking it
 * opens the anchored popover carrying the version headline, the message, any
 * active-work summary, and the three actions the in-flow banner used to hold.
 * Nothing here occupies flow space, so the content pane never shifts when an
 * update arrives; the popover never opens on its own.
 */
export function UpdatePopover({
  update,
  dismissedVersion,
  scheduling,
  open,
  onOpenChange,
  onDismiss,
  onOpenSettings,
  onInstallWhenIdle,
}: {
  update: UpdateState | null;
  dismissedVersion: string | null;
  scheduling: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
  onDismiss(version: string): void;
  onOpenSettings(): void;
  onInstallWhenIdle(): Promise<void>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState<string | null>(null);

  if (!updateNoticePending(update, dismissedVersion)) return null;
  const targetVersion = update.targetVersion;
  const updateHasActiveWork = hasActiveWork(update);
  const isScheduled = update.status === 'scheduled';
  const runtime = update.impact?.runtime;
  // Scheduling is offered only where it applies: an in-app package with work
  // to wait for, on a runtime this app can restart.
  const canSchedule =
    canInstallInApp(update) &&
    updateHasActiveWork &&
    runtime !== 'background-bundled' &&
    runtime !== 'unknown';
  const impactLines = desktopImpactLines(update.impact);
  const feedback =
    failure ??
    (scheduling
      ? 'Scheduling…'
      : isScheduled
        ? 'Installs once work is idle. Cancel it any time before then in Settings › Updates.'
        : null);

  /**
   * Dismissing removes the trigger itself, so focus moves to the next
   * toolbar control (or the previous one) instead of falling to the page.
   */
  const dismiss = () => {
    const anchor = trigger.current?.closest('.toolbar-popover-anchor') ?? trigger.current;
    const survivor =
      anchor?.nextElementSibling?.querySelector<HTMLElement>('button') ??
      (anchor?.nextElementSibling instanceof HTMLButtonElement
        ? anchor.nextElementSibling
        : null) ??
      (anchor?.previousElementSibling instanceof HTMLElement
        ? (anchor.previousElementSibling.querySelector<HTMLElement>('button') ??
          anchor.previousElementSibling)
        : null);
    onOpenChange(false);
    onDismiss(targetVersion);
    requestAnimationFrame(() => survivor?.focus());
  };

  return (
    <ToolbarPopoverAnchor>
      <button
        ref={trigger}
        type="button"
        className="update-trigger"
        aria-label="Show available update"
        {...focusTip('Update available')}
        aria-expanded={open}
        aria-controls="update-popover"
        onClick={() => {
          onOpenChange(!open);
          if (open) trigger.current?.focus();
        }}
      >
        <UpdateIcon />
        <span className="update-trigger__dot" aria-hidden="true" />
      </button>
      <ToolbarPopover
        open={open}
        id="update-popover"
        className="update-popover"
        label="Available update"
        anchorRef={trigger}
        onDismiss={() => onOpenChange(false)}
      >
        <h2 className="update-popover__headline">Agentico {targetVersion} is available</h2>
        <p className="update-popover__versions">
          <span className="update-popover__status">{desktopStatusLabel(update)}</span>
          <span className="update-popover__figures">
            {update.currentVersion} → {targetVersion}
          </span>
        </p>
        <p className="update-popover__message">{update.message}</p>
        {updateHasActiveWork ? (
          <p className="update-popover__active-work">{update.activeWorkSummary}</p>
        ) : null}
        {impactLines.length > 0 ? (
          <ul className="update-popover__impact">
            {impactLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {runtime === 'external' || runtime === 'background-bundled' ? (
          <p className="update-popover__message">{desktopRestartEffect(update.impact)}</p>
        ) : null}
        {desktopRestartEndsSupervisor(update) ? (
          <SupervisorUpdateCopy className="update-popover__message" />
        ) : null}
        {canSchedule ? (
          <p className="update-popover__message">
            Install when idle waits for workflows and a running supervisor. A supervisor waiting for
            your answer is ended when the install starts.
          </p>
        ) : null}
        <p className="update-popover__feedback" role="status" aria-live="polite">
          {feedback}
        </p>
        <div className="update-popover__actions">
          <button type="button" className="update-popover__action" onClick={onOpenSettings}>
            Updates
          </button>
          {canSchedule ? (
            <button
              type="button"
              className="update-popover__action update-popover__action--primary"
              onClick={() => {
                setFailure(null);
                onInstallWhenIdle().catch(() =>
                  setFailure('Scheduling failed. Open Updates to see why and try again.'),
                );
              }}
              disabled={scheduling || isScheduled}
            >
              {installWhenIdleLabel({ scheduling, scheduled: isScheduled })}
            </button>
          ) : null}
          <button type="button" className="update-popover__action" onClick={dismiss}>
            Dismiss
          </button>
        </div>
      </ToolbarPopover>
    </ToolbarPopoverAnchor>
  );
}
