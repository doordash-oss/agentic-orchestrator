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
 * work. The editor owns its own reads and saves; the pane supplies the scope.
 */
import type { ModelCatalogue } from '../../../../shared/ipc';
import { WorkspaceDefaultsPanel } from '../ConfigEditor';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { useSettingsTarget } from './settingsTarget';

export interface WorkspaceDefaultsPaneProps {
  /** A catalogue fresher than the editor's own read (from a provider recheck). */
  catalogue?: ModelCatalogue | null;
}

export function WorkspaceDefaultsPane({ catalogue = null }: WorkspaceDefaultsPaneProps) {
  const target = useSettingsTarget();
  return (
    <SettingsPaneFrame
      pane="workspace-defaults"
      target={target}
      description="Default models per phase, inquireness, and gates for new work. Features can override each setting in their own configuration."
    >
      <WorkspaceDefaultsPanel catalogue={catalogue} />
    </SettingsPaneFrame>
  );
}
