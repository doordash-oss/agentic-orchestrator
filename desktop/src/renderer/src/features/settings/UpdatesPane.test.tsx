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

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerUpdateState, UpdateState } from '../../../../shared/ipc';
import {
  defaultServerUpdateState,
  defaultUpdateState,
  installAgenticoMock,
  readySnapshot,
} from '../../test/agenticoMock';
import { ServerUpdateCard } from '../ServerUpdateCard';
import { SettingsPaneHost } from './SettingsPaneHost';

afterEach(cleanup);

const READY: UpdateState = defaultUpdateState({
  status: 'ready',
  targetVersion: '0.2.0',
  signatureStatus: 'verified',
  message: 'A verified update is downloaded and ready to install.',
  checkedAt: '2026-07-20T10:00:00.000Z',
  nextCheckAt: '2026-07-20T16:10:00.000Z',
  impact: {
    runtime: 'app-owned',
    workflows: 0,
    supervisor: 'none',
    protectedOperations: 0,
    verified: true,
  },
});

const IDLE_ACTIVITY = {
  features: 0,
  supervisorActive: false,
  supervisorWaiting: false,
  repository: 0,
  pendingAdmissions: 0,
  detectionFailed: false,
};

function desktop(): HTMLElement {
  return screen.getByRole('region', { name: 'Desktop app' });
}

describe('Updates pane: desktop target', () => {
  it('shows the version comparison, verification, check times and actual transfer progress', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'downloading',
        targetVersion: '0.2.0',
        signatureStatus: 'verified',
        message: 'Downloading the verified update package.',
        progress: { downloadedBytes: 512 * 1024, totalBytes: 2 * 1024 * 1024 },
      }),
    });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    await within(target).findByText('Downloading');
    expect(within(target).getByText('Installed')).toBeVisible();
    expect(within(target).getByText('0.2.0')).toBeVisible();
    expect(within(target).getByText('Signature verified')).toBeVisible();
    expect(within(target).getByText('Last check')).toBeVisible();
    expect(within(target).getByText('Next check')).toBeVisible();
    const bar = within(target).getByRole('progressbar', { name: 'Desktop update download' });
    expect(bar).toHaveAttribute('aria-valuenow', '25');
    expect(within(target).getByText('25% · 512 KB of 2.0 MB')).toBeVisible();
    // The transfer is not offered as installable.
    expect(within(target).queryByRole('button', { name: 'Restart to Update' })).toBeNull();
  });

  it('keeps an external server out of a desktop restart: no supervisor warning, restart allowed', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: {
        ...READY,
        impact: {
          runtime: 'external',
          workflows: 0,
          supervisor: 'none',
          protectedOperations: 0,
          verified: true,
        },
      },
    });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    expect(await within(target).findByText(/The external server keeps running/)).toBeVisible();
    expect(target).not.toHaveTextContent('Updating restarts the supervisor');
    expect(within(target).getByRole('button', { name: 'Restart to Update' })).toBeEnabled();
  });

  it('holds install actions while the bundled runtime runs behind an external connection', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: {
        ...READY,
        activeWorkSummary: 'The bundled runtime is still running behind the external connection.',
        impact: {
          runtime: 'background-bundled',
          workflows: 0,
          supervisor: 'none',
          protectedOperations: 0,
          verified: true,
        },
      },
    });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    expect(await within(target).findByText(/Switch back to it before installing/)).toBeVisible();
    for (const name of ['Restart to Update', 'Install When Idle', 'Stop Work and Install Now']) {
      expect(within(target).queryByRole('button', { name })).toBeNull();
    }
  });

  it('lets repository work finish: scheduling only, no stop-and-install', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: {
        ...READY,
        activeWorkSummary: '1 repository operation must finish',
        impact: {
          runtime: 'app-owned',
          workflows: 0,
          supervisor: 'none',
          protectedOperations: 1,
          verified: true,
        },
      },
    });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    expect(await within(target).findByRole('button', { name: 'Install When Idle' })).toBeVisible();
    expect(within(target).queryByRole('button', { name: 'Stop Work and Install Now' })).toBeNull();
    expect(within(target).getByText('1 repository operation must finish')).toBeVisible();
  });

  it('keeps a pending choice visible and cancels it once, explaining withdrawals', async () => {
    const user = userEvent.setup();
    const scheduled: UpdateState = {
      ...READY,
      status: 'scheduled',
      activeWorkSummary: '1 workflow',
      message: 'Update installation is scheduled for the next idle window.',
    };
    const mock = installAgenticoMock({ readiness: readySnapshot(), updates: scheduled });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    expect(await within(target).findByText('Waiting for idle')).toBeVisible();
    expect(within(target).getByRole('button', { name: 'Scheduled for Idle' })).toBeDisabled();
    await user.click(within(target).getByRole('button', { name: 'Cancel Scheduled Install' }));
    expect(mock.api.cancelScheduledUpdate).toHaveBeenCalledOnce();
    expect(await within(target).findByText('Ready')).toBeVisible();
    expect(within(target).queryByRole('button', { name: 'Cancel Scheduled Install' })).toBeNull();
  });

  it('names unsent work by workspace and kind, never its contents', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: {
        ...READY,
        message:
          'Unsent work would be lost by restarting. Send, save or discard it, then choose again.',
        withdrawn: 'Install when idle was withdrawn. Unsent work would be lost by restarting.',
        holds: [
          {
            id: 'main:k:supervisor-message',
            kind: 'supervisor-message',
            workspace: 'Studio',
            window: 'main',
          },
          {
            id: 'settings:x',
            kind: 'configuration-form',
            workspace: 'Workspace defaults',
            window: 'settings',
          },
        ],
      },
    });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    expect(await within(target).findByText('Unsent supervisor message')).toBeVisible();
    expect(within(target).getByText('Studio · the main window')).toBeVisible();
    expect(within(target).getByText('Unsaved configuration')).toBeVisible();
    expect(within(target).getByText(/Install when idle was withdrawn/)).toBeVisible();
  });

  describe('acting on one hold', () => {
    const REVISION = 'a'.repeat(64);
    const HELD: UpdateState = {
      ...READY,
      message:
        'Unsent work would be lost by restarting. Send, save or discard it, then choose again.',
      holds: [
        {
          id: 'main:k:supervisor-message',
          kind: 'supervisor-message',
          workspace: 'Studio',
          window: 'main',
          reachable: true,
          copyable: true,
          revision: REVISION,
        },
        {
          id: 'main:k:creation-form',
          kind: 'creation-form',
          workspace: 'Lab',
          window: 'main',
          reachable: false,
          copyable: false,
          revision: 'b'.repeat(64),
        },
      ],
    };
    const CLEARED: UpdateState = { ...READY, holds: [] };

    async function renderHeld() {
      const mock = installAgenticoMock({ readiness: readySnapshot(), updates: HELD });
      render(<SettingsPaneHost pane="updates" />);
      const target = await screen.findByRole('region', { name: 'Desktop app' });
      await within(target).findByText('Unsent supervisor message');
      return { mock, target };
    }

    it('offers Return and Copy only where they apply, naming each item', async () => {
      const { target } = await renderHeld();
      expect(
        within(target).getByRole('button', {
          name: 'Return to unsent supervisor message in Studio',
        }),
      ).toBeVisible();
      expect(
        within(target).getByRole('button', { name: 'Copy unsent supervisor message in Studio' }),
      ).toBeVisible();
      expect(
        within(target).getByRole('button', {
          name: 'Discard unsent supervisor message in Studio…',
        }),
      ).toBeVisible();
      expect(
        within(target).queryByRole('button', { name: /^Return to new feature form/ }),
      ).toBeNull();
      expect(within(target).queryByRole('button', { name: /^Copy new feature form/ })).toBeNull();
      expect(
        within(target).getByRole('button', { name: 'Discard new feature form in Lab…' }),
      ).toBeVisible();
    });

    it('returns to a reachable hold without installing', async () => {
      const user = userEvent.setup();
      const { mock, target } = await renderHeld();
      mock.api.resolveUpdateDraftHold.mockResolvedValue({ outcome: 'returned', state: HELD });
      await user.click(
        within(target).getByRole('button', {
          name: 'Return to unsent supervisor message in Studio',
        }),
      );
      expect(mock.api.resolveUpdateDraftHold).toHaveBeenCalledWith({
        holdId: 'main:k:supervisor-message',
        action: 'return',
      });
      expect(
        await within(target).findByText('Returned to the unsent supervisor message in Studio.'),
      ).toBeVisible();
      expect(mock.api.restartToUpdate).not.toHaveBeenCalled();
    });

    it('announces a copy, and a failed copy that keeps the draft', async () => {
      const user = userEvent.setup();
      const { mock, target } = await renderHeld();
      const copy = within(target).getByRole('button', {
        name: 'Copy unsent supervisor message in Studio',
      });
      mock.api.resolveUpdateDraftHold.mockResolvedValueOnce({ outcome: 'copied', state: HELD });
      await user.click(copy);
      expect(mock.api.resolveUpdateDraftHold).toHaveBeenCalledWith({
        holdId: 'main:k:supervisor-message',
        action: 'copy',
      });
      expect(
        await within(target).findByText(
          'Copied the unsent supervisor message in Studio. The draft is kept.',
        ),
      ).toHaveAttribute('role', 'status');

      mock.api.resolveUpdateDraftHold.mockResolvedValueOnce({
        outcome: 'copy-failed',
        state: HELD,
      });
      await user.click(copy);
      expect(
        await within(target).findByText(
          'Couldn’t copy the unsent supervisor message in Studio. The draft is kept.',
        ),
      ).toBeVisible();
      expect(within(target).getByText('Unsent supervisor message')).toBeVisible();
    });

    it('discards only after an inline confirmation naming that one item', async () => {
      const user = userEvent.setup();
      const { mock, target } = await renderHeld();
      const trigger = within(target).getByRole('button', {
        name: 'Discard unsent supervisor message in Studio…',
      });
      await user.click(trigger);
      expect(mock.api.resolveUpdateDraftHold).not.toHaveBeenCalled();
      const confirm = within(target).getByRole('group', { name: 'Confirm discard' });
      expect(
        within(confirm).getByText(
          'Discard the unsent supervisor message in Studio? It can’t be recovered.',
        ),
      ).toBeVisible();
      expect(within(confirm).queryByText(/new feature form/)).toBeNull();
      const keep = within(confirm).getByRole('button', { name: 'Keep it' });
      expect(keep).toHaveFocus();

      await user.click(keep);
      expect(within(target).queryByRole('group', { name: 'Confirm discard' })).toBeNull();
      expect(mock.api.resolveUpdateDraftHold).not.toHaveBeenCalled();
      expect(
        within(target).getByRole('button', {
          name: 'Discard unsent supervisor message in Studio…',
        }),
      ).toHaveFocus();

      mock.api.resolveUpdateDraftHold.mockResolvedValue({ outcome: 'discarded', state: CLEARED });
      await user.click(
        within(target).getByRole('button', {
          name: 'Discard unsent supervisor message in Studio…',
        }),
      );
      await user.click(
        within(within(target).getByRole('group', { name: 'Confirm discard' })).getByRole('button', {
          name: 'Discard',
        }),
      );
      expect(mock.api.resolveUpdateDraftHold).toHaveBeenCalledWith({
        holdId: 'main:k:supervisor-message',
        action: 'discard',
        revision: REVISION,
      });
      expect(
        await within(target).findByText(
          'Discarded the unsent supervisor message in Studio. Nothing else holds the restart; choose an install again when you’re ready.',
        ),
      ).toBeVisible();
      expect(within(target).queryByText('Unsent work holds the restart')).toBeNull();
      // Clearing the holds never installs by itself.
      expect(mock.api.restartToUpdate).not.toHaveBeenCalled();
      expect(mock.api.installUpdateWhenIdle).not.toHaveBeenCalled();
      expect(mock.api.installUpdateNow).not.toHaveBeenCalled();
    });

    it('keeps a draft that changed since it was listed and says so', async () => {
      const user = userEvent.setup();
      const { mock, target } = await renderHeld();
      mock.api.resolveUpdateDraftHold.mockResolvedValue({ outcome: 'changed', state: HELD });
      await user.click(
        within(target).getByRole('button', {
          name: 'Discard unsent supervisor message in Studio…',
        }),
      );
      await user.click(
        within(within(target).getByRole('group', { name: 'Confirm discard' })).getByRole('button', {
          name: 'Discard',
        }),
      );
      expect(
        await within(target).findByText(
          'The unsent supervisor message in Studio changed since it was listed, so it was kept. Review it, then choose again.',
        ),
      ).toBeVisible();
      expect(within(target).getByText('Unsent supervisor message')).toBeVisible();
    });
  });

  it('keeps the last reading through a failed refresh, labels it and withholds actions', async () => {
    const mock = installAgenticoMock({ readiness: readySnapshot(), updates: READY });
    render(<SettingsPaneHost pane="updates" />);
    const target = await screen.findByRole('region', { name: 'Desktop app' });
    expect(await within(target).findByRole('button', { name: 'Restart to Update' })).toBeVisible();

    mock.api.getUpdates.mockImplementation(() => Promise.reject(new Error('main unavailable')));
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'updates.changed' }));
    expect(await within(target).findByText('Ready · last reading')).toBeVisible();
    expect(within(target).queryByRole('button', { name: 'Restart to Update' })).toBeNull();
    expect(within(target).getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  it('requires a renewed review when the interruption changes while confirming', async () => {
    const user = userEvent.setup();
    const busy: UpdateState = {
      ...READY,
      activeWorkSummary: '1 workflow',
      impact: {
        runtime: 'app-owned',
        workflows: 1,
        supervisor: 'none',
        protectedOperations: 0,
        verified: true,
      },
    };
    const mock = installAgenticoMock({ readiness: readySnapshot(), updates: busy });
    render(<SettingsPaneHost pane="updates" />);
    await user.click(
      await within(await screen.findByRole('region', { name: 'Desktop app' })).findByRole(
        'button',
        { name: 'Stop Work and Install Now' },
      ),
    );
    const dialog = screen.getByRole('dialog', { name: 'Install update confirmation' });
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus(),
    );
    expect(dialog).toHaveTextContent('1 workflow would be asked to stop.');

    mock.api.getUpdates.mockImplementation(() =>
      Promise.resolve({
        ...busy,
        impact: { ...busy.impact!, workflows: 2 },
      }),
    );
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'updates.changed' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      /changed while this was open/,
    );
    expect(within(dialog).queryByRole('button', { name: 'Stop Work and Install Now' })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'I reviewed the change' }));
    await user.click(within(dialog).getByRole('button', { name: 'Stop Work and Install Now' }));
    expect(mock.api.installUpdateNow).toHaveBeenCalledOnce();
    expect(mock.api.installUpdateNow).toHaveBeenCalledWith({ consent: true, stopActiveWork: true });
    expect(desktop()).toBeVisible();
  });
});

function serverMock(state: Partial<ServerUpdateState>) {
  return installAgenticoMock({
    readiness: readySnapshot(),
    serverUpdate: defaultServerUpdateState({
      status: 'available',
      latestVersion: '0.2.0',
      ...state,
    }),
  });
}

async function card(): Promise<HTMLElement> {
  render(<ServerUpdateCard serverLabel="flux-box" onOpenExternal={vi.fn()} />);
  const region = await screen.findByRole('region', { name: 'Server updates' });
  await within(region).findByRole('heading', { name: 'Server: flux-box (v0.1.0)' });
  return region;
}

describe('Updates pane: server target', () => {
  it('renders an unsupported installation with its remedy and no actions', async () => {
    serverMock({ status: 'unsupported', remediation: 'Update this server with Homebrew.' });
    const region = await card();
    expect(within(region).getByText('Update this server with Homebrew.')).toBeVisible();
    expect(within(region).queryByRole('button', { name: /install|check/i })).toBeNull();
  });

  it('honors the retry deadline instead of offering Check', async () => {
    serverMock({
      status: 'up_to_date',
      latestVersion: '0.1.0',
      retryNotBefore: '2999-01-01T00:00:00Z',
    });
    const region = await card();
    expect(within(region).queryByRole('button', { name: 'Check now' })).toBeNull();
    expect(within(region).getByText(/accepts another check after/)).toBeVisible();
  });

  it('withholds Install now for repository work and says why', async () => {
    serverMock({ activity: { ...IDLE_ACTIVITY, repository: 1 } });
    const region = await card();
    expect(within(region).getByRole('button', { name: 'Install when idle' })).toBeVisible();
    expect(within(region).queryByRole('button', { name: /install now/i })).toBeNull();
    expect(
      within(region).getByText(/Repository operations on the server must finish/),
    ).toBeVisible();
  });

  it('confirms scheduling first when the supervisor is already waiting', async () => {
    const user = userEvent.setup();
    const mock = serverMock({
      activity: { ...IDLE_ACTIVITY, supervisorActive: true, supervisorWaiting: true },
    });
    const region = await card();
    await user.click(within(region).getByRole('button', { name: 'Install when idle' }));
    const dialog = screen.getByRole('dialog', { name: 'Schedule server update confirmation' });
    expect(dialog).toHaveTextContent('interrupts that open request');
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus(),
    );
    await user.keyboard('{Escape}');
    expect(mock.api.installServerUpdate).not.toHaveBeenCalled();
    await user.click(within(region).getByRole('button', { name: 'Install when idle' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Install when idle' }),
    );
    expect(mock.api.installServerUpdate).toHaveBeenCalledWith({
      when: 'idle',
      expected: { serverKey: 'default-runtime', generation: 0, version: '0.2.0' },
    });
  });

  it('confirms a possible automatic skip before cancelling, and cancels the reviewed version', async () => {
    const user = userEvent.setup();
    const mock = serverMock({
      status: 'scheduled',
      policy: 'auto',
      method: 'idle',
      targetVersion: '0.2.0',
      scheduledFor: '2026-09-18T02:00:00Z',
    });
    const region = await card();
    expect(within(region).getByText('Waiting for window')).toBeVisible();
    await user.click(within(region).getByRole('button', { name: 'Cancel install' }));
    const dialog = screen.getByRole('dialog', { name: 'Cancel server update confirmation' });
    expect(dialog).toHaveTextContent(/may skip 0.2.0 until a newer release/);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel install' }));
    expect(mock.api.cancelServerUpdate).toHaveBeenCalledWith({
      expected: { serverKey: 'default-runtime', generation: 0, version: '0.2.0' },
    });
  });

  it('cancels directly under notify policy', async () => {
    const user = userEvent.setup();
    const mock = serverMock({ status: 'downloading', method: 'now', targetVersion: '0.2.0' });
    const region = await card();
    await user.click(within(region).getByRole('button', { name: 'Cancel install' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.api.cancelServerUpdate).toHaveBeenCalledOnce();
  });

  it('confirms moving a scheduled idle wait to now, naming the lost schedule', async () => {
    const user = userEvent.setup();
    const mock = serverMock({ status: 'scheduled', method: 'idle', targetVersion: '0.2.0' });
    const region = await card();
    await user.click(within(region).getByRole('button', { name: 'Install now instead' }));
    const dialog = screen.getByRole('dialog', {
      name: 'Install scheduled server update now confirmation',
    });
    expect(dialog).toHaveTextContent(/idle wait for 0.2.0 on flux-box is cancelled first/);
    expect(dialog).toHaveTextContent(/may end up with no schedule/);
    await user.click(within(dialog).getByRole('button', { name: 'Install now instead' }));
    expect(mock.api.installServerUpdate).toHaveBeenCalledWith({
      when: 'now',
      expected: { serverKey: 'default-runtime', generation: 0, version: '0.2.0' },
    });
  });

  it('keeps a failed refresh identifiable as the last reading, without actions', async () => {
    const mock = serverMock({});
    const region = await card();
    expect(within(region).getByRole('button', { name: 'Install now' })).toBeVisible();
    mock.api.getServerUpdate.mockImplementation(() => Promise.reject(new Error('lost')));
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'resync' }));
    expect(await within(region).findByText('Available · last reading')).toBeVisible();
    expect(within(region).queryByRole('button', { name: 'Install now' })).toBeNull();
    expect(within(region).getByRole('button', { name: 'Retry reading' })).toBeVisible();
  });

  it('confirms health only from a matching receipt', async () => {
    serverMock({
      status: 'confirmed',
      currentVersion: '0.1.0',
      latestVersion: '0.1.0',
      receipt: { outcome: 'confirmed', fromVersion: '0.0.9', toVersion: '0.1.0' },
    });
    const region = await card();
    expect(within(region).getByText('Updated')).toBeVisible();
    expect(within(region).getByText('0.0.9 → 0.1.0 · confirmed healthy')).toBeVisible();
  });
});
