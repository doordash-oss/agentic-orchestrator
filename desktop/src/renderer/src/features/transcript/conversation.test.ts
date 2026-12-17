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

import { describe, expect, it } from 'vitest';
import type { TranscriptMessage } from '../../../../shared/ipc';
import {
  MAX_TRANSCRIPT_MESSAGES,
  activityLabel,
  buildConversation,
  friendlyToolName,
  messageKey,
  reconcileMessages,
} from './conversation';

function row(
  overrides: Partial<TranscriptMessage> & Pick<TranscriptMessage, 'index'>,
): TranscriptMessage {
  return { role: 'assistant', type: 'text', ...overrides };
}

describe('friendlyToolName', () => {
  it('humanizes snake_case and camelCase tool names', () => {
    expect(friendlyToolName('Read')).toBe('read');
    expect(friendlyToolName('run_command')).toBe('run command');
    expect(friendlyToolName('WebSearch')).toBe('web search');
  });
});

describe('activityLabel', () => {
  it('suppresses machinery rows', () => {
    for (const type of ['usage_update', 'success', 'result', 'system', 'prompt']) {
      expect(activityLabel(row({ index: 0, type }))).toBeNull();
    }
  });

  it('labels redacted tool rows with the sanitized tool name', () => {
    expect(
      activityLabel(row({ index: 0, type: 'tool_progress', tool: 'Bash', redacted: true })),
    ).toBe('Using bash');
    expect(
      activityLabel(
        row({ index: 1, type: 'task_progress', redacted: true, task: { lastToolName: 'Read' } }),
      ),
    ).toBe('Using read');
  });

  it('labels tool_progress rows with their summary like tool_use rows', () => {
    expect(
      activityLabel(
        row({
          index: 0,
          type: 'tool_progress',
          tool: 'Read',
          redacted: true,
          toolCall: { summary: 'README.md' },
        }),
      ),
    ).toBe('read · README.md');
    expect(
      activityLabel(
        row({ index: 1, type: 'tool_use', tool: 'Read', toolCall: { summary: 'README.md' } }),
      ),
    ).toBe('read · README.md');
  });

  it('returns a label-less activity for hidden reasoning without exposing text', () => {
    expect(
      activityLabel(row({ index: 0, type: 'thinking', text: 'secret chain of thought' })),
    ).toBe('');
    expect(activityLabel(row({ index: 1, type: 'text', redacted: true, text: 'redacted' }))).toBe(
      '',
    );
  });

  it('reads a filename from read rows', () => {
    expect(activityLabel(row({ index: 0, type: 'read', text: 'src/main/README.md' }))).toBe(
      'Reading README.md',
    );
  });
});

describe('buildConversation', () => {
  it('keeps automatic-review status records visible in transcript order', () => {
    const items = buildConversation([
      row({ index: 0, type: 'text', text: 'Running the focused test.' }),
      row({
        index: 1,
        role: 'system',
        type: 'status',
        text: 'Auto-approved Bash: go test ./internal/permission',
        locallyAppended: true,
      }),
      row({ index: 2, type: 'tool_use', tool: 'Bash' }),
    ]);

    expect(items).toEqual([
      {
        kind: 'message',
        key: 'message-0:0',
        role: 'assistant',
        text: 'Running the focused test.',
      },
      {
        kind: 'status',
        key: 'status-1:0',
        text: 'Auto-approved Bash: go test ./internal/permission',
      },
      {
        kind: 'activity',
        key: 'activity-2:0',
        steps: [{ key: '2:0', label: 'Using bash', kind: 'command' }],
      },
    ]);
  });

  it('renders assistant text and hides system/usage rows', () => {
    const items = buildConversation([
      row({ index: 0, type: 'usage_update' }),
      row({ index: 1, type: 'tool_use', tool: 'Read', text: 'src/app.ts' }),
      row({ index: 2, type: 'text', text: 'Here is what I found.' }),
    ]);
    expect(items).toEqual([
      {
        kind: 'activity',
        key: 'activity-1:0',
        steps: [{ key: '1:0', label: 'Using read', kind: 'read' }],
      },
      { kind: 'message', key: 'message-2:0', role: 'assistant', text: 'Here is what I found.' },
    ]);
  });

  it('suppresses an assistant question that starts with the pending structured prompt', () => {
    const items = buildConversation(
      [
        row({
          index: 0,
          text: [
            'Which direction should this project take?',
            '1. Harden the review pipeline [confidence: 0.84]',
            '2. Build user-facing features [confidence: 0.61]',
          ].join('\n'),
        }),
        row({ index: 1, text: 'I will wait for your response.' }),
      ],
      {
        mode: 'assistant-only',
        suppressQuestion: {
          prompt: 'Which direction should this project take?',
          optionLabels: ['Harden the review pipeline', 'Build user-facing features'],
        },
      },
    );

    expect(items).toEqual([
      {
        kind: 'message',
        key: 'message-1:0',
        role: 'assistant',
        text: 'I will wait for your response.',
      },
    ]);
  });

  it('requires a confidence marker and at least two option labels for a non-prefix match', () => {
    const suppressQuestion = {
      prompt: 'Which direction should this project take?',
      optionLabels: [
        'Harden the review pipeline',
        'Build user-facing features',
        'Improve documentation',
      ],
    };
    const items = buildConversation(
      [
        row({
          index: 0,
          text: 'Please choose:\nHarden the review pipeline [confidence: 0.84]\nBuild user-facing features',
        }),
        row({
          index: 1,
          text: 'One option was Harden the review pipeline [confidence: 0.84].',
        }),
      ],
      { mode: 'assistant-only', suppressQuestion },
    );

    expect(items).toEqual([
      {
        kind: 'message',
        key: 'message-1:0',
        role: 'assistant',
        text: 'One option was Harden the review pipeline [confidence: 0.84].',
      },
    ]);
  });

  it('does not count one overlapping option occurrence as two label matches', () => {
    const suppressQuestion = {
      prompt: 'Which documentation scope?',
      optionLabels: ['README', 'README + user docs', 'Whole repo markdown'],
    };

    expect(
      buildConversation(
        [
          row({
            index: 0,
            text: 'I inspected README + user docs [confidence: 0.81] and found no blocker.',
          }),
        ],
        { mode: 'assistant-only', suppressQuestion },
      ),
    ).toEqual([
      {
        kind: 'message',
        key: 'message-0:0',
        role: 'assistant',
        text: 'I inspected README + user docs [confidence: 0.81] and found no blocker.',
      },
    ]);
  });

  it('does not count a short option label embedded inside an unrelated word', () => {
    const suppressQuestion = {
      prompt: 'Which implementation language?',
      optionLabels: ['Go', 'Rust', 'TypeScript'],
    };

    expect(
      buildConversation(
        [
          row({
            index: 0,
            text: 'I will undergo a Rust review [confidence: 0.80] before recommending a language.',
          }),
        ],
        { mode: 'assistant-only', suppressQuestion },
      ),
    ).toEqual([
      {
        kind: 'message',
        key: 'message-0:0',
        role: 'assistant',
        text: 'I will undergo a Rust review [confidence: 0.80] before recommending a language.',
      },
    ]);
  });

  it('uses Unicode code-point boundaries for astral-letter option labels', () => {
    const suppressQuestion = {
      prompt: 'Which script should we use?',
      optionLabels: ['\u{10400}', 'Rust', 'TypeScript'],
    };

    expect(
      buildConversation(
        [
          row({
            index: 0,
            text: 'I compared \u{10401}\u{10400}\u{10402} with Rust [confidence: 0.80] before choosing.',
          }),
        ],
        { mode: 'assistant-only', suppressQuestion },
      ),
    ).toEqual([
      {
        kind: 'message',
        key: 'message-0:0',
        role: 'assistant',
        text: 'I compared \u{10401}\u{10400}\u{10402} with Rust [confidence: 0.80] before choosing.',
      },
    ]);
  });

  it('merges consecutive activity rows and keeps hidden reasoning label-less', () => {
    const items = buildConversation([
      row({ index: 0, type: 'thinking', text: 'chain of thought' }),
      row({ index: 1, type: 'tool_use', tool: 'bash' }),
    ]);
    expect(items).toEqual([
      {
        kind: 'activity',
        key: 'activity-0:0',
        steps: [{ key: '1:0', label: 'Using bash', kind: 'command' }],
      },
    ]);
  });

  it('keeps a pure reasoning run as a label-less thinking activity', () => {
    const items = buildConversation([row({ index: 0, type: 'thinking', text: 'hidden' })]);
    expect(items).toEqual([{ kind: 'activity', key: 'activity-0:0', steps: [] }]);
  });

  it('keeps structured file changes as first-class conversation items', () => {
    const change = {
      path: 'src/app.ts',
      operation: 'update',
      detail: '-old\n+new',
      addedLines: 1,
      removedLines: 1,
      hasDiffPatch: true,
    };
    expect(
      buildConversation([
        row({ index: 3, type: 'tool_progress', tool: 'Write', redacted: true, fileChange: change }),
      ]),
    ).toEqual([{ kind: 'file-change', key: 'file-change-3:0', change }]);
  });

  it('suppresses user turns in assistant-only mode but keeps them in chat mode', () => {
    const rows = [
      row({ index: 0, role: 'user', type: 'text', text: 'do the thing' }),
      row({ index: 1, role: 'assistant', type: 'text', text: 'done' }),
    ];
    expect(buildConversation(rows, { mode: 'chat' })).toHaveLength(2);
    expect(buildConversation(rows, { mode: 'assistant-only' })).toEqual([
      { kind: 'message', key: 'message-1:0', role: 'assistant', text: 'done' },
    ]);
  });

  it('keeps auto-picked inquiry dialogue in assistant-only previews', () => {
    const items = buildConversation(
      [
        row({
          index: 3,
          role: 'user',
          type: 'text',
          text: 'Redis (Recommended)',
          locallyAppended: true,
          autoPicked: true,
          autoPickQuestion: 'Which cache?',
          autoPickConfidence: 0.85,
        }),
      ],
      { mode: 'assistant-only' },
    );
    expect(items).toEqual([
      {
        kind: 'auto-pick',
        key: 'auto-pick-3:0',
        text: 'Option 1: Redis (Recommended)',
      },
    ]);
  });

  it('derives a non-first auto-picked option from a numbered prompt', () => {
    const items = buildConversation(
      [
        row({
          index: 4,
          role: 'user',
          text: 'Below the title',
          autoPicked: true,
          autoPickQuestion: '1. Above the title\n2. Below the title: Keeps the H1 first.',
        }),
      ],
      { mode: 'assistant-only' },
    );
    expect(items[0]).toMatchObject({ text: 'Option 2: Below the title' });
  });

  it('prepends the initial prompt in chat mode only', () => {
    const rows = [row({ index: 0, role: 'assistant', type: 'text', text: 'ok' })];
    expect(buildConversation(rows, { mode: 'chat', initialPrompt: 'hello' })[0]).toEqual({
      kind: 'message',
      key: 'initial-prompt',
      role: 'user',
      text: 'hello',
    });
    expect(
      buildConversation(rows, { mode: 'assistant-only', initialPrompt: 'hello' }),
    ).toHaveLength(1);
  });

  it('folds task lifecycle rows into a live task group', () => {
    const items = buildConversation([
      row({
        index: 0,
        type: 'task_started',
        redacted: true,
        task: { id: 'a', description: 'Explore auth module', taskType: 'Explore' },
      }),
      row({
        index: 1,
        type: 'task_started',
        redacted: true,
        task: { id: 'b', description: 'Map API surface' },
      }),
      row({
        index: 2,
        type: 'task_progress',
        redacted: true,
        task: { id: 'a', lastToolName: 'Read' },
      }),
      row({
        index: 3,
        type: 'task_notification',
        redacted: true,
        task: { id: 'a', status: 'completed', summary: 'Found 3 entry points' },
      }),
      row({
        index: 4,
        type: 'task_notification',
        redacted: true,
        task: { id: 'b', status: 'failed', summary: 'Timed out' },
      }),
      row({
        index: 5,
        type: 'task_notification',
        redacted: true,
        task: { id: 'c', status: 'cancelled' },
      }),
    ]);
    expect(items).toEqual([
      {
        kind: 'tasks',
        key: 'tasks-0:0',
        tasks: [
          {
            id: 'a',
            kind: 'agent',
            state: 'done',
            description: 'Explore auth module',
            taskType: 'Explore',
            lastTool: 'Read',
            summary: 'Found 3 entry points',
          },
          {
            id: 'b',
            kind: 'agent',
            state: 'failed',
            description: 'Map API surface',
            summary: 'Timed out',
          },
          { id: 'c', kind: 'agent', state: 'cancelled' },
        ],
      },
    ]);
  });

  it('updates a known task in place across interleaved messages', () => {
    const items = buildConversation([
      row({
        index: 0,
        type: 'task_started',
        redacted: true,
        task: { id: 'a', description: 'Dig' },
      }),
      row({ index: 1, type: 'text', text: 'Meanwhile, on the main thread.' }),
      row({
        index: 2,
        type: 'task_progress',
        redacted: true,
        task: { id: 'a', lastToolName: 'Grep' },
      }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'tasks',
      tasks: [{ id: 'a', state: 'running', lastTool: 'Grep' }],
    });
    expect(items[1]).toMatchObject({ kind: 'message' });
  });

  it('uses the task registry as the authoritative state beyond the bounded transcript', () => {
    const items = buildConversation(
      [
        row({
          index: 0,
          type: 'task_started',
          redacted: true,
          task: { id: 'older-task', description: 'Inspect the old path' },
        }),
      ],
      {
        taskActivities: [
          {
            taskId: 'older-task',
            description: 'Inspect the old path',
            state: 'completed',
            summary: 'Inspection complete',
            startedAt: '2026-07-28T12:00:00Z',
            updatedAt: '2026-07-28T12:01:00Z',
            finishedAt: '2026-07-28T12:01:00Z',
          },
          {
            taskId: 'newer-task',
            description: 'Run verification',
            state: 'running',
            lastToolName: 'Bash',
            startedAt: '2026-07-28T12:02:00Z',
            updatedAt: '2026-07-28T12:03:00Z',
          },
          {
            taskId: 'cancelled-task',
            description: 'Inspect a superseded path',
            state: 'cancelled',
            startedAt: '2026-07-28T12:04:00Z',
            updatedAt: '2026-07-28T12:05:00Z',
            finishedAt: '2026-07-28T12:05:00Z',
          },
        ],
      },
    );

    expect(items).toEqual([
      {
        kind: 'tasks',
        key: 'tasks-0:0',
        tasks: [
          {
            id: 'older-task',
            kind: 'agent',
            state: 'done',
            description: 'Inspect the old path',
            summary: 'Inspection complete',
            startedAt: '2026-07-28T12:00:00Z',
            finishedAt: '2026-07-28T12:01:00Z',
          },
          {
            id: 'newer-task',
            kind: 'agent',
            state: 'running',
            description: 'Run verification',
            lastTool: 'Bash',
            startedAt: '2026-07-28T12:02:00Z',
          },
          {
            id: 'cancelled-task',
            kind: 'agent',
            state: 'cancelled',
            description: 'Inspect a superseded path',
            startedAt: '2026-07-28T12:04:00Z',
            finishedAt: '2026-07-28T12:05:00Z',
          },
        ],
      },
    ]);
  });

  it('tells background commands and monitors apart from agents', () => {
    const items = buildConversation(
      [
        row({
          index: 0,
          type: 'task_started',
          redacted: true,
          task: { id: 'shell', description: 'Run full task lint', taskType: 'local_bash' },
        }),
        row({
          index: 1,
          type: 'task_started',
          redacted: true,
          task: { id: 'agent', description: 'Explore auth', taskType: 'local_agent' },
        }),
      ],
      {
        taskActivities: [
          {
            taskId: 'watch',
            description: 'Watch CI',
            taskType: 'monitor',
            state: 'running',
            startedAt: '2026-07-28T12:00:00Z',
            updatedAt: '2026-07-28T12:00:00Z',
          },
        ],
      },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'tasks',
      tasks: [
        { id: 'shell', kind: 'command' },
        { id: 'agent', kind: 'agent' },
        { id: 'watch', kind: 'monitor' },
      ],
    });
  });

  it('carries transcript usage and the last path onto the task', () => {
    const items = buildConversation([
      row({
        index: 0,
        type: 'task_progress',
        redacted: true,
        task: { id: 'a', lastToolName: 'Read', lastPath: 'docs/provider.md', toolUses: 3 },
      }),
      row({
        index: 1,
        type: 'task_notification',
        redacted: true,
        task: {
          id: 'a',
          status: 'completed',
          toolUses: 6,
          totalTokens: 12_400,
          durationMs: 40_000,
        },
      }),
    ]);
    expect(items[0]).toMatchObject({
      kind: 'tasks',
      tasks: [
        {
          state: 'done',
          lastPath: 'docs/provider.md',
          toolUses: 6,
          totalTokens: 12_400,
          durationMs: 40_000,
        },
      ],
    });
  });

  it('carries registry metrics and the last path onto the task', () => {
    const items = buildConversation([], {
      taskActivities: [
        {
          taskId: 'a',
          description: 'Explore auth',
          state: 'running',
          lastToolName: 'Read',
          lastPath: 'internal/auth/token.go',
          toolUses: 14,
          totalTokens: 31_200,
          durationMs: 48_000,
          startedAt: '2026-07-28T12:00:00Z',
          updatedAt: '2026-07-28T12:00:48Z',
        },
      ],
    });
    expect(items[0]).toMatchObject({
      kind: 'tasks',
      tasks: [
        {
          lastTool: 'Read',
          lastPath: 'internal/auth/token.go',
          toolUses: 14,
          totalTokens: 31_200,
          durationMs: 48_000,
        },
      ],
    });
  });

  it('keeps task rows without an id as plain activity labels', () => {
    const items = buildConversation([
      row({ index: 0, type: 'task_progress', redacted: true, task: { lastToolName: 'Read' } }),
    ]);
    expect(items).toEqual([
      {
        kind: 'activity',
        key: 'activity-0:0',
        steps: [{ key: '0:0', label: 'Using read', kind: 'read' }],
      },
    ]);
  });

  it('keeps multi-block assistant responses as distinct items', () => {
    const items = buildConversation([
      row({ index: 4, blockIndex: 0, type: 'text', text: 'first block' }),
      row({ index: 4, blockIndex: 1, type: 'text', text: 'second block' }),
    ]);
    expect(items.map((item) => item.key)).toEqual(['message-4:0', 'message-4:1']);
  });
});

describe('reconcileMessages', () => {
  it('dedupes by composite block key without collapsing multi-block rows', () => {
    const merged = reconcileMessages(
      [row({ index: 4, blockIndex: 0, text: 'a' })],
      [row({ index: 4, blockIndex: 1, text: 'b' }), row({ index: 4, blockIndex: 0, text: 'a2' })],
    );
    expect(merged.map((message) => `${messageKey(message)}=${message.text}`)).toEqual([
      '4:0=a2',
      '4:1=b',
    ]);
  });

  it('sorts by index then block index and bounds retention', () => {
    const many = Array.from({ length: MAX_TRANSCRIPT_MESSAGES + 25 }, (_, index) =>
      row({ index, text: `row-${index}` }),
    );
    const merged = reconcileMessages([], many);
    expect(merged).toHaveLength(MAX_TRANSCRIPT_MESSAGES);
    expect(merged[0]?.index).toBe(25);
    expect(merged.at(-1)?.index).toBe(MAX_TRANSCRIPT_MESSAGES + 24);
  });
});
