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
import type { TranscriptMessage } from '../../../shared/ipc';
import {
  routineRecordLabel,
  semanticTimeline,
  sourceFields,
  stripUnsafeAnsi,
} from './timelineModel';

const message = (index: number, overrides: Partial<TranscriptMessage> = {}): TranscriptMessage => ({
  index,
  role: 'assistant',
  type: 'text',
  text: `message ${index}`,
  ...overrides,
});

describe('semanticTimeline', () => {
  it('promotes agent, phase, error, and result entries while grouping adjacent routine activity', () => {
    const entries = semanticTimeline([
      message(1, { role: 'assistant', text: 'Working on it.' }),
      message(2, { role: 'tool', type: 'tool', tool: 'Read', blockIndex: 7 }),
      message(3, {
        role: 'tool',
        type: 'task',
        task: { description: 'Inspect tests' },
        blockIndex: 7,
      }),
      message(4, { role: 'system', type: 'phase', text: 'Implement' }),
      message(5, { role: 'system', type: 'error', text: 'Build failed' }),
      message(6, { role: 'system', type: 'result', text: 'Complete' }),
    ]);
    expect(entries.map((entry) => entry.kind)).toStrictEqual([
      'agent',
      'routine-group',
      'phase',
      'error',
      'result',
    ]);
    expect(entries[1]?.records).toHaveLength(2);
  });

  it('groups a turn of routine records without block indexes and keys entries by record', () => {
    const entries = semanticTimeline([
      message(1, { text: 'Plan.' }),
      message(2, { role: 'tool', type: 'tool_use', tool: 'Read' }),
      message(2, { role: 'tool', type: 'tool_use', tool: 'Grep', blockIndex: 1 }),
      message(3, { role: 'tool', type: 'tool_result' }),
      message(4, { text: 'Done reading.' }),
      message(5, { role: 'tool', type: 'tool_use', tool: 'Edit' }),
    ]);
    expect(entries.map((entry) => [entry.kind, entry.records.length])).toStrictEqual([
      ['agent', 1],
      ['routine-group', 3],
      ['agent', 1],
      ['routine-group', 1],
    ]);
    expect(entries[1]!.text).toBe('3 routine activities');
    // Multi-block rows never share an id, and ids survive appended rows.
    const ids = entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[1]).toBe('routine-2:0');
  });

  it('strips escapes from nested labels and promoted text', () => {
    const record = message(1, {
      role: 'tool',
      type: 'tool',
      tool: '\u001b[31mRead\u001b[0m\u0008',
    });
    expect(routineRecordLabel(record)).toBe('Read');
    const [entry] = semanticTimeline([
      message(2, { role: 'system', type: 'status', status: '\u001b]0;title\u0007ok' }),
    ]);
    expect(entry!.label).toBe('Status · ok');
  });

  it('exposes only allowlisted, inert source fields', () => {
    const fields = sourceFields({
      index: 4,
      blockIndex: 2,
      role: 'assistant',
      type: 'text',
      text: '<img src=x onerror=alert(1)>\u001b[2J',
      redacted: false,
    });
    expect(fields).toContainEqual({ label: 'Record', value: '4 · block 2' });
    expect(fields).toContainEqual({ label: 'Text', value: '<img src=x onerror=alert(1)>' });
    expect(
      sourceFields({
        index: 1,
        role: 'assistant',
        type: 'thinking',
        text: 'secret',
        redacted: true,
      }),
    ).toContainEqual({ label: 'Text', value: 'Redacted' });
  });

  it('removes terminal control sequences instead of exposing executable styling', () => {
    expect(stripUnsafeAnsi('\u001b[31mDanger\u001b[0m\u001b]8;;https://evil.test\u0007link')).toBe(
      'Dangerlink',
    );
    // An unterminated OSC and a lone ESC never survive.
    expect(stripUnsafeAnsi('a\u001b]8;;https://evil.test b\u001bc\tz\n')).toBe('ac\tz\n');
  });

  it('keeps multibyte text intact', () => {
    expect(stripUnsafeAnsi('héllo 世界 🚀')).toBe('héllo 世界 🚀');
  });
});
