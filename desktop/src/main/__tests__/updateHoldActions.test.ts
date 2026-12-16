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

import { describe, expect, it } from 'vitest';
import { draftItemsFromSessionDrafts, draftRevision } from '../../shared/draftItems';
import type { SessionHandoff } from '../../shared/ipc';
import type { DraftLossItem } from '../draftCapture';
import { discardRetainedDraft, holdFromLoss, retainedCopyText } from '../updateHoldActions';

const NO_ITEMS = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };

function handoff(text = 'hello', queued = 'later'): SessionHandoff {
  return {
    generation: 3,
    servers: [],
    drafts: {
      supervisor: [
        {
          serverKey: 'remote-1',
          conversationId: null,
          text,
          errorReference: null,
          items: NO_ITEMS,
          queue: [{ text: queued }] as never,
          inFlight: null,
          orphaned: [],
          failure: null,
          alternate: null,
          handoffConversation: null,
        },
      ],
      attention: [],
      creation: [],
    },
  } as SessionHandoff;
}

function loss(overrides: Partial<DraftLossItem> = {}): DraftLossItem {
  return {
    id: 'main:remote-1:supervisor-message',
    window: 'main',
    workspace: 'Build box',
    name: null,
    kind: 'supervisor-message',
    serverKey: 'remote-1',
    revision: 'a'.repeat(64),
    survivesWindowClose: true,
    survivesExit: false,
    orphan: false,
    ...overrides,
  };
}

const context = {
  mainWindowOpen: true,
  settingsWindowOpen: true,
  connectedServerKey: 'remote-1',
  copyText: (id: string) => (id.endsWith('supervisor-message') ? 'hello' : null),
};

describe('holdFromLoss', () => {
  it('a draft on the connected server in an open main window can be returned to', () => {
    expect(holdFromLoss(loss(), context)).toMatchObject({
      reachable: true,
      copyable: true,
      revision: 'a'.repeat(64),
      window: 'main',
      workspace: 'Build box',
    });
  });

  it('a draft on another server, or with no main window, offers only Copy and Discard', () => {
    expect(holdFromLoss(loss(), { ...context, connectedServerKey: 'local' }).reachable).toBe(false);
    expect(holdFromLoss(loss(), { ...context, mainWindowOpen: false }).reachable).toBe(false);
    expect(holdFromLoss(loss({ orphan: true }), context).reachable).toBe(false);
  });

  it('names a review edit beside its workspace, and Settings forms are reachable while it is open', () => {
    expect(
      holdFromLoss(loss({ kind: 'review-edit', name: 'Plan review', id: 'x' }), context),
    ).toMatchObject({ workspace: 'Build box · Plan review', copyable: false });
    expect(
      holdFromLoss(loss({ window: 'settings', kind: 'configuration-form', id: 's' }), context),
    ).toMatchObject({ reachable: true, copyable: false });
    expect(
      holdFromLoss(loss({ window: 'settings', kind: 'configuration-form', id: 's' }), context),
    ).not.toHaveProperty('revision');
  });
});

describe('retained drafts', () => {
  it('offers the retained text for Copy', () => {
    expect(retainedCopyText(handoff(), 'main:remote-1:supervisor-message')).toBe('hello');
    expect(retainedCopyText(null, 'main:remote-1:supervisor-message')).toBeNull();
  });

  it('drops exactly the listed draft at the listed revision and keeps the rest', async () => {
    const current = handoff();
    const item = draftItemsFromSessionDrafts(current.drafts).find(
      (candidate) => candidate.kind === 'supervisor-message',
    )!;
    const result = await discardRetainedDraft(current, item.id, await draftRevision(item));
    expect(result.outcome).toBe('discarded');
    if (result.outcome !== 'discarded') return;
    const left = draftItemsFromSessionDrafts(result.handoff.drafts);
    expect(left.map((candidate) => candidate.kind)).toEqual(['supervisor-queue']);
    expect(result.handoff.generation).toBe(3);
  });

  it('protects a newer edit made after the hold was listed', async () => {
    const listed = draftItemsFromSessionDrafts(handoff('hello').drafts)[0]!;
    const revision = await draftRevision(listed);
    const result = await discardRetainedDraft(handoff('hello again'), listed.id, revision);
    expect(result).toEqual({ outcome: 'changed' });
  });

  it('reports a draft that no longer exists', async () => {
    await expect(
      discardRetainedDraft(handoff(), 'main:nowhere:creation-form', 'a'.repeat(64)),
    ).resolves.toEqual({ outcome: 'gone' });
  });
});
