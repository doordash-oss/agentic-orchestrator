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
import type {
  SupervisorBackgroundTask,
  SupervisorMessageRequest,
  SupervisorState,
} from '../../../../shared/ipc';
import { ipcError, supervisorPendingPermission, supervisorState } from '../../test/agenticoMock';
import { SupervisorDraftsStore, type SupervisorQueuedMessage } from './supervisorDrafts';
import { SupervisorDeliveryController, type DeliveryBridge } from './supervisorDelivery';

const SERVER = 'server-a';
const OTHER = 'server-b';
const CHOSEN = { harness: 'claude', model: 'claude-opus', effort: 'high' };
const IDLE = supervisorState({
  settings: CHOSEN,
  lifecycle: 'idle',
  lastTurnOutcome: 'completed',
  sessionId: 'session-1',
});
const RUNNING: SupervisorState = { ...IDLE, lifecycle: 'running', lastTurnOutcome: 'completed' };
const EMPTY = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };

function message(id: string, overrides: Partial<SupervisorQueuedMessage> = {}) {
  return { id, text: id, items: EMPTY, errorReference: null, ...overrides };
}

/** Lets queued microtasks and settled promises run. */
async function flush(): Promise<void> {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

function setup() {
  const drafts = new SupervisorDraftsStore();
  const sent: SupervisorMessageRequest[] = [];
  const bridge = {
    sendSupervisorMessage: vi.fn(async (request: SupervisorMessageRequest) => {
      sent.push(request);
      return {
        record: {
          seq: sent.length,
          kind: 'user' as const,
          messages: [{ text: request.text }],
          clientMessageId: request.clientMessageId,
          at: '2026-12-14T10:00:00.000Z',
        },
        state: IDLE,
      } as never;
    }),
    interruptSupervisor: vi.fn(async (): Promise<{ state: SupervisorState }> => ({
      state: { ...IDLE, lastTurnOutcome: 'interrupted' },
    })),
  } satisfies DeliveryBridge;
  const controller = new SupervisorDeliveryController(drafts, () => bridge);
  controller.attach(SERVER);
  const stream = (state: SupervisorState, key = SERVER): void =>
    controller.observeEvent(key, { type: 'state', state } as never);
  const queue = (...ids: string[]): void => {
    for (const id of ids) expect(drafts.enqueue(SERVER, message(id))).toBeNull();
  };
  /** A turn this session watches start and complete. */
  const completeTurn = async (): Promise<void> => {
    stream(RUNNING);
    stream(IDLE);
    await flush();
  };
  return { drafts, bridge, sent, controller, stream, queue, completeTurn };
}

describe('SupervisorDeliveryController', () => {
  it('releases one queued message per watched completion, in order', async () => {
    const { sent, stream, queue, completeTurn } = setup();
    stream(RUNNING);
    queue('first', 'second');
    stream(IDLE);
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['first']);
    // A repeated idle event is not a new completion.
    stream(IDLE);
    await flush();
    expect(sent).toHaveLength(1);
    await completeTurn();
    expect(sent.map((request) => request.text)).toEqual(['first', 'second']);
  });

  it('never sends on a snapshot, remount or reconnect alone', async () => {
    const { controller, sent, stream, queue } = setup();
    queue('waiting');
    controller.observeSnapshot(SERVER, IDLE);
    await flush();
    expect(sent).toHaveLength(0);

    stream(RUNNING);
    // The connection drops mid-turn and returns already idle.
    controller.attach(null);
    controller.attach(SERVER);
    stream(IDLE);
    await flush();
    expect(sent).toHaveLength(0);
    expect(controller.snapshot(SERVER).missed).toBe(true);
  });

  it('pauses on a server change and keeps each server independent', async () => {
    const { controller, drafts, sent, stream } = setup();
    stream(RUNNING);
    controller.attach(OTHER);
    stream(IDLE, OTHER);
    drafts.enqueue(OTHER, message('other server'));
    await flush();
    // Only a completion watched on that server counts there.
    expect(sent).toHaveLength(0);
    stream(RUNNING, OTHER);
    stream(IDLE, OTHER);
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['other server']);
  });

  it('rejects a stale generation completing after a newer one', async () => {
    const { sent, stream, queue } = setup();
    stream({ ...RUNNING, generation: 2 });
    queue('next');
    stream({ ...IDLE, generation: 1 });
    await flush();
    expect(sent).toHaveLength(0);
  });

  it('holds the queue after a stopped or failed turn until a later success', async () => {
    const { sent, stream, queue, completeTurn } = setup();
    stream(RUNNING);
    queue('held');
    stream({ ...IDLE, lastTurnOutcome: 'interrupted' });
    await flush();
    expect(sent).toHaveLength(0);
    await completeTurn();
    expect(sent.map((request) => request.text)).toEqual(['held']);
  });

  it('waits through a decision and releases when the turn then completes', async () => {
    const { controller, sent, stream, queue } = setup();
    stream(RUNNING);
    queue('after decision');
    stream({
      ...RUNNING,
      lifecycle: 'waiting_permission',
      pendingRequests: [supervisorPendingPermission()],
    });
    expect(controller.sendNowRefusal(SERVER)).toBe('decision');
    await flush();
    expect(sent).toHaveLength(0);
    stream(IDLE);
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['after decision']);
  });

  it('never releases because a decision was merely answered', async () => {
    const { controller, sent, stream, queue } = setup();
    stream(RUNNING);
    queue('held');
    const resume = controller.pause(SERVER);
    stream(IDLE);
    const request = supervisorPendingPermission();
    controller.observeEvent(SERVER, { type: 'request', request, generation: 0 } as never);
    controller.resolveRequest(SERVER, request.id);
    resume();
    await flush();
    expect(sent).toHaveLength(0);
  });

  it('returns a busy refusal to the head without an error or a retry loop', async () => {
    const { bridge, drafts, sent, stream, queue, completeTurn } = setup();
    bridge.sendSupervisorMessage.mockRejectedValueOnce(ipcError('turn_active', 'Busy.'));
    stream(RUNNING);
    queue('try later');
    stream(IDLE);
    await flush();
    await flush();
    expect(bridge.sendSupervisorMessage).toHaveBeenCalledTimes(1);
    expect(drafts.entry(SERVER).queue[0]).toMatchObject({ text: 'try later' });
    expect(drafts.entry(SERVER).queue[0]?.failure).toBeUndefined();
    expect(sent).toHaveLength(0);
    await completeTurn();
    expect(sent.map((request) => request.text)).toEqual(['try later']);
  });

  it('Send now stops a running turn once and waits for a streamed end', async () => {
    const { bridge, controller, drafts, sent, stream, queue } = setup();
    stream(RUNNING);
    queue('stays', 'jump');
    const second = drafts.entry(SERVER).queue[1]!.id;
    await controller.sendNow(SERVER, second);
    await controller.sendNow(SERVER, second);
    expect(bridge.interruptSupervisor).toHaveBeenCalledTimes(1);
    expect(drafts.entry(SERVER).queue[0]).toMatchObject({ id: second, next: true });
    // The acknowledgment arrived; nothing goes until the stream confirms it.
    await flush();
    expect(sent).toHaveLength(0);
    stream({ ...IDLE, lastTurnOutcome: 'interrupted' });
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['jump']);
    expect(drafts.entry(SERVER).queue.map((item) => item.text)).toEqual(['stays']);
  });

  it('holds a Send now row whose stop failed; no later idle sends it', async () => {
    const { bridge, controller, drafts, sent, stream, queue } = setup();
    bridge.interruptSupervisor.mockRejectedValueOnce(ipcError('stop_failed', 'Could not stop.'));
    stream(RUNNING);
    queue('priority');
    const id = drafts.entry(SERVER).queue[0]!.id;
    await controller.sendNow(SERVER, id);
    expect(drafts.entry(SERVER).queue[0]).toMatchObject({
      hold: { reason: 'stop-failed' },
    });
    expect(drafts.entry(SERVER).queue[0]?.next).toBeUndefined();
    expect(controller.snapshot(SERVER).notice).toMatchObject({ kind: 'stop-failed' });
    stream(IDLE);
    await flush();
    expect(sent).toHaveLength(0);
    // An explicit retry sends it at rest.
    await controller.sendNow(SERVER, id);
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['priority']);
  });

  it('sends a Send now row directly when nothing is running', async () => {
    const { controller, drafts, sent, stream, queue } = setup();
    stream({ ...IDLE, lastTurnOutcome: 'failed' });
    queue('now');
    await controller.sendNow(SERVER, drafts.entry(SERVER).queue[0]!.id);
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['now']);
  });

  it('refuses Send now while a harness switch is pending or a delivery is unresolved', async () => {
    const { controller, drafts, stream, queue } = setup();
    stream({
      ...RUNNING,
      pendingChange: {
        kind: 'harness',
        requestId: 'switch-1',
        target: { harness: 'codex', model: 'gpt', effort: '' },
      },
    } as SupervisorState);
    queue('waits');
    expect(await controller.sendNow(SERVER, drafts.entry(SERVER).queue[0]!.id)).toBe(
      'switch-pending',
    );
    drafts.beginDelivery(SERVER, { message: message('flying'), origin: 'composer' });
    expect(controller.sendNowRefusal(SERVER)).toBe('unresolved');
  });

  it('holds rows queued for another harness until Resume queue', async () => {
    const { controller, drafts, sent, stream } = setup();
    stream(RUNNING);
    drafts.enqueue(SERVER, message('for claude', { destination: 'claude' }));
    drafts.enqueue(SERVER, message('also claude', { destination: 'claude' }));
    const codex = { ...IDLE, settings: { harness: 'codex', model: 'gpt', effort: '' } };
    stream(codex);
    await flush();
    expect(sent).toHaveLength(0);
    // A fresh success on the new harness never authorizes the old queue.
    stream({ ...codex, lifecycle: 'running' });
    stream(codex);
    await flush();
    expect(sent).toHaveLength(0);

    controller.resumeQueue(SERVER, 'codex');
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['for claude']);
    expect(drafts.entry(SERVER).queue[0]).toMatchObject({ destination: 'codex' });
  });

  it('keeps a completion seen while paused and releases on resume', async () => {
    const { controller, sent, stream, queue } = setup();
    stream(RUNNING);
    queue('after cancel');
    const resume = controller.pause(SERVER);
    stream(IDLE);
    await flush();
    expect(sent).toHaveLength(0);
    resume();
    resume();
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['after cancel']);
  });

  it('skips a stop request whose task already finished and sends the next', async () => {
    const { controller, drafts, sent, stream } = setup();
    const task: SupervisorBackgroundTask = {
      id: 'task-1',
      providerId: 'shell-1',
      generation: 0,
      title: 'Watch CI',
      kind: 'monitor',
      state: 'completed',
    } as SupervisorBackgroundTask;
    stream(RUNNING);
    drafts.enqueue(
      SERVER,
      message('stop it', {
        task: {
          conversationId: IDLE.conversationId,
          generation: 0,
          taskId: 'task-1',
          providerId: 'shell-1',
          title: 'Watch CI',
        },
      }),
    );
    drafts.enqueue(SERVER, message('next one'));
    stream({ ...IDLE, backgroundTasks: [task] });
    await flush();
    expect(sent.map((request) => request.text)).toEqual(['next one']);
    expect(controller.snapshot(SERVER).notice).toMatchObject({
      kind: 'task-finished',
      title: 'Watch CI',
    });
  });

  it('holds a stop request whose task identity changed for review', async () => {
    const { drafts, sent, stream } = setup();
    stream(RUNNING);
    drafts.enqueue(
      SERVER,
      message('stop it', {
        task: {
          conversationId: IDLE.conversationId,
          generation: 0,
          taskId: 'task-1',
          providerId: 'shell-1',
          title: 'Watch CI',
        },
      }),
    );
    stream({
      ...IDLE,
      backgroundTasks: [
        {
          id: 'task-1',
          providerId: 'shell-9',
          generation: 1,
          title: 'Watch CI',
          kind: 'monitor',
          state: 'running',
        } as SupervisorBackgroundTask,
      ],
    });
    await flush();
    expect(sent).toHaveLength(0);
    expect(drafts.entry(SERVER).queue[0]).toMatchObject({ hold: { reason: 'task-review' } });
  });
});
