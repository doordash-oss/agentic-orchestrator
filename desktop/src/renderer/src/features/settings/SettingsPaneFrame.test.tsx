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

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionState } from '../../../../shared/ipc';
import { SettingsField, SettingsPaneFrame, SettingsPaneNote } from './SettingsPaneFrame';
import { DESKTOP_TARGET, nextSettingsTarget } from './settingsTarget';

afterEach(cleanup);

const REMOTE: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'external',
  kind: 'remote',
  serverKey: 'ab12cd34'.padEnd(32, '0'),
  serverName: 'build-box',
};

describe('SettingsPaneFrame', () => {
  it('names the region by the pane heading and keeps the scope label beside it', () => {
    render(
      <SettingsPaneFrame
        pane="workspace-defaults"
        target={nextSettingsTarget(null, REMOTE)}
        description="Defaults for new work."
      >
        <p>content</p>
      </SettingsPaneFrame>,
    );
    const region = screen.getByRole('region', { name: 'Workspace defaults' });
    const heading = within(region).getByRole('heading', { level: 1, name: 'Workspace defaults' });
    const scope = within(region).getByText('Remote · build-box · ab12cd');
    // Heading and scope share the pinned header, outside the scroller.
    expect(heading.parentElement).toBe(scope.parentElement);
    expect(region.querySelector('.settings-pane__body')).not.toContainElement(scope);
    expect(region).toHaveAccessibleDescription('Remote · build-box · ab12cd');
    expect(region).toHaveAttribute('data-scope', 'server');
    expect(region).toHaveAttribute('data-server-kind', 'remote');
    expect(region).toHaveAttribute('data-target-status', 'ready');
    expect(within(region).getByText('Defaults for new work.')).toBeVisible();
  });

  it('renders notes inside the scroller and the footer after it, never over it', () => {
    render(
      <SettingsPaneFrame
        pane="advanced"
        target={DESKTOP_TARGET}
        notes={<SettingsPaneNote tone="attention">Takes effect after restart.</SettingsPaneNote>}
        footer={<button type="button">Restart Now</button>}
        state="pending-restart"
      >
        <p>last row</p>
      </SettingsPaneFrame>,
    );
    const region = screen.getByRole('region', { name: 'Advanced' });
    expect(within(region).getByText('This desktop')).toBeVisible();
    expect(region).toHaveAttribute('data-state', 'pending-restart');
    const body = region.querySelector('.settings-pane__body')!;
    const footer = region.querySelector('.settings-pane__footer')!;
    expect(body).toContainElement(screen.getByText('Takes effect after restart.'));
    expect(body).toContainElement(screen.getByText('last row'));
    expect(body).not.toContainElement(screen.getByRole('button', { name: 'Restart Now' }));
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Restart Now' }));
    // The footer follows the scroller in document order (and in the grid).
    expect(body.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('omits the footer and intro when a pane supplies none', () => {
    render(
      <SettingsPaneFrame pane="notifications" target={DESKTOP_TARGET}>
        <p>row</p>
      </SettingsPaneFrame>,
    );
    const region = screen.getByRole('region', { name: 'Notifications' });
    expect(region.querySelector('.settings-pane__footer')).toBeNull();
    expect(region.querySelector('.settings-pane__intro')).toBeNull();
  });
});

describe('SettingsField', () => {
  it('labels its control', () => {
    render(
      <SettingsField label="Runtime path" htmlFor="runtime-path" hint="Restart to apply.">
        <input id="runtime-path" />
      </SettingsField>,
    );
    expect(screen.getByRole('textbox', { name: 'Runtime path' })).toBeVisible();
    expect(screen.getByText('Restart to apply.')).toBeVisible();
  });
});
