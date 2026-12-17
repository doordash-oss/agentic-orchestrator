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
 * Settings changed both here and elsewhere since this draft started. Each
 * overlap shows the value when the draft started, the value saved now and
 * this draft's value, and needs an explicit choice; nothing is overwritten
 * until every choice is made and applied.
 */
import { useId } from 'react';
import type { ModelCatalogue } from '../../../../shared/ipc';
import { EFFORT_LABELS, modelLabel } from './configModel';
import { AUTO_MODE_LABELS, type MergeConflict, type WorkspaceAutoMode } from './configMerge';

function onOff(value: unknown): string {
  return value === true ? 'On' : 'Off';
}

/** A reconciled value as people read it. */
export function formatConflictValue(
  conflict: Pick<MergeConflict, 'id'>,
  value: unknown,
  catalogue: ModelCatalogue | null,
): string {
  if (conflict.id.startsWith('phase.')) {
    const part = (value ?? {}) as { model?: string; effort?: keyof typeof EFFORT_LABELS };
    const model =
      part.model === undefined || part.model === '' ? 'Default' : modelLabel(catalogue, part.model);
    if (!('effort' in part)) return model;
    const effort = part.effort === undefined ? 'Auto' : EFFORT_LABELS[part.effort];
    return `${model}, ${effort} effort`;
  }
  if (conflict.id === 'gate.roadmap') {
    const part = (value ?? {}) as { roadmapReview?: boolean; phasePlanReview?: boolean };
    return `Roadmap ${onOff(part.roadmapReview)}, Phase plan ${onOff(part.phasePlanReview)}`;
  }
  if (conflict.id.startsWith('gate.')) return onOff(value);
  if (conflict.id === 'autoMode') {
    if (value === 'default') return 'Workspace default';
    return AUTO_MODE_LABELS[value as WorkspaceAutoMode] ?? String(value);
  }
  if (conflict.id === 'alerts') {
    if (value === true || value === 'muted') return 'Muted';
    if (value === false || value === 'enabled') return 'Enabled';
    return 'Workspace default';
  }
  if (typeof value === 'string' && value !== '') return value[0]!.toUpperCase() + value.slice(1);
  return 'Not set';
}

export function ConflictReview({
  conflicts,
  choices,
  catalogue,
  disabled = false,
  onChoose,
  onApply,
}: {
  conflicts: readonly MergeConflict[];
  choices: Readonly<Record<string, 'current' | 'proposed'>>;
  catalogue: ModelCatalogue | null;
  disabled?: boolean;
  onChoose(id: string, choice: 'current' | 'proposed'): void;
  onApply(): void;
}) {
  const headingId = useId();
  const name = useId();
  const remaining = conflicts.filter((conflict) => choices[conflict.id] === undefined).length;
  return (
    <section className="config-conflicts" aria-labelledby={headingId}>
      <h3 id={headingId} className="config-conflicts__title">
        Changed elsewhere while you were editing
      </h3>
      <p className="config-conflicts__lead">
        Choose a value for each setting below. Your other changes are kept, and nothing is saved
        until you save.
      </p>
      {conflicts.map((conflict) => (
        <fieldset key={conflict.id} className="config-conflicts__item" disabled={disabled}>
          <legend className="config-conflicts__label">{conflict.label}</legend>
          <dl className="config-conflicts__values">
            <div>
              <dt>When you started</dt>
              <dd>{formatConflictValue(conflict, conflict.base, catalogue)}</dd>
            </div>
            <div>
              <dt>Saved now</dt>
              <dd>{formatConflictValue(conflict, conflict.current, catalogue)}</dd>
            </div>
            <div>
              <dt>Your change</dt>
              <dd>{formatConflictValue(conflict, conflict.proposed, catalogue)}</dd>
            </div>
          </dl>
          <div className="config-conflicts__choices">
            <label>
              <input
                type="radio"
                name={`${name}-${conflict.id}`}
                checked={choices[conflict.id] === 'current'}
                onChange={() => onChoose(conflict.id, 'current')}
              />
              Keep saved value
            </label>
            <label>
              <input
                type="radio"
                name={`${name}-${conflict.id}`}
                checked={choices[conflict.id] === 'proposed'}
                onChange={() => onChoose(conflict.id, 'proposed')}
              />
              Use my change
            </label>
          </div>
        </fieldset>
      ))}
      <div className="config-conflicts__footer">
        <span className="config-conflicts__remaining">
          {remaining === 0
            ? 'All choices made.'
            : `${remaining} ${remaining === 1 ? 'choice' : 'choices'} left.`}
        </span>
        <button
          type="button"
          className="config-editor__btn"
          disabled={disabled || remaining > 0}
          onClick={onApply}
        >
          Apply choices
        </button>
      </div>
    </section>
  );
}
