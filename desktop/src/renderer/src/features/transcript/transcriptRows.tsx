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
 * Reading rows of the shared transcript: one run of tools folded to a
 * line, a notice, and the per-reply copy control. A row's disclosure is
 * the owner's when controlled, else local, and each row carries
 * `data-item-key` so the transcript can hold it in place.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRightIcon, CopyIcon } from '../../components/icons';
import { ConversationMarkdown } from './ConversationMarkdown';
import { activityRecap, currentAction, stepCount, type ActivityStep } from './activitySteps';
import type { ConversationItem, ConversationNoticeTone } from './conversation';

/**
 * A row's disclosure held by the transcript's owner: `open` is the reader's
 * explicit choice (undefined until they make one).
 */
export interface Disclosure {
  open: boolean | undefined;
  onOpenChange(open: boolean): void;
}

/** The disclosure's state: the owner's choice when controlled, else local state. */
export function useDisclosure(
  disclosure: Disclosure | undefined,
  initial: boolean,
): [boolean, (open: boolean) => void] {
  const [local, setLocal] = useState(initial);
  if (disclosure === undefined) return [local, setLocal];
  return [disclosure.open ?? initial, disclosure.onOpenChange];
}

const NOTICE_MARKS: Readonly<Record<ConversationNoticeTone, string>> = {
  interrupted: '‖',
  failed: '✕',
  caveat: '!',
  neutral: '•',
};

export function Notice({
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
            data-focus-role="notice-toggle"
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

export const COPY_LABELS = {
  idle: 'Copy message',
  copied: 'Copied',
  failed: "Couldn't copy",
} as const;

type CopyFeedback = keyof typeof COPY_LABELS;

/**
 * A quiet control under each reply, revealed on hover and focus, that
 * copies the reply's Markdown as it stands. Writes through the main
 * process (the renderer holds no clipboard permission) and says success or
 * a recoverable failure once; activating it again retries.
 */
export function CopyMessageButton({ text }: { text: string }) {
  const [feedback, setFeedback] = useState<CopyFeedback>('idle');
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const settle = (next: Exclude<CopyFeedback, 'idle'>): void => {
    setFeedback(next);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFeedback('idle'), next === 'copied' ? 1600 : 4000);
  };
  return (
    <>
      <button
        type="button"
        className="conversation__message-copy"
        aria-label={COPY_LABELS[feedback]}
        title={COPY_LABELS.idle}
        data-feedback={feedback}
        data-focus-role="copy"
        onClick={() => {
          void window.agentico.writeClipboardText(text).then(
            ({ ok }) => settle(ok ? 'copied' : 'failed'),
            () => settle('failed'),
          );
        }}
      >
        <CopyIcon />
        <span>{feedback === 'idle' ? 'Copy' : COPY_LABELS[feedback]}</span>
      </button>
      <span className="sr-only" role="status">
        {feedback === 'idle' ? '' : COPY_LABELS[feedback]}
      </span>
    </>
  );
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** How long a live line may sit without news before it says so. */
const QUIET_AFTER_S = 30;

/**
 * The live run's clock. As a turn clock it counts from the turn's send and
 * shows only when that time is known, so a remount never restarts it;
 * otherwise (the feature preview) it counts from when the line appeared.
 */
function ActivityClock({
  startedAt,
  lastActivityAt,
  turnClock,
}: {
  startedAt?: string;
  lastActivityAt?: string;
  turnClock: boolean;
}) {
  const [mountedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const parsedStart = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  const known = Number.isFinite(parsedStart);
  if (turnClock && !known) return null;
  const start = known ? parsedStart : mountedAt;
  const parsedLast = lastActivityAt === undefined ? Number.NaN : Date.parse(lastActivityAt);
  const last = Number.isFinite(parsedLast) ? parsedLast : start;
  const elapsed = Math.max(0, Math.floor((now - start) / 1000));
  const quiet = Math.max(0, Math.floor((now - last) / 1000));
  const quietCue = quiet >= QUIET_AFTER_S ? ` · No new update for ${formatDuration(quiet)}` : '';
  return (
    <span className="conversation__activity-time" aria-live="off">
      {turnClock ? (
        <>
          <span className="conversation__activity-time-label">Turn time </span>
          {formatDuration(elapsed)}
        </>
      ) : (
        `${formatDuration(elapsed)} elapsed`
      )}
      {quietCue}
    </span>
  );
}

/** The line's words for a finished turn with no visible step to name. */
export const ACTIVITY_DONE = 'Done';

/**
 * One run of consecutive tools as a single folded line in the reading
 * column. While live it names the newest step's action in plain language
 * with the step count and the turn's clock; once finished it recaps the
 * kinds of work. Paths and commands live only in the ordered steps that
 * open beneath it. Hidden reasoning is never a step.
 */
export function ActivityGroup({
  steps,
  active,
  idleLabel,
  startedAt,
  lastActivityAt,
  turnClock = false,
  mark,
  itemKey,
  disclosure,
}: {
  steps: readonly ActivityStep[];
  active: boolean;
  idleLabel: string;
  startedAt?: string;
  lastActivityAt?: string;
  turnClock?: boolean;
  mark?: ReactNode;
  itemKey?: string;
  disclosure?: Disclosure;
}) {
  const [open, setOpen] = useDisclosure(disclosure, false);
  const listId = useId();
  const summary = active
    ? currentAction(steps) || idleLabel
    : activityRecap(steps) || idleLabel || ACTIVITY_DONE;
  // An earlier page can extend the run from the front and so rename it;
  // its steps' run keys stay aliases for a remembered position or choice.
  const aliases =
    itemKey === undefined || steps.length === 0
      ? undefined
      : steps.map((step) => `activity-${step.key}`).join(' ');
  return (
    <div
      className="conversation__activity"
      data-active={active}
      data-item-key={itemKey}
      data-item-aliases={aliases}
    >
      <div className="conversation__activity-line">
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
        {steps.length > 0 ? (
          <button
            type="button"
            className="conversation__activity-toggle"
            aria-expanded={open}
            aria-controls={listId}
            data-focus-role="activity-toggle"
            onClick={() => setOpen(!open)}
          >
            <span className="conversation__activity-summary">{summary}</span>{' '}
            <span className="conversation__activity-count">{stepCount(steps.length)}</span>
            <ChevronRightIcon className="conversation__activity-chevron" />
          </button>
        ) : (
          <span className="conversation__activity-summary">{summary}</span>
        )}
        {active ? (
          <ActivityClock
            startedAt={startedAt}
            lastActivityAt={lastActivityAt}
            turnClock={turnClock}
          />
        ) : null}
      </div>
      {steps.length > 0 ? (
        <ol id={listId} className="conversation__activity-steps" aria-label="Steps" hidden={!open}>
          {steps.map((step) => (
            <li key={step.key} data-anchor-part={`step:${step.key}`}>
              <span>{step.label}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
