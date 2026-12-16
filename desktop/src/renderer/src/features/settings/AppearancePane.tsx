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

/** Settings › Appearance: the desktop-wide System, Light or Dark preference. */
import { useTheme } from '../../hooks';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { DESKTOP_TARGET } from './settingsTarget';

const THEME_CHOICES = ['system', 'light', 'dark'] as const;

export function AppearancePane() {
  const { preference, setPreference } = useTheme();
  return (
    <SettingsPaneFrame
      pane="appearance"
      target={DESKTOP_TARGET}
      description="Theme applies immediately and persists across restarts. System follows your OS appearance."
    >
      <div className="settings-panel__theme" role="radiogroup" aria-label="Appearance theme">
        {THEME_CHOICES.map((pref) => (
          <label key={pref} className="settings-panel__theme-option">
            <input
              type="radio"
              name="settings-theme"
              value={pref}
              checked={preference === pref}
              onChange={() => setPreference(pref)}
            />
            <span>{pref.charAt(0).toUpperCase() + pref.slice(1)}</span>
          </label>
        ))}
      </div>
    </SettingsPaneFrame>
  );
}
