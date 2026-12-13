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
 * Copy for the Supervisor welcome screen: what the page shows before the
 * first message of a conversation. Both helpers are pure functions of a Date
 * so the screen is stable within a session and deterministic under test.
 */

/** Short lines about building with agents. One is shown per day. */
export const SUPERVISOR_INSPIRATIONS: readonly string[] = [
  'What would you like to build today?',
  'Start with an idea, a question or a codebase.',
  'Which part of your project should we explore?',
  'What would you like to work on?',
  'Describe a feature or ask about your code.',
];

/** Time-of-day greeting, matching the local clock of the given moment. */
export function greetingFor(now: Date): string {
  const hour = now.getHours();
  if (hour < 5) return 'Good evening.';
  if (hour < 12) return 'Good morning.';
  if (hour < 18) return 'Good afternoon.';
  return 'Good evening.';
}

/** Day-of-year index so the line rotates once a day, not once a render. */
export function inspirationFor(now: Date): string {
  const startOfYear = Date.UTC(now.getFullYear(), 0, 1);
  const dayOfYear = Math.floor(
    (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - startOfYear) / 86_400_000,
  );
  const index =
    ((dayOfYear % SUPERVISOR_INSPIRATIONS.length) + SUPERVISOR_INSPIRATIONS.length) %
    SUPERVISOR_INSPIRATIONS.length;
  return SUPERVISOR_INSPIRATIONS[index] ?? SUPERVISOR_INSPIRATIONS[0] ?? '';
}
