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
 * The supervisor's harness-and-model chip: a footer button reading the
 * committed choice, opening a toolbar popover (the same transient surface the
 * bell and the update button use, here hanging upward from the composer).
 * Every pick commits immediately through the settings route; the chip and
 * the checked radios always reflect what the server committed, with the
 * in-flight pick shown only while its commit is pending.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type {
  CanonicalError,
  EffortLevel,
  ModelCatalogue,
  SupervisorSettings,
} from '../../../../shared/ipc';
import { ModelChoice, ModelSearch, ModelGlyph } from '../../components/ModelChoice';
import { ChevronDownIcon } from '../../components/icons';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ToolbarPopover, ToolbarPopoverAnchor } from '../../components/ToolbarPopover';
import { parseIpcError } from '../../wizard/ipcError';
import {
  effortLabel,
  findCatalogueModel,
  matchesModelFilter,
  modelLabel,
  settingsChosen,
  SUPERVISOR_COPY,
  supervisorChipLabel,
  supervisorHarnessGroups,
} from './supervisorModel';

interface SupervisorModelChipProps {
  settings: SupervisorSettings;
  catalogue: ModelCatalogue | null;
  onCommit(request: SupervisorSettings): Promise<void>;
  onSwitch(harness: string, model?: string): void;
  openSection?: { section: 'model' | 'effort'; filter: string; token: number } | null;
  /** The trigger button, for the page's first-entry focus. */
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
}

export function SupervisorModelChip({
  settings,
  catalogue,
  onCommit,
  onSwitch,
  openSection,
  triggerRef,
}: SupervisorModelChipProps) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<SupervisorSettings | null>(null);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [modelFilter, setModelFilter] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const effortRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (openSection === null || openSection === undefined) return;
    setOpen(true);
    setModelFilter(openSection.section === 'model' ? openSection.filter : '');
    if (openSection.section === 'effort') {
      const frame = requestAnimationFrame(() =>
        effortRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus(),
      );
      return () => cancelAnimationFrame(frame);
    }
  }, [openSection]);
  useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true });
    else setModelFilter('');
  }, [open]);
  const dismiss = useCallback(() => setOpen(false), []);
  const groups = useMemo(
    () => (catalogue === null ? null : supervisorHarnessGroups(catalogue)),
    [catalogue],
  );
  const visible = groups
    ?.map((group) => ({
      ...group,
      models: group.models.filter((model) =>
        matchesModelFilter(
          [group.label, group.harness, model.id, model.displayName ?? '', ...(model.aliases ?? [])],
          modelFilter,
        ),
      ),
    }))
    .filter((group) => modelFilter.trim() === '' || group.models.length > 0);
  // The radios show the pick being committed; everything else reads the
  // committed settings.
  const shown = pending ?? settings;
  const chosen = settingsChosen(shown);
  const capabilities: readonly EffortLevel[] = chosen
    ? (findCatalogueModel(catalogue, shown.harness, shown.model)?.effortCapabilities ?? [])
    : [];
  const label = supervisorChipLabel(settings, catalogue);

  const commit = async (next: SupervisorSettings): Promise<void> => {
    if (pending !== null) return;
    setPending(next);
    setError(null);
    try {
      await onCommit(next);
    } catch (err) {
      setError(parseIpcError(err));
    } finally {
      setPending(null);
    }
  };

  const chooseModel = (harness: string, model: string): void => {
    const nextCapabilities =
      findCatalogueModel(catalogue, harness, model)?.effortCapabilities ?? [];
    // Keep the chosen effort when the new model offers it; otherwise fall
    // back to the harness default rather than commit an effort it refuses.
    const effort =
      shown.effort !== '' && nextCapabilities.includes(shown.effort as EffortLevel)
        ? shown.effort
        : '';
    if (settingsChosen(settings) && harness !== settings.harness) {
      setOpen(false);
      onSwitch(harness, model);
      return;
    }
    void commit({ harness, model, effort });
  };

  return (
    <ToolbarPopoverAnchor className="supervisor-chip">
      <button
        ref={(element) => {
          trigger.current = element;
          if (triggerRef !== undefined) triggerRef.current = element;
        }}
        type="button"
        className="supervisor-chip__trigger"
        data-testid="supervisor-model-chip"
        data-unset={!settingsChosen(settings)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="supervisor-model-popover"
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            if (open) inputRef.current?.focus();
            else setOpen(true);
          }
        }}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <ModelGlyph name={settings.harness} />
        <span className="supervisor-chip__label">{label}</span>
        <ChevronDownIcon className="supervisor-chip__chevron" />
      </button>
      <ToolbarPopover
        open={open}
        id="supervisor-model-popover"
        className="supervisor-chip__popover"
        label={SUPERVISOR_COPY.chipPopover}
        anchorRef={trigger}
        onDismiss={dismiss}
      >
        <ModelSearch
          inputRef={inputRef}
          count={visible?.reduce((total, group) => total + group.models.length, 0)}
          aria-label="Filter models"
          value={modelFilter}
          onChange={(event) => setModelFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            const rows = resultsRef.current?.querySelectorAll<HTMLInputElement>('input:enabled');
            if (!rows?.length) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              rows[event.key === 'ArrowDown' ? 0 : rows.length - 1]?.focus();
            } else if (event.key === 'Enter' && rows.length === 1) {
              event.preventDefault();
              rows[0]?.click();
            }
          }}
        />
        {error !== null ? <ErrorSurface error={error} variant="compact" /> : null}
        {groups === null ? (
          <p className="supervisor-chip__note" role="status">
            {SUPERVISOR_COPY.loadingModels}
          </p>
        ) : groups.length === 0 ? (
          <p className="supervisor-chip__note">{SUPERVISOR_COPY.noHarnesses}</p>
        ) : (
          <div className="supervisor-chip__groups" ref={resultsRef}>
            {visible?.length === 0 && (
              <p role="status" className="supervisor-chip__note">
                No matching models.
              </p>
            )}
            {visible?.map((group) => (
              <fieldset
                key={group.harness}
                className="supervisor-chip__group"
                disabled={pending !== null}
              >
                <legend className="sr-only">{group.label}</legend>
                <div className="model-picker__group">
                  <ModelGlyph name={group.harness} />
                  <span aria-hidden="true">{group.label}</span>
                  {settingsChosen(settings) && group.harness !== settings.harness ? (
                    <button
                      type="button"
                      className="supervisor-chip__switch"
                      disabled={group.models.length === 0}
                      onClick={() => {
                        setOpen(false);
                        onSwitch(group.harness);
                      }}
                    >
                      Switch to {group.label}…
                    </button>
                  ) : null}
                </div>
                {group.models.length === 0 ? (
                  <p className="supervisor-chip__note">{SUPERVISOR_COPY.noModels}</p>
                ) : (
                  group.models.map((model) => {
                    const current = shown.harness === group.harness && shown.model === model.id;
                    return (
                      <label
                        key={model.id}
                        className="supervisor-chip__option"
                        data-current={current ? true : undefined}
                      >
                        <input
                          className="sr-only"
                          type="radio"
                          name="supervisor-model"
                          value={`${group.harness}:${model.id}`}
                          checked={current}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              event.currentTarget.click();
                            }
                          }}
                          onChange={() => chooseModel(group.harness, model.id)}
                        />
                        <ModelChoice
                          label={modelLabel(catalogue, group.harness, model.id)}
                          recommended={
                            catalogue?.phaseProviderModels.chat?.[group.harness]?.[0] === model.id
                          }
                          current={current}
                        />
                      </label>
                    );
                  })
                )}
              </fieldset>
            ))}
          </div>
        )}
        {chosen ? (
          <fieldset ref={effortRef} className="supervisor-chip__effort" disabled={pending !== null}>
            <legend className="supervisor-chip__harness">Effort</legend>
            <div className="supervisor-chip__segments">
              {['', ...capabilities].map((level) => {
                const current = shown.effort === level;
                return (
                  <label
                    key={level === '' ? 'default' : level}
                    className="supervisor-chip__segment"
                    data-current={current ? true : undefined}
                  >
                    <input
                      className="sr-only"
                      type="radio"
                      name="supervisor-effort"
                      value={level}
                      checked={current}
                      onChange={() => void commit({ ...shown, effort: level })}
                    />
                    {level === '' && catalogue?.chatDefaultEffort?.[shown.harness]
                      ? `Default · ${effortLabel(catalogue.chatDefaultEffort[shown.harness] ?? '')}`
                      : effortLabel(level)}
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : null}
      </ToolbarPopover>
    </ToolbarPopoverAnchor>
  );
}
