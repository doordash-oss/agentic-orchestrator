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
 * The shell's half of "New conversation": the toolbar button and the routed
 * target both start a fresh conversation on the Supervisor page, once per
 * request.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultSettings } from '../../../shared/ipc';
import {
  installAgenticoMock,
  supervisorRecord,
  supervisorState,
  supervisorTranscriptPage,
} from '../test/agenticoMock';
import { WorkspaceShell } from './WorkspaceShell';

afterEach(cleanup);

function installHomeWithHistory() {
  const mock = installAgenticoMock({
    settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
    features: [],
    supervisorState: supervisorState({
      settings: { harness: 'claude', model: 'claude-opus', effort: 'high' },
      lifecycle: 'idle',
      lastTurnOutcome: 'completed',
      sessionId: '__supervisor__.supervisor-conversation-1.1',
      headSeq: 1,
    }),
    supervisorTranscript: supervisorTranscriptPage({
      items: [
        supervisorRecord({
          seq: 1,
          messages: [{ index: 1, role: 'user', type: 'text', text: 'Old question' }],
        }),
      ],
      firstSeq: 1,
      lastSeq: 1,
      headSeq: 1,
    }),
  });
  return mock;
}

function conversation(): HTMLElement {
  return screen.getByRole('region', { name: 'Supervisor conversation' });
}

describe('WorkspaceShell new-conversation delivery', () => {
  it('starts a fresh conversation on every toolbar click', async () => {
    const mock = installHomeWithHistory();
    render(<WorkspaceShell />);
    const user = userEvent.setup();
    const toolbar = await screen.findByRole('banner', { name: 'Workspace toolbar' });
    expect(await within(conversation()).findByText('Old question')).toBeVisible();
    mock.api.getSupervisorTranscript.mockResolvedValue(supervisorTranscriptPage());

    await user.click(within(toolbar).getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(within(conversation()).queryByText('Old question')).toBeNull());
    expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1);

    await user.click(within(toolbar).getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(2));
  });

  it('starts a fresh conversation for the routed palette/menu target', async () => {
    const mock = installHomeWithHistory();
    const { rerender } = render(<WorkspaceShell />);
    expect(
      await within(await screen.findByRole('region', { name: 'Supervisor' })).findByText(
        'Old question',
      ),
    ).toBeVisible();
    mock.api.getSupervisorTranscript.mockResolvedValue(supervisorTranscriptPage());

    rerender(<WorkspaceShell routeRequest={{ id: 7, event: { target: 'new-conversation' } }} />);

    await waitFor(() => expect(within(conversation()).queryByText('Old question')).toBeNull());
    expect(mock.api.resetSupervisor).toHaveBeenCalledOnce();
  });
});
