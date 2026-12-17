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
import { CreateFeatureInputSchema } from '../../../shared/ipc';
import { CreationDraftsStore, freshCreationDraft, type CreationDraftState } from './creationDrafts';

const REQUEST = CreateFeatureInputSchema.parse({
  name: 'Search revamp',
  description: '',
  repoKeys: ['repo-a'],
  useCurrentBranch: false,
  idempotencyKey: '0192f0c1-8f2a-7c3e-b9d1-3e4f5a6b7c8d',
});

function draftWithConfirmState(): CreationDraftState {
  return {
    ...freshCreationDraft(),
    stepIndex: 3,
    name: 'Search revamp',
    checkpointOverrides: { designReview: true },
    defaultsChanges: [{ label: 'Depth', before: 'Medium', after: 'Large' }],
    creationKeyUsed: true,
    scrollTop: 420,
    focusId: 'feature-exit-criteria',
    submission: {
      status: 'sending',
      submitted: {
        request: REQUEST,
        autoStart: false,
        sentAt: '2026-12-14T10:00:00.000Z',
        serverKey: 'server-a',
      },
    },
  };
}

describe('the creation draft handoff', () => {
  it('carries the complete Contract state and makes an in-flight send uncertain', () => {
    const store = new CreationDraftsStore();
    store.openDraft('server-a');
    store.noteLive('server-a', draftWithConfirmState());

    const handoff = store.exportHandoff();
    expect(handoff).toHaveLength(1);

    const restored = new CreationDraftsStore();
    restored.importHandoff(handoff);
    const state = restored.entry('server-a')?.state;
    expect(state).toMatchObject({
      restored: true,
      stepIndex: 3,
      checkpointOverrides: { designReview: true },
      defaultsChanges: [{ label: 'Depth', before: 'Medium', after: 'Large' }],
      creationKeyUsed: true,
      scrollTop: 420,
      focusId: 'feature-exit-criteria',
    });
    // The reply can no longer arrive: the record waits for the user, with
    // server continuity unknown and no match ruled out yet.
    expect(state?.submission).toMatchObject({
      status: 'uncertain',
      continuity: 'unknown',
      noneMatch: false,
      error: { code: 'creation_reply_lost' },
      submitted: { request: REQUEST, autoStart: false, serverKey: 'server-a' },
    });
  });

  it('maps the old confirmation screen to Contract without re-sending a request', () => {
    const store = new CreationDraftsStore();
    store.openDraft('server-a');
    store.noteLive('server-a', draftWithConfirmState());
    const [previous] = store.exportHandoff();
    if (!previous) throw new Error('Expected a draft');
    const restored = new CreationDraftsStore();
    restored.importHandoff([
      { ...previous, state: { ...previous.state, stepIndex: 1, settingsExpanded: false } },
    ]);
    expect(restored.entry('server-a')?.state).toMatchObject({
      stepIndex: 3,
      submission: { status: 'uncertain' },
    });
  });

  it('drops an earlier user ruling when the sheet is handed off again', () => {
    const store = new CreationDraftsStore();
    store.openDraft('server-a');
    const draft = draftWithConfirmState();
    store.noteLive('server-a', {
      ...draft,
      submission: {
        status: 'uncertain',
        submitted: draft.submission!.submitted,
        continuity: 'same',
        error: {
          code: 'E_REQUEST_TIMEOUT',
          class: 'blocking',
          title: 'Timed out',
          summary: 'No reply.',
        },
        noneMatch: true,
      },
    });

    const [entry] = store.exportHandoff();
    expect(entry?.state.submission).toMatchObject({ continuity: 'unknown', noneMatch: false });
  });

  it('carries folder preparation and clone inclusion choices, never an in-flight start', () => {
    const store = new CreationDraftsStore();
    store.openDraft('server-a');
    store.noteLive('server-a', {
      ...freshCreationDraft(),
      folderScope: '/work/mono',
      cleanupParent: '/work',
      declinedInitializeOperations: ['clone-0'],
      cloneAssociation: {
        idempotencyKey: 'key-2',
        operationId: 'clone-2',
        adopted: false,
        leftOut: true,
        cancelRequested: false,
        history: ['clone-1'],
        startInFlight: true,
      },
    });

    const restored = new CreationDraftsStore();
    restored.importHandoff(store.exportHandoff());
    expect(restored.entry('server-a')?.state).toMatchObject({
      folderScope: '/work/mono',
      cleanupParent: '/work',
      declinedInitializeOperations: ['clone-0'],
      cloneAssociation: {
        operationId: 'clone-2',
        leftOut: true,
        history: ['clone-1'],
        startInFlight: false,
      },
    });
  });
});
