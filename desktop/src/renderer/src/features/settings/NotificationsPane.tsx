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

/** Settings › Notifications: the desktop-wide attention preview preference. */
import { useCallback, useEffect, useState } from 'react';
import type { CanonicalError, Settings } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { DESKTOP_TARGET } from './settingsTarget';

export function NotificationsPane() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<CanonicalError | null>(null);

  useEffect(() => {
    let alive = true;
    void window.agentico
      .getSettings()
      .then((next) => {
        if (alive) setSettings(next);
      })
      .catch((e: unknown) => {
        if (alive) setError(parseIpcError(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  const handlePreviewChange = useCallback(async (previewEnabled: boolean) => {
    try {
      const updated = await window.agentico.updateSettings({
        notifications: { previewEnabled },
      });
      setSettings(updated);
    } catch (e: unknown) {
      setError(parseIpcError(e));
    }
  }, []);

  return (
    <SettingsPaneFrame pane="notifications" target={DESKTOP_TARGET}>
      {error !== null ? <ErrorSurface error={error} variant="compact" /> : null}
      <label className="settings-panel__toggle">
        <input
          type="checkbox"
          checked={settings?.notifications.previewEnabled ?? false}
          onChange={(event) => void handlePreviewChange(event.currentTarget.checked)}
        />
        <span>
          <strong>Show attention previews</strong>
          <span>
            Off keeps native notifications generic. On includes feature name, attention type, and a
            bounded summary.
          </span>
        </span>
      </label>
    </SettingsPaneFrame>
  );
}
