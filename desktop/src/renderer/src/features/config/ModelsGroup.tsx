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
 * The Models group: one row per phase the pipeline (or either pipeline of a
 * pair) runs, each saying what a new session will use and where that value
 * comes from. A failed catalogue keeps stored values visible and unchanged
 * and locks new choices until fresh capabilities arrive.
 */
import type { ReactNode } from 'react';
import type { EffortLevel, ModelCatalogue, PhaseEffort, PhaseModels } from '../../../../shared/ipc';
import {
  EFFORT_LABELS,
  automaticEffort,
  modelLabel,
  pipelineLabel,
  type PhaseField,
} from './configModel';
import {
  PhaseModelPicker,
  PhaseRow,
  ModelEffortRow,
  type CatalogueStatus,
} from './ModelEffortField';

export interface ModelsValue {
  models: PhaseModels;
  effort: PhaseEffort;
}

export interface ModelsGroupProps<T extends ModelsValue> {
  scope: 'workspace' | 'feature';
  value: T;
  fields: ReadonlyArray<PhaseField>;
  pipeline: string;
  catalogue: ModelCatalogue | null;
  catalogueStatus: CatalogueStatus;
  /** Whose catalogue this is, for the failure note. */
  owner: string;
  onRetryCatalogue(): void;
  disabled: boolean;
  /** Feature scope: current workspace models, offered once as a copy. */
  workspaceModels?: PhaseModels;
  copied: ReadonlySet<string>;
  onCopied(key: string): void;
  /** Paired editors mark which records each phase reaches. */
  tagFor?(field: PhaseField): ReactNode;
  onChange(next: T): void;
}

function effectiveLine(
  scope: 'workspace' | 'feature',
  field: PhaseField,
  stored: string,
  storedEffort: EffortLevel | undefined,
  catalogue: ModelCatalogue | null,
  pipeline: string,
): string {
  const recommended = catalogue?.phaseDefaults[field.key] ?? '';
  const model = stored !== '' ? stored : recommended;
  const source =
    stored !== ''
      ? scope === 'workspace'
        ? 'saved workspace default'
        : 'saved for this feature'
      : recommended !== ''
        ? 'catalogue recommendation'
        : 'server default';
  const name = model === '' ? "the server's default model" : modelLabel(catalogue, model);
  if (field.supportsEffort === false) return `Uses ${name} · ${source}`;
  const level =
    storedEffort === undefined || storedEffort === 'auto'
      ? `Auto effort (${EFFORT_LABELS[automaticEffort(field, pipeline)]})`
      : `${EFFORT_LABELS[storedEffort]} effort`;
  return `Uses ${name}, ${level} · ${source}`;
}

export function ModelsGroup<T extends ModelsValue>({
  scope,
  value,
  fields,
  pipeline,
  catalogue,
  catalogueStatus,
  owner,
  onRetryCatalogue,
  disabled,
  workspaceModels,
  copied,
  onCopied,
  tagFor,
  onChange,
}: ModelsGroupProps<T>) {
  // New choices need fresh capabilities; stored values stay visible regardless.
  const locked = disabled || catalogueStatus !== 'ready';
  const setModel = (key: PhaseField['key'], model: string, resetEffort?: EffortLevel) => {
    const models = { ...value.models };
    if (model === '') delete models[key];
    else models[key] = model;
    const effort =
      resetEffort === undefined ? value.effort : { ...value.effort, [key]: resetEffort };
    onChange({ ...value, models, effort });
  };

  return (
    <fieldset className="config-editor__group">
      <legend className="config-editor__group-title">Models</legend>
      <p className="config-editor__group-desc">
        {scope === 'workspace'
          ? 'New features copy these models and effort levels when they are created; existing features keep their own. Default uses the catalogue recommendation.'
          : 'Default uses the catalogue recommendation, not the workspace model: this feature copied workspace models when it was created and does not follow later workspace edits.'}{' '}
        Sessions that start after you save use the new values; running sessions keep theirs.
      </p>
      {catalogueStatus === 'failed' ? (
        <div className="config-editor__catalogue-note" data-tone="attention">
          <span>
            Models could not be loaded from {owner}. Saved choices are kept as they are; choose new
            ones after the list loads.
          </span>
          <button type="button" className="config-editor__btn" onClick={onRetryCatalogue}>
            Retry
          </button>
        </div>
      ) : catalogueStatus === 'loading' && catalogue === null ? (
        <p className="config-editor__catalogue-note">Loading models from {owner}…</p>
      ) : null}
      <div className="config-editor__phase-rows">
        {fields.map((field) => {
          const stored = value.models[field.key] ?? '';
          const recommended = catalogue?.phaseDefaults[field.key] ?? '';
          const workspaceModel = workspaceModels?.[field.key] ?? '';
          const wasCopied = copied.has(field.key);
          const offerCopy =
            scope === 'feature' &&
            workspaceModel !== '' &&
            workspaceModel !== stored &&
            !wasCopied &&
            !locked;
          const storedEffort =
            field.supportsEffort === false
              ? undefined
              : value.effort[field.key as keyof PhaseEffort];
          const detail = (
            <>
              <span>{effectiveLine(scope, field, stored, storedEffort, catalogue, pipeline)}</span>
              {wasCopied && stored === workspaceModel ? (
                <span className="config-editor__copy-note">
                  Copied from Workspace defaults. Later workspace edits won’t change it.
                </span>
              ) : null}
              {offerCopy ? (
                <button
                  type="button"
                  className="config-editor__link"
                  onClick={() => {
                    onCopied(field.key);
                    setModel(field.key, workspaceModel);
                  }}
                >
                  Use workspace model ({modelLabel(catalogue, workspaceModel)})
                </button>
              ) : null}
            </>
          );
          if (field.supportsEffort === false) {
            return (
              <PhaseRow
                key={field.key}
                field={field}
                hint={field.hint}
                tag={tagFor?.(field)}
                detail={detail}
              >
                <PhaseModelPicker
                  field={field}
                  value={stored}
                  defaultModel={recommended}
                  catalogue={catalogue}
                  disabled={locked}
                  onChange={(model) => setModel(field.key, model)}
                />
              </PhaseRow>
            );
          }
          const key = field.key as keyof PhaseEffort;
          return (
            <ModelEffortRow
              key={field.key}
              field={field}
              modelValue={stored}
              defaultModel={recommended}
              effortValue={value.effort[key]}
              catalogue={catalogue}
              pipeline={pipeline}
              disabled={locked}
              tag={tagFor?.(field)}
              detail={detail}
              onModelChange={(model, resetEffort) => setModel(field.key, model, resetEffort)}
              onEffortChange={(effort) => {
                const next = { ...value.effort };
                if (effort === undefined) delete next[key];
                else next[key] = effort;
                onChange({ ...value, effort: next });
              }}
            />
          );
        })}
      </div>
      <p className="config-editor__group-foot">
        Auto effort follows the {pipelineLabel(pipeline)} pipeline; Utilities always use Low.
      </p>
    </fieldset>
  );
}
