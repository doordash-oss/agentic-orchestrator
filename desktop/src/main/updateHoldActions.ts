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
 * What a desktop update hold can offer for each piece of unsent work, and
 * the main-process side of acting on one: the hold as the Updates pane
 * shows it (no contents), the text Copy may put on the clipboard, and
 * dropping exactly one draft from the retained session while no main
 * window exists to do it. Nothing here installs.
 */
import { draftItemsFromSessionDrafts, draftRevision } from '../shared/draftItems';
import type { SessionHandoff, UpdateDraftHold } from '../shared/ipc';
import type { DraftLossItem } from './draftCapture';

type SessionDrafts = NonNullable<SessionHandoff['drafts']>;

export interface HoldContext {
  /** The main window exists and can show its own work. */
  mainWindowOpen: boolean;
  /** The Settings window exists. */
  settingsWindowOpen: boolean;
  /** The connected server; a main-window draft on another is not reachable. */
  connectedServerKey: string | null;
  /** The text Copy would offer for a main-window draft, or null. */
  copyText(itemId: string): string | null;
}

/** One update hold as the Updates pane lists it, without contents. */
export function holdFromLoss(item: DraftLossItem, context: HoldContext): UpdateDraftHold {
  const reachable =
    item.window === 'settings'
      ? context.settingsWindowOpen
      : context.mainWindowOpen &&
        !item.orphan &&
        item.serverKey !== null &&
        item.serverKey === context.connectedServerKey;
  const copyable = item.window === 'main' && context.copyText(item.id) !== null;
  return {
    id: item.id.slice(0, 300),
    kind: item.kind,
    workspace:
      item.name === null
        ? item.workspace.slice(0, 200)
        : `${item.workspace} · ${item.name}`.slice(0, 200),
    window: item.window,
    reachable,
    copyable,
    // Discard from the Updates pane is offered for main-window drafts only;
    // a Settings form is discarded in Settings, where it is always reachable.
    ...(item.window === 'main' ? { revision: item.revision } : {}),
  };
}

/** The text Copy offers for one retained draft, or null when it holds none. */
export function retainedCopyText(handoff: SessionHandoff | null, itemId: string): string | null {
  const item = draftItemsFromSessionDrafts(handoff?.drafts).find(
    (candidate) => candidate.id === itemId,
  );
  return item?.copyText ?? null;
}

export type RetainedDiscard =
  { outcome: 'discarded'; handoff: SessionHandoff } | { outcome: 'changed' } | { outcome: 'gone' };

/**
 * Drops exactly one draft from the retained session if it still matches the
 * revision the person saw; a newer edit, or any other draft, stays.
 */
export async function discardRetainedDraft(
  handoff: SessionHandoff | null,
  itemId: string,
  revision: string,
): Promise<RetainedDiscard> {
  const drafts = handoff?.drafts;
  if (handoff === null || drafts === undefined) return { outcome: 'gone' };
  const item = draftItemsFromSessionDrafts(drafts).find((candidate) => candidate.id === itemId);
  if (item === undefined) return { outcome: 'gone' };
  if ((await draftRevision(item)) !== revision) return { outcome: 'changed' };
  const next = withoutDraft(drafts, item.kind, item.serverKey, itemId);
  return { outcome: 'discarded', handoff: { ...handoff, drafts: next } };
}

const NO_ITEMS = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };

function withoutDraft(
  drafts: SessionDrafts,
  kind: string,
  serverKey: string | null,
  itemId: string,
): SessionDrafts {
  switch (kind) {
    case 'supervisor-message':
      return {
        ...drafts,
        supervisor: drafts.supervisor.map((draft) =>
          draft.serverKey === serverKey
            ? {
                ...draft,
                text: '',
                items: NO_ITEMS,
                errorReference: null,
                failure: null,
                alternate: null,
              }
            : draft,
        ),
      };
    case 'supervisor-queue':
      return {
        ...drafts,
        supervisor: drafts.supervisor.map((draft) =>
          draft.serverKey === serverKey
            ? { ...draft, queue: [], orphaned: [], inFlight: null }
            : draft,
        ),
      };
    case 'attention-answer':
      return {
        ...drafts,
        attention: drafts.attention.filter((draft) => draft.serverKey !== serverKey),
      };
    case 'creation-form':
      return {
        ...drafts,
        creation: drafts.creation.filter((draft) => draft.serverKey !== serverKey),
      };
    case 'review-edit': {
      const reviewEdits = drafts.reviewEdits;
      if (reviewEdits === undefined) return drafts;
      const items = draftItemsFromSessionDrafts({
        ...drafts,
        supervisor: [],
        attention: [],
        creation: [],
      });
      const index = items.findIndex((candidate) => candidate.id === itemId);
      if (index < 0) return drafts;
      return {
        ...drafts,
        reviewEdits: {
          ...reviewEdits,
          edits: reviewEdits.edits.filter((_, position) => position !== index),
        },
      };
    }
    default:
      return drafts;
  }
}
