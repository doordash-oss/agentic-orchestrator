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

import { useCallback, useRef, useState } from 'react';
import type { SupervisorBackgroundTask } from '../../../../shared/ipc';
import { ChevronDownIcon } from '../../components/icons';
import { ToolbarPopover, ToolbarPopoverAnchor } from '../../components/ToolbarPopover';

type BackgroundState = SupervisorBackgroundTask['state'];

export function backgroundTaskActive(task: SupervisorBackgroundTask): boolean {
  return task.state === 'watching' || task.state === 'running';
}

function needsAttention(task: SupervisorBackgroundTask): boolean {
  return task.state === 'interrupted' || task.state === 'failed';
}

export function backgroundWorkSummary(tasks: readonly SupervisorBackgroundTask[] = []): string {
  const watching = tasks.filter((task) => task.state === 'watching').length;
  const running = tasks.filter((task) => task.state === 'running').length;
  const attention = tasks.filter(needsAttention).length;
  return [
    watching === 0 ? '' : `${watching} monitor${watching === 1 ? '' : 's'} watching`,
    running === 0 ? '' : `${running} task${running === 1 ? '' : 's'} running`,
    attention === 0 ? '' : `${attention} task${attention === 1 ? ' needs' : 's need'} attention`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The chip's short form of the summary. */
function chipLabel(tasks: readonly SupervisorBackgroundTask[]): string {
  const watching = tasks.filter((task) => task.state === 'watching').length;
  const running = tasks.filter((task) => task.state === 'running').length;
  const attention = tasks.filter(needsAttention).length;
  return [
    watching === 0 ? '' : `${watching} watching`,
    running === 0 ? '' : `${running} running`,
    attention === 0 ? '' : `${attention} need${attention === 1 ? 's' : ''} attention`,
  ]
    .filter(Boolean)
    .join(' · ');
}

const LABELS: Record<BackgroundState, string> = {
  watching: 'Watching',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
};

/** The conversation task tree's marks; watching holds still between events. */
const MARKS: Record<BackgroundState, string> = {
  watching: '●',
  running: '●',
  completed: '✓',
  failed: '✕',
  stopped: '‖',
  interrupted: '?',
};

/** The state that most needs the reader's eye leads the chip. */
const LEAD_ORDER: readonly BackgroundState[] = [
  'failed',
  'interrupted',
  'running',
  'watching',
  'completed',
  'stopped',
];

function timestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * A composer-footer chip that opens the background-work popover; it stays
 * independent of transcript pagination and turn completion.
 */
export function SupervisorBackgroundWork({
  tasks = [],
  onStop,
  stopBlockedReason,
}: {
  tasks?: readonly SupervisorBackgroundTask[];
  onStop(task: SupervisorBackgroundTask): void;
  /** Why Ask to stop cannot go now (shown beside the tasks); null when it can. */
  stopBlockedReason: string | null;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dismiss = useCallback(() => setOpen(false), []);
  if (tasks.length === 0) return null;
  const current = tasks.filter((task) => backgroundTaskActive(task) || needsAttention(task));
  const recent = tasks.filter((task) => !current.includes(task));
  const lead = LEAD_ORDER.find((state) => tasks.some((task) => task.state === state)) ?? 'stopped';
  const row = (task: SupervisorBackgroundTask) => (
    <li key={task.id} data-state={task.state} className="supervisor-background__task">
      <details>
        <summary>
          <span className="supervisor-background__mark" data-state={task.state} aria-hidden="true">
            {MARKS[task.state]}
          </span>
          <span className="supervisor-background__title">{task.title}</span>
          <span className="supervisor-background__state">{LABELS[task.state]}</span>
        </summary>
        <div className="supervisor-background__activity">
          <p>{task.detail}</p>
          {task.schedule === '' ? null : <p>Schedule: {task.schedule}</p>}
          <p>
            Started <time dateTime={task.startedAt}>{timestamp(task.startedAt)}</time>
          </p>
          <p>
            Last confirmed <time dateTime={task.updatedAt}>{timestamp(task.updatedAt)}</time>
          </p>
          {task.expiresAt === '' ? null : (
            <p>
              Expires <time dateTime={task.expiresAt}>{timestamp(task.expiresAt)}</time>
            </p>
          )}
          {(task.activity?.length ?? 0) > 0 ? (
            <ol aria-label="Recent task activity">
              {task.activity?.map((event, index) => (
                <li key={`${event.at}:${index}`}>
                  <time dateTime={event.at}>{timestamp(event.at)}</time> · {event.detail}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      </details>
      {backgroundTaskActive(task) ? (
        <button
          type="button"
          className="supervisor-background__stop"
          aria-label={`Ask to stop ${task.title}`}
          disabled={stopBlockedReason !== null}
          aria-describedby={
            stopBlockedReason === null ? undefined : 'supervisor-background-blocked'
          }
          onClick={() => onStop(task)}
        >
          Ask to stop
        </button>
      ) : null}
    </li>
  );
  return (
    <ToolbarPopoverAnchor className="supervisor-background">
      <button
        ref={trigger}
        type="button"
        className="supervisor-chip__trigger supervisor-background__chip"
        data-testid="supervisor-background-chip"
        data-state={lead}
        data-quiet={current.length === 0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="supervisor-background-popover"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="sr-only">Background work:</span>{' '}
        <span className="supervisor-background__mark" data-state={lead} aria-hidden="true">
          {MARKS[lead]}
        </span>
        <span className="supervisor-chip__label">
          {current.length === 0 ? `${recent.length} finished` : chipLabel(current)}
        </span>
        <ChevronDownIcon className="supervisor-chip__chevron" />
      </button>
      <ToolbarPopover
        open={open}
        id="supervisor-background-popover"
        className="supervisor-background__popover"
        label="Background work"
        anchorRef={trigger}
        onDismiss={dismiss}
      >
        <h2 className="supervisor-chip__heading">Background work</h2>
        {stopBlockedReason !== null && current.some(backgroundTaskActive) ? (
          <p id="supervisor-background-blocked" className="supervisor-background__blocked">
            {stopBlockedReason}
          </p>
        ) : null}
        {current.length === 0 ? null : <ul>{current.map(row)}</ul>}
        {recent.length === 0 ? null : (
          <details className="supervisor-background__recent">
            <summary>Recent activity ({recent.length})</summary>
            <ul>{recent.map(row)}</ul>
          </details>
        )}
      </ToolbarPopover>
    </ToolbarPopoverAnchor>
  );
}
