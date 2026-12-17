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
import type { AttentionItem } from '../../../../shared/ipc';
import {
  attentionIdentifyingLine,
  attentionKey,
  attentionOwner,
  attentionOwnerLabel,
  attentionProvenance,
  compareAttention,
  inboxItems,
  nextInSequence,
  nextRowAfterRemoval,
  ownerSequence,
  ownerSequenceKey,
} from './attentionModel';

function permission(id: string, at: string, extra: Partial<AttentionItem> = {}): AttentionItem {
  return {
    kind: 'permission',
    id,
    featureId: 'feature-1',
    toolName: 'Bash',
    summary: `run ${id}`,
    waitingSince: at,
    ...extra,
  } as AttentionItem;
}

const labels = {
  featureLabel: (id: string | undefined) => (id === 'feature-1' ? 'Search' : 'Other'),
};

describe('attention model', () => {
  it('keeps kind in the identity so a permission and a question sharing an id differ', () => {
    const question: AttentionItem = {
      kind: 'questions',
      id: 'req-1',
      featureId: 'feature-1',
      waitingSince: '2026-01-01T00:00:00Z',
      questions: [
        { index: 1, question: 'Which?', header: 'Branch', multiSelect: false, options: [] },
      ],
    };
    expect(attentionKey(permission('req-1', '2026-01-01T00:00:00Z'))).not.toBe(
      attentionKey(question),
    );
    expect(attentionIdentifyingLine(question)).toBe('Branch');
  });

  it('lists requests only: no recovery and no coordination wait', () => {
    const items: AttentionItem[] = [
      permission('p', '2026-01-01T00:00:00Z'),
      {
        kind: 'recovery',
        id: 'r',
        waitingSince: '2026-01-01T00:00:00Z',
        liveCount: 1,
        deadCount: 0,
      },
      {
        kind: 'help',
        id: 'f:s:waiting',
        featureId: 'feature-1',
        sessionId: 's',
        waitingSince: '2026-01-01T00:00:00Z',
        prompt: 'Agent has a question',
        waitingKind: 'coordinating',
      },
    ];
    expect(inboxItems(items).map((item) => item.id)).toEqual(['p']);
  });

  it('names a child pass through its parent and keeps its sequence apart', () => {
    const review: AttentionItem = {
      kind: 'review',
      id: 'review:child',
      featureId: 'child-1',
      parentFeatureId: 'feature-1',
      passName: 'Fix pass',
      waitingSince: '2026-01-01T00:00:00Z',
      reviewKind: 'PhasePlan',
      phase: 'plan',
    };
    expect(attentionOwner(review)).toEqual({
      kind: 'feature',
      featureId: 'child-1',
      parentFeatureId: 'feature-1',
    });
    expect(attentionOwnerLabel(review, labels)).toBe('Fix pass in Search');
    expect(ownerSequenceKey(review)).toBe('feature:child-1');
    expect(ownerSequenceKey(permission('p', '2026-01-01T00:00:00Z'))).toBe('feature:feature-1');
  });

  it('separates lookalike child requests by their agent', () => {
    const child = permission('p', '2026-01-01T00:00:00Z', {
      origin: 'child',
      childSessionId: 'session.agent_abcdefghijk',
    } as Partial<AttentionItem>);
    expect(attentionProvenance(child)).toBe('agent agent_ab…');
  });

  it('orders oldest first, then kind, then id', () => {
    const a = permission('b', '2026-01-01T00:00:00Z');
    const b = permission('a', '2026-01-01T00:00:00Z');
    const c = permission('c', '2025-12-31T00:00:00Z');
    expect([a, b, c].sort(compareAttention).map((item) => item.id)).toEqual(['c', 'a', 'b']);
  });

  it('continues after the answered request on the same owner, wrapping to the top', () => {
    const a = permission('a', '2026-01-01T00:00:01Z');
    const b = permission('b', '2026-01-01T00:00:02Z');
    const c = permission('c', '2026-01-01T00:00:03Z');
    const other = permission('x', '2026-01-01T00:00:04Z', { featureId: 'feature-2' });
    const seq = ownerSequenceKey(b);
    expect(nextInSequence([a, c, other], b, seq)?.id).toBe('c');
    expect(nextInSequence([a, other], c, seq)?.id).toBe('a');
    expect(nextInSequence([other], a, seq)).toBeNull();
    expect(ownerSequence([a, b, other], seq).map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('moves focus to the row now at the removed place, wrapping, or none', () => {
    expect(nextRowAfterRemoval(['a', 'b', 'c'], ['a', 'c'], 'b')).toBe('c');
    expect(nextRowAfterRemoval(['a', 'b', 'c'], ['a', 'b'], 'c')).toBe('a');
    expect(nextRowAfterRemoval(['a'], [], 'a')).toBeNull();
  });
});
