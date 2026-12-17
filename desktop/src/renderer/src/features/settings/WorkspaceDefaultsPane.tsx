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
 * Settings › Workspace defaults: the connected workspace's defaults for new
 * work. The editor owns its reads, draft and verified saves; the pane
 * supplies the owner and pins Reset and Save in its footer.
 */
import type { ModelCatalogue } from '../../../../shared/ipc';
import { WorkspaceDefaultsEditor } from '../config/WorkspaceDefaultsEditor';
import { SettingsPaneFrame, SettingsPaneNote } from './SettingsPaneFrame';
import { settingsScopeLabel, useSettingsTarget } from './settingsTarget';

export interface WorkspaceDefaultsPaneProps {
  /** A catalogue fresher than the editor's own read (from a provider recheck). */
  catalogue?: ModelCatalogue | null;
}

export function WorkspaceDefaultsPane({ catalogue = null }: WorkspaceDefaultsPaneProps) {
  const target = useSettingsTarget();
  const owner = {
    serverKey: target.serverKey,
    name: settingsScopeLabel(target),
    status: target.status,
    generation: target.generation,
  };
  return (
    // One editor per server: a switch parks this server's draft and opens the other's.
    <WorkspaceDefaultsEditor
      key={target.serverKey ?? 'none'}
      catalogue={catalogue}
      owner={owner}
      frame={({ body, footer, state }) => (
        <SettingsPaneFrame
          pane="workspace-defaults"
          target={target}
          state={state}
          description="Defaults for new work on this server: models and effort per phase, Inquireness, input alerts, Auto mode and gates. Features can override each setting in their own configuration."
          notes={
            <SettingsPaneNote>
              Saved to the server when you choose Save changes. Input alerts and Auto mode apply
              live to features set to Workspace default; everything else is copied into new features
              when they are created.
            </SettingsPaneNote>
          }
          footer={footer ?? undefined}
        >
          {body}
        </SettingsPaneFrame>
      )}
    />
  );
}
