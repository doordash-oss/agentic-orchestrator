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
 * The shell every Settings pane renders in: a pinned heading row naming the
 * pane with its scope beside it, one scrolling content area that opens with
 * the pane's explanation and any local exception notes, and an optional
 * action footer for Save, Reset or Restart.
 *
 * The footer sits below the scroller rather than over it, so it can never
 * cover an error, the focused control or the final row; the scroller still
 * keeps scroll padding so a focused control is revealed with breathing room.
 * The content area is a size container, so field rows can stack their labels
 * over long controls when the window is at its minimum width.
 */
import { useId, type ReactNode } from 'react';
import type { SettingsPaneId } from '../../../../shared/ipc';
import { settingsPaneLabel } from '../settingsPanes';
import {
  settingsScopeDescription,
  settingsScopeLabel,
  type SettingsTarget,
} from './settingsTarget';

export interface SettingsPaneFrameProps {
  pane: SettingsPaneId;
  /** Whose settings these are; the frame renders the short scope label. */
  target: SettingsTarget;
  /** One or two sentences under the heading saying what the pane controls. */
  description?: ReactNode;
  /** Local exceptions: "Takes effect after restart", "Saved on this desktop immediately". */
  notes?: ReactNode;
  /** Trailing heading-row content (a status pill). Keep it short. */
  accessory?: ReactNode;
  /** Sticky actions (Save, Reset, Restart) below the scrolling content. */
  footer?: ReactNode;
  /** Pane state for styling and tests (e.g. `stale`, `saving`). */
  state?: string;
  children?: ReactNode;
}

export function SettingsPaneFrame({
  pane,
  target,
  description,
  notes,
  accessory,
  footer,
  state,
  children,
}: SettingsPaneFrameProps) {
  const headingId = useId();
  const scopeId = useId();
  return (
    <section
      className="settings-pane"
      aria-labelledby={headingId}
      aria-describedby={scopeId}
      data-pane={pane}
      data-scope={target.scope}
      data-server-kind={target.kind ?? undefined}
      data-target-status={target.status}
      data-state={state}
    >
      <header className="settings-pane__header">
        <h1 id={headingId} className="settings-pane__title">
          {settingsPaneLabel(pane)}
        </h1>
        <span
          id={scopeId}
          className="settings-pane__scope"
          data-scope={target.scope}
          data-target-status={target.status}
          title={settingsScopeDescription(target)}
        >
          {settingsScopeLabel(target)}
        </span>
        {accessory === undefined ? null : (
          <div className="settings-pane__accessory">{accessory}</div>
        )}
      </header>
      <div className="settings-pane__body">
        {description === undefined && notes === undefined ? null : (
          <div className="settings-pane__intro">
            {description === undefined ? null : (
              <p className="settings-pane__desc settings-panel__section-desc">{description}</p>
            )}
            {notes === undefined ? null : <div className="settings-pane__notes">{notes}</div>}
          </div>
        )}
        {children}
      </div>
      {footer === undefined ? null : <div className="settings-pane__footer">{footer}</div>}
    </section>
  );
}

/** One local exception note, e.g. "Takes effect after restart". */
export function SettingsPaneNote({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'attention';
  children: ReactNode;
}) {
  return (
    <p className="settings-pane__note" data-tone={tone}>
      {children}
    </p>
  );
}

/**
 * A labelled field row that aligns with its siblings and stacks the label
 * over the control when the pane is narrow.
 */
export function SettingsField({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="settings-field">
      {htmlFor === undefined ? (
        <span className="settings-field__label">{label}</span>
      ) : (
        <label className="settings-field__label" htmlFor={htmlFor}>
          {label}
        </label>
      )}
      <div className="settings-field__control">
        {children}
        {hint === undefined ? null : <p className="settings-field__hint">{hint}</p>}
      </div>
    </div>
  );
}
