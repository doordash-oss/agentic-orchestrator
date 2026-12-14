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
 * The live margin: a 20 px gutter beside the reading column where short
 * strokes echo the two paths of Agentico's A. Your message carries the
 * graphite stroke; the reply that takes the turn carries the cobalt one,
 * drawn meeting the graphite at a summit. Later chunks, tools and
 * paragraphs of the same turn stay unmarked, so the strokes only meet at
 * real handoffs.
 */
import type { ConversationItem } from './conversation';

export type MarginVoice = 'you' | 'agent';

export interface MarginMark {
  voice: MarginVoice;
  /** The strokes meet here: the reply that answers a message. */
  meet: boolean;
  /** A reply cut short keeps a broken stroke. */
  state?: 'interrupted';
}

export interface ConversationMarginOptions {
  /** The footer text that marks an interrupted reply. */
  interruptedFooter?: string;
}

/** Margin marks by item key; items without a mark are absent. */
export function conversationMargin(
  items: readonly ConversationItem[],
  options: ConversationMarginOptions = {},
): Map<string, MarginMark> {
  const marks = new Map<string, MarginMark>();
  let awaitingReply = false;
  for (const item of items) {
    if (item.kind !== 'message') continue;
    if (item.role === 'user') {
      marks.set(item.key, { voice: 'you', meet: false });
      awaitingReply = true;
      continue;
    }
    if (!awaitingReply) continue;
    awaitingReply = false;
    const interrupted =
      options.interruptedFooter !== undefined && item.footer === options.interruptedFooter;
    marks.set(item.key, {
      voice: 'agent',
      meet: true,
      ...(interrupted ? { state: 'interrupted' as const } : {}),
    });
  }
  return marks;
}
