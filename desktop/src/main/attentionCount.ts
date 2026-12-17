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

import type { AttentionCountState } from './nativeCommands';

/** The tray's attention count and how far it can be trusted. */
export interface AttentionCountStatus {
  attentionCount: number;
  attentionState: AttentionCountState;
}

/** One in-flight attention read, tagged with its order and its server. */
export interface AttentionCountOperation {
  readonly sequence: number;
  readonly serverKey: string;
}

/**
 * The background tray's attention-count bookkeeping. A failed read never
 * reads as resolution: it keeps the server's last known count marked stale,
 * or reports the count as unknown when nothing has succeeded yet. Reads run
 * concurrently, so each is sequenced: a read that finishes after a newer
 * result was applied, or that belongs to a server other than the current
 * one, is discarded.
 */
export class AttentionCountTracker {
  private sequence = 0;
  /** The sequence of the newest result applied (or of the newest reset). */
  private applied = 0;
  private readonly lastKnown = new Map<string, number>();

  /** Starts one read against the server. */
  begin(serverKey: string): AttentionCountOperation {
    this.sequence += 1;
    return { sequence: this.sequence, serverKey };
  }

  /** A successful read; null when the result is outdated and must be dropped. */
  succeed(
    operation: AttentionCountOperation,
    count: number,
    currentServerKey: string,
  ): AttentionCountStatus | null {
    if (!this.accept(operation, currentServerKey)) return null;
    this.lastKnown.set(operation.serverKey, count);
    return { attentionCount: count, attentionState: 'current' };
  }

  /** A failed read; null when the result is outdated and must be dropped. */
  fail(operation: AttentionCountOperation, currentServerKey: string): AttentionCountStatus | null {
    if (!this.accept(operation, currentServerKey)) return null;
    return this.lastKnownStatus(operation.serverKey);
  }

  /**
   * The server is not ready: never a confident zero. Any read still in
   * flight is outdated from here on.
   */
  notReady(serverKey: string): AttentionCountStatus {
    this.sequence += 1;
    this.applied = this.sequence;
    return this.lastKnownStatus(serverKey);
  }

  private lastKnownStatus(serverKey: string): AttentionCountStatus {
    const count = this.lastKnown.get(serverKey);
    return count === undefined
      ? { attentionCount: 0, attentionState: 'unknown' }
      : { attentionCount: count, attentionState: 'stale' };
  }

  private accept(operation: AttentionCountOperation, currentServerKey: string): boolean {
    if (operation.serverKey !== currentServerKey || operation.sequence < this.applied) {
      return false;
    }
    this.applied = operation.sequence;
    return true;
  }
}
