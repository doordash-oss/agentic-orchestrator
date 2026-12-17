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
 * The one path every answer surface sends through: the inbox, a feature's
 * inline request, a child pass and the Supervisor conversation.
 *
 * - One send at a time on the active server. The lock is taken before any
 *   asynchronous work, so a second click, a key repeat, a remount or a
 *   simultaneous activation elsewhere is refused instead of queued.
 * - A send that ended without an acknowledgment (timeout, lost connection)
 *   holds that exact request occurrence: it may have arrived, so the same
 *   occurrence cannot be sent again until a current read shows it is still
 *   waiting and the reader deliberately checks status. Holds survive a
 *   same-process window reload through session storage, scoped per server.
 * - A definite refusal releases the lock and keeps the draft for deliberate
 *   correction.
 */

import { useSyncExternalStore } from 'react';
import { buildCanonicalError, CanonicalErrorException } from '../../../../shared/errors';
import { parseIpcError } from '../../wizard/ipcError';
import { isUncertainSendError } from '../supervisor/supervisorDrafts';

const HOLD_STORAGE_KEY = 'agentico.attention.heldAnswers.v1';
const HOLD_LIMIT = 64;

export interface SubmissionGateState {
  /** The occurrence key currently being sent, or null. */
  readonly busy: string | null;
  /** Occurrences whose last send ended without an acknowledgment. */
  readonly held: ReadonlySet<string>;
}

interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function sessionStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export class AttentionSubmissionGate {
  private serverKey = '';
  private state: SubmissionGateState = { busy: null, held: new Set() };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage: () => Storage | null = sessionStore) {}

  getState = (): SubmissionGateState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Scopes holds to a server: identical request ids on two servers never mix. */
  setServer(serverKey: string | null): void {
    const next = serverKey ?? '';
    if (next === this.serverKey) return;
    this.serverKey = next;
    this.publish({ busy: null, held: this.loadHeld() });
  }

  isHeld(occurrence: string): boolean {
    return this.state.held.has(occurrence);
  }

  /**
   * Runs one send. Throws a canonical error when another send is in flight
   * or when this occurrence is held; rethrows the send's own failure after
   * classifying it (an uncertain failure holds the occurrence).
   */
  async run<T>(occurrence: string, send: () => Promise<T>): Promise<T> {
    if (this.state.busy !== null) {
      throw new CanonicalErrorException(buildCanonicalError('E_ATTENTION_ANSWER_BUSY'));
    }
    if (this.state.held.has(occurrence)) {
      throw new CanonicalErrorException(buildCanonicalError('E_ATTENTION_ANSWER_HELD'));
    }
    const serverKey = this.serverKey;
    this.publish({ ...this.state, busy: occurrence });
    try {
      return await send();
    } catch (error) {
      const canonical = parseIpcError(error);
      if (isUncertainSendError(canonical) && serverKey === this.serverKey) {
        this.hold(occurrence);
      }
      throw error;
    } finally {
      if (this.state.busy === occurrence) this.publish({ ...this.state, busy: null });
    }
  }

  /**
   * Releases a hold after a deliberate status check: only when a current
   * read shows the occurrence is still waiting may it be answered again.
   */
  release(occurrence: string): void {
    if (!this.state.held.has(occurrence)) return;
    const held = new Set(this.state.held);
    held.delete(occurrence);
    this.publish({ ...this.state, held });
    this.saveHeld(held);
  }

  /** Forgets holds for occurrences that are no longer waiting. */
  prune(stillWaiting: ReadonlySet<string>): void {
    const held = new Set([...this.state.held].filter((key) => stillWaiting.has(key)));
    if (held.size === this.state.held.size) return;
    this.publish({ ...this.state, held });
    this.saveHeld(held);
  }

  private hold(occurrence: string): void {
    const held = new Set(this.state.held);
    held.add(occurrence);
    // Bounded: the oldest holds drop first.
    while (held.size > HOLD_LIMIT) held.delete(held.values().next().value!);
    this.publish({ ...this.state, held });
    this.saveHeld(held);
  }

  private loadHeld(): Set<string> {
    try {
      const raw = this.storage()?.getItem(HOLD_STORAGE_KEY);
      if (raw === null || raw === undefined) return new Set();
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return new Set();
      const list = (parsed as Record<string, unknown>)[this.serverKey];
      if (!Array.isArray(list)) return new Set();
      return new Set(
        list
          .filter((entry): entry is string => typeof entry === 'string' && entry.length <= 600)
          .slice(-HOLD_LIMIT),
      );
    } catch {
      return new Set();
    }
  }

  private saveHeld(held: ReadonlySet<string>): void {
    try {
      const store = this.storage();
      if (store === null) return;
      const raw = store.getItem(HOLD_STORAGE_KEY);
      const parsed: unknown = raw === null ? {} : JSON.parse(raw);
      const all =
        typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
      all[this.serverKey] = [...held];
      store.setItem(HOLD_STORAGE_KEY, JSON.stringify(all));
    } catch {
      // Storage full or unavailable: the in-memory hold still protects this window.
    }
  }

  private publish(next: SubmissionGateState): void {
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}

/** The renderer's one gate; App scopes it to the connected server. */
export const attentionSubmissionGate = new AttentionSubmissionGate();

export function useSubmissionGate(
  gate: AttentionSubmissionGate = attentionSubmissionGate,
): SubmissionGateState {
  return useSyncExternalStore(gate.subscribe, gate.getState);
}

/** Why a control is disabled while another answer is in flight, or null. */
export function busyReason(state: SubmissionGateState, occurrence: string): string | null {
  if (state.busy === null) return null;
  return state.busy === occurrence
    ? 'Sending this answer…'
    : 'Another answer is being sent. This one can be sent when it finishes.';
}
