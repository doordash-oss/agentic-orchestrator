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
import { SettingsField, SettingsPaneFrame } from './SettingsPaneFrame';
import { nextSettingsTarget } from './settingsTarget';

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
  it('names the pane and its controls and describes the server scope', () => {
    render(
      <SettingsPaneFrame
        pane="workspace-defaults"
        target={nextSettingsTarget(null, REMOTE)}
        description="Defaults for new work."
      >
        <SettingsField label="Runtime path" htmlFor="runtime-path" hint="Restart to apply.">
          <input id="runtime-path" />
        </SettingsField>
      </SettingsPaneFrame>,
    );
    const region = screen.getByRole('region', { name: 'Workspace defaults' });
    expect(
      within(region).getByRole('heading', { level: 1, name: 'Workspace defaults' }),
    ).toBeVisible();
    expect(within(region).getByText('Remote · build-box · ab12cd')).toBeVisible();
    expect(region).toHaveAccessibleDescription('Remote · build-box · ab12cd');
    expect(within(region).getByText('Defaults for new work.')).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Runtime path' })).toBeVisible();
    expect(screen.getByText('Restart to apply.')).toBeVisible();
  });
});
