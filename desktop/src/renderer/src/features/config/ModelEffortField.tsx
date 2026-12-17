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
 * One phase's model and effort, the same control in Workspace defaults, the
 * live feature editor, creation and the refactor launcher. Model options are
 * grouped by provider, searchable by id and alias, carry the role
 * recommendation and keep an unavailable saved value selectable; effort
 * offers only the levels the chosen model supports, plus Auto.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { EffortLevel, ModelCatalogue } from '../../../../shared/ipc';
import {
  ModelPicker as SharedModelPicker,
  type ModelPickerOption,
} from '../../components/ModelPicker';
import {
  EFFORT_LABELS,
  automaticEffort,
  catalogueModelForSelection,
  modelDisplayName,
  modelEffortCapabilities,
  pipelineLabel,
  selectionValue,
  type PhaseField,
} from './configModel';

export type CatalogueStatus = 'loading' | 'ready' | 'failed';

export interface CatalogueState {
  catalogue: ModelCatalogue | null;
  status: CatalogueStatus;
  retry(): void;
}

/**
 * The connected server's model catalogue. A failed read keeps whatever was
 * read before, reports `failed` and offers `retry`; it never invents an
 * empty catalogue.
 */
export function useCatalogueState(): CatalogueState {
  const [catalogue, setCatalogue] = useState<ModelCatalogue | null>(null);
  const [status, setStatus] = useState<CatalogueStatus>('loading');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    let generation = 0;
    let connected = true;
    const read = () => {
      if (!connected) return;
      const request = ++generation;
      setStatus('loading');
      void window.agentico.getModelCatalogue().then(
        (cat) => {
          if (request !== generation) return;
          setCatalogue(cat);
          setStatus('ready');
        },
        () => {
          if (request === generation) setStatus('failed');
        },
      );
    };
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (
        event.type === 'invalidated' &&
        (event.kind === 'config.providers.rechecked' || event.kind === 'resync')
      )
        read();
    });
    const disconnect = window.agentico.onConnectionChanged((connection) => {
      ++generation;
      connected = connection.status === 'ready';
      setCatalogue(null);
      setStatus('loading');
      read();
    });
    read();
    return () => {
      ++generation;
      unsubscribe();
      disconnect();
    };
  }, [attempt]);
  return { catalogue, status, retry };
}

export function useModelCatalogue(): ModelCatalogue | null {
  return useCatalogueState().catalogue;
}

interface ModelPickerProps {
  field: PhaseField;
  value: string;
  defaultModel: string;
  catalogue: ModelCatalogue | null;
  disabled?: boolean;
  onChange(value: string): void;
}

export function PhaseModelPicker({
  field,
  value,
  defaultModel,
  catalogue,
  disabled = false,
  onChange,
}: ModelPickerProps) {
  const groups = useMemo(() => {
    if (catalogue === null) return [];
    const eligibleByProvider = catalogue.phaseProviderModels[field.role] ?? {};
    return catalogue.providerOrder.flatMap((provider) => {
      const eligible = eligibleByProvider[provider] ?? [];
      const all = catalogue.providerModels[provider] ?? [];
      // Eligible ids first (server-ordered), then any remaining provider
      // models so a persisted off-role value stays representable.
      const ordered = [...eligible, ...all.map((m) => m.id).filter((id) => !eligible.includes(id))];
      if (ordered.length === 0) return [];
      return [{ provider, ids: ordered }];
    });
  }, [catalogue, field.role]);

  const recommended = catalogue?.phaseDefaults[field.key];
  const canonicalValues = new Set(
    groups.flatMap((g) => g.ids.map((id) => selectionValue(catalogue, g.provider, id))),
  );
  const automaticReviewer = field.key === 'automaticReview';
  const effectiveDefault = defaultModel === '' ? 'server default' : defaultModel;
  const defaultUnavailable =
    catalogue !== null &&
    defaultModel !== '' &&
    catalogueModelForSelection(catalogue, defaultModel) === undefined;
  const selectedAlias =
    value !== '' && !canonicalValues.has(value)
      ? catalogueModelForSelection(catalogue, value)
      : undefined;
  const options: ModelPickerOption[] = [
    {
      value: '',
      label: automaticReviewer
        ? 'Automatic — Claude → OpenCode → Codex'
        : `Default — ${effectiveDefault}${defaultUnavailable ? ' (unavailable)' : ''}`,
      keywords: ['default', 'automatic'],
    },
    ...(value !== '' && !canonicalValues.has(value)
      ? [
          {
            value,
            label:
              catalogue === null
                ? value
                : selectedAlias === undefined
                  ? `${value} (unavailable)`
                  : `${modelDisplayName(
                      catalogue,
                      selectedAlias.provider,
                      selectedAlias.model.id,
                    )} — ${value} (alias)`,
          },
        ]
      : []),
    ...groups.flatMap((group) =>
      group.ids.map((id) => {
        const optionValue = selectionValue(catalogue, group.provider, id);
        const aliases = catalogue?.providerModels[group.provider]?.find(
          (model) => model.id === id,
        )?.aliases;
        return {
          value: optionValue,
          label: modelDisplayName(catalogue, group.provider, id),
          keywords: [id, optionValue, ...(aliases ?? [])],
          group: group.provider,
          recommended: recommended === id || recommended === optionValue,
        };
      }),
    ),
  ];

  return (
    <SharedModelPicker
      label={`${field.label} model`}
      value={value}
      options={options}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

/**
 * One row of the grouped phase list: the phase name and its hint lead, the
 * compact pickers trail as one unit — beside the copy when they fit, or
 * wrapped together onto their own trailing line, never split apart. An
 * optional detail line under the row says what the phase will actually use.
 */
export function PhaseRow({
  field,
  hint,
  tag,
  detail,
  children,
}: {
  field: PhaseField;
  hint: ReactNode;
  tag?: ReactNode;
  detail?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="config-editor__phase-row">
      <span className="config-editor__phase-row-copy">
        <b className="config-editor__phase-row-name">
          {field.label}
          {tag}
        </b>
        <span className="config-editor__phase-row-hint">{hint}</span>
      </span>
      <span className="config-editor__phase-row-picks">{children}</span>
      {detail === undefined || detail === null ? null : (
        <span className="config-editor__phase-row-detail">{detail}</span>
      )}
    </div>
  );
}

interface ModelEffortRowProps {
  field: PhaseField;
  modelValue: string;
  defaultModel: string;
  effortValue?: EffortLevel;
  defaultEffort?: EffortLevel;
  catalogue: ModelCatalogue | null;
  pipeline: string;
  /** Locks both pickers (catalogue unavailable, editor paused or saving). */
  disabled?: boolean;
  /** A short marker beside the phase name (which records of a pair it reaches). */
  tag?: ReactNode;
  /** What the phase will use and where that comes from. */
  detail?: ReactNode;
  onModelChange(value: string, resetEffort?: EffortLevel): void;
  onEffortChange(value: EffortLevel | undefined): void;
}

export function ModelEffortRow({
  field,
  modelValue,
  defaultModel,
  effortValue,
  defaultEffort,
  catalogue,
  pipeline,
  disabled = false,
  tag,
  detail,
  onModelChange,
  onEffortChange,
}: ModelEffortRowProps) {
  const [resetNotice, setResetNotice] = useState(false);
  const effectiveModel = modelValue === '' ? defaultModel : modelValue;
  const capabilities = modelEffortCapabilities(catalogue, effectiveModel);
  const controlledEffort = effortValue ?? (defaultEffort === undefined ? 'auto' : '');
  // Capability drift alone never rewrites a saved level: an unsupported one
  // stays selected and labelled until someone deliberately changes it.
  const unsupportedEffort =
    controlledEffort !== '' &&
    controlledEffort !== 'auto' &&
    !capabilities.includes(controlledEffort)
      ? controlledEffort
      : undefined;
  const pipelineEffort = automaticEffort(field, pipeline);
  const inherited = controlledEffort === '' ? defaultEffort : controlledEffort;
  const effectiveEffort = inherited === 'auto' ? pipelineEffort : inherited;
  const source = field.key === 'utilities' ? 'Utilities' : pipelineLabel(pipeline);
  const autoLabel = `Auto — ${source} default (${pipelineEffort})`;
  const defaultLabel =
    defaultEffort === undefined ? '' : `Default — ${EFFORT_LABELS[defaultEffort]}`;

  const changeModel = (nextModel: string) => {
    const nextEffectiveModel = nextModel === '' ? defaultModel : nextModel;
    const nextCapabilities = modelEffortCapabilities(catalogue, nextEffectiveModel);
    const shouldReset =
      controlledEffort !== '' &&
      controlledEffort !== 'auto' &&
      !nextCapabilities.includes(controlledEffort);
    onModelChange(nextModel, shouldReset ? 'auto' : undefined);
    setResetNotice(shouldReset);
  };

  return (
    <PhaseRow
      field={field}
      tag={tag}
      detail={detail}
      hint={
        resetNotice ? (
          <span className="config-editor__notice-inline" data-tone="attention">
            Effort reset to Auto for the selected model.
          </span>
        ) : (
          field.hint
        )
      }
    >
      <PhaseModelPicker
        field={field}
        value={modelValue}
        defaultModel={defaultModel}
        catalogue={catalogue}
        disabled={disabled}
        onChange={changeModel}
      />
      <select
        className="config-editor__pick config-editor__pick--effort"
        aria-label={`${field.label} effort`}
        value={controlledEffort}
        onKeyDown={(event) => {
          // Escape closes the open native picker first, then the sheet.
          if (event.key === 'Escape' && event.currentTarget.matches(':open'))
            event.stopPropagation();
        }}
        data-level={effectiveEffort}
        data-unavailable={unsupportedEffort !== undefined || undefined}
        title={
          controlledEffort === ''
            ? defaultLabel
            : controlledEffort === 'auto'
              ? autoLabel
              : EFFORT_LABELS[controlledEffort]
        }
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value;
          setResetNotice(false);
          onEffortChange(next === '' ? undefined : (next as EffortLevel));
        }}
      >
        {defaultEffort === undefined ? null : (
          <option
            key="default"
            value=""
            data-level={defaultEffort === 'auto' ? pipelineEffort : defaultEffort}
            aria-label={defaultLabel}
            data-note="Workspace"
          >
            Default · {EFFORT_LABELS[defaultEffort]}
          </option>
        )}
        <option
          key="auto"
          value="auto"
          aria-label={autoLabel}
          data-level={pipelineEffort}
          data-note={field.key === 'utilities' ? source : `${source} pipeline`}
        >
          Auto · {EFFORT_LABELS[pipelineEffort]}
        </option>
        {unsupportedEffort !== undefined ? (
          <option
            key={`unsupported:${unsupportedEffort}`}
            value={unsupportedEffort}
            data-unavailable="true"
          >
            {EFFORT_LABELS[unsupportedEffort]}
            {catalogue === null ? '' : ' (unavailable)'}
          </option>
        ) : null}
        {capabilities.map((level) => (
          <option key={level} value={level} data-level={level}>
            {EFFORT_LABELS[level]}
          </option>
        ))}
      </select>
    </PhaseRow>
  );
}
