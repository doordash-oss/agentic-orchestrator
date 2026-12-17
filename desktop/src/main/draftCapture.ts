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
 * Asks each open window to capture its last edit and report its unsent work
 * (by kind and workspace, never contents), with a bounded wait. The main
 * window flushes its pending review recovery writes — the 350 ms debounce
 * included — and pushes its session handoff before it answers; Settings
 * reports its unsaved configuration forms. A window that does not answer in
 * time is named as unchecked rather than assumed clear.
 *
 * The result says, per item, what survives the main window closing (the
 * handoff a recreated window resumes, or a verified disk copy) and what
 * survives the process exiting (only a verified current review disk copy).
 * Nothing here saves, sends or discards anything on its own.
 */
import {
  draftItemsFromSessionDrafts,
  draftRevision,
  reviewDraftContent,
  toCaptureItem,
} from '../shared/draftItems';
import type {
  DraftCaptureItem,
  DraftCaptureReport,
  DraftCaptureRequest,
  ReviewDraftKey,
  SessionHandoff,
  UpdateDraftHoldKind,
} from '../shared/ipc';

export type DraftWindow = 'main' | 'settings';

export interface DraftLossItem {
  id: string;
  window: DraftWindow;
  /** The workspace (server) or Settings form name the person knows. */
  workspace: string;
  /** A review edit's own name, shown beside its workspace. */
  name: string | null;
  kind: UpdateDraftHoldKind;
  serverKey: string | null;
  revision: string;
  /** Survives the main window closing: carried by the handoff or safely on disk. */
  survivesWindowClose: boolean;
  /** Survives the process exiting: a verified current disk copy. */
  survivesExit: boolean;
  orphan: boolean;
  destinationFeatureId?: string;
}

export interface DraftLossReport {
  items: DraftLossItem[];
  /** Windows that did not answer the capture in time. */
  unchecked: DraftWindow[];
}

export interface DraftCaptureTarget {
  window: DraftWindow;
  senderId: number;
  send(request: DraftCaptureRequest): void;
}

export interface DraftCaptureDeps {
  /** Open windows whose renderer can answer. */
  targets(): DraftCaptureTarget[];
  /** The retained session handoff, read while no main window is open. */
  retainedHandoff(): SessionHandoff | null;
  /** The owner-only disk copy of a review edit, or null. */
  readReviewCopy(key: ReviewDraftKey): string | null;
  workspaceLabel(serverKey: string): string;
  makeRequestId(): string;
  timeoutMs?: number;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

const DEFAULT_CAPTURE_TIMEOUT_MS = 3_000;

interface Pending {
  senderId: number;
  resolve(report: DraftCaptureReport | null): void;
}

export class DraftCaptureCoordinator {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: DraftCaptureDeps) {}

  /** Captures every open window's unsent work, bounded per window. */
  async capture(): Promise<DraftLossReport> {
    const targets = this.deps.targets();
    const answers = await Promise.all(
      targets.map(async (target) => ({ target, report: await this.ask(target, {}) })),
    );
    const items: DraftLossItem[] = [];
    const unchecked: DraftWindow[] = [];
    if (!targets.some((target) => target.window === 'main')) {
      // No main window: its work lives only in the retained handoff, which
      // a recreated window resumes.
      const retained = await Promise.all(
        draftItemsFromSessionDrafts(this.deps.retainedHandoff()?.drafts).map((item) =>
          toCaptureItem(item, true),
        ),
      );
      items.push(...(await this.classify('main', retained)));
    }
    for (const { target, report } of answers) {
      if (report === null) {
        if (!unchecked.includes(target.window)) unchecked.push(target.window);
        continue;
      }
      items.push(...(await this.classify(target.window, report.items)));
    }
    return { items, unchecked };
  }

  /**
   * Asks the main window to drop exactly one draft if it still matches
   * `revision`. Null when no main window answered.
   */
  async discard(itemId: string, revision: string): Promise<boolean | null> {
    const main = this.deps.targets().find((target) => target.window === 'main');
    if (main === undefined) return null;
    const report = await this.ask(main, { discard: { itemId, revision } });
    if (report === null) return null;
    return report.discarded === true;
  }

  /** A window's answer; accepted only from the window it was asked of. */
  complete(senderId: number, report: DraftCaptureReport): { accepted: boolean } {
    const pending = this.pending.get(report.requestId);
    if (pending === undefined || pending.senderId !== senderId) return { accepted: false };
    this.pending.delete(report.requestId);
    pending.resolve(report);
    return { accepted: true };
  }

  private ask(
    target: DraftCaptureTarget,
    extra: Omit<DraftCaptureRequest, 'requestId'>,
  ): Promise<DraftCaptureReport | null> {
    const requestId = this.deps.makeRequestId();
    const setTimer = this.deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    const clearTimer =
      this.deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        if (this.pending.delete(requestId)) resolve(null);
      }, this.deps.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS);
      this.pending.set(requestId, {
        senderId: target.senderId,
        resolve: (report) => {
          clearTimer(timer);
          resolve(report);
        },
      });
      try {
        target.send({ requestId, ...extra });
      } catch {
        // A window torn down mid-send cannot answer: unchecked, not clear.
        this.pending.delete(requestId);
        clearTimer(timer);
        resolve(null);
      }
    });
  }

  private async classify(
    window: DraftWindow,
    reported: readonly DraftCaptureItem[],
  ): Promise<DraftLossItem[]> {
    return Promise.all(
      reported.map(async (item) => {
        const onDisk = item.review === undefined ? false : await this.verified(item);
        const workspace =
          window === 'settings'
            ? (item.label ?? 'Configuration changes')
            : item.serverKey === null
              ? 'This window'
              : this.deps.workspaceLabel(item.serverKey);
        return {
          id: item.id,
          window,
          workspace,
          name: window === 'main' && item.kind === 'review-edit' ? item.label : null,
          kind: item.kind,
          serverKey: item.serverKey,
          revision: item.revision,
          // Closing the main window never touches Settings' own forms.
          survivesWindowClose: window === 'settings' || item.carried || onDisk,
          survivesExit: onDisk,
          orphan: item.orphan === true,
          ...(item.destinationFeatureId === undefined
            ? {}
            : { destinationFeatureId: item.destinationFeatureId }),
        };
      }),
    );
  }

  /** The disk copy exists and fingerprints to exactly the latest text. */
  private async verified(item: DraftCaptureItem): Promise<boolean> {
    if (item.review === undefined) return false;
    let text: string | null;
    try {
      text = this.deps.readReviewCopy(item.review.key);
    } catch {
      return false;
    }
    if (text === null) return false;
    const revision = await draftRevision({
      id: item.id,
      content: reviewDraftContent(item.review.key, text),
    });
    return revision === item.revision;
  }
}

/** What a full exit loses: everything but verified disk copies. */
export function exitLosses(report: DraftLossReport): DraftLossReport {
  return { items: report.items.filter((item) => !item.survivesExit), unchecked: report.unchecked };
}

/** What closing the main window alone loses. */
export function windowCloseLosses(report: DraftLossReport): DraftLossReport {
  return {
    items: report.items.filter((item) => item.window === 'main' && !item.survivesWindowClose),
    unchecked: report.unchecked.filter((window) => window === 'main'),
  };
}

export function hasLosses(report: DraftLossReport): boolean {
  return report.items.length > 0 || report.unchecked.length > 0;
}

/** Consent covers exactly these drafts at these revisions and these unchecked windows. */
export function lossConsentKeys(report: DraftLossReport): Set<string> {
  return new Set([
    ...report.items.map((item) => `item:${item.id}#${item.revision}`),
    ...report.unchecked.map((window) => `unchecked:${window}`),
  ]);
}

export function lossesCoveredBy(report: DraftLossReport, consent: ReadonlySet<string>): boolean {
  for (const key of lossConsentKeys(report)) {
    if (!consent.has(key)) return false;
  }
  return true;
}
