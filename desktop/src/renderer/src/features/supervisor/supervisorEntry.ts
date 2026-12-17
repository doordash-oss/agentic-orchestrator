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
 * Where the first keystroke lands on a server's first ordinary Supervisor
 * entry in this app process. The entry is claimed once per server: later
 * visits, stream updates and arrivals never move focus again.
 */

/** Servers whose first Supervisor entry this renderer has already handled. */
const claimed = new Set<string>();

/** True the first time a server's Supervisor mounts in this renderer. */
export function claimSupervisorEntry(serverKey: string): boolean {
  if (claimed.has(serverKey)) return false;
  claimed.add(serverKey);
  return true;
}

/** Forgets every claim. Tests only: a real process never re-enters. */
export function resetSupervisorEntriesForTest(): void {
  claimed.clear();
}

export type EntryFocusTarget = 'request' | 'history' | 'setup' | 'composer';

export interface EntryFocusInput {
  /** The read model has loaded. */
  stateLoaded: boolean;
  /** The current conversation's newest page loaded, or its read failed. */
  historySettled: boolean;
  /** A Supervisor request waits for the person's answer. */
  requestPending: boolean;
  /** The conversation already has history to read. */
  returning: boolean;
  /** A harness and model are chosen. */
  chosen: boolean;
}

/**
 * The entry's focus target once its content is ready, or null while it is
 * not. A pending request outranks everything, returning history gets its
 * heading, an unconfigured chat gets its setup control, a ready empty chat
 * gets the composer.
 */
export function entryFocusTarget(input: EntryFocusInput): EntryFocusTarget | null {
  if (!input.stateLoaded) return null;
  if (input.requestPending) return 'request';
  if (!input.historySettled) return null;
  if (input.returning) return 'history';
  return input.chosen ? 'composer' : 'setup';
}
