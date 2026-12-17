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

import { describe, expect, it, vi } from 'vitest';
import {
  DraftCaptureCoordinator,
  exitLosses,
  windowCloseLosses,
  type DraftCaptureDeps,
  type DraftCaptureTarget,
} from '../draftCapture';
import { draftRevision, reviewDraftContent } from '../../shared/draftItems';
import type { DraftCaptureItem, DraftCaptureRequest, ReviewDraftKey } from '../../shared/ipc';

const key: ReviewDraftKey = {
  runtimeId: 'local',
  featureId: 'feat-1',
  reviewId: 'rev-1',
  baseDraftRevision: 'base',
} as ReviewDraftKey;

async function reviewItem(text: string, carried = false): Promise<DraftCaptureItem> {
  const id = 'main:review:local:feat-1:rev-1:base';
  return {
    id,
    kind: 'review-edit',
    serverKey: 'local',
    label: 'Plan review',
    carried,
    revision: await draftRevision({ id, content: reviewDraftContent(key, text) }),
    review: { key },
  };
}

function harness(overrides: Partial<DraftCaptureDeps> = {}) {
  const sent: { window: string; request: DraftCaptureRequest }[] = [];
  let answer: (window: string, request: DraftCaptureRequest) => void = () => {};
  let counter = 0;
  const target = (window: 'main' | 'settings', senderId: number): DraftCaptureTarget => ({
    window,
    senderId,
    send: (request) => {
      sent.push({ window, request });
      answer(window, request);
    },
  });
  const deps: DraftCaptureDeps = {
    targets: () => [target('main', 1), target('settings', 2)],
    retainedHandoff: () => null,
    readReviewCopy: () => null,
    workspaceLabel: (serverKey) => (serverKey === 'local' ? 'Local runtime' : 'Another server'),
    makeRequestId: () => `req-${String(++counter)}`,
    timeoutMs: 50,
    ...overrides,
  };
  const coordinator = new DraftCaptureCoordinator(deps);
  return {
    coordinator,
    sent,
    onSend(handler: (window: string, request: DraftCaptureRequest) => void) {
      answer = handler;
    },
  };
}

describe('DraftCaptureCoordinator', () => {
  it('names a window that does not answer in time as unchecked, never clear', async () => {
    vi.useFakeTimers();
    try {
      const { coordinator, onSend } = harness();
      onSend((window, request) => {
        if (window === 'main') coordinator.complete(1, { requestId: request.requestId, items: [] });
      });
      const report = coordinator.capture();
      await vi.advanceTimersByTimeAsync(50);
      await expect(report).resolves.toEqual({ items: [], unchecked: ['settings'] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts an answer only from the window it asked', async () => {
    const { coordinator, onSend } = harness({
      targets: () => [{ window: 'main', senderId: 1, send: (request) => queue.push(request) }],
    });
    const queue: DraftCaptureRequest[] = [];
    onSend(() => {});
    const report = coordinator.capture();
    await vi.waitFor(() => expect(queue).toHaveLength(1));
    const requestId = queue[0]!.requestId;
    expect(coordinator.complete(2, { requestId, items: [] })).toEqual({ accepted: false });
    expect(coordinator.complete(1, { requestId, items: [] })).toEqual({ accepted: true });
    expect(coordinator.complete(1, { requestId, items: [] })).toEqual({ accepted: false });
    await expect(report).resolves.toEqual({ items: [], unchecked: [] });
  });

  it('a carried draft survives the window closing but not the process exiting', async () => {
    const { coordinator, onSend } = harness({
      targets: () => [{ window: 'main', senderId: 1, send: (request) => reply(request) }],
    });
    const reply = (request: DraftCaptureRequest) =>
      queueMicrotask(() =>
        coordinator.complete(1, {
          requestId: request.requestId,
          items: [
            {
              id: 'main:local:supervisor-message',
              kind: 'supervisor-message',
              serverKey: 'local',
              label: null,
              carried: true,
              revision: 'a'.repeat(64),
            },
          ],
        }),
      );
    onSend(() => {});
    const report = await coordinator.capture();
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      workspace: 'Local runtime',
      survivesWindowClose: true,
      survivesExit: false,
    });
    expect(windowCloseLosses(report).items).toEqual([]);
    expect(exitLosses(report).items).toHaveLength(1);
  });

  it('exempts a review edit only when its disk copy is exactly the latest text', async () => {
    const current = await reviewItem('latest text');
    for (const [disk, safe] of [
      ['latest text', true],
      ['older text', false],
      [null, false],
    ] as const) {
      const { coordinator } = harness({
        targets: () => [
          {
            window: 'main',
            senderId: 1,
            send: (request) =>
              queueMicrotask(() =>
                coordinator.complete(1, { requestId: request.requestId, items: [current] }),
              ),
          },
        ],
        readReviewCopy: () => disk,
      });
      const report = await coordinator.capture();
      expect(report.items[0]!.survivesExit).toBe(safe);
      expect(report.items[0]!.survivesWindowClose).toBe(safe);
      expect(report.items[0]!.name).toBe('Plan review');
    }
  });

  it('with no main window, reads the retained handoff a recreated window resumes', async () => {
    const { coordinator } = harness({
      targets: () => [],
      retainedHandoff: () =>
        ({
          generation: 1,
          servers: [],
          drafts: {
            supervisor: [
              {
                serverKey: 'remote-1',
                text: 'hello',
                items: { images: [], attachments: [], imageUploads: [], attachmentUploads: [] },
                alternate: null,
                failure: null,
                queue: [],
                orphaned: [],
                inFlight: null,
              },
            ],
            attention: [],
            creation: [],
          },
        }) as never,
    });
    const report = await coordinator.capture();
    expect(report.unchecked).toEqual([]);
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      window: 'main',
      kind: 'supervisor-message',
      workspace: 'Another server',
      survivesWindowClose: true,
      survivesExit: false,
    });
  });

  it('a window torn down mid-send is unchecked', async () => {
    const { coordinator } = harness({
      targets: () => [
        {
          window: 'main',
          senderId: 1,
          send: () => {
            throw new Error('destroyed');
          },
        },
      ],
    });
    await expect(coordinator.capture()).resolves.toEqual({ items: [], unchecked: ['main'] });
  });

  it('asks the main window to drop exactly one draft at the listed revision', async () => {
    const requests: DraftCaptureRequest[] = [];
    const { coordinator } = harness({
      targets: () => [
        {
          window: 'main',
          senderId: 1,
          send: (request) => {
            requests.push(request);
            queueMicrotask(() =>
              coordinator.complete(1, { requestId: request.requestId, items: [], discarded: true }),
            );
          },
        },
      ],
    });
    await expect(coordinator.discard('item-1', 'f'.repeat(64))).resolves.toBe(true);
    expect(requests[0]!.discard).toEqual({ itemId: 'item-1', revision: 'f'.repeat(64) });
  });

  it('cannot discard without a main window to answer', async () => {
    const { coordinator } = harness({ targets: () => [] });
    await expect(coordinator.discard('item-1', 'f'.repeat(64))).resolves.toBeNull();
  });
});
