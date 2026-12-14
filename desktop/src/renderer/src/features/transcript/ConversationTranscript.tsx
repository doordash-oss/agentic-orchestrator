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
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { TranscriptMessage } from '../../../../shared/ipc';
import { CopyIcon } from '../../components/icons';
import {
  AgenticoActivityMark,
  type AgenticoActivityState,
} from '../../components/AgenticoActivityMark';
import { HandoffMark } from '../../components/HandoffMark';
import { ConversationMarkdown } from './ConversationMarkdown';
import type { MarginMark } from './conversationMargin';
import {
  friendlyToolName,
  type ConversationItem,
  type ConversationNoticeTone,
  type DelegatedTask,
  type DelegatedTaskKind,
} from './conversation';

const NEAR_BOTTOM_PX = 40;
/** Scrolling within this distance of the top asks for earlier rows. */
const NEAR_TOP_PX = 160;

type VerdictOutcome = Extract<ConversationItem, { kind: 'verdict' }>['outcome'];

const VERDICT_MARKS: Readonly<Record<VerdictOutcome, string>> = {
  allowed: '✓',
  answered: '✓',
  denied: '✕',
  interrupted: '‖',
};

const NOTICE_MARKS: Readonly<Record<ConversationNoticeTone, string>> = {
  interrupted: '‖',
  failed: '✕',
  caveat: '!',
  neutral: '•',
};

/**
 * A row's disclosure held by the transcript's owner: `open` is the reader's
 * explicit choice (undefined until they make one).
 */
interface Disclosure {
  open: boolean | undefined;
  onOpenChange(open: boolean): void;
}

/** The disclosure's state: the owner's choice when controlled, else local state. */
function useDisclosure(
  disclosure: Disclosure | undefined,
  initial: boolean,
): [boolean, (open: boolean) => void] {
  const [local, setLocal] = useState(initial);
  if (disclosure === undefined) return [local, setLocal];
  return [disclosure.open ?? initial, disclosure.onOpenChange];
}

function Notice({
  item,
  disclosure,
}: {
  item: Extract<ConversationItem, { kind: 'notice' }>;
  disclosure?: Disclosure;
}) {
  const [expanded, setExpanded] = useDisclosure(disclosure, false);
  const summaryId = `${item.key}-summary`;
  return (
    <div className="conversation__notice-container" data-item-key={item.key}>
      <p className="conversation__notice" data-tone={item.tone}>
        <span className="conversation__notice-mark" aria-hidden="true">
          {NOTICE_MARKS[item.tone]}
        </span>
        <span className="conversation__notice-text">{item.text}</span>
        {item.summary !== undefined ? (
          <button
            type="button"
            className="conversation__notice-toggle"
            aria-expanded={expanded}
            aria-controls={summaryId}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'Hide summary' : 'Show summary'}
          </button>
        ) : null}
      </p>
      {item.summary !== undefined && expanded ? (
        <div id={summaryId} className="conversation__notice-summary">
          <ConversationMarkdown text={item.summary} />
          {item.summaryTruncated ? (
            <p className="conversation__notice-truncated">Summary truncated</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A quiet, hover-revealed control under each reply to copy its source text.
 * Writes through the main process: the renderer holds no clipboard permission.
 */
function CopyMessageButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="conversation__message-copy"
      aria-label={copied ? 'Copied' : 'Copy message'}
      title="Copy message"
      onClick={() => {
        void window.agentico.writeClipboardText(text).then(
          ({ ok }) => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          },
          () => undefined,
        );
      }}
    >
      <CopyIcon />
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

function ActivityClock({
  startedAt,
  lastActivityAt,
}: {
  startedAt?: string;
  lastActivityAt?: string;
}) {
  const [mountedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const start = startedAt === undefined ? mountedAt : Date.parse(startedAt);
  const last = lastActivityAt === undefined ? start : Date.parse(lastActivityAt);
  const elapsed = Math.max(
    0,
    Math.floor((now - (Number.isFinite(start) ? start : mountedAt)) / 1000),
  );
  const quiet = Math.max(0, Math.floor((now - (Number.isFinite(last) ? last : mountedAt)) / 1000));
  return (
    <span className="conversation__activity-time" aria-live="off">
      {formatDuration(elapsed)} elapsed
      {quiet >= 30 ? ` · No new update for ${formatDuration(quiet)}` : ''}
    </span>
  );
}

export function ActivityIndicator({
  labels,
  active,
  idleLabel,
  startedAt,
  lastActivityAt,
  mark,
  itemKey,
  disclosure,
}: {
  labels: string[];
  active: boolean;
  idleLabel: string;
  startedAt?: string;
  lastActivityAt?: string;
  mark?: ReactNode;
  itemKey?: string;
  disclosure?: Disclosure;
}) {
  const latest = labels.at(-1) ?? idleLabel;
  return (
    <div className="conversation__activity" data-active={active} data-item-key={itemKey}>
      <div className="conversation__activity-line" role={active ? 'status' : undefined}>
        {mark ??
          (active ? (
            <span className="conversation__thinking" aria-hidden="true">
              {Array.from({ length: 8 }, (_, index) => (
                <span key={index} />
              ))}
            </span>
          ) : (
            <span className="conversation__activity-mark" aria-hidden="true">
              ·
            </span>
          ))}
        <div className="conversation__activity-copy">
          <strong>{active ? 'Working' : 'Worked'}</strong>
          {active && latest !== '' ? <span title={latest}>{latest}</span> : null}
        </div>
      </div>
      {active ? <ActivityClock startedAt={startedAt} lastActivityAt={lastActivityAt} /> : null}
      {labels.length > 0 && (!active || labels.length > 1) ? (
        <details
          className="conversation__activity-history"
          {...(disclosure === undefined
            ? {}
            : {
                open: disclosure.open ?? false,
                onToggle: (event: React.SyntheticEvent<HTMLDetailsElement>) => {
                  const open = event.currentTarget.open;
                  if (open !== (disclosure.open ?? false)) disclosure.onOpenChange(open);
                },
              })}
        >
          <summary>
            {labels.length} activity {labels.length === 1 ? 'step' : 'steps'}
          </summary>
          <ol>
            {labels.map((label, index) => (
              <li key={`${index}:${label}`}>{label}</li>
            ))}
          </ol>
        </details>
      ) : null}
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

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

const TASK_STATE_LABELS: Readonly<Record<DelegatedTaskState, string>> = {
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

function groupSuffix(tasks: readonly DelegatedTask[]): string {
  if (groupState(tasks) === 'done') {
    const seconds = groupSeconds(tasks);
    return seconds === undefined ? '' : formatDuration(seconds);
  }
  return (['running', 'failed', 'cancelled', 'unknown'] as const)
    .flatMap((state) => {
      const count = tasks.filter((task) => task.state === state).length;
      if (count === 0) return [];
      return [state === 'unknown' ? `${count} without a final update` : `${count} ${state}`];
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
function TaskGroup({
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
              <li key={task.id}>
                <TaskLine task={task} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

interface ConversationTranscriptProps {
  items: ConversationItem[];
  /** True while the active agent is still working (drives the live spinner). */
  waiting: boolean;
  idleLabel: string;
  ariaLabel: string;
  assistantName?: string;
  className?: string;
  emptyState?: ReactNode;
  /** Status/loading/error rows rendered above the conversation. */
  status?: ReactNode;
  /** Interactive rows rendered after the newest turn (e.g. a pending question). */
  trailing?: ReactNode;
  /** Bump to force a scroll to the newest row (e.g. after sending a message). */
  pinToBottomToken?: number;
  /** Rows rendered directly above the first conversation row (e.g. a load-earlier status). */
  top?: ReactNode;
  /**
   * Called when the viewport scrolls within a threshold of the top, or when
   * the rows do not fill the viewport; the caller decides whether more exists.
   */
  onNearTop?(): void;
  /**
   * Holds the first visible row in place when rows are prepended above it,
   * or when rows above it change while the reader is not following. Also
   * enables `restore`, `onPositionChange` and `onReaderMove`.
   */
  anchorPrepend?: boolean;
  /** A remembered reading position to put back (see TranscriptRestore). */
  restore?: TranscriptRestore | null;
  /** The reader's position after a scroll, a restore, a resize or a pin to the bottom. */
  onPositionChange?(position: TranscriptReadingPosition): void;
  /** The reader moved the view themselves: wheel, touch, scroll keys or the scrollbar. */
  onReaderMove?(): void;
  /**
   * The reader's explicit disclosure choices by item key. Given together with
   * `onDisclosureChange`, every row's disclosure is controlled by the owner.
   */
  disclosures?: ReadonlyMap<string, boolean>;
  onDisclosureChange?(key: string, open: boolean): void;
  activityStartedAt?: string;
  lastActivityAt?: string;
  /** A stable per-turn mark; only an explicit successful outcome becomes a check. */
  liveActivity?: { key: string; state: AgenticoActivityState };
  /**
   * The live margin's marks by item key. When given, the rows read as one
   * column beside a 20 px gutter instead of chat bubbles.
   */
  margin?: ReadonlyMap<string, MarginMark>;
  /** The row whose mark draws the first-send summit, and when that began. */
  marginEcho?: { key: string; startedAt: number } | null;
  /**
   * Work is streaming: the live region holds its announcements until the
   * reply settles, so it is read once rather than chunk by chunk.
   */
  busy?: boolean;
}

/**
 * Where the reader is: following the newest row (within 40 px of the
 * bottom), or reading with `anchor` — the first visible row's item key and
 * its offset from the viewport top — at the top of the viewport.
 */
export interface TranscriptReadingPosition {
  follow: boolean;
  anchor: { key: string; offset: number } | null;
}

/**
 * A position the owner asks the transcript to take, once per token:
 * `hold` keeps it off the bottom until a position is chosen, `top` holds it
 * at the top (beside the earlier-page row) on every commit, `follow` pins it
 * to the newest row, and `anchor` puts the row with `key` at `offset` from
 * the viewport top. Pinning to the bottom (a send) releases the request.
 */
export type TranscriptRestore =
  | { token: number; mode: 'hold' | 'top' | 'follow' }
  | { token: number; mode: 'anchor'; key: string; offset: number };

interface ReadingAnchor {
  row: Element;
  key: string | null;
  offset: number;
  /** The container's scrollTop when captured; a change since means the view was scrolled. */
  scrollTop: number;
}

function rowKey(row: Element): string | null {
  return row.getAttribute('data-item-key');
}

function findRow(start: Element, key: string): Element | null {
  for (let row = start.nextElementSibling; row !== null; row = row.nextElementSibling) {
    if (rowKey(row) === key) return row;
  }
  return null;
}

function rowOffset(container: Element, row: Element): number {
  return row.getBoundingClientRect().top - container.getBoundingClientRect().top;
}

/**
 * The first visible row after the `start` marker and its offset from the
 * viewport top. An unkeyed row (the live activity line, trailing cards)
 * defers to the keyed row before it, so a remembered anchor is a content
 * identity whenever one exists.
 */
function captureReadingAnchor(container: HTMLElement, start: Element): ReadingAnchor | null {
  const viewportTop = container.getBoundingClientRect().top;
  let keyed: Element | null = null;
  for (let row = start.nextElementSibling; row !== null; row = row.nextElementSibling) {
    if (row instanceof HTMLElement && row.hidden) continue;
    if (row.getBoundingClientRect().bottom > viewportTop) {
      const chosen = rowKey(row) === null && keyed !== null ? keyed : row;
      return {
        row: chosen,
        key: rowKey(chosen),
        offset: chosen.getBoundingClientRect().top - viewportTop,
        scrollTop: container.scrollTop,
      };
    }
    if (rowKey(row) !== null) keyed = row;
  }
  return null;
}

/** Keys that scroll the focused transcript itself. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

type FileChange = NonNullable<TranscriptMessage['fileChange']>;
type DiffLineKind = 'added' | 'removed' | 'context' | 'meta';

/** Bounded cap on rendered diff lines; the rest collapses into a meta row. */
const MAX_DIFF_LINES = 8;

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
  const allLines = visibleDiff(change);
  const inferredAdded = allLines.filter((line) => diffLineKind(line) === 'added').length;
  const inferredRemoved = allLines.filter((line) => diffLineKind(line) === 'removed').length;
  const added = change.addedLines ?? inferredAdded;
  const removed = change.removedLines ?? inferredRemoved;
  const label = fileChangeLabel(change.operation);
  const lines = expanded ? allLines : allLines.slice(0, MAX_DIFF_LINES);
  const shortPath = (path: string | undefined) => path?.split(/[\\/]/).slice(-2).join('/') ?? '';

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
        <div className="conversation__diff" role="region" aria-label={`Diff for ${change.path}`}>
          {lines.map((line, index) => {
            const kind = diffLineKind(line);
            return (
              <div key={`${index}-${line}`} className="conversation__diff-line" data-kind={kind}>
                <span className="conversation__diff-marker" aria-hidden="true">
                  {kind === 'added' ? '+' : kind === 'removed' ? '−' : ' '}
                </span>
                <code>{kind === 'added' || kind === 'removed' ? line.slice(1) : line}</code>
              </div>
            );
          })}
        </div>
      ) : null}
      {allLines.length > MAX_DIFF_LINES ? (
        <button
          type="button"
          className="conversation__diff-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : `Show ${allLines.length - MAX_DIFF_LINES} more lines`}
        </button>
      ) : null}
    </article>
  );
}

/** One row's stroke in the live margin, or nothing when the row has none. */
function MarginSlot({ mark, echoStartedAt }: { mark?: MarginMark; echoStartedAt?: number }) {
  if (mark === undefined) return null;
  return (
    <HandoffMark
      className="conversation__margin"
      kind={mark.meet ? 'meet' : mark.voice}
      interrupted={mark.state === 'interrupted'}
      {...(echoStartedAt === undefined ? {} : { echoStartedAt })}
    />
  );
}

/** Shared conversational renderer for the supervisor and the current-run live preview. */
export function ConversationTranscript({
  items,
  waiting,
  idleLabel,
  ariaLabel,
  assistantName = 'Agentico',
  className,
  emptyState,
  status,
  trailing,
  pinToBottomToken,
  top,
  onNearTop,
  anchorPrepend = false,
  activityStartedAt,
  lastActivityAt,
  liveActivity,
  margin,
  marginEcho = null,
  busy = false,
  restore = null,
  onPositionChange,
  onReaderMove,
  disclosures,
  onDisclosureChange,
}: ConversationTranscriptProps) {
  const scrollRef = useRef<HTMLElement>(null);
  const rowsStartRef = useRef<HTMLSpanElement>(null);
  const stickToBottom = useRef(!anchorPrepend || restore === null || restore.mode === 'follow');
  const lastItem = items.at(-1);
  const runningTasks = items.flatMap((item) =>
    item.kind === 'tasks' ? item.tasks.filter((task) => task.state === 'running') : [],
  );
  const hasTrailing = trailing !== undefined && trailing !== null;
  const anchor = useRef<ReadingAnchor | null>(null);
  const previousFirstKey = useRef(items[0]?.key);
  const appliedRestore = useRef<number | null>(null);
  // A pin to the bottom (a send) outranks the restore request it interrupts.
  const releasedRestore = useRef<number | null>(null);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;
  const positionListener = useRef(onPositionChange);
  positionListener.current = onPositionChange;
  const pinnedToken = useRef(pinToBottomToken);

  const captureAnchor = useCallback(() => {
    anchor.current = null;
    const container = scrollRef.current;
    const start = rowsStartRef.current;
    if (!anchorPrepend || container === null || start === null) return;
    anchor.current = captureReadingAnchor(container, start);
  }, [anchorPrepend]);

  const reportPosition = useCallback(() => {
    const held = anchor.current;
    positionListener.current?.({
      follow: stickToBottom.current,
      anchor: held === null || held.key === null ? null : { key: held.key, offset: held.offset },
    });
  }, []);

  /** Moves the held anchor row back to its captured offset. */
  const realign = useCallback((container: HTMLElement, start: Element) => {
    const held = anchor.current;
    if (held === null) return;
    const row =
      (held.key === null ? null : findRow(start, held.key)) ??
      (held.row.isConnected ? held.row : null);
    if (row !== null) container.scrollTop += rowOffset(container, row) - held.offset;
  }, []);

  // After every commit: apply a pending restore request, otherwise keep the
  // reader's first visible row where it was when rows were prepended above
  // it, or when rows above it changed without the view being scrolled.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    const start = rowsStartRef.current;
    const firstKey = items[0]?.key;
    const prepended = firstKey !== previousFirstKey.current;
    previousFirstKey.current = firstKey;
    if (!anchorPrepend || container === null || start === null) return;
    const request = restore !== null && restore.token !== releasedRestore.current ? restore : null;
    if (request?.mode === 'top') {
      stickToBottom.current = false;
      container.scrollTop = 0;
      captureAnchor();
      return;
    }
    if (request !== null && appliedRestore.current !== request.token) {
      appliedRestore.current = request.token;
      stickToBottom.current = request.mode === 'follow';
      if (request.mode === 'follow') container.scrollTop = container.scrollHeight;
      if (request.mode === 'anchor') {
        const row = findRow(start, request.key);
        if (row !== null) container.scrollTop += rowOffset(container, row) - request.offset;
      }
      captureAnchor();
      if (request.mode !== 'hold') reportPosition();
      return;
    }
    const held = anchor.current;
    if (!stickToBottom.current && held !== null) {
      if (prepended || container.scrollTop === held.scrollTop) realign(container, start);
    }
    captureAnchor();
  });

  useEffect(() => {
    const element = scrollRef.current;
    if (element !== null && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [items, waiting, hasTrailing]);

  useEffect(() => {
    if (pinToBottomToken === undefined || pinToBottomToken === pinnedToken.current) return;
    pinnedToken.current = pinToBottomToken;
    stickToBottom.current = true;
    releasedRestore.current = restoreRef.current?.token ?? null;
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
    captureAnchor();
    reportPosition();
  }, [captureAnchor, pinToBottomToken, reportPosition]);

  // A resized viewport keeps a follower at the bottom and a reader on their row.
  useEffect(() => {
    if (!anchorPrepend) return;
    const onResize = (): void => {
      const container = scrollRef.current;
      const start = rowsStartRef.current;
      if (container === null || start === null) return;
      if (stickToBottom.current) container.scrollTop = container.scrollHeight;
      else realign(container, start);
      captureAnchor();
      reportPosition();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [anchorPrepend, captureAnchor, realign, reportPosition]);

  const readerMoved = (): void => {
    if (anchorPrepend) onReaderMove?.();
  };
  const disclosureFor = (key: string): Disclosure | undefined =>
    onDisclosureChange === undefined
      ? undefined
      : { open: disclosures?.get(key), onOpenChange: (open) => onDisclosureChange(key, open) };

  // Rows too few to scroll can never be scrolled near the top: ask at once.
  useEffect(() => {
    const element = scrollRef.current;
    if (
      onNearTop !== undefined &&
      element !== null &&
      element.scrollHeight <= element.clientHeight
    ) {
      onNearTop();
    }
  });

  return (
    <section
      ref={scrollRef}
      className={[
        'conversation__scroll',
        margin === undefined ? undefined : 'conversation--margin',
        className,
      ]
        .filter((name) => name !== undefined)
        .join(' ')}
      aria-label={ariaLabel}
      aria-live="polite"
      aria-busy={busy ? true : undefined}
      tabIndex={0}
      onScroll={(event) => {
        const element = event.currentTarget;
        stickToBottom.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_BOTTOM_PX;
        captureAnchor();
        if (anchorPrepend) reportPosition();
        if (onNearTop !== undefined && element.scrollTop <= NEAR_TOP_PX) onNearTop();
      }}
      onWheel={readerMoved}
      onTouchMove={readerMoved}
      onPointerDown={(event) => {
        // The scrollbar belongs to the container itself; a row's controls do not count.
        if (event.target === event.currentTarget) readerMoved();
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && SCROLL_KEYS.has(event.key)) readerMoved();
      }}
    >
      {status}
      {items.length === 0 && !waiting ? (emptyState ?? null) : null}
      {top}
      {anchorPrepend ? <span ref={rowsStartRef} hidden /> : null}
      {items.map((item, index) =>
        item.kind === 'message' ? (
          <article
            key={item.key}
            className="conversation__message"
            data-role={item.role}
            data-item-key={item.key}
            aria-label={item.role === 'user' ? 'You' : assistantName}
          >
            <MarginSlot
              mark={margin?.get(item.key)}
              echoStartedAt={marginEcho?.key === item.key ? marginEcho.startedAt : undefined}
            />
            {item.role === 'assistant' ? (
              <>
                <div className="conversation__markdown">
                  <ConversationMarkdown text={item.text} />
                </div>
                <CopyMessageButton text={item.text} />
              </>
            ) : item.text !== '' ? (
              <p>{item.text}</p>
            ) : null}
            {item.attachments !== undefined && item.attachments.length > 0 ? (
              <ol className="composer__chips conversation__attachments" aria-label="Attachments">
                {item.attachments.map((attachment, index) => (
                  <li
                    key={`${String(index)}:${attachment.name}`}
                    className="composer__chip"
                    data-kind={attachment.kind === 'image' ? 'image' : 'attachment'}
                  >
                    <span>
                      {attachment.kind === 'image' ? '🖼' : '📎'} {attachment.name}
                    </span>
                  </li>
                ))}
              </ol>
            ) : null}
            {item.footer !== undefined ? (
              <span className="conversation__message-footer">{item.footer}</span>
            ) : null}
          </article>
        ) : item.kind === 'auto-pick' ? (
          <article
            key={item.key}
            className="conversation__auto-pick"
            aria-label="Auto-picked response"
            data-item-key={item.key}
          >
            <p>{item.text}</p>
          </article>
        ) : item.kind === 'status' ? (
          <article
            key={item.key}
            className="conversation__status"
            role="status"
            data-item-key={item.key}
          >
            <span aria-hidden="true">✓</span>
            <p>{item.text}</p>
          </article>
        ) : item.kind === 'file-change' ? (
          <FileChangeCard
            key={item.key}
            change={item.change}
            itemKey={item.key}
            disclosure={disclosureFor(item.key)}
          />
        ) : item.kind === 'tasks' ? (
          <TaskGroup
            key={item.key}
            tasks={item.tasks}
            itemKey={item.key}
            disclosure={disclosureFor(item.key)}
          />
        ) : item.kind === 'verdict' ? (
          <p
            key={item.key}
            className="conversation__verdict"
            data-outcome={item.outcome}
            data-item-key={item.key}
          >
            <span className="conversation__verdict-mark" aria-hidden="true">
              {VERDICT_MARKS[item.outcome]}
            </span>
            <span className="conversation__verdict-text">{item.text}</span>
          </p>
        ) : item.kind === 'notice' ? (
          <Notice key={item.key} item={item} disclosure={disclosureFor(item.key)} />
        ) : liveActivity !== undefined &&
          liveActivity.state !== 'resting' &&
          index === items.length - 1 ? null : (
          <ActivityIndicator
            key={item.key}
            itemKey={item.key}
            disclosure={disclosureFor(item.key)}
            labels={item.labels}
            idleLabel={idleLabel}
            active={liveActivity === undefined && waiting && index === items.length - 1}
            startedAt={activityStartedAt}
            lastActivityAt={lastActivityAt}
          />
        ),
      )}
      {liveActivity !== undefined ? (
        <div key={liveActivity.key} hidden={liveActivity.state === 'resting'}>
          <ActivityIndicator
            labels={lastItem?.kind === 'activity' ? lastItem.labels : []}
            idleLabel={liveActivity.state === 'working' ? idleLabel : ''}
            active={liveActivity.state === 'working'}
            startedAt={activityStartedAt}
            lastActivityAt={lastActivityAt}
            mark={<AgenticoActivityMark state={liveActivity.state} />}
          />
        </div>
      ) : waiting && lastItem?.kind !== 'activity' ? (
        <ActivityIndicator
          labels={runningTasks.length > 0 ? [`waiting on ${taskCounts(runningTasks)}`] : []}
          startedAt={activityStartedAt}
          lastActivityAt={lastActivityAt}
          idleLabel={idleLabel}
          active
        />
      ) : null}
      {trailing}
    </section>
  );
}
