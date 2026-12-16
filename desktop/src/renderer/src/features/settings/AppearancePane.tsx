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
 * Settings › Appearance: the desktop-wide System, Light or Dark preference,
 * as one keyboard radiogroup whose choices each carry a small preview drawn
 * from that appearance's own tokens.
 */
import { useId, useRef, type KeyboardEvent } from 'react';
import type { ThemePreference } from '../../../../shared/ipc';
import { useTheme } from '../../hooks';
import { SettingsPaneFrame, SettingsPaneNote } from './SettingsPaneFrame';
import { DESKTOP_TARGET } from './settingsTarget';

const THEME_CHOICES = ['system', 'light', 'dark'] as const;

const THEME_LABELS: Record<ThemePreference, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
};

/** A miniature window — sidebar, canvas, text and the brand action — in one appearance. */
function ThemeSwatch({ appearance }: { appearance: 'light' | 'dark' }) {
  return (
    <span className="appearance-swatch" data-theme-preview={appearance}>
      <span className="appearance-swatch__rail" />
      <span className="appearance-swatch__canvas">
        <span className="appearance-swatch__line" />
        <span className="appearance-swatch__line appearance-swatch__line--muted" />
        <span className="appearance-swatch__action" />
      </span>
    </span>
  );
}

function ThemePreview({ choice }: { choice: ThemePreference }) {
  return (
    <span className="appearance-preview" data-choice={choice} aria-hidden="true">
      {choice === 'system' ? (
        <>
          <ThemeSwatch appearance="light" />
          <ThemeSwatch appearance="dark" />
        </>
      ) : (
        <ThemeSwatch appearance={choice} />
      )}
    </span>
  );
}

function describeChoice(
  choice: ThemePreference,
  preference: ThemePreference,
  resolved: 'light' | 'dark',
): string {
  switch (choice) {
    case 'system':
      // The OS appearance is only observable while System is in effect.
      return preference === 'system'
        ? `Follows your OS appearance — ${resolved} now.`
        : 'Follows your OS appearance.';
    case 'light':
      return 'Paper canvas with ink text.';
    case 'dark':
      return 'Ink canvas with paper text.';
  }
}

export function AppearancePane() {
  const { preference, resolved, loaded, writeError, setPreference, dismissWriteError } = useTheme();
  const idPrefix = useId();
  const radios = useRef<Map<ThemePreference, HTMLButtonElement>>(new Map());

  const choose = (choice: ThemePreference): void => {
    if (choice !== preference) setPreference(choice);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const last = THEME_CHOICES.length - 1;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = index === last ? 0 : index + 1;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        next = index === 0 ? last : index - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    const choice = THEME_CHOICES[next]!;
    radios.current.get(choice)?.focus();
    choose(choice);
  };

  // Before the stored preference arrives nothing is checked; the first
  // choice keeps the tab stop so the group is still reachable.
  const tabStop: ThemePreference = loaded ? preference : 'system';

  return (
    <SettingsPaneFrame
      pane="appearance"
      target={DESKTOP_TARGET}
      description="Choose how Agentico looks on this desktop. A change applies to every window at once and is kept after you quit."
      notes={
        writeError === null ? undefined : (
          <div className="appearance-pane__error" role="status">
            <SettingsPaneNote tone="attention">
              {`Couldn’t save ${THEME_LABELS[writeError.attempted]}. Agentico is still using ${THEME_LABELS[preference]}. Check that Agentico can write to its settings folder, then choose again.`}
            </SettingsPaneNote>
            <button type="button" className="settings-panel__root-btn" onClick={dismissWriteError}>
              Dismiss
            </button>
          </div>
        )
      }
    >
      <div className="appearance-pane">
        <h2 id={`${idPrefix}-label`} className="settings-panel__section-title">
          Theme
        </h2>
        <div
          className="settings-panel__theme appearance-choices"
          role="radiogroup"
          aria-labelledby={`${idPrefix}-label`}
          aria-busy={!loaded}
        >
          {THEME_CHOICES.map((choice, index) => {
            const checked = loaded && preference === choice;
            return (
              <button
                key={choice}
                ref={(element) => {
                  if (element === null) radios.current.delete(choice);
                  else radios.current.set(choice, element);
                }}
                type="button"
                role="radio"
                className="appearance-choice"
                aria-checked={checked}
                aria-labelledby={`${idPrefix}-${choice}-name`}
                aria-describedby={`${idPrefix}-${choice}-desc`}
                tabIndex={choice === tabStop ? 0 : -1}
                data-checked={checked}
                onClick={() => choose(choice)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                <ThemePreview choice={choice} />
                <span id={`${idPrefix}-${choice}-name`} className="appearance-choice__name">
                  {THEME_LABELS[choice]}
                </span>
                <span id={`${idPrefix}-${choice}-desc`} className="appearance-choice__desc">
                  {describeChoice(choice, preference, resolved)}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </SettingsPaneFrame>
  );
}
