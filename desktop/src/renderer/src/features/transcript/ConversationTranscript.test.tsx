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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { installAgenticoMock } from '../../test/agenticoMock';
import { installTranscriptLayout, viewportOffset } from '../../test/transcriptLayout';
import { ActivityGroup, ConversationTranscript, FileChangeCard } from './ConversationTranscript';
import type { ActivityStep } from './activitySteps';
import type { ConversationItem, DelegatedTask } from './conversation';

afterEach(cleanup);

describe('FileChangeCard', () => {
  it('renders diff lines with added and removed markers', () => {
    render(
      <FileChangeCard
        change={{
          path: 'src/app.ts',
          operation: 'update',
          detail: '- const a = 1;\n+ const a = 2;\n+ const b = 3;',
        }}
      />,
    );

    expect(screen.getByLabelText('Updated src/app.ts')).toBeVisible();
    expect(screen.getByText('+2')).toBeVisible();
    expect(screen.getByText('−1')).toBeVisible();
    const diff = screen.getByRole('region', { name: 'Diff for src/app.ts' });
    expect(diff).toHaveTextContent('const a = 2;');
    expect(diff).toHaveTextContent('const b = 3;');
  });

  it('renders every line of a write as added content', () => {
    render(
      <FileChangeCard
        change={{
          path: 'README.md',
          operation: 'write',
          detail: '+ # Title\n+ First paragraph.',
        }}
      />,
    );

    expect(screen.getByLabelText('Created README.md')).toBeVisible();
    expect(screen.getByText('+2')).toBeVisible();
  });

  it('renders raw created markdown bullet content as additions', () => {
    render(
      <FileChangeCard
        change={{
          path: 'phase-06/implement/progress.md',
          operation: 'write',
          detail:
            '## Iteration Handoff\n\n### Completed this iteration\n- Extracted helper\n- Added regression coverage',
        }}
      />,
    );

    expect(screen.getByLabelText('Created phase-06/implement/progress.md')).toBeVisible();
    expect(screen.getByText('+5')).toBeVisible();
    expect(screen.queryByText('−2')).not.toBeInTheDocument();
  });

  it('caps oversized diffs and reports the hidden remainder', async () => {
    const user = userEvent.setup();
    const detail = Array.from({ length: 40 }, (_, i) => `+ line ${i + 1}`).join('\n');
    render(<FileChangeCard change={{ path: 'big.txt', operation: 'write', detail }} />);

    expect(screen.getByText('+40')).toBeVisible();
    const diff = screen.getByRole('region', { name: 'Diff for big.txt' });
    expect(within(diff).getByText('line 8')).toBeVisible();
    expect(within(diff).queryByText('line 9')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show 32 more lines' }));
    expect(within(diff).getByText('line 40')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show less' }));
    expect(within(diff).queryByText('line 9')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show 32 more lines' })).toBeVisible();
  });

  it('keeps the header without a diff body for placeholder details', () => {
    render(
      <FileChangeCard
        change={{ path: 'src/app.ts', operation: 'update', detail: 'Captured from tool usage.' }}
      />,
    );

    expect(screen.getByLabelText('Updated src/app.ts')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Diff for src/app.ts' })).not.toBeInTheDocument();
  });
});

describe('conversation turns', () => {
  it('renders assistant replies as markdown and user messages verbatim', () => {
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        assistantName="Supervisor"
        items={[
          { kind: 'message', key: 'u', role: 'user', text: 'Run **everything**' },
          {
            kind: 'message',
            key: 'a',
            role: 'assistant',
            text: '**Done.** Two files changed:\n\n- `a.ts`\n- `b.ts`\n\n<script>alert(1)</script>',
          },
        ]}
      />,
    );

    const user = screen.getByRole('article', { name: 'You' });
    expect(user).toHaveTextContent('Run **everything**');
    expect(within(user).queryByRole('strong')).toBeNull();

    const reply = screen.getByRole('article', { name: 'Supervisor' });
    expect(within(reply).getByRole('strong')).toHaveTextContent('Done.');
    expect(
      within(reply)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['a.ts', 'b.ts']);
    expect(within(reply).getAllByRole('code')[0]).toHaveTextContent('a.ts');
    expect(reply).toHaveTextContent('<script>alert(1)</script>');
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeInTheDocument();
  });

  it('copies a reply through the main-process clipboard', async () => {
    const { api } = installAgenticoMock();
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        items={[{ kind: 'message', key: 'a', role: 'assistant', text: '**Done.**' }]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));

    expect(api.writeClipboardText).toHaveBeenCalledWith('**Done.**');
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('folds a run of tools into one disclosure that recaps the kinds of work', async () => {
    const user = userEvent.setup();
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        items={[{ kind: 'activity', key: 'act', steps: steps('command', 'read', 'command') }]}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Ran commands and read files 3 steps' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('step 1')).not.toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('list', { name: 'Steps' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['step 0', 'step 1', 'step 2']);
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveFocus();
  });

  it('counts a single live call as one step and names the action, never its command', () => {
    render(
      <ActivityGroup
        steps={[{ key: '1:0', label: 'bash · rm -rf build', kind: 'command' }]}
        active
        idleLabel="Idle"
      />,
    );
    expect(screen.getByRole('button', { name: 'Running a command 1 step' })).toBeVisible();
    expect(screen.getByText('bash · rm -rf build')).not.toBeVisible();
  });

  it('shows no step and no content for a hidden-reasoning-only run', () => {
    const { container } = render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        items={[{ kind: 'activity', key: 'act', steps: [] }]}
      />,
    );
    expect(container.querySelector('.conversation__activity')).toBeNull();
  });
});

function steps(...kinds: ActivityStep['kind'][]): ActivityStep[] {
  return kinds.map((kind, index) => ({
    key: `${String(index)}:0`,
    label: `step ${String(index)}`,
    kind,
  }));
}

function rows(from: number, to: number): ConversationItem[] {
  return Array.from({ length: to - from + 1 }, (_, offset) => ({
    kind: 'message' as const,
    key: `message-${String(from + offset)}:0`,
    role: 'assistant' as const,
    text: `Row ${String(from + offset)}`,
  }));
}

function article(text: string): HTMLElement {
  return screen.getByText(text).closest('article')!;
}

describe('ConversationTranscript', () => {
  const isTranscript = (element: Element): boolean =>
    element.getAttribute('aria-label') === 'Transcript';

  it('renders the top slot above the first row', () => {
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        items={rows(1, 2)}
        top={<p>Loading earlier messages…</p>}
      />,
    );
    const region = screen.getByRole('region', { name: 'Transcript' });
    const texts = [...region.querySelectorAll('p')].map((node) => node.textContent);
    expect(texts).toEqual(['Loading earlier messages…', 'Row 1', 'Row 2']);
  });

  it('holds the first visible row at its viewport offset when rows are prepended', () => {
    const restore = installTranscriptLayout(isTranscript);
    try {
      const props = { ariaLabel: 'Transcript', idleLabel: 'Idle', waiting: false } as const;
      const { rerender } = render(
        <ConversationTranscript {...props} items={rows(10, 30)} anchorPrepend />,
      );
      const region = screen.getByRole('region', { name: 'Transcript' });
      region.scrollTop = 120;
      fireEvent.scroll(region);
      const before = viewportOffset(article('Row 12'));
      expect(before).toBeLessThanOrEqual(0);

      rerender(<ConversationTranscript {...props} items={rows(1, 30)} anchorPrepend />);

      expect(viewportOffset(article('Row 12'))).toBe(before);
      expect(region.scrollTop).toBe(120 + 9 * 50);
    } finally {
      restore();
    }
  });

  it('holds the visible step of an open run an earlier page extends from the front', () => {
    const restore = installTranscriptLayout(isTranscript);
    try {
      const step = (seq: number): ActivityStep => ({
        key: `${String(seq)}:0`,
        label: `Running reading-step ${String(seq)}`,
        kind: 'command',
      });
      const run = (first: number): ConversationItem => ({
        kind: 'activity',
        key: `activity-${String(first)}:0`,
        steps: Array.from({ length: 304 - first }, (_, index) => step(first + index)),
      });
      const tail = rows(304, 320);
      const props = { ariaLabel: 'Transcript', idleLabel: 'Idle', waiting: false } as const;
      // The owner keeps the reader's choice under the key it was made on.
      const disclosures = new Map([['activity-301:0', true]]);
      const onDisclosureChange = vi.fn();
      const { rerender } = render(
        <ConversationTranscript
          {...props}
          items={[run(301), ...tail]}
          anchorPrepend
          disclosures={disclosures}
          onDisclosureChange={onDisclosureChange}
        />,
      );
      const region = screen.getByRole('region', { name: 'Transcript' });
      const part = (seq: number): Element =>
        region.querySelector(`[data-anchor-part="step:${String(seq)}:0"]`)!;
      region.scrollTop = 0;
      fireEvent.scroll(region);
      const before = viewportOffset(part(303));

      rerender(
        <ConversationTranscript
          {...props}
          items={[...rows(290, 295), run(296), ...tail]}
          anchorPrepend
          disclosures={disclosures}
          onDisclosureChange={onDisclosureChange}
        />,
      );

      expect(screen.getByRole('button', { name: /8 steps/ })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      expect(viewportOffset(part(303))).toBe(before);
    } finally {
      restore();
    }
  });

  it('restores a remembered step and a scrolled frame inside its row', () => {
    const restore = installTranscriptLayout(isTranscript);
    try {
      const run: ConversationItem = {
        kind: 'activity',
        key: 'activity-20:0',
        steps: [20, 21, 22].map((seq) => ({
          key: `${String(seq)}:0`,
          label: `Running step ${String(seq)}`,
          kind: 'command' as const,
        })),
      };
      const table: ConversationItem = {
        kind: 'message',
        key: 'message-23:0',
        role: 'assistant',
        text: '| a | b |\n| --- | --- |\n| 1 | 2 |',
      };
      const items = [...rows(1, 19), run, table, ...rows(24, 40)];
      const disclosures = new Map([['activity-20:0', true]]);
      render(
        <ConversationTranscript
          ariaLabel="Transcript"
          idleLabel="Idle"
          waiting={false}
          items={items}
          anchorPrepend
          disclosures={disclosures}
          onDisclosureChange={vi.fn()}
          restore={{
            token: 1,
            mode: 'anchor',
            key: 'activity-20:0',
            offset: -40,
            part: 'step:22:0',
            partOffset: 6,
            local: [{ key: 'message-23:0', index: 0, left: 120, top: 0 }],
          }}
        />,
      );
      const region = screen.getByRole('region', { name: 'Transcript' });
      const step = region.querySelector('[data-anchor-part="step:22:0"]')!;
      // The step itself lands where it was, not merely its row.
      expect(viewportOffset(step)).toBe(6);
      const frame = region.querySelector<HTMLElement>(
        '[data-item-key="message-23:0"] [data-local-scroll]',
      )!;
      expect(frame.scrollLeft).toBe(120);
    } finally {
      restore();
    }
  });

  it('leaves the scroll position alone without prepend anchoring', () => {
    const restore = installTranscriptLayout(isTranscript);
    try {
      const props = { ariaLabel: 'Transcript', idleLabel: 'Idle', waiting: false } as const;
      const { rerender } = render(<ConversationTranscript {...props} items={rows(10, 30)} />);
      const region = screen.getByRole('region', { name: 'Transcript' });
      region.scrollTop = 120;
      fireEvent.scroll(region);

      rerender(<ConversationTranscript {...props} items={rows(1, 30)} />);

      expect(region.scrollTop).toBe(120);
    } finally {
      restore();
    }
  });

  it('asks for earlier rows when scrolled near the top, and not further down', () => {
    const restore = installTranscriptLayout(isTranscript);
    try {
      const onNearTop = vi.fn();
      render(
        <ConversationTranscript
          ariaLabel="Transcript"
          idleLabel="Idle"
          waiting={false}
          items={rows(1, 40)}
          onNearTop={onNearTop}
        />,
      );
      const region = screen.getByRole('region', { name: 'Transcript' });
      onNearTop.mockClear();
      region.scrollTop = 1200;
      fireEvent.scroll(region);
      expect(onNearTop).not.toHaveBeenCalled();
      region.scrollTop = 40;
      fireEvent.scroll(region);
      expect(onNearTop).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('asks for earlier rows when the rows do not fill the viewport', () => {
    const onNearTop = vi.fn();
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        items={rows(1, 2)}
        onNearTop={onNearTop}
      />,
    );
    expect(onNearTop).toHaveBeenCalled();
  });
});

describe('long running activity', () => {
  it('shows one labelled turn time from the send and the quiet cue, never a mount-time clock', () => {
    vi.useFakeTimers();
    try {
      const sent = new Date('2026-10-08T12:00:00Z');
      vi.setSystemTime(new Date(sent.getTime() + 5000));
      const props = {
        steps: steps('command'),
        idleLabel: 'Waiting',
        active: true,
        turnClock: true,
        startedAt: sent.toISOString(),
        lastActivityAt: sent.toISOString(),
      };
      const view = render(<ActivityGroup {...props} />);
      const clock = () => document.querySelector('.conversation__activity-time');
      expect(clock()).toHaveTextContent('Turn time 5s');
      act(() => vi.advanceTimersByTime(26000));
      expect(clock()).toHaveTextContent('Turn time 31s · No new update for 31s');
      view.rerender(
        <ActivityGroup
          {...props}
          lastActivityAt={new Date().toISOString()}
          steps={steps('command', 'read')}
        />,
      );
      expect(clock()).toHaveTextContent(/^Turn time 31s$/);
      // A remount keeps counting from the send.
      view.unmount();
      render(<ActivityGroup {...props} />);
      expect(clock()).toHaveTextContent('Turn time 31s');
      cleanup();
      render(<ActivityGroup {...props} startedAt={undefined} />);
      expect(clock()).toBeNull();
      cleanup();
      render(<ActivityGroup {...props} active={false} />);
      expect(clock()).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });
});

describe('the live activity mark', () => {
  const history: ConversationItem[] = [
    { kind: 'message', key: 'u1', role: 'user', text: 'First question' },
    { kind: 'activity', key: 'act1', steps: steps('read') },
    { kind: 'message', key: 'a1', role: 'assistant', text: 'First answer' },
    { kind: 'message', key: 'u2', role: 'user', text: 'Second question' },
    { kind: 'activity', key: 'act2', steps: steps('command') },
  ];
  const marks = () => document.querySelectorAll('svg.turn-activity-mark');
  it('settles to a check on the latest completed turn only, with words for the state', () => {
    const view = render(
      <ConversationTranscript
        items={history}
        waiting
        idleLabel="Working through your message"
        ariaLabel="Conversation"
        liveActivity={{ key: 'turn-2', state: 'working' }}
      />,
    );
    expect(marks()).toHaveLength(1);
    expect(marks()[0]).toHaveAttribute('data-state', 'working');
    const ridges = marks()[0]!.querySelectorAll('path');
    expect(ridges).toHaveLength(2);
    const working = Array.from(ridges, (path) => path.getAttribute('d'));
    // The words carry the state; the mark itself stays silent.
    expect(marks()[0]).toHaveAttribute('aria-hidden', 'true');
    const live = marks()[0]!.closest('.conversation__activity')!;
    expect(live).toHaveTextContent('Running a command');

    view.rerender(
      <ConversationTranscript
        items={history}
        waiting={false}
        idleLabel="Working through your message"
        ariaLabel="Conversation"
        liveActivity={{ key: 'turn-2', state: 'complete' }}
      />,
    );
    expect(marks()).toHaveLength(1);
    expect(marks()[0]).toHaveAttribute('data-state', 'complete');
    // The same paths morph rather than remounting with the final reply.
    const check = marks()[0]!.querySelectorAll('path');
    expect(check[0]).toBe(ridges[0]);
    expect(check[1]).toBe(ridges[1]);
    expect(Array.from(check, (path) => path.getAttribute('d'))).not.toEqual(working);
    // The earlier turn's run keeps its still, unmarked line.
    expect(document.querySelectorAll('svg.turn-activity-mark[data-state="complete"]')).toHaveLength(
      1,
    );
    expect(document.querySelector('[data-item-key="act1"] svg.turn-activity-mark')).toBeNull();
    // No new focus target appears with the state change.
    expect(marks()[0]!.closest('[tabindex]')).toBe(document.querySelector('.conversation__scroll'));
  });
});

describe('delegated tasks', () => {
  const renderTasks = (tasks: DelegatedTask[], waiting = false) =>
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={waiting}
        items={[{ kind: 'tasks', key: 'tasks', tasks }]}
      />,
    );
  const command = (id: string, description: string, seconds: number): DelegatedTask => ({
    id,
    kind: 'command',
    state: 'done',
    description,
    summary: description,
    startedAt: '2026-12-02T10:00:00Z',
    finishedAt: new Date(Date.parse('2026-12-02T10:00:00Z') + seconds * 1000).toISOString(),
  });

  it('folds a settled group to one summary line that expands on demand', () => {
    renderTasks([
      command('a', 'Run full task lint', 100),
      command('b', 'export PATH=$HOME/bin:$PATH\ngo build ./...', 192),
    ]);

    const group = screen.getByRole('region', { name: 'Delegated tasks' });
    const toggle = screen.getByRole('button', { name: /2 commands/ });
    expect(toggle).toHaveTextContent('Completed2 commands3m 12s');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Run full task lint')).not.toBeVisible();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Run full task lint')).toBeVisible();
    // A summary that restates the description is not printed twice.
    expect(screen.getAllByText('Run full task lint')).toHaveLength(1);
    const shell = screen.getByText('export PATH=$HOME/bin:$PATH');
    expect(shell).toHaveAttribute('data-shell', 'true');
    expect(shell).toHaveAttribute('title', 'export PATH=$HOME/bin:$PATH\ngo build ./...');
    expect(group).toHaveTextContent('1m 40s');
  });

  it('keeps a live group open with each agent on one line', () => {
    renderTasks(
      [
        {
          id: 'a',
          kind: 'agent',
          state: 'running',
          description: 'Explore auth interceptors',
          lastTool: 'Read',
          lastPath: 'internal/interceptors/client_access.go',
          toolUses: 14,
        },
        {
          id: 'b',
          kind: 'agent',
          state: 'done',
          description: 'Audit fixtures',
          toolUses: 6,
          totalTokens: 12_400,
          durationMs: 40_000,
        },
        { id: 'c', kind: 'command', state: 'running', description: 'task lint' },
      ],
      true,
    );

    expect(screen.getByRole('status', { name: 'Delegated tasks' })).toBeVisible();
    expect(screen.getByRole('button', { name: /2 agents · 1 command/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByText('read interceptors/client_access.go')).toBeVisible();
    expect(screen.getByText('14 tools')).toBeVisible();
    expect(screen.getByText('6 tools · 12.4k tok · 40s')).toBeVisible();
    expect(screen.getByText('Waiting on 1 agent · 1 command')).toBeInTheDocument();
  });

  it('trims a failure summary that restates the command to its closing note', () => {
    renderTasks([
      {
        ...command('a', 'go test ./internal/server/...', 95),
        state: 'failed',
        summary: 'Background command "go test ./internal/server/..." failed (exit code 1)',
      },
    ]);

    const group = screen.getByRole('region', { name: 'Delegated tasks' });
    expect(group).toHaveTextContent('FailedCommandgo test ./internal/server/...exit code 11m 35s');
  });

  it('names every unsettled state in the summary line', () => {
    renderTasks([
      { id: 'a', kind: 'agent', state: 'cancelled', description: 'Inspect a path' },
      { id: 'b', kind: 'agent', state: 'unknown', description: 'Review the screen' },
      { id: 'c', kind: 'command', state: 'unknown', description: 'npm test' },
    ]);

    expect(screen.getByRole('button', { name: /2 agents · 1 command/ })).toHaveTextContent(
      '1 cancelled · 2 No final update',
    );
  });

  it('renders a single task as one line led by its kind', () => {
    renderTasks([
      {
        id: 'a',
        kind: 'agent',
        state: 'failed',
        description: 'Map API surface',
        summary: 'Timed out',
      },
    ]);

    expect(screen.queryByRole('button')).toBeNull();
    const group = screen.getByRole('region', { name: 'Delegated tasks' });
    expect(group).toHaveTextContent('FailedAgentMap API surfaceTimed out');
  });
});
