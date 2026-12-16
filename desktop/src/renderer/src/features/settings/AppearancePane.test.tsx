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
import { installAgenticoMock } from '../../test/agenticoMock';
import { AppearancePane } from './AppearancePane';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset['theme'];
});

async function renderPane() {
  render(<AppearancePane />);
  const group = await screen.findByRole('radiogroup', { name: 'Theme' });
  await waitFor(() => expect(group).toHaveAttribute('aria-busy', 'false'));
  return group;
}

describe('AppearancePane', () => {
  it('offers System, Light and Dark as named radios, each with a token-drawn preview', async () => {
    installAgenticoMock({ theme: { preference: 'system', resolved: 'dark' } });
    const group = await renderPane();

    expect(within(group).getAllByRole('radio')).toHaveLength(3);
    for (const name of ['System', 'Light', 'Dark']) {
      expect(within(group).getByRole('radio', { name })).toBeInTheDocument();
    }
    expect(within(group).getByRole('radio', { name: 'System' })).toBeChecked();
    // The previews are drawn from the token sets, not screenshots.
    const previews = group.querySelectorAll('[data-theme-preview]');
    expect([...previews].map((p) => p.getAttribute('data-theme-preview'))).toEqual([
      'light',
      'dark',
      'light',
      'dark',
    ]);
    expect(within(group).getByRole('radio', { name: 'System' })).toHaveAccessibleDescription(
      /Follows your OS appearance — dark now/i,
    );
  });

  it('moves and selects with the arrow keys, wrapping, with one tab stop', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ theme: { preference: 'system', resolved: 'dark' } });
    const group = await renderPane();
    const system = within(group).getByRole('radio', { name: 'System' });
    const light = within(group).getByRole('radio', { name: 'Light' });
    const dark = within(group).getByRole('radio', { name: 'Dark' });
    expect([system, light, dark].map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);

    system.focus();
    await user.keyboard('{ArrowRight}');
    expect(light).toHaveFocus();
    expect(light).toBeChecked();
    expect(mock.api.setThemePreference).toHaveBeenLastCalledWith('light');
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('light'));

    await user.keyboard('{ArrowDown}');
    expect(dark).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(system).toHaveFocus();
    expect(system).toBeChecked();
    await user.keyboard('{ArrowLeft}');
    expect(dark).toHaveFocus();
    await user.keyboard('{Home}');
    expect(system).toHaveFocus();
    await user.keyboard('{End}');
    expect(dark).toHaveFocus();
    await waitFor(() => expect(dark).toBeChecked());
    expect([system, light, dark].map((radio) => radio.tabIndex)).toEqual([-1, -1, 0]);
    expect(mock.api.setThemePreference.mock.calls.map(([p]) => p)).toEqual([
      'light',
      'dark',
      'system',
      'dark',
      'system',
      'dark',
    ]);
  });

  it('explains a failed write and shows the preference that is actually stored', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ theme: { preference: 'dark', resolved: 'dark' } });
    mock.api.setThemePreference.mockRejectedValue(new Error('EACCES'));
    const group = await renderPane();

    await user.click(within(group).getByRole('radio', { name: 'Light' }));

    const alert = (await screen.findByText(/Couldn’t save Light/)).closest(
      '[role="status"]',
    ) as HTMLElement;
    expect(alert).toHaveTextContent('Couldn’t save Light. Agentico is still using Dark.');
    expect(alert).toHaveTextContent('settings folder');
    expect(within(group).getByRole('radio', { name: 'Dark' })).toBeChecked();
    expect(document.documentElement.dataset['theme']).toBe('dark');

    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Couldn’t save Light/)).toBeNull();
  });

  it('follows a choice made in the other window', async () => {
    const mock = installAgenticoMock({ theme: { preference: 'system', resolved: 'dark' } });
    const group = await renderPane();
    act(() => mock.emitAppEvent({ type: 'theme', preference: 'light', resolved: 'light' }));
    expect(within(group).getByRole('radio', { name: 'Light' })).toBeChecked();
    expect(mock.api.setThemePreference).not.toHaveBeenCalled();
  });
});
