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
 * Follows a request notification's click to the request it named, or
 * explains — once, quietly, where the person is — why it did not.
 *
 * A click is only a hint. Before anything moves, the controller reads the
 * active server's requests again, asks main whether the click still
 * belongs to the attached server and connection, and finds the exact kind,
 * id and occurrence. It departs only when nothing blocks the window and
 * nothing newer happened since the click: newer navigation cancels the
 * jump silently, newer typing turns it into an Open action, a failed or
 * inconclusive read into a Retry action. Either action runs a fresh
 * guarded check; neither ever answers anything.
 */

import { createContext, useContext, useSyncExternalStore } from 'react';
import {
  attentionClickOccurrence,
  type AttentionClick,
  type AttentionClickCheck,
  type AttentionClickEvent,
} from '../../../../shared/attentionClick';
import type { AttentionRefreshResult } from './attentionRead';
import { inboxItems, type InboxItem } from './attentionModel';

/** Where the click can land: the mounted workspace, or the setup gate in front of it. */
export interface LandingTarget {
  readonly kind: 'workspace' | 'setup';
  /** A dialog, sheet or form owns the window. */
  blocked(): boolean;
  /** Departs to the request's owner and reveals it; false when it could not. */
  land(item: InboxItem): boolean;
}

export type LandingOutcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'checking'; readonly deliberate: boolean }
  /** A dialog or setup held the click back; the request waits in the inbox. */
  | { readonly kind: 'blocked'; readonly where: 'dialog' | 'setup' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'foreign-server' }
  /** The check could not confirm the request: offer Retry. */
  | { readonly kind: 'unverified' }
  /** The request checks out but the person carried on working: offer Open. */
  | { readonly kind: 'interrupted' };

export interface NotificationLandingDeps {
  refresh(): Promise<AttentionRefreshResult>;
  check(clickId: string): Promise<AttentionClickCheck>;
  acknowledge(clickId: string): void;
  setReady(ready: boolean): void;
  subscribeClicks(listener: (event: AttentionClickEvent) => void): () => void;
  /** Bumped by every keystroke, pointer press or composition in the window. */
  interactions(): number;
  /** Bumped by every destination change. */
  navigation(): number;
}

const IDLE: LandingOutcome = { kind: 'idle' };
/** A superseded read is retried this many times before the check gives up. */
const OBSOLETE_RETRIES = 2;
/** Click ids already received: duplicates are ignored. Bounded. */
const SEEN_LIMIT = 32;

export class NotificationLandingController {
  private outcome: LandingOutcome = IDLE;
  private click: AttentionClick | null = null;
  private target: LandingTarget | null = null;
  /** Bumped whenever an in-flight check must not complete. */
  private token = 0;
  private readonly seen: string[] = [];
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: NotificationLandingDeps) {}

  start(): () => void {
    this.unsubscribe = this.deps.subscribeClicks((event) => this.receive(event));
    return () => {
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.cancel();
    };
  }

  getOutcome = (): LandingOutcome => this.outcome;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * The workspace or setup gate mounted on a ready connection. Main
   * delivers a waiting click only after this.
   */
  register(target: LandingTarget): () => void {
    this.target = target;
    this.deps.setReady(true);
    return () => {
      if (this.target !== target) return;
      this.target = null;
      // A remount mid-check abandons it; the click was already consumed.
      this.token += 1;
      if (this.outcome.kind === 'checking') this.publish(IDLE);
      this.deps.setReady(false);
    };
  }

  receive(event: AttentionClickEvent): void {
    if (event.type !== 'click') {
      // Hidden on purpose or shutting down: abandon whatever is pending.
      this.cancel();
      return;
    }
    const click = event.click;
    if (this.seen.includes(click.clickId)) return;
    this.seen.push(click.clickId);
    if (this.seen.length > SEEN_LIMIT) this.seen.shift();
    this.deps.acknowledge(click.clickId);
    // A new click replaces any earlier one, its check and its action.
    this.token += 1;
    this.click = click;
    if (click.status === 'expired') return this.settle({ kind: 'expired' });
    if (click.status === 'foreign-server') return this.settle({ kind: 'foreign-server' });
    void this.follow(false);
  }

  /** Retry or Open: a fresh guarded check of the same click. */
  retry(): void {
    if (this.click === null) return;
    if (this.outcome.kind !== 'unverified' && this.outcome.kind !== 'interrupted') return;
    void this.follow(true);
  }

  /** The person dismissed the notice, chose elsewhere, or a blocker opened. */
  dismiss(): void {
    if (this.outcome.kind === 'checking') return;
    this.click = null;
    this.publish(IDLE);
  }

  /** Newer navigation, hiding or shutdown: nothing pending may complete. */
  cancel(): void {
    this.token += 1;
    this.click = null;
    this.publish(IDLE);
  }

  private async follow(deliberate: boolean): Promise<void> {
    const click = this.click;
    if (click === null) return;
    this.token += 1;
    const token = this.token;
    const interactions = this.deps.interactions();
    const navigation = this.deps.navigation();
    const stillCurrent = () => token === this.token;
    const blocker = this.blocker();
    if (blocker !== null) return this.settle(blocker);
    this.publish({ kind: 'checking', deliberate });

    let read: AttentionRefreshResult;
    try {
      read = await this.deps.refresh();
      for (let retry = 0; read.state === 'obsolete' && retry < OBSOLETE_RETRIES; retry += 1) {
        if (!stillCurrent()) return;
        read = await this.deps.refresh();
      }
    } catch {
      read = { state: 'unknown', items: [] };
    }
    if (!stillCurrent()) return;
    if (read.state !== 'current') return this.settle({ kind: 'unverified' });

    let check: AttentionClickCheck;
    try {
      check = await this.deps.check(click.clickId);
    } catch {
      if (stillCurrent()) this.settle({ kind: 'unverified' });
      return;
    }
    if (!stillCurrent()) return;
    if (check.status === 'foreign-server') return this.settle({ kind: 'foreign-server' });
    if (check.status === 'expired') return this.settle({ kind: 'expired' });

    const item = inboxItems(read.items).find(
      (candidate) =>
        candidate.kind === click.kind &&
        candidate.id === click.id &&
        attentionClickOccurrence(candidate) === click.occurrence,
    );
    if (item === undefined) {
      // A child review whose read failed is unknown, not resolved.
      const inconclusive = click.kind === 'review' && (read.unverifiedFeatureIds?.length ?? 0) > 0;
      return this.settle(inconclusive ? { kind: 'unverified' } : { kind: 'expired' });
    }

    const lateBlocker = this.blocker();
    if (lateBlocker !== null) return this.settle(lateBlocker);
    if (this.deps.navigation() !== navigation) {
      // The person went somewhere else meanwhile: their choice wins, silently.
      this.click = null;
      return this.publish(IDLE);
    }
    if (this.deps.interactions() !== interactions) {
      return this.settle({ kind: 'interrupted' });
    }
    const landed = this.target!.land(item);
    this.click = null;
    this.publish(landed ? IDLE : { kind: 'expired' });
  }

  private blocker(): LandingOutcome | null {
    const target = this.target;
    if (target === null || target.kind === 'setup') return { kind: 'blocked', where: 'setup' };
    if (target.blocked()) return { kind: 'blocked', where: 'dialog' };
    return null;
  }

  private settle(outcome: LandingOutcome): void {
    // Only the outcomes with an action keep the click for that action.
    if (outcome.kind !== 'unverified' && outcome.kind !== 'interrupted') this.click = null;
    this.publish(outcome);
  }

  private publish(outcome: LandingOutcome): void {
    if (outcome === this.outcome) return;
    this.outcome = outcome;
    for (const listener of [...this.listeners]) listener();
  }
}

export const NotificationLandingContext = createContext<NotificationLandingController | null>(null);

const noopSubscribe = () => () => {};
const idle = () => IDLE;

export function useNotificationLanding(): {
  controller: NotificationLandingController | null;
  outcome: LandingOutcome;
} {
  const controller = useContext(NotificationLandingContext);
  const outcome = useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.getOutcome ?? idle,
  );
  return { controller, outcome };
}
