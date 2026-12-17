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

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConnectionStateSchema,
  type DraftCaptureReport,
  type SessionHandoff,
} from '../../shared/ipc';
import App from './App';
import { installAgenticoMock, readySnapshot, supervisorState } from './test/agenticoMock';

afterEach(cleanup);

function install() {
  return installAgenticoMock({
    connection: ConnectionStateSchema.parse({
      status: 'ready',
      stage: 'ready',
      detail: 'Connected.',
      ownership: 'external',
      kind: 'local',
      serverKey: 'key-alpha',
      serverName: 'key-alpha',
    }),
    readiness: readySnapshot(),
    supervisorState: supervisorState({
      settings: { harness: 'claude', model: 'claude-opus', effort: 'high' },
    }),
  });
}

type Mock = ReturnType<typeof install>;

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message the supervisor' });
}

async function answerTo(mock: Mock, requestId: string): Promise<DraftCaptureReport> {
  await waitFor(() =>
    expect(
      mock.api.completeDraftCapture.mock.calls.some(
        ([report]) => (report as DraftCaptureReport).requestId === requestId,
      ),
    ).toBe(true),
  );
  return mock.api.completeDraftCapture.mock.calls
    .map(([report]) => report as DraftCaptureReport)
    .find((report) => report.requestId === requestId)!;
}

describe('App answers a draft capture', () => {
  it('pushes the handoff now, then reports the unsent message as carried, without contents', async () => {
    const user = userEvent.setup();
    const mock = install();
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    await user.type(composer(), 'Unsent thought');
    const pushesBefore = mock.api.replaceSessionHandoff.mock.calls.length;

    act(() => mock.emitDraftCaptureRequested({ requestId: 'cap-1' }));
    const report = await answerTo(mock, 'cap-1');

    expect(report.items).toEqual([
      expect.objectContaining({
        kind: 'supervisor-message',
        serverKey: 'key-alpha',
        carried: true,
      }),
    ]);
    expect(JSON.stringify(report)).not.toContain('Unsent thought');
    // A fresh push carrying the text happened before the answer.
    const pushes = mock.api.replaceSessionHandoff.mock.calls;
    expect(pushes.length).toBeGreaterThan(pushesBefore);
    const last = pushes[pushes.length - 1]![0] as SessionHandoff;
    expect(last.drafts?.supervisor[0]?.text).toBe('Unsent thought');
    const answerOrder = mock.api.completeDraftCapture.mock.invocationCallOrder[0]!;
    const pushOrder = mock.api.replaceSessionHandoff.mock.invocationCallOrder[pushes.length - 1]!;
    expect(pushOrder).toBeLessThan(answerOrder);
    // Nothing is sent on capture.
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(composer()).toHaveValue('Unsent thought');
  });

  it('reports nothing carried when the handoff push fails', async () => {
    const user = userEvent.setup();
    const mock = install();
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    await user.type(composer(), 'Unsent thought');
    mock.api.replaceSessionHandoff.mockRejectedValue(new Error('main unavailable'));

    act(() => mock.emitDraftCaptureRequested({ requestId: 'cap-2' }));
    const report = await answerTo(mock, 'cap-2');
    expect(report.items).toHaveLength(1);
    expect(report.items[0]!.carried).toBe(false);
  });

  it('discards the listed message only while it is unchanged', async () => {
    const user = userEvent.setup();
    const mock = install();
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    await user.type(composer(), 'Unsent thought');
    act(() => mock.emitDraftCaptureRequested({ requestId: 'list-1' }));
    const listed = (await answerTo(mock, 'list-1')).items[0]!;

    await user.type(composer(), ', more');
    act(() =>
      mock.emitDraftCaptureRequested({
        requestId: 'stale',
        discard: { itemId: listed.id, revision: listed.revision },
      }),
    );
    const stale = await answerTo(mock, 'stale');
    expect(stale.discarded).toBe(false);
    expect(composer()).toHaveValue('Unsent thought, more');

    const current = stale.items[0]!;
    act(() =>
      mock.emitDraftCaptureRequested({
        requestId: 'fresh',
        discard: { itemId: current.id, revision: current.revision },
      }),
    );
    const fresh = await answerTo(mock, 'fresh');
    expect(fresh.discarded).toBe(true);
    expect(fresh.items).toEqual([]);
    await waitFor(() => expect(composer()).toHaveValue(''));
  });

  it('waits for the session to be restored before answering, and stops listening on unmount', async () => {
    const mock = install();
    let restore: (value: { handoff: null }) => void = () => undefined;
    mock.api.getSessionHandoff.mockReturnValue(
      new Promise((resolve) => {
        restore = resolve;
      }),
    );
    render(<App />);
    act(() => mock.emitDraftCaptureRequested({ requestId: 'early' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mock.api.completeDraftCapture).not.toHaveBeenCalled();

    await act(async () => {
      restore({ handoff: null });
      await Promise.resolve();
    });
    expect((await answerTo(mock, 'early')).items).toEqual([]);

    cleanup();
    mock.api.completeDraftCapture.mockClear();
    mock.emitDraftCaptureRequested({ requestId: 'after-unmount' });
    await Promise.resolve();
    expect(mock.api.completeDraftCapture).not.toHaveBeenCalled();
  });
});
