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

import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { matchesModelFilter } from '../features/supervisor/supervisorModel';
import { ChevronDownIcon } from './icons';

/** One choice in the model picker. */
export interface ModelPickerOption {
  /** The value handed back on pick. */
  value: string;
  /** The text shown for the option. */
  label: string;
  /** Extra text the filter also matches, never shown. */
  keywords?: readonly string[];
  /** Options sharing a group are listed together under a heading. */
  group?: string;
  recommended?: boolean;
}

export interface ModelPickerProps {
  /** Accessible name, e.g. "Implementation model". */
  label: string;
  value: string;
  options: readonly ModelPickerOption[];
  onChange(value: string): void;
  disabled?: boolean;
  /** Render the panel inside the parent instead of the page body. */
  inline?: boolean;
}

interface OptionRowsProps {
  options: readonly ModelPickerOption[];
  value: string;
  highlighted: string | null;
  /** Prefix for the group heading ids, unique per panel. */
  idPrefix: string;
  onHighlight(value: string): void;
  onPick(value: string): void;
}

/** One option row. */
function OptionRow({
  option,
  id,
  current,
  highlighted,
  onHighlight,
  onPick,
}: {
  option: ModelPickerOption;
  id: string;
  current: boolean;
  highlighted: boolean;
  onHighlight(value: string): void;
  onPick(value: string): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    const list = row?.closest('.model-picker__list');
    if (!highlighted || row == null || list == null) return;
    const bounds = row.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (bounds.top < viewport.top) list.scrollTop += bounds.top - viewport.top;
    else if (bounds.bottom > viewport.bottom) list.scrollTop += bounds.bottom - viewport.bottom;
  }, [highlighted]);
  return (
    <div
      ref={ref}
      id={id}
      role="option"
      aria-selected={current}
      data-value={option.value}
      data-highlighted={highlighted ? true : undefined}
      data-current={current ? true : undefined}
      className="model-picker__option"
      onPointerMove={() => onHighlight(option.value)}
      onClick={() => onPick(option.value)}
    >
      <span className="model-picker__option-name">
        {option.label}
        {option.recommended === true ? (
          <span aria-hidden="true" title="Recommended model">
            {' '}
            ★
          </span>
        ) : null}
      </span>
      <span className="model-picker__check" aria-hidden="true">
        {current ? '✓' : ''}
      </span>
    </div>
  );
}

function optionId(listId: string, value: string): string {
  return `${listId}-option-${encodeURIComponent(value)}`;
}

/** Options sharing a group sit under one visible heading; the rest stay ungrouped. */
function OptionRows({
  options,
  value,
  highlighted,
  onHighlight,
  onPick,
  idPrefix,
}: OptionRowsProps) {
  const groups: { name: string; options: ModelPickerOption[] }[] = [];
  for (const option of options) {
    const name = option.group ?? '';
    const last = groups.at(-1);
    if (last === undefined || last.name !== name) groups.push({ name, options: [] });
    groups.at(-1)?.options.push(option);
  }
  return (
    <>
      {groups.map((entry, index) => {
        const headingId = `${idPrefix}-group-${String(index)}`;
        const inner = entry.options.map((option) => (
          <OptionRow
            key={option.value}
            option={option}
            id={optionId(idPrefix, option.value)}
            current={option.value === value}
            highlighted={option.value === highlighted}
            onHighlight={onHighlight}
            onPick={onPick}
          />
        ));
        return entry.name === '' ? (
          <Fragment key={headingId}>{inner}</Fragment>
        ) : (
          <div key={headingId} role="group" aria-labelledby={headingId}>
            <div id={headingId} className="model-picker__group">
              {entry.name}
            </div>
            {inner}
          </div>
        );
      })}
    </>
  );
}

export function ModelPicker({
  label,
  value,
  options,
  onChange,
  disabled,
  inline,
}: ModelPickerProps) {
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  const open = portalHost !== null;
  const [filter, setFilter] = useState('');
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [position, setPosition] = useState<{
    left: number;
    top: number | undefined;
    bottom: number | undefined;
    width: number;
    maxHeight: number;
  }>({ left: 0, top: 0, bottom: undefined, width: 0, maxHeight: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const visible = useMemo(
    () =>
      options.filter((option) =>
        matchesModelFilter([option.label, ...(option.keywords ?? [])], filter),
      ),
    [filter, options],
  );
  const currentLabel = options.find((option) => option.value === value)?.label ?? value;
  const active =
    visible.find((option) => option.value === highlighted) ??
    visible.find((option) => option.value === value) ??
    visible[0];

  const close = (): void => {
    setPortalHost(null);
    setFilter('');
    setHighlighted(null);
  };

  const place = (): void => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect === undefined) return;
    const gutter = 8;
    const width = Math.min(Math.max(300, rect.width), window.innerWidth - 2 * gutter);
    const panelHeight = Math.min(440, Math.round(window.innerHeight * 0.7));
    const below = window.innerHeight - rect.bottom - gutter;
    const above = rect.top - gutter;
    const flip = below < panelHeight && above > below;
    setPosition({
      left: Math.max(gutter, Math.min(rect.left, window.innerWidth - width - gutter)),
      top: flip ? undefined : rect.bottom,
      bottom: flip ? window.innerHeight - rect.top : undefined,
      width,
      maxHeight: Math.max(0, Math.min(panelHeight, flip ? above : below)),
    });
  };

  const openPanel = (): void => {
    if (inline !== true) place();
    // Keep the search field inside the modal's focus trap and accessibility tree.
    setPortalHost(triggerRef.current?.closest<HTMLElement>('[aria-modal="true"]') ?? document.body);
  };

  useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (panelRef.current?.contains(target) === true) return;
      if (triggerRef.current?.contains(target) === true) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    if (inline === true) return () => document.removeEventListener('pointerdown', onPointerDown);

    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)) place();
    };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [inline, open]);

  const closeAndFocus = (): void => {
    close();
    triggerRef.current?.focus({ preventScroll: true });
  };

  const pick = (next: string): void => {
    if (next !== value) onChange(next);
    closeAndFocus();
  };

  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openPanel();
    }
  };

  const onPanelKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndFocus();
    } else if (event.key === 'Tab') {
      // Let normal tab navigation continue from the trigger's position.
      closeAndFocus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      if (active === undefined) return;
      const index = visible.indexOf(active);
      const next = (index + step + visible.length) % visible.length;
      const option = visible[next];
      if (option === undefined) return;
      setHighlighted(option.value);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (active !== undefined) pick(active.value);
    }
  };

  const panel = (
    <div
      ref={panelRef}
      className={
        inline === true ? 'model-picker__panel model-picker__panel--inline' : 'model-picker__panel'
      }
      style={inline === true ? undefined : position}
      onKeyDown={onPanelKey}
    >
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label={`Filter ${label}`}
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active === undefined ? undefined : optionId(listId, active.value)}
        placeholder="Find a model"
        value={filter}
        onChange={(event) => {
          setFilter(event.target.value);
          setHighlighted(null);
        }}
      />
      <div id={listId} role="listbox" aria-label={label} className="model-picker__list">
        <OptionRows
          options={visible}
          value={value}
          highlighted={active?.value ?? null}
          idPrefix={listId}
          onHighlight={setHighlighted}
          onPick={pick}
        />
      </div>
      {visible.length === 0 ? (
        <p className="model-picker__note" role="status">
          No matching models.
        </p>
      ) : null}
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="model-picker__trigger config-editor__pick config-editor__pick--model"
        aria-label={label}
        aria-describedby={`${listId}-value`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={currentLabel}
        disabled={disabled}
        onClick={() => {
          if (open) {
            close();
            return;
          }
          openPanel();
        }}
        onKeyDown={onTriggerKey}
      >
        <span id={`${listId}-value`} className="model-picker__label">
          {currentLabel}
        </span>
        <ChevronDownIcon className="model-picker__chevron" />
      </button>
      {portalHost !== null && (inline === true ? panel : createPortal(panel, portalHost))}
    </>
  );
}
