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
import type { SessionHandoff } from '../../shared/ipc';
import { SettingsDraftHolds, draftHoldsFromHandoff } from '../updateDraftHolds';

const EMPTY_ITEMS = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };

function supervisor(serverKey: string, overrides: Record<string, unknown> = {}) {
  return {
    serverKey,
    conversationId: null,
    text: '',
    errorReference: null,
    items: EMPTY_ITEMS,
    queue: [],
    inFlight: null,
    orphaned: [],
    failure: null,
    alternate: null,
    ...overrides,
  };
}

function handoff(drafts: Record<string, unknown>): SessionHandoff {
  return {
    generation: 1,
    servers: [],
    drafts: { supervisor: [], attention: [], creation: [], ...drafts },
  } as unknown as SessionHandoff;
}

const label = (key: string) => (key === 'a' ? 'Studio' : `Server ${key}`);

describe('draftHoldsFromHandoff', () => {
  it('names each workspace and draft kind across active and inactive workspaces, never the contents', () => {
    const holds = draftHoldsFromHandoff(
      handoff({
        supervisor: [
          supervisor('a', { text: 'secret plan' }),
          supervisor('b', { queue: [{ id: 'q1' }] }),
          supervisor('c'),
        ],
        attention: [
          {
            serverKey: 'a',
            questions: [{ requestKey: 'r', answers: [{ index: 1, selected: [], freeText: 'x' }] }],
            help: [],
          },
        ],
        creation: [
          {
            serverKey: 'b',
            state: {
              name: 'New',
              description: '',
              images: [],
              attachments: [],
              imageUploads: [],
              attachmentUploads: [],
            },
          },
        ],
        reviewEdits: {
          edits: [
            { label: 'Plan review', destinationFeatureId: 'f1', onDisk: true },
            { label: 'Design review', destinationFeatureId: 'f2', onDisk: false },
          ],
          pendingDiscards: [],
        },
      }),
      label,
    );
    expect(holds.map((hold) => [hold.kind, hold.workspace, hold.window])).toEqual([
      ['supervisor-message', 'Studio', 'main'],
      ['supervisor-queue', 'Server b', 'main'],
      ['attention-answer', 'Studio', 'main'],
      ['creation-form', 'Server b', 'main'],
      ['review-edit', 'Design review', 'main'],
    ]);
    expect(JSON.stringify(holds)).not.toContain('secret plan');
  });

  it('holds nothing without a handoff or with only whitespace drafts', () => {
    expect(draftHoldsFromHandoff(null, label)).toEqual([]);
    expect(
      draftHoldsFromHandoff(handoff({ supervisor: [supervisor('a', { text: '   ' })] }), label),
    ).toEqual([]);
  });
});

describe('SettingsDraftHolds', () => {
  it('reads only the open Settings window report', () => {
    const registry = new SettingsDraftHolds();
    registry.replace(7, { items: [{ id: 'a:defaults', workspace: 'Studio' }] });
    expect(registry.read(7)).toEqual([
      {
        id: 'settings:a:defaults',
        kind: 'configuration-form',
        workspace: 'Studio',
        window: 'settings',
      },
    ]);
    expect(registry.read(null)).toEqual([]);
    expect(registry.read(8)).toEqual([]);
    registry.replace(7, { items: [] });
    expect(registry.read(7)).toEqual([]);
  });
});
