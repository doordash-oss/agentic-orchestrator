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
 * The changed-file list in its two presentations. The rail is a column of
 * buttons beside the patch. The drawer is a small modal listbox: arrows,
 * Home and End browse without loading anything, Enter or a click commits the
 * choice once, and Escape leaves the original file selected and returns
 * focus to the opener.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { openDismissLayer, ownsEscape } from '../../components/dismissLayers';
import { changesFileDomId, fileListLabels, type ChangedFile } from './changesView';

const OPERATION_LABEL: Record<string, string> = {
  add: 'Added',
  delete: 'Deleted',
  rename: 'Renamed',
  modify: 'Modified',
};
const OPERATION_MARK: Record<string, string> = { add: 'A', delete: 'D', rename: 'R', modify: 'M' };

export function operationLabel(operation: string): string {
  return OPERATION_LABEL[operation] ?? 'Changed';
}

/** Counts only when the server reported both; nothing is invented. */
export function lineCounts(file: ChangedFile): string | null {
  return file.addedLines === undefined || file.removedLines === undefined
    ? null
    : `+${file.addedLines} −${file.removedLines}`;
}

/** The full accessible description of one entry. */
function entryName(file: ChangedFile): string {
  const counts = lineCounts(file);
  return [
    file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`,
    operationLabel(file.operation),
    ...(counts === null ? [] : [`${file.addedLines} added, ${file.removedLines} removed`]),
    ...(file.binary === true ? ['binary'] : []),
  ].join(', ');
}

function EntryBody({
  file,
  label,
}: {
  file: ChangedFile;
  label: { name: string; folder: string };
}) {
  const counts = lineCounts(file);
  return (
    <>
      <span className="changes-files__op" data-op={file.operation} aria-hidden="true">
        {OPERATION_MARK[file.operation] ?? 'M'}
      </span>
      <span className="changes-files__name">
        <span className="changes-files__base">{label.name}</span>
        {label.folder === '' ? null : <span className="changes-files__folder">{label.folder}</span>}
      </span>
      {counts === null ? null : (
        <span className="changes-files__counts" aria-hidden="true">
          {counts}
        </span>
      )}
      {file.binary === true ? (
        <span className="changes-files__binary" aria-hidden="true">
          binary
        </span>
      ) : null}
    </>
  );
}

function useLabels(files: readonly ChangedFile[]) {
  return useMemo(() => fileListLabels(files.map((file) => file.path)), [files]);
}

interface ListProps {
  repo: string;
  files: readonly ChangedFile[];
  selected: string | null;
  onSelect(path: string): void;
}

export function ChangedFileRail({
  repo,
  files,
  selected,
  onSelect,
  listRef,
}: ListProps & { listRef: RefObject<HTMLDivElement | null> }) {
  const labels = useLabels(files);
  return (
    <div className="changes-files__list" ref={listRef}>
      {files.map((file) => (
        <button
          key={file.path + (file.oldPath ?? '')}
          id={changesFileDomId(repo, file.path)}
          data-changes-focus="file"
          type="button"
          className="changes-files__entry"
          aria-current={selected === file.path ? 'true' : undefined}
          aria-label={entryName(file)}
          title={file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`}
          onClick={() => onSelect(file.path)}
        >
          <EntryBody file={file} label={labels.get(file.path) ?? { name: file.path, folder: '' }} />
        </button>
      ))}
    </div>
  );
}

export function ChangedFileDrawer({
  repo,
  files,
  selected,
  initialActive,
  onSelect,
  onClose,
  onActiveChange,
}: ListProps & {
  /** The entry browsing starts from; the selected file when absent. */
  initialActive?: string | null;
  /** The entry being browsed, so a resize can carry it back to the rail. */
  onActiveChange?(path: string | null): void;
  /** Dismissed without a choice: the original file stays selected. */
  onClose(): void;
}) {
  const labels = useLabels(files);
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(
    initialActive ?? selected ?? files[0]?.path ?? null,
  );
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  // Focus follows the active option; it starts there when the drawer opens.
  useLayoutEffect(() => {
    onActiveChangeRef.current?.(active);
    if (active === null) {
      rootRef.current?.querySelector<HTMLElement>('button')?.focus();
      return;
    }
    document.getElementById(changesFileDomId(repo, active))?.focus({ preventScroll: false });
  }, [active, repo]);

  useEffect(() => {
    const layer = openDismissLayer(() => rootRef.current);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !ownsEscape(layer.token, event)) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      layer.close();
    };
  }, []);

  const move = (to: number) => {
    const next = files[Math.max(0, Math.min(files.length - 1, to))];
    if (next !== undefined) setActive(next.path);
  };
  const index = files.findIndex((file) => file.path === active);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const onOption = (event.target as HTMLElement).getAttribute('role') === 'option';
    if (!onOption && event.key !== 'Tab') return;
    switch (event.key) {
      case 'ArrowDown':
        move(index + 1);
        break;
      case 'ArrowUp':
        move(index - 1);
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(files.length - 1);
        break;
      case 'Enter':
      case ' ':
        if (active !== null) onSelect(active);
        break;
      case 'Tab': {
        // The drawer is modal: focus cycles between Close and the list.
        const close = rootRef.current?.querySelector<HTMLElement>('.changes-drawer__close');
        const option =
          active === null ? null : document.getElementById(changesFileDomId(repo, active));
        const target = document.activeElement === close ? option : close;
        target?.focus();
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div
      className="changes-drawer"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        ref={rootRef}
        className="changes-drawer__panel"
        role="dialog"
        aria-modal="true"
        aria-label="Changed files"
        onKeyDown={onKeyDown}
      >
        <header className="changes-drawer__header">
          <h4>
            Changed files <span className="changes-drawer__repo">in {repo}</span>
          </h4>
          <button type="button" className="changes__action changes-drawer__close" onClick={onClose}>
            Close
          </button>
        </header>
        <div className="changes-files__list" role="listbox" aria-label={`Changed files in ${repo}`}>
          {files.map((file) => (
            <div
              key={file.path + (file.oldPath ?? '')}
              id={changesFileDomId(repo, file.path)}
              role="option"
              tabIndex={file.path === active ? 0 : -1}
              aria-selected={file.path === active}
              aria-current={file.path === selected ? 'true' : undefined}
              aria-label={entryName(file)}
              title={file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`}
              className="changes-files__entry"
              onClick={() => onSelect(file.path)}
            >
              <EntryBody
                file={file}
                label={labels.get(file.path) ?? { name: file.path, folder: '' }}
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
