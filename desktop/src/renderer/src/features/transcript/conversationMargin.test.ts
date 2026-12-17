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
import type { ConversationItem } from './conversation';
import { conversationMargin } from './conversationMargin';

const you = (key: string, text = 'Hi'): ConversationItem => ({
  kind: 'message',
  key,
  role: 'user',
  text,
});
const reply = (key: string, footer?: string): ConversationItem => ({
  kind: 'message',
  key,
  role: 'assistant',
  text: 'Reply',
  ...(footer === undefined ? {} : { footer }),
});
const activity = (key: string): ConversationItem => ({
  kind: 'activity',
  key,
  steps: [{ key: '0:0', label: 'Using read', kind: 'read' }],
});

describe('conversationMargin', () => {
  it('marks you, then the reply that takes the turn where the strokes meet', () => {
    const marks = conversationMargin([you('u1'), reply('a1')]);
    expect(marks.get('u1')).toEqual({ voice: 'you', meet: false });
    expect(marks.get('a1')).toEqual({ voice: 'agent', meet: true });
  });

  it('never marks a later chunk, tool or paragraph of the same turn', () => {
    const marks = conversationMargin([you('u1'), reply('a1'), activity('t1'), reply('a2')]);
    expect(marks.has('t1')).toBe(false);
    expect(marks.has('a2')).toBe(false);
  });

  it('keeps each turn its own pair', () => {
    const marks = conversationMargin([you('u1'), reply('a1'), you('u2'), reply('a2')]);
    expect(marks.get('u2')).toEqual({ voice: 'you', meet: false });
    expect(marks.get('a2')).toEqual({ voice: 'agent', meet: true });
  });

  it('keeps an interrupted reply identifiable', () => {
    const marks = conversationMargin([you('u1'), reply('a1', 'Interrupted')], {
      interruptedFooter: 'Interrupted',
    });
    expect(marks.get('a1')).toEqual({ voice: 'agent', meet: true, state: 'interrupted' });
  });

  it('leaves a reply with no preceding message on the page unpaired', () => {
    const marks = conversationMargin([reply('a0'), you('u1')]);
    expect(marks.has('a0')).toBe(false);
  });

  it('marks a 600-message history in one pass', () => {
    const items = Array.from({ length: 300 }, (_, i) => [you(`u${i}`), reply(`a${i}`)]).flat();
    const marks = conversationMargin(items);
    expect(marks.size).toBe(600);
    expect(marks.get('a299')).toEqual({ voice: 'agent', meet: true });
  });
});
