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
 * The renderer's one current view of the active server's requests, shared by
 * the toolbar bell, the inbox, the sidebar rows and every inline decision.
 *
 * A failed read is never a resolution: the server's last known rows stay,
 * marked out of date, and a server never read successfully is unknown rather
 * than a confident zero. Every read is bound to the server and connection
 * epoch it started under and to its operation number, so a late answer from
 * another server, an older connection or an older read is discarded.
 */

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { AttentionItem, AttentionSnapshot, CanonicalError } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';

/** Whether the rows reflect the server's current state. */
export type AttentionReadState = 'unknown' | 'current' | 'stale';

export interface AttentionView {
  readonly serverKey: string | null;
  readonly items: AttentionItem[];
  readonly state: AttentionReadState;
  /** A read is in flight for the current server. */
  readonly loading: boolean;
  /** Why the newest read failed; null once a read succeeds. */
  readonly failure: CanonicalError | null;
  /** When the rows were last confirmed, as epoch milliseconds. */
  readonly confirmedAt: number | null;
}

/**
 * The outcome a caller of `refresh` acts on. `current` rows may be trusted
 * to decide that something resolved; `stale` and `unknown` never may.
 * `obsolete` means the server or connection changed while reading.
 */
export interface AttentionRefreshResult {
  readonly state: AttentionReadState | 'obsolete';
  readonly items: AttentionItem[];
  /**
   * Child passes whose review this read could not confirm: a missing review
   * of theirs is unverified, never resolved. Set only on current reads.
   */
  readonly unverifiedFeatureIds?: readonly string[];
}

interface ServerMemory {
  items: AttentionItem[];
  confirmedAt: number;
}

const EMPTY: AttentionItem[] = [];
const EMPTY_IDS: readonly string[] = [];

function initialView(serverKey: string | null): AttentionView {
  return {
    serverKey,
    items: EMPTY,
    state: 'unknown',
    loading: false,
    failure: null,
    confirmedAt: null,
  };
}

export class AttentionReadStore {
  private serverKey: string | null = null;
  /** Bumped on every server or connection change: older reads are obsolete. */
  private epoch = 0;
  private operation = 0;
  /** The newest operation whose result has been applied in this epoch. */
  private applied = 0;
  private inFlight = 0;
  private readonly memory = new Map<string, ServerMemory>();
  private view: AttentionView = initialView(null);
  private unverified: readonly string[] = EMPTY_IDS;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly read: () => Promise<AttentionSnapshot>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  getView = (): AttentionView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Follows the connected server; null while no server is ready. Returning
   * to a server shows its last known rows as out of date until a read lands.
   */
  setServer(serverKey: string | null): void {
    if (serverKey === this.serverKey) return;
    this.serverKey = serverKey;
    this.epoch += 1;
    this.applied = 0;
    this.inFlight = 0;
    const remembered = serverKey === null ? undefined : this.memory.get(serverKey);
    this.publish(
      remembered === undefined
        ? initialView(serverKey)
        : {
            serverKey,
            items: remembered.items,
            state: 'stale',
            loading: false,
            failure: null,
            confirmedAt: remembered.confirmedAt,
          },
    );
  }

  /** Reads the current server's requests once. */
  async refresh(): Promise<AttentionRefreshResult> {
    const serverKey = this.serverKey;
    if (serverKey === null) return { state: 'obsolete', items: EMPTY };
    const epoch = this.epoch;
    this.operation += 1;
    const operation = this.operation;
    this.inFlight += 1;
    if (!this.view.loading) this.publish({ ...this.view, loading: true });
    let snapshot: AttentionSnapshot | null = null;
    let failure: CanonicalError | null = null;
    try {
      snapshot = await this.read();
    } catch (error) {
      failure = parseIpcError(error);
    }
    if (epoch !== this.epoch) return { state: 'obsolete', items: this.view.items };
    this.inFlight -= 1;
    const loading = this.inFlight > 0;
    if (operation < this.applied) {
      // A newer read already landed; this one only settles the spinner.
      if (this.view.loading !== loading) this.publish({ ...this.view, loading });
      return this.result();
    }
    this.applied = operation;
    if (snapshot !== null) {
      this.unverified = snapshot.unverifiedFeatureIds ?? EMPTY_IDS;
      const confirmedAt = this.now();
      this.memory.set(serverKey, { items: snapshot.items, confirmedAt });
      this.publish({
        serverKey,
        items: snapshot.items,
        state: 'current',
        loading,
        failure: null,
        confirmedAt,
      });
    } else {
      const remembered = this.memory.get(serverKey);
      this.publish({
        serverKey,
        items: remembered?.items ?? EMPTY,
        state: remembered === undefined ? 'unknown' : 'stale',
        loading,
        failure,
        confirmedAt: remembered?.confirmedAt ?? null,
      });
    }
    return this.result();
  }

  private result(): AttentionRefreshResult {
    if (this.view.state === 'current' && this.unverified.length > 0) {
      return {
        state: this.view.state,
        items: this.view.items,
        unverifiedFeatureIds: this.unverified,
      };
    }
    return { state: this.view.state, items: this.view.items };
  }

  private publish(next: AttentionView): void {
    this.view = next;
    for (const listener of [...this.listeners]) listener();
  }
}

export const AttentionReadContext = createContext<AttentionReadStore | null>(null);

const DETACHED_VIEW = initialView(null);
const noopSubscribe = () => () => {};

/** The current request view; a detached view (unknown, empty) without a provider. */
export function useAttentionView(store?: AttentionReadStore | null): AttentionView {
  const contextStore = useContext(AttentionReadContext);
  const active = store ?? contextStore;
  return useSyncExternalStore(
    active?.subscribe ?? noopSubscribe,
    active?.getView ?? (() => DETACHED_VIEW),
  );
}

/** Reads the current server's requests once; see `AttentionReadStore.refresh`. */
export type RefreshAttention = () => Promise<AttentionRefreshResult>;

/** A refresh that settles at once with confirmed rows: tests and detached views. */
export function currentRefresh(items: AttentionItem[] = EMPTY): RefreshAttention {
  return async () => ({ state: 'current', items });
}

/** A confirmed read of the given rows. */
export function currentResult(items: AttentionItem[] = EMPTY): AttentionRefreshResult {
  return { state: 'current', items };
}
