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

import type {
  AttentionClick,
  AttentionClickCheck,
  AttentionClickEvent,
  AttentionClickStatus,
} from '../shared/attentionClick';
import type { AttentionNotice } from './notifications';

export interface AttentionClickConnection {
  ready: boolean;
  serverKey: string | null;
  generation: number;
}

export interface AttentionClickRouterDeps {
  connection(): AttentionClickConnection;
  /** The coordinator still holds this notice as its occurrence's alert. */
  isNoticeCurrent(notice: AttentionNotice): boolean;
  /** A native modal (a message box) owns the main window. */
  nativeModalOpen(): boolean;
  /** The Settings window has a confirmation in front. */
  settingsBlocking(): boolean;
  /** Creates, restores, shows and focuses the main window. */
  raiseMain(): void;
  /** Brings the native modal back in front without moving anything else. */
  focusNativeModal(): void;
  /**
   * Shows the main window behind Settings, keeps the confirmation focused
   * and tells Settings — without any request identity — that a click waited.
   */
  revealMainBehindSettings(): void;
  /** Sends to the main renderer; false when that renderer is gone. */
  deliver(receiverId: number, event: AttentionClickEvent): boolean;
  /** A fresh id per activation: clicking the same alert twice is two clicks. */
  makeClickId(): string;
}

interface PendingClick {
  readonly clickId: string;
  readonly notice: AttentionNotice;
}

/**
 * Follows a request notification's click into the main renderer exactly
 * once. Main keeps at most the latest outstanding click in memory, waits
 * until the current main renderer says it can act on one, and forgets it
 * once that renderer acknowledges it. A reload before the acknowledgment
 * delivers it again; a remount after it never does.
 */
export class AttentionClickRouter {
  /** Raised but not yet acknowledged by the main renderer. */
  private outstanding: PendingClick | null = null;
  /** The latest click handed to a renderer, kept for its rechecks. */
  private delivered: PendingClick | null = null;
  private receiver: number | null = null;

  constructor(private readonly deps: AttentionClickRouterDeps) {}

  activate(notice: AttentionNotice): void {
    if (this.deps.nativeModalOpen()) {
      // The person is answering a native dialog: it stays in front, and the
      // request waits in the inbox.
      this.drop();
      this.deps.focusNativeModal();
      return;
    }
    if (this.deps.settingsBlocking()) {
      this.drop();
      this.deps.revealMainBehindSettings();
      return;
    }
    // A newer click always replaces an older one, delivered or not.
    this.outstanding = { clickId: this.deps.makeClickId(), notice };
    this.delivered = null;
    this.deps.raiseMain();
    this.flush();
  }

  /** The main renderer can (or no longer can) act on a click. */
  setReady(senderId: number, ready: boolean): void {
    if (ready) {
      this.receiver = senderId;
      this.flush();
      return;
    }
    if (this.receiver === senderId) this.receiver = null;
  }

  /** The renderer reloaded, navigated or was destroyed: its readiness ends. */
  rendererGone(senderId: number): void {
    if (this.receiver === senderId) this.receiver = null;
  }

  /** The connection changed; an outstanding click may be deliverable now. */
  connectionChanged(): void {
    this.flush();
  }

  acknowledge(senderId: number, clickId: string): { accepted: boolean } {
    if (senderId !== this.receiver || this.outstanding?.clickId !== clickId) {
      // Duplicate or obsolete acknowledgments never touch a newer click.
      return { accepted: false };
    }
    this.outstanding = null;
    return { accepted: true };
  }

  /** Rechecks the identity a renderer is about to follow. */
  check(senderId: number, clickId: string): AttentionClickCheck {
    const pending = this.delivered;
    if (senderId !== this.receiver || pending === null || pending.clickId !== clickId) {
      return { status: 'expired' };
    }
    return { status: this.statusOf(pending.notice) };
  }

  /** The window was hidden on purpose, or the app is shutting down. */
  cancel(): void {
    const hadClick = this.outstanding !== null || this.delivered !== null;
    this.drop();
    if (hadClick && this.receiver !== null) {
      if (!this.deps.deliver(this.receiver, { type: 'cancel' })) this.receiver = null;
    }
  }

  private drop(): void {
    this.outstanding = null;
    this.delivered = null;
  }

  private flush(): void {
    const pending = this.outstanding;
    if (pending === null || this.receiver === null) return;
    if (!this.deps.connection().ready) return;
    const notice = pending.notice;
    const click: AttentionClick = {
      clickId: pending.clickId,
      kind: notice.kind,
      id: notice.id,
      occurrence: notice.occurrence,
      status: this.statusOf(notice),
    };
    this.delivered = pending;
    if (!this.deps.deliver(this.receiver, { type: 'click', click })) {
      this.receiver = null;
    }
  }

  private statusOf(notice: AttentionNotice): AttentionClickStatus {
    const connection = this.deps.connection();
    if (connection.serverKey !== notice.serverKey) return 'foreign-server';
    // A reconnect — even to the same server — starts a new generation, and
    // a request that went away and came back is a new occurrence.
    if (connection.generation !== notice.generation) return 'expired';
    if (!this.deps.isNoticeCurrent(notice)) return 'expired';
    return 'live';
  }
}
