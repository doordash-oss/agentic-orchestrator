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
import { buildCanonicalError } from '../../../../shared/errors';
import {
  isUncertainSendError,
  SupervisorDraftsStore,
  type SupervisorDraftItems,
} from './supervisorDrafts';

const NO_ITEMS: SupervisorDraftItems = {
  images: [],
  attachments: [],
  imageUploads: [],
  attachmentUploads: [],
};
const WITH_FILE: SupervisorDraftItems = { ...NO_ITEMS, attachments: ['/tmp/plan.md'] };
const REJECTED = buildCanonicalError('E_INTERNAL');

function failed(text: string, items = NO_ITEMS) {
  return { text, items, errorReference: null };
}

describe('SupervisorDraftsStore send recovery', () => {
  it('restores a rejected message into an empty composer with its error', () => {
    const store = new SupervisorDraftsStore();
    store.recordSendFailure('a', failed('First message', WITH_FILE), REJECTED, {
      conversationId: 'c1',
      uncertain: false,
    });
    const entry = store.entry('a');
    expect(entry.text).toBe('First message');
    expect(entry.items).toEqual(WITH_FILE);
    expect(entry.failure?.error).toBe(REJECTED);
    expect(entry.alternate).toBeNull();
  });

  it('keeps new typing in the composer and the rejected message beside it', () => {
    const store = new SupervisorDraftsStore();
    store.setText('a', 'Already typing');
    store.recordSendFailure('a', failed('First message', WITH_FILE), REJECTED, {
      conversationId: 'c1',
      uncertain: false,
    });
    const entry = store.entry('a');
    expect(entry.text).toBe('Already typing');
    expect(entry.failure).toBeNull();
    expect(entry.alternate).toMatchObject({ text: 'First message', items: WITH_FILE });
    expect(entry.alternate?.failure?.error).toBe(REJECTED);
  });

  it('swaps intact drafts both ways without merging or losing error context', () => {
    const store = new SupervisorDraftsStore();
    store.setText('a', 'Already typing');
    store.recordSendFailure('a', failed('First message', WITH_FILE), REJECTED, {
      conversationId: 'c1',
      uncertain: false,
    });
    store.swapAlternate('a');
    let entry = store.entry('a');
    expect(entry.text).toBe('First message');
    expect(entry.items).toEqual(WITH_FILE);
    expect(entry.failure?.error).toBe(REJECTED);
    expect(entry.alternate).toMatchObject({
      text: 'Already typing',
      items: NO_ITEMS,
      failure: null,
    });

    store.swapAlternate('a');
    entry = store.entry('a');
    expect(entry.text).toBe('Already typing');
    expect(entry.alternate).toMatchObject({ text: 'First message' });
    expect(entry.alternate?.failure?.error).toBe(REJECTED);
    expect(entry.queue).toEqual([]);
  });

  it('keeps both drafts through a new conversation but clears their errors', () => {
    const store = new SupervisorDraftsStore();
    store.adoptConversation('a', 'c1');
    store.setText('a', 'Already typing');
    store.recordSendFailure('a', failed('First message'), REJECTED, {
      conversationId: 'c1',
      uncertain: false,
    });
    store.clearSendErrors('a');
    store.adoptConversation('a', 'c2');
    const entry = store.entry('a');
    expect(entry.text).toBe('Already typing');
    expect(entry.alternate).toMatchObject({ text: 'First message', failure: null });
  });

  it('keeps each server’s drafts apart', () => {
    const store = new SupervisorDraftsStore();
    store.setText('a', 'On A');
    store.recordSendFailure('a', failed('Rejected on A'), REJECTED, {
      conversationId: 'c1',
      uncertain: false,
    });
    expect(store.entry('b').alternate).toBeNull();
    expect(store.entry('b').text).toBe('');
  });

  it('reconciles a late commit of an uncertain send once, removing the unchanged draft', () => {
    const store = new SupervisorDraftsStore();
    store.setText('a', 'Already typing');
    store.recordSendFailure('a', failed('Maybe sent'), buildCanonicalError('E_REQUEST_TIMEOUT'), {
      conversationId: 'c1',
      uncertain: true,
    });
    expect(store.reconcileCommitted('a', 'c2', 'Maybe sent')).toBe(false);
    expect(store.reconcileCommitted('a', 'c1', 'Maybe sent')).toBe(true);
    expect(store.entry('a').alternate).toBeNull();
    expect(store.entry('a').text).toBe('Already typing');
    expect(store.reconcileCommitted('a', 'c1', 'Maybe sent')).toBe(false);
  });

  it('clears only the error when the committed draft was edited since', () => {
    const store = new SupervisorDraftsStore();
    store.recordSendFailure('a', failed('Maybe sent'), buildCanonicalError('E_REQUEST_TIMEOUT'), {
      conversationId: 'c1',
      uncertain: true,
    });
    store.setText('a', 'Maybe sent, edited');
    expect(store.reconcileCommitted('a', 'c1', 'Maybe sent')).toBe(true);
    expect(store.entry('a').text).toBe('Maybe sent, edited');
    expect(store.entry('a').failure).toBeNull();
  });

  it('removes an unchanged composer draft whose uncertain send committed', () => {
    const store = new SupervisorDraftsStore();
    store.recordSendFailure('a', failed('Maybe sent'), buildCanonicalError('E_REQUEST_TIMEOUT'), {
      conversationId: 'c1',
      uncertain: true,
    });
    expect(store.reconcileCommitted('a', 'c1', 'Maybe sent')).toBe(true);
    expect(store.entry('a').text).toBe('');
    expect(store.entry('a').failure).toBeNull();
  });

  it('discards the alternate draft on request', () => {
    const store = new SupervisorDraftsStore();
    store.setText('a', 'Already typing');
    store.recordSendFailure('a', failed('First message'), REJECTED, {
      conversationId: 'c1',
      uncertain: false,
    });
    store.discardAlternate('a');
    expect(store.entry('a').alternate).toBeNull();
    expect(store.entry('a').text).toBe('Already typing');
  });

  it('marks the first handoff of a conversation once', () => {
    const store = new SupervisorDraftsStore();
    expect(store.claimHandoff('a', 'c1')).toBe(true);
    expect(store.claimHandoff('a', 'c1')).toBe(false);
    expect(store.claimHandoff('a', 'c2')).toBe(true);
    expect(store.entry('a').handoffConversation).toBe('c2');
  });
});

describe('isUncertainSendError', () => {
  it('treats timeouts and lost connections as uncertain, refusals as confirmed', () => {
    expect(isUncertainSendError(buildCanonicalError('E_REQUEST_TIMEOUT'))).toBe(true);
    expect(isUncertainSendError(buildCanonicalError('E_IPC_UNREACHABLE'))).toBe(true);
    expect(isUncertainSendError(buildCanonicalError('E_SERVER_CRASHED'))).toBe(true);
    expect(isUncertainSendError(buildCanonicalError('E_NOT_CONNECTED'))).toBe(false);
    expect(isUncertainSendError(buildCanonicalError('E_INTERNAL'))).toBe(false);
  });
});
