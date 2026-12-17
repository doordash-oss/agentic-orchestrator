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
 * The main window's session handoff, held in main-process memory for the
 * life of the app process: a reload or a recreated main window reads it back
 * before its defaults can overwrite anything, and a fresh process starts
 * empty because nothing here is ever written to disk, logged or put in
 * Settings or menu state.
 *
 * Only the current main window may read or replace it. Writes are ordered by
 * the renderer's generation: a window that loaded later writes a higher one,
 * so a stale window's late write cannot replace newer state.
 */
import { buildCanonicalError, CanonicalErrorException } from '../shared/errors';
import type { SessionHandoff } from '../shared/ipc';

export interface SessionHandoffStoreDeps {
  /** True when `senderId` is the live main window's webContents. */
  isMainWindowSender(senderId: number): boolean;
}

export class SessionHandoffStore {
  private handoff: SessionHandoff | null = null;

  constructor(private readonly deps: SessionHandoffStoreDeps) {}

  read(senderId: number): { handoff: SessionHandoff | null } {
    this.authorize(senderId);
    return { handoff: this.handoff };
  }

  /** Main-process read for update draft holds; never crosses IPC. */
  peek(): SessionHandoff | null {
    return this.handoff;
  }

  /**
   * Main-process write while no main window exists: an update hold's
   * individually confirmed discard. The generation stays, so the next
   * window's own writes still order after it.
   */
  replaceRetained(next: SessionHandoff): void {
    this.handoff = next;
  }

  replace(senderId: number, next: SessionHandoff): { accepted: boolean } {
    this.authorize(senderId);
    if (this.handoff !== null && next.generation < this.handoff.generation) {
      return { accepted: false };
    }
    this.handoff = next;
    return { accepted: true };
  }

  private authorize(senderId: number): void {
    if (!this.deps.isMainWindowSender(senderId)) {
      throw new CanonicalErrorException(buildCanonicalError('E_UNTRUSTED_SENDER'));
    }
  }
}
