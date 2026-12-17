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

describe('SupervisorDraftsStore deliveries in flight', () => {
  const TIMEOUT = buildCanonicalError('E_REQUEST_TIMEOUT');

  function queued(id: string, text: string) {
    return { id, text, items: NO_ITEMS, errorReference: null };
  }

  function withQueue(...items: ReturnType<typeof queued>[]): SupervisorDraftsStore {
    const store = new SupervisorDraftsStore();
    store.adoptConversation('a', 'c1');
    for (const item of items) store.enqueue('a', item);
    return store;
  }

  it('takes a queued item out of the visible queue while its delivery is unresolved', () => {
    const store = withQueue(queued('q1', 'First'), queued('q2', 'Second'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    });
    expect(attempt).not.toBeNull();
    const entry = store.entry('a');
    expect(entry.queue.map((item) => item.id)).toEqual(['q2']);
    expect(entry.inFlight).toMatchObject({
      status: 'sending',
      conversationId: 'c1',
      message: { id: 'q1', text: 'First' },
    });
    expect(entry.inFlight?.message.clientMessageId).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
    // Only one delivery at a time per server.
    expect(store.beginDelivery('a', { message: entry.queue[0]!, origin: 'queue' })).toBeNull();
    store.settleDelivered('a', attempt!);
    expect(store.entry('a').inFlight).toBeNull();
  });

  it('keeps an uncertain delivery intact as unconfirmed, and Retry reuses its idempotency key', () => {
    const store = withQueue(queued('q1', 'Maybe sent'), queued('q2', 'Later'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    const key = store.entry('a').inFlight!.message.clientMessageId;
    store.settleFailed('a', attempt, TIMEOUT);
    const entry = store.entry('a');
    expect(entry.inFlight).toMatchObject({
      status: 'unconfirmed',
      message: { text: 'Maybe sent' },
    });
    expect(entry.queue.map((item) => item.id)).toEqual(['q2']);

    store.retryUnconfirmed('a');
    const retried = store.entry('a');
    expect(retried.inFlight).toBeNull();
    expect(retried.queue[0]).toMatchObject({ id: 'q1', next: true, clientMessageId: key });
    expect(retried.queue[1]?.id).toBe('q2');
  });

  it('removes an unconfirmed delivery only on request', () => {
    const store = withQueue(queued('q1', 'Maybe sent'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.settleFailed('a', attempt, TIMEOUT);
    store.removeUnconfirmed('a');
    expect(store.entry('a').inFlight).toBeNull();
    expect(store.entry('a').queue).toEqual([]);
  });

  it('puts a busy refusal back at the head and holds a certain failure on the item', () => {
    const store = withQueue(queued('q1', 'Busy'), queued('q2', 'Later'));
    let attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.settleBusy('a', attempt);
    expect(store.entry('a').queue.map((item) => item.id)).toEqual(['q1', 'q2']);
    expect(store.entry('a').queue[0]?.failure).toBeUndefined();
    expect(store.entry('a').inFlight).toBeNull();

    attempt = store.beginDelivery('a', { message: store.entry('a').queue[0]!, origin: 'queue' })!;
    store.settleFailed('a', attempt, REJECTED);
    expect(store.entry('a').queue[0]).toMatchObject({ id: 'q1', failure: REJECTED });
    expect(store.entry('a').inFlight).toBeNull();
  });

  it('confirms a delivery only by its own idempotency key in its own conversation', () => {
    const store = withQueue(queued('q1', 'Same words'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.settleFailed('a', attempt, TIMEOUT);
    const key = store.entry('a').inFlight!.message.clientMessageId!;
    // An unrelated identical message, or the same key in another conversation, proves nothing.
    expect(store.confirmDelivered('a', 'c1', 'some-other-key')).toBe(false);
    expect(store.confirmDelivered('a', 'c2', key)).toBe(false);
    expect(store.entry('a').inFlight).not.toBeNull();
    expect(store.confirmDelivered('a', 'c1', key)).toBe(true);
    expect(store.entry('a').inFlight).toBeNull();
  });

  it('confirms a retried item that was waiting in the queue when its first attempt commits late', () => {
    const store = withQueue(queued('q1', 'Maybe sent'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.settleFailed('a', attempt, TIMEOUT);
    const key = store.entry('a').inFlight!.message.clientMessageId!;
    store.retryUnconfirmed('a');
    expect(store.confirmDelivered('a', 'c1', key)).toBe(true);
    expect(store.entry('a').queue).toEqual([]);
  });

  it('ignores a stale reply from an earlier attempt', () => {
    const store = withQueue(queued('q1', 'Maybe sent'));
    const first = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.settleFailed('a', first, TIMEOUT);
    store.retryUnconfirmed('a');
    const second = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    expect(second).not.toBe(first);
    store.settleFailed('a', first, REJECTED);
    store.settleDelivered('a', first);
    store.settleBusy('a', first);
    expect(store.entry('a').inFlight).toMatchObject({ status: 'sending' });
    expect(store.entry('a').queue).toEqual([]);
  });

  it('gives a composer send that failed back to the composer, never over new typing', () => {
    const store = new SupervisorDraftsStore();
    store.adoptConversation('a', 'c1');
    const attempt = store.beginDelivery('a', {
      message: { id: 'm1', ...failed('From the composer') },
      origin: 'composer',
    })!;
    store.setText('a', 'New typing');
    store.settleFailed('a', attempt, TIMEOUT);
    const entry = store.entry('a');
    expect(entry.inFlight).toBeNull();
    expect(entry.text).toBe('New typing');
    expect(entry.alternate).toMatchObject({ text: 'From the composer' });
    expect(entry.alternate?.failure).toMatchObject({ uncertain: true, conversationId: 'c1' });
    // The late commit of that very send reconciles it; identical words under another key do not.
    const key = entry.alternate!.failure!.clientMessageId!;
    expect(store.reconcileCommitted('a', 'c1', 'From the composer', 'other-key')).toBe(false);
    expect(store.reconcileCommitted('a', 'c1', 'From the composer', key)).toBe(true);
    expect(store.entry('a').alternate).toBeNull();
    expect(store.entry('a').text).toBe('New typing');
  });

  it('labels the old queue separately when another client replaced the conversation', () => {
    const store = withQueue(queued('q1', 'Queued'), queued('q2', 'Also queued'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.settleFailed('a', attempt, TIMEOUT);
    store.setText('a', 'Draft stays');
    store.adoptConversation('a', 'c2');
    const entry = store.entry('a');
    expect(entry.queue).toEqual([]);
    expect(entry.inFlight).toBeNull();
    expect(entry.text).toBe('Draft stays');
    expect(entry.orphaned.map((item) => [item.id, item.conversationId])).toEqual([
      ['q1', 'c1'],
      ['q2', 'c1'],
    ]);
    store.removeOrphaned('a', 'q1');
    expect(entry.orphaned).toHaveLength(2);
    expect(store.entry('a').orphaned.map((item) => item.id)).toEqual(['q2']);
  });

  it('sends a failure in a replaced conversation to the old queue, never into the new one', () => {
    const store = withQueue(queued('q1', 'In flight'));
    const attempt = store.beginDelivery('a', {
      message: store.entry('a').queue[0]!,
      origin: 'queue',
    })!;
    store.adoptConversation('a', 'c2');
    store.settleBusy('a', attempt);
    expect(store.entry('a').queue).toEqual([]);
    expect(store.entry('a').orphaned.map((item) => item.id)).toEqual(['q1']);
  });

  it('discards the reset conversation’s queue on a confirmed local reset, keeping older ones', () => {
    const store = withQueue(queued('q1', 'Queued'));
    store.adoptConversation('a', 'c2');
    store.enqueue('a', queued('q2', 'Queued in c2'));
    // The new conversation's state can arrive before the reset reply.
    store.adoptConversation('a', 'c3');
    store.applyLocalReset('a', { previousConversationId: 'c2', conversationId: 'c3' });
    const entry = store.entry('a');
    expect(entry.conversationId).toBe('c3');
    expect(entry.queue).toEqual([]);
    expect(entry.orphaned.map((item) => item.id)).toEqual(['q1']);
  });

  it('discards only the acknowledged retiring queue, keeping later work apart', () => {
    const store = withQueue(queued('q1', 'Counted'), queued('q2', 'Also counted'));
    // Queued after the confirmation counted two messages.
    store.enqueue('a', queued('q3', 'Late'));
    store.applyLocalReset(
      'a',
      { previousConversationId: 'c1', conversationId: 'c2' },
      new Set(['q1', 'q2']),
    );
    const entry = store.entry('a');
    expect(entry.conversationId).toBe('c2');
    expect(entry.queue).toEqual([]);
    expect(entry.orphaned.map((item) => [item.id, item.conversationId])).toEqual([['q3', 'c1']]);
    expect(entry.text).toBe('');
  });

  it('keeps the same state when the replacement arrived first, discarding only what was counted', () => {
    const store = withQueue(queued('q1', 'Counted'), queued('q2', 'Late'));
    store.adoptConversation('a', 'c2');
    store.applyLocalReset(
      'a',
      { previousConversationId: 'c1', conversationId: 'c2' },
      new Set(['q1']),
    );
    expect(store.entry('a').orphaned.map((item) => item.id)).toEqual(['q2']);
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
