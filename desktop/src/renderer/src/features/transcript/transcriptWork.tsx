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
 * Work rows in the shared transcript: delegated-task groups and changed
 * files. Each keeps its own disclosure (the owner's when controlled) and
 * names its exceptions in words, never colour alone.
 */
import { useId, useState } from 'react';
import type { TranscriptMessage } from '../../../../shared/ipc';
import { friendlyToolName, type DelegatedTask, type DelegatedTaskKind } from './conversation';
import { formatDuration, useDisclosure, type Disclosure } from './transcriptRows';

function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 100_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

const TASK_KINDS: readonly DelegatedTaskKind[] = ['agent', 'command', 'monitor'];

const TASK_KIND_TITLES: Readonly<Record<DelegatedTaskKind, string>> = {
  agent: 'Agent',
  command: 'Command',
  monitor: 'Monitor',
};

type DelegatedTaskState = DelegatedTask['state'];

const TASK_MARKS: Readonly<Record<DelegatedTaskState, string>> = {
  running: '●',
  done: '✓',
  failed: '✕',
  cancelled: '‖',
  unknown: '?',
};

export const TASK_STATE_LABELS: Readonly<Record<DelegatedTaskState, string>> = {
  running: 'Running',
  done: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  unknown: 'No final update',
};

/** "2 agents · 1 command", in a stable kind order. */
export function taskCounts(tasks: readonly DelegatedTask[]): string {
  return TASK_KINDS.flatMap((kind) => {
    const count = tasks.filter((task) => task.kind === kind).length;
    if (count === 0) return [];
    const noun = TASK_KIND_TITLES[kind].toLocaleLowerCase();
    return [`${count} ${noun}${count === 1 ? '' : 's'}`];
  }).join(' · ');
}

function taskSeconds(task: DelegatedTask): number | undefined {
  if (task.durationMs !== undefined) return Math.round(task.durationMs / 1000);
  if (task.startedAt === undefined || task.finishedAt === undefined) return undefined;
  const span = Date.parse(task.finishedAt) - Date.parse(task.startedAt);
  return Number.isFinite(span) && span >= 0 ? Math.round(span / 1000) : undefined;
}

/** Wall-clock span of a settled group: its tasks may have run in parallel. */
function groupSeconds(tasks: readonly DelegatedTask[]): number | undefined {
  const starts = tasks.map((task) => Date.parse(task.startedAt ?? ''));
  const ends = tasks.map((task) => Date.parse(task.finishedAt ?? ''));
  if ([...starts, ...ends].some((time) => !Number.isFinite(time))) {
    const [only] = tasks;
    return tasks.length === 1 && only !== undefined ? taskSeconds(only) : undefined;
  }
  return Math.round((Math.max(...ends) - Math.min(...starts)) / 1000);
}

/** The state that most needs the reader's eye leads the group. */
function groupState(tasks: readonly DelegatedTask[]): DelegatedTaskState {
  for (const state of ['running', 'failed', 'cancelled', 'unknown'] as const) {
    if (tasks.some((task) => task.state === state)) return state;
  }
  return 'done';
}

/**
 * The folded line's counts: each unsettled or exceptional state by name
 * ("1 failed · 2 No final update"); a clean settled group shows its span.
 */
function groupSuffix(tasks: readonly DelegatedTask[]): string {
  if (groupState(tasks) === 'done') {
    const seconds = groupSeconds(tasks);
    return seconds === undefined ? '' : formatDuration(seconds);
  }
  return (['running', 'failed', 'cancelled', 'unknown'] as const)
    .flatMap((state) => {
      const count = tasks.filter((task) => task.state === state).length;
      if (count === 0) return [];
      return [`${count} ${state === 'unknown' ? TASK_STATE_LABELS.unknown : state}`];
    })
    .join(' · ');
}

function taskLabel(task: DelegatedTask): string {
  return task.description ?? task.taskType ?? 'Delegated task';
}

function normalized(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function shortPath(path: string): string {
  return path.split(/[\\/]/).slice(-2).join('/');
}

function taskDetail(task: DelegatedTask): string {
  if (task.state === 'running') {
    if (task.kind === 'monitor') return 'watching';
    if (task.lastTool === undefined) return '';
    const tool = friendlyToolName(task.lastTool);
    return task.lastPath === undefined ? `using ${tool}` : `${tool} ${shortPath(task.lastPath)}`;
  }
  if (task.state === 'unknown') return 'Turn ended without a final task update';
  const summary = task.summary?.trim() ?? '';
  // Providers often settle a task by restating its description; a failure
  // keeps only the closing note, e.g. "(exit code 1)".
  const label = normalized(taskLabel(task));
  if (summary !== '' && !normalized(summary).includes(label)) return summary;
  if (task.state === 'failed') return /\(([^()]+)\)\.?$/.exec(summary)?.[1] ?? 'Failed';
  return task.state === 'cancelled' ? 'Cancelled' : '';
}

function taskMeta(task: DelegatedTask): string {
  const seconds = task.state === 'running' ? undefined : taskSeconds(task);
  const parts =
    task.kind === 'agent'
      ? [
          task.toolUses === undefined
            ? undefined
            : `${task.toolUses} tool${task.toolUses === 1 ? '' : 's'}`,
          task.totalTokens === undefined ? undefined : `${formatTokens(task.totalTokens)} tok`,
        ]
      : [];
  if (seconds !== undefined) parts.push(formatDuration(seconds));
  return parts.filter((part) => part !== undefined).join(' · ');
}

function TaskMark({ state }: { state: DelegatedTaskState }) {
  return (
    <span className="conversation__task-mark" data-state={state}>
      <span aria-hidden="true">{TASK_MARKS[state]}</span>
      <span className="sr-only">{TASK_STATE_LABELS[state]}</span>
    </span>
  );
}

function TaskLine({ task, lead }: { task: DelegatedTask; lead?: string }) {
  const label = taskLabel(task);
  const detail = taskDetail(task);
  const meta = taskMeta(task);
  const firstLine = label.split('\n', 1)[0] ?? label;
  return (
    <div className="conversation__task" data-state={task.state}>
      <TaskMark state={task.state} />
      {lead === undefined ? null : <strong className="conversation__task-kind">{lead}</strong>}
      <span
        className="conversation__task-label"
        data-shell={task.kind === 'command' && /[|&;<>$=/\n]/.test(label)}
        title={label}
      >
        {firstLine}
      </span>
      {detail === '' ? null : (
        <span className="conversation__task-detail" title={detail}>
          {detail}
        </span>
      )}
      {meta === '' ? null : <span className="conversation__task-meta">{meta}</span>}
    </div>
  );
}

/**
 * Delegated work as a compact tree: one line per task, folded to a single
 * summary line once every task has settled.
 */
export function TaskGroup({
  tasks,
  itemKey,
  disclosure,
}: {
  tasks: DelegatedTask[];
  itemKey: string;
  disclosure?: Disclosure;
}) {
  const listId = useId();
  const live = tasks.some((task) => task.state === 'running');
  const [localExpanded, setLocalExpanded] = useState<boolean | null>(null);
  const expanded = disclosure === undefined ? localExpanded : (disclosure.open ?? null);
  const setExpanded = disclosure?.onOpenChange ?? setLocalExpanded;
  const open = expanded ?? live;
  const suffix = groupSuffix(tasks);
  const [only] = tasks;
  return (
    <section
      className="conversation__tasks"
      aria-label="Delegated tasks"
      role={live ? 'status' : undefined}
      data-item-key={itemKey}
    >
      {tasks.length === 1 && only !== undefined ? (
        <TaskLine task={only} lead={TASK_KIND_TITLES[only.kind]} />
      ) : (
        <>
          <button
            type="button"
            className="conversation__tasks-summary"
            aria-expanded={open}
            aria-controls={listId}
            data-focus-role="tasks-toggle"
            onClick={() => setExpanded(!open)}
          >
            <TaskMark state={groupState(tasks)} />
            <strong>{taskCounts(tasks)}</strong>
            {suffix === '' ? null : <span className="conversation__tasks-suffix">{suffix}</span>}
            <span className="conversation__tasks-chevron" aria-hidden="true">
              ▶
            </span>
          </button>
          <ul id={listId} className="conversation__tasks-tree" hidden={!open}>
            {tasks.map((task) => (
              <li key={task.id} data-anchor-part={`task:${task.id}`}>
                <TaskLine task={task} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

type FileChange = NonNullable<TranscriptMessage['fileChange']>;
type DiffLineKind = 'added' | 'removed' | 'context' | 'meta';

/** Lines shown before the reader opens the rest of a diff. */
const PREVIEW_DIFF_LINES = 8;

const DIFF_MARKER_WORDS: Readonly<Record<DiffLineKind, string>> = {
  added: 'Added: ',
  removed: 'Removed: ',
  context: '',
  meta: '',
};

/** A file change's own words when it carries no diff (never a placeholder). */
function changeSummary(change: FileChange): string {
  const detail = change.detail?.trim() ?? '';
  if (/^Captured from (?:tool usage|tool activity|provider file change)\.$/.test(detail)) return '';
  return detail;
}

function fileChangeLabel(operation: string | undefined): string {
  switch (operation?.trim().toLocaleLowerCase()) {
    case 'add':
    case 'create':
    case 'write':
      return 'Created';
    case 'delete':
    case 'remove':
      return 'Deleted';
    case 'move':
    case 'rename':
      return 'Renamed';
    default:
      return 'Updated';
  }
}

function diffLineKind(line: string): DiffLineKind {
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('@@') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('…') ||
    line === '...'
  ) {
    return 'meta';
  }
  if (line.startsWith('+')) return 'added';
  if (line.startsWith('-')) return 'removed';
  return 'context';
}

function isCreateOperation(operation: string | undefined): boolean {
  switch (operation?.trim().toLocaleLowerCase()) {
    case 'add':
    case 'create':
    case 'write':
      return true;
    default:
      return false;
  }
}

function isSyntheticReplacement(lines: string[]): boolean {
  return (
    lines.some((line) => line.trim() !== '') &&
    lines.every((line) => line.startsWith('+') || line.startsWith('-'))
  );
}

function visibleDiff(change: FileChange): string[] {
  const detail = change.detail?.trim();
  if (detail === undefined || detail === '') return [];
  if (/^Captured from (?:tool usage|tool activity|provider file change)\.$/.test(detail)) return [];
  const lines = detail.split('\n');
  if (
    change.hasDiffPatch !== true &&
    isCreateOperation(change.operation) &&
    !isSyntheticReplacement(lines)
  ) {
    return lines.map((line) => `+ ${line}`);
  }
  const looksLikeDiff =
    change.hasDiffPatch === true ||
    lines.some((line) => line.startsWith('+') || line.startsWith('-') || line.startsWith('@@'));
  return looksLikeDiff ? lines : [];
}

/**
 * A changed file in the stream: path, operation and counts, the first
 * eight available diff lines and, past eight, a reversible disclosure for
 * the rest. The diff scrolls inside the card in both axes, by keyboard
 * too, and Tab leads from it to its toggle and on through the conversation.
 */
export function FileChangeCard({
  change,
  itemKey,
  disclosure,
}: {
  change: FileChange;
  itemKey?: string;
  disclosure?: Disclosure;
}): React.ReactElement {
  const [expanded, setExpanded] = useDisclosure(disclosure, false);
  const diffId = useId();
  const allLines = visibleDiff(change);
  const inferredAdded = allLines.filter((line) => diffLineKind(line) === 'added').length;
  const inferredRemoved = allLines.filter((line) => diffLineKind(line) === 'removed').length;
  const added = change.addedLines ?? inferredAdded;
  const removed = change.removedLines ?? inferredRemoved;
  const label = fileChangeLabel(change.operation);
  const remaining = allLines.length - PREVIEW_DIFF_LINES;
  const lines = expanded ? allLines : allLines.slice(0, PREVIEW_DIFF_LINES);
  const shortPath = (path: string | undefined) => path?.split(/[\\/]/).slice(-2).join('/') ?? '';
  const summary = allLines.length === 0 ? changeSummary(change) : '';

  return (
    <article
      className="conversation__file-change"
      aria-label={`${label} ${change.path}`}
      data-item-key={itemKey}
    >
      <header className="conversation__file-change-header">
        <span className="conversation__file-change-path" title={change.path}>
          {change.oldPath ? `${shortPath(change.oldPath)} → ` : null}
          {shortPath(change.path)}
        </span>
        <span className="conversation__file-change-status">{label.toLocaleLowerCase()}</span>
        {added > 0 || removed > 0 ? (
          <span
            className="conversation__file-change-stats"
            aria-label={`${added} lines added, ${removed} lines removed`}
          >
            {added > 0 ? <span data-kind="added">+{added}</span> : null}
            {removed > 0 ? <span data-kind="removed">−{removed}</span> : null}
          </span>
        ) : null}
      </header>
      {lines.length > 0 ? (
        <div
          id={diffId}
          className="conversation__diff"
          role="region"
          aria-label={`Diff for ${change.path}`}
          tabIndex={0}
          data-local-scroll="diff"
          data-expanded={expanded}
        >
          {lines.map((line, index) => {
            const kind = diffLineKind(line);
            return (
              <div key={`${index}-${line}`} className="conversation__diff-line" data-kind={kind}>
                <span className="conversation__diff-marker" aria-hidden="true">
                  {kind === 'added' ? '+' : kind === 'removed' ? '−' : ' '}
                </span>
                <code>
                  {DIFF_MARKER_WORDS[kind] === '' ? null : (
                    <span className="sr-only">{DIFF_MARKER_WORDS[kind]}</span>
                  )}
                  {kind === 'added' || kind === 'removed' ? line.slice(1) : line}
                </code>
              </div>
            );
          })}
        </div>
      ) : summary !== '' ? (
        <p className="conversation__file-change-summary">{summary}</p>
      ) : null}
      {remaining > 0 ? (
        <button
          type="button"
          className="conversation__diff-expand"
          aria-expanded={expanded}
          aria-controls={diffId}
          data-focus-role="diff-toggle"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? 'Show less'
            : `Show ${String(remaining)} more ${remaining === 1 ? 'line' : 'lines'}`}
        </button>
      ) : null}
    </article>
  );
}
