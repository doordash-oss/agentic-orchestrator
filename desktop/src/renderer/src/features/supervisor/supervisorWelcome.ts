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
 * The Supervisor welcome: when an empty conversation may greet the person,
 * and what the greeting and its landscape say. Every helper is a pure
 * function of its input so the screen is stable within a mount and
 * deterministic under test.
 */

/** The panorama's lighting, chosen with the greeting from the local clock. */
export type WelcomeDaypart = 'morning' | 'afternoon' | 'evening';

/** Morning from 05:00, afternoon from noon, evening from 18:00 through 04:59. */
export function daypartFor(now: Date): WelcomeDaypart {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 18) return 'afternoon';
  return 'evening';
}

const GREETINGS: Readonly<Record<WelcomeDaypart, string>> = {
  morning: 'Good morning.',
  afternoon: 'Good afternoon.',
  evening: 'Good evening.',
};

/** Time-of-day greeting, matching the local clock of the given moment. */
export function greetingFor(now: Date): string {
  return GREETINGS[daypartFor(now)];
}

/** The one direct question under the greeting once the composer can send. */
export const WELCOME_QUESTION = 'What would you like to work on?';

/** What the page knows about the conversation when deciding to welcome. */
export interface WelcomeEligibilityInput {
  /** The current conversation, or null before the read model loads. */
  conversationId: string | null;
  /** The conversation whose newest transcript page last loaded successfully. */
  historyConversation: string | null;
  /** A snapshot read (first load, reset or reconnect) is still in flight. */
  historyReading: boolean;
  /** The latest transcript read failed, so what is shown may be stale. */
  historyFailed: boolean;
  /** Committed records, including any the transcript does not display. */
  records: number;
  /** The server holds history older than the loaded page. */
  hasMoreBefore: boolean;
  /** An outgoing message is showing, in flight or queued. */
  outgoing: boolean;
  /** Streamed reply text is showing. */
  liveText: boolean;
  /** A turn is starting, running or waiting. */
  turnActive: boolean;
  /** The supervisor is waiting on the person's answer. */
  awaitingAnswer: boolean;
}

/**
 * Only a confirmed empty history for the current conversation welcomes: never
 * while it loads, resets or failed, and never over earlier history, records
 * the transcript filters out, outgoing work, live text or an open question.
 */
export function welcomeEligible(input: WelcomeEligibilityInput): boolean {
  return (
    input.conversationId !== null &&
    input.historyConversation === input.conversationId &&
    !input.historyReading &&
    !input.historyFailed &&
    input.records === 0 &&
    !input.hasMoreBefore &&
    !input.outgoing &&
    !input.liveText &&
    !input.turnActive &&
    !input.awaitingAnswer
  );
}
