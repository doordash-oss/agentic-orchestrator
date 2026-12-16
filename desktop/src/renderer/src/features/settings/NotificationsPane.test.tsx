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
import { afterEach, describe, expect, it } from 'vitest';
import { defaultSettings, type Settings } from '../../../../shared/ipc';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { NotificationsPane } from './NotificationsPane';

afterEach(cleanup);

function settingsWith(previewEnabled: boolean): Settings {
  return { ...defaultSettings(), notifications: { previewEnabled } };
}

async function renderPane() {
  render(<NotificationsPane />);
  const toggle = await screen.findByRole('switch', { name: 'Show details in notifications' });
  await waitFor(() => expect(toggle).toBeEnabled());
  return toggle;
}

describe('NotificationsPane', () => {
  it('is off by default and shows fictional generic and preview bodies without reading work', async () => {
    const mock = installAgenticoMock();
    const toggle = await renderPane();
    expect(toggle).not.toBeChecked();

    const examples = screen.getByRole('region', { name: 'What notifications show' });
    const off = within(examples).getByRole('group', { name: 'Details off' });
    const on = within(examples).getByRole('group', { name: 'Details on' });
    expect(off).toHaveAttribute('data-active', 'true');
    expect(on).toHaveAttribute('data-active', 'false');
    expect(off).toHaveTextContent('Agentico needs attention.');
    expect(off).toHaveTextContent('Supervisor finished a turn.');
    expect(on).toHaveTextContent('Permission · Checkout redesign · Bash');
    expect(on).toHaveTextContent('Supervisor · Updated [path] and opened the review.');
    expect(examples).toHaveTextContent(/made-up/i);

    // Static copy only: nothing about real work is read and nothing is sent.
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
    expect(mock.api.getAttention).not.toHaveBeenCalled();
    expect(mock.api.listFeatures).not.toHaveBeenCalled();
  });

  it('says what On reveals, how it is redacted, and where feature input alerts live', async () => {
    installAgenticoMock();
    await renderPane();
    const pane = screen.getByRole('region', { name: 'Notifications' });
    expect(pane).toHaveTextContent(/180 characters/);
    expect(pane).toHaveTextContent(/paths and tokens are removed/i);
    expect(pane).toHaveTextContent(/Input alerts/);
    expect(pane).toHaveTextContent(/Workspace defaults/);
  });

  it('saves a change immediately and reflects it', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    mock.api.updateSettings.mockResolvedValue(settingsWith(true));
    const toggle = await renderPane();

    await user.click(toggle);

    expect(mock.api.updateSettings).toHaveBeenCalledWith({
      notifications: { previewEnabled: true },
    });
    await waitFor(() => expect(toggle).toBeChecked());
    expect(
      within(screen.getByRole('region', { name: 'What notifications show' })).getByRole('group', {
        name: 'Details on',
      }),
    ).toHaveAttribute('data-active', 'true');
  });

  it('shows the stored state and a remedy when saving fails', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ settings: settingsWith(false) });
    mock.api.updateSettings.mockRejectedValue(ipcError('E_INTERNAL', 'Write failed.'));
    const toggle = await renderPane();

    await user.click(toggle);

    const alert = (await screen.findByText(/Couldn’t save the change/)).closest(
      '[role="status"]',
    ) as HTMLElement;
    expect(alert).toHaveTextContent(
      'Couldn’t save the change. Notification details are still off.',
    );
    expect(alert).toHaveTextContent(/settings folder/);
    expect(toggle).not.toBeChecked();
    // The stored value was read back, not assumed.
    expect(mock.api.getSettings).toHaveBeenCalledTimes(2);
  });

  it('settles rapid toggles on the latest choice', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock();
    const resolvers: Array<() => void> = [];
    mock.api.updateSettings.mockImplementation(
      (patch: { notifications: { previewEnabled: boolean } }) =>
        new Promise<Settings>((resolve) => {
          resolvers.push(() => resolve(settingsWith(patch.notifications.previewEnabled)));
        }),
    );
    const toggle = await renderPane();

    await user.click(toggle);
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    // The first write acknowledges late; the newer choice stays.
    await act(async () => {
      resolvers[0]!();
      await Promise.resolve();
    });
    expect(toggle).not.toBeChecked();
    await act(async () => {
      resolvers[1]!();
      await Promise.resolve();
    });
    expect(toggle).not.toBeChecked();
  });

  it('follows a change made elsewhere', async () => {
    const mock = installAgenticoMock();
    const toggle = await renderPane();
    act(() => mock.emitAppEvent({ type: 'notifications', previewEnabled: true }));
    expect(toggle).toBeChecked();
  });
});
