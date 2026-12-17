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
 * Inquireness, input alerts and Auto mode, then the review stops, each paired
 * with its consequence. Workspace and feature scopes share the controls and
 * differ only where inheritance genuinely differs: a feature can follow the
 * workspace live for alerts and Auto mode, and shows what that currently is.
 */
import { useId, type ReactNode } from 'react';
import type { Checkpoints, Inquireness } from '../../../../shared/ipc';
import { GATE_FIELDS, INQUIRENESS_OPTIONS, applicableGates, pipelineLabel } from './configModel';
import { AUTO_MODE_EFFECT, type WorkspaceAutoMode } from './configMerge';

export interface Choice {
  value: string;
  label: string;
}

export interface BehaviorFieldsProps {
  scope: 'workspace' | 'feature';
  inquireness: Inquireness;
  disabled: boolean;
  inputAlerts: { value: string; options: readonly Choice[]; inherited?: string };
  autoMode: { value: string; options: readonly Choice[]; inherited?: WorkspaceAutoMode };
  onInquireness(value: Inquireness): void;
  onInputAlerts(value: string): void;
  /** The parent decides whether a choice needs consent before it lands. */
  onAutoMode(value: string): void;
}

function autoModeEffect(value: string): string | null {
  if (value === 'default') return null;
  return AUTO_MODE_EFFECT[value as WorkspaceAutoMode] ?? null;
}

export function BehaviorFields({
  scope,
  inquireness,
  disabled,
  inputAlerts,
  autoMode,
  onInquireness,
  onInputAlerts,
  onAutoMode,
}: BehaviorFieldsProps) {
  const inquirenessName = useId();
  const autoModeName = useId();
  const autoHintId = useId();
  return (
    <fieldset className="config-editor__group" disabled={disabled}>
      <legend className="config-editor__group-title">Behavior</legend>
      <div
        className="config-editor__row config-editor__row--stacked"
        role="radiogroup"
        aria-label="Inquireness"
      >
        <span className="config-editor__row-label">Inquireness</span>
        <span className="config-editor__row-hint">
          How planning questions are handled. Phase plans always answer their own.{' '}
          {scope === 'workspace'
            ? 'New features copy this when created.'
            : 'Applies from the next planning step.'}
        </span>
        <div className="config-editor__segments">
          {INQUIRENESS_OPTIONS.map((option) => (
            <label
              key={option.value}
              className="config-editor__segment"
              data-selected={inquireness === option.value}
            >
              <input
                type="radio"
                name={inquirenessName}
                checked={inquireness === option.value}
                onChange={() => onInquireness(option.value)}
              />
              <b>{option.label}</b>
              <span>{option.hint}</span>
            </label>
          ))}
        </div>
      </div>
      <label className="config-editor__row">
        <span className="config-editor__row-label">Input alerts</span>
        <span className="config-editor__row-hint">
          Notifications when a feature needs input.
          {inputAlerts.inherited === undefined
            ? scope === 'workspace'
              ? ' Applies live to every feature set to Workspace default.'
              : ''
            : ` Workspace default is currently ${inputAlerts.inherited}.`}
        </span>
        <select
          className="config-editor__select"
          aria-label="Input alerts"
          value={inputAlerts.value}
          onChange={(event) => onInputAlerts(event.target.value)}
        >
          {inputAlerts.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <div className="config-editor__row">
        <span className="config-editor__row-label">Auto mode</span>
        <span className="config-editor__row-hint" id={autoHintId}>
          How permission requests are approved. Takes effect from the next request, including in
          running sessions
          {scope === 'workspace'
            ? ', for every feature set to Workspace default; new features follow it too.'
            : '.'}
          {autoMode.inherited === undefined ? null : (
            <>
              {' '}
              Workspace default is currently{' '}
              <b>{autoModeLabel(autoMode.options, autoMode.inherited)}</b>:{' '}
              {AUTO_MODE_EFFECT[autoMode.inherited]}
            </>
          )}
        </span>
        <div
          className="config-editor__auto-options"
          role="radiogroup"
          aria-label="Auto mode"
          aria-describedby={autoHintId}
        >
          {autoMode.options.map((option) => {
            const effect = autoModeEffect(option.value);
            return (
              <div key={option.value} className="config-editor__auto-option">
                <label
                  className={
                    option.value === 'dangerously_skip_permissions'
                      ? 'config-editor__danger'
                      : undefined
                  }
                >
                  <input
                    type="radio"
                    name={autoModeName}
                    value={option.value}
                    checked={autoMode.value === option.value}
                    onChange={() => onAutoMode(option.value)}
                  />
                  {option.label}
                </label>
                {effect === null ? null : (
                  <span className="config-editor__auto-effect">{effect}</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </fieldset>
  );
}

function autoModeLabel(options: readonly Choice[], mode: WorkspaceAutoMode): string {
  return options.find((option) => option.value === mode)?.label ?? mode;
}

export type GateReachTag = (key: keyof Checkpoints) => ReactNode;

export interface GatesGroupProps {
  scope: 'workspace' | 'feature';
  pipeline: string;
  checkpoints: Checkpoints;
  disabled: boolean;
  /** False when a repository cannot be published, so Manual publish is forced on. */
  manualPublishAvailable: boolean;
  unpublishableRepos?: readonly string[];
  /** Paired editors show the union of both pipelines' stops. */
  pairPipelines?: readonly [string, string];
  tagFor?: GateReachTag;
  onChange(next: Checkpoints): void;
}

export function GatesGroup({
  scope,
  pipeline,
  checkpoints,
  disabled,
  manualPublishAvailable,
  unpublishableRepos = [],
  pairPipelines,
  tagFor,
  onChange,
}: GatesGroupProps) {
  const applicable = new Set<keyof Checkpoints>(
    pairPipelines === undefined
      ? applicableGates(pipeline)
      : [...applicableGates(pairPipelines[0]), ...applicableGates(pairPipelines[1])],
  );
  const visible = GATE_FIELDS.filter((gate) => applicable.has(gate.key));
  const shorter = pairPipelines === undefined && pipeline === 'medium';
  const set = (key: keyof Checkpoints, on: boolean) => {
    const next = { ...checkpoints, [key]: on };
    // Roadmap review drives Phase plan review.
    if (key === 'roadmapReview') next.phasePlanReview = on;
    onChange(next);
  };
  return (
    <fieldset className="config-editor__group" disabled={disabled}>
      <legend className="config-editor__group-title">Gates</legend>
      <p className="config-editor__group-desc">
        Gates pause the pipeline for your review before continuing. Turning Roadmap review on or off
        does the same to Phase plan review.{' '}
        {shorter
          ? `The ${pipelineLabel(pipeline)} pipeline skips inquiry, research and design, so only these stops apply; values for the skipped stops are kept.`
          : null}
        {scope === 'workspace' ? 'New features copy these when created.' : null}
      </p>
      {visible.map((gate) => {
        const forced = gate.key === 'manualPublish' && !manualPublishAvailable;
        return (
          <label key={gate.key} className="config-editor__gate" data-forced={forced || undefined}>
            <input
              type="checkbox"
              checked={forced ? true : checkpoints[gate.key]}
              disabled={forced}
              onChange={(event) => set(gate.key, event.target.checked)}
            />
            <span className="config-editor__gate-text">
              <b>
                {gate.label}
                {tagFor?.(gate.key)}
              </b>
              <span>
                {forced
                  ? `Always on: ${
                      unpublishableRepos.length === 0
                        ? 'a repository'
                        : unpublishableRepos.join(', ')
                    } can’t be published from here, so you publish by hand.`
                  : gate.hint}
              </span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
