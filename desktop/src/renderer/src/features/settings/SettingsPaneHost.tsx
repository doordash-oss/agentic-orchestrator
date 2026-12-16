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
 * Renders the one active Settings pane. Every pane owns its reads and
 * subscriptions, so the panes that are not shown are unmounted and nothing
 * polls or listens on their behalf.
 *
 * The host stays mounted across pane switches and holds only what must
 * outlive a pane: the server target (so its generation keeps counting) and
 * the model catalogue a provider recheck returned, which the Workspace
 * defaults pane shows for the same server.
 */
import { useCallback, useState } from 'react';
import type { ModelCatalogue, SettingsPaneId } from '../../../../shared/ipc';
import type { PaneFocusIntent } from '../settingsPanes';
import { AdvancedPane } from './AdvancedPane';
import { AppearancePane } from './AppearancePane';
import { DiagnosticsPane } from './DiagnosticsPane';
import { NotificationsPane } from './NotificationsPane';
import { ProvidersPane } from './ProvidersPane';
import { ServersPane } from './ServersPane';
import { SettingsTargetProvider, useSettingsTarget } from './settingsTarget';
import { UpdatesPane } from './UpdatesPane';
import { WorkspaceDefaultsPane } from './WorkspaceDefaultsPane';
import { WorkspaceRootsPane } from './WorkspaceRootsPane';

export interface SettingsPaneHostProps {
  pane: SettingsPaneId;
  /** Within-pane focus intent delivered by a settings deep link. */
  focusIntent?: PaneFocusIntent | null;
}

export function SettingsPaneHost(props: SettingsPaneHostProps) {
  return (
    <SettingsTargetProvider>
      <ActivePane {...props} />
    </SettingsTargetProvider>
  );
}

function ActivePane({ pane, focusIntent = null }: SettingsPaneHostProps) {
  const target = useSettingsTarget();
  const [refreshed, setRefreshed] = useState<{
    serverKey: string | null;
    catalogue: ModelCatalogue;
  } | null>(null);
  const serverKey = target.serverKey;
  const onCatalogueRefreshed = useCallback(
    (catalogue: ModelCatalogue) => setRefreshed({ serverKey, catalogue }),
    [serverKey],
  );
  const catalogue =
    refreshed !== null && refreshed.serverKey === serverKey ? refreshed.catalogue : null;

  return (
    <section className="settings-panel" aria-label="Settings and readiness" data-pane={pane}>
      {pane === 'workspace-roots' ? <WorkspaceRootsPane /> : null}
      {pane === 'servers' ? <ServersPane focusIntent={focusIntent} /> : null}
      {pane === 'providers' ? <ProvidersPane onCatalogueRefreshed={onCatalogueRefreshed} /> : null}
      {pane === 'appearance' ? <AppearancePane /> : null}
      {pane === 'updates' ? <UpdatesPane /> : null}
      {pane === 'notifications' ? <NotificationsPane /> : null}
      {pane === 'diagnostics' ? <DiagnosticsPane /> : null}
      {pane === 'advanced' ? <AdvancedPane /> : null}
      {pane === 'workspace-defaults' ? <WorkspaceDefaultsPane catalogue={catalogue} /> : null}
    </section>
  );
}
