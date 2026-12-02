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
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { installAgenticoMock } from '../../test/agenticoMock';
import { installTranscriptLayout, viewportOffset } from '../../test/transcriptLayout';
import {
  ActivityIndicator,
  ConversationTranscript,
  FileChangeCard,
} from './ConversationTranscript';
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
    const diff = screen.getByRole('region', { name: 'Diff for README.md' });
    const added = diff.querySelectorAll('[data-kind="added"]');
    expect(added).toHaveLength(2);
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
    const diff = screen.getByRole('region', { name: 'Diff for phase-06/implement/progress.md' });
    expect(diff.querySelectorAll('[data-kind="added"]')).toHaveLength(5);
    expect(diff.querySelectorAll('[data-kind="removed"]')).toHaveLength(0);
  });

  it('caps oversized diffs and reports the hidden remainder', () => {
    const detail = Array.from({ length: 40 }, (_, i) => `+ line ${i + 1}`).join('\n');
    render(<FileChangeCard change={{ path: 'big.txt', operation: 'write', detail }} />);

    expect(screen.getByText('+40')).toBeVisible();
    const diff = screen.getByRole('region', { name: 'Diff for big.txt' });
    expect(diff.querySelectorAll('.conversation__diff-line')).toHaveLength(8);
    expect(screen.getByRole('button', { name: 'Show 32 more lines' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Show 32 more lines' }));
    expect(diff.querySelectorAll('.conversation__diff-line')).toHaveLength(40);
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
    expect(user.querySelector('strong')).toBeNull();

    const reply = screen.getByRole('article', { name: 'Supervisor' });
    expect(reply.querySelector('strong')).toHaveTextContent('Done.');
    expect(reply.querySelectorAll('li')).toHaveLength(2);
    expect(reply.querySelector('code')).toHaveTextContent('a.ts');
    expect(reply.querySelector('script')).toBeNull();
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

  it('folds tool activity into one quiet line', () => {
    render(
      <ConversationTranscript
        ariaLabel="Transcript"
        idleLabel="Idle"
        waiting={false}
        items={[{ kind: 'activity', key: 'act', labels: ['Using bash', 'Using read'] }]}
      />,
    );

    const line = screen.getByText('Worked').closest('.conversation__activity')!;
    expect(line).toHaveTextContent('Worked');
    expect(line.querySelector('.conversation__activity-copy')).toHaveTextContent(/^Worked$/);
    fireEvent.click(screen.getByText('2 activity steps'));
    expect(screen.getByText('Using bash')).toBeVisible();
    expect(screen.getByText('Using read')).toBeVisible();
    expect(line.querySelector('.conversation__thinking')).toBeNull();
    expect(line.querySelector('.conversation__activity-mark')).not.toBeNull();
  });

  it('keeps a single completed tool available in history without crowding the summary', () => {
    const { rerender } = render(
      <ActivityIndicator labels={['Using bash']} active idleLabel="Idle" />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('WorkingUsing bash');
    expect(screen.queryByText('1 activity step')).not.toBeInTheDocument();

    rerender(<ActivityIndicator labels={['Using bash']} active={false} idleLabel="Idle" />);
    const line = screen.getByText('Worked').closest('.conversation__activity')!;
    expect(line.querySelector('.conversation__activity-copy')).toHaveTextContent(/^Worked$/);
    fireEvent.click(screen.getByText('1 activity step'));
    expect(screen.getByText('Using bash')).toBeVisible();
  });
});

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
      expect(region.querySelector('[hidden]')).toBeNull();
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
  it('advances elapsed time and explains quiet periods without changing tool labels', () => {
    vi.useFakeTimers();
    try {
      const now = new Date('2026-10-08T12:00:00Z');
      vi.setSystemTime(now);
      const props = {
        labels: ['bash · Run tests'],
        idleLabel: 'Waiting',
        active: true,
        startedAt: now.toISOString(),
        lastActivityAt: now.toISOString(),
      };
      const view = render(<ActivityIndicator {...props} />);
      act(() => vi.advanceTimersByTime(31000));
      expect(screen.getByText(/31s elapsed/)).toHaveTextContent('No new update for 31s');
      view.rerender(
        <ActivityIndicator
          {...props}
          lastActivityAt={new Date().toISOString()}
          labels={['bash · Run tests', 'read · Inspect results']}
        />,
      );
      expect(screen.getByText('31s elapsed')).toBeVisible();
      expect(screen.queryByText(/No new update/)).toBeNull();
      view.rerender(<ActivityIndicator {...props} active={false} />);
      expect(screen.queryByText(/elapsed/)).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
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
    expect(screen.getByText('waiting on 1 agent · 1 command')).toBeInTheDocument();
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
      '1 cancelled · 2 without a final update',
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
