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
 * The lightweight Changes patch viewer: one table of rows, so both Split
 * sides share every row height and stay aligned. Line numbers come from the
 * hunk headers only; each row carries its numbers as data attributes so a
 * return can find the same passage in either mode.
 */
import { useMemo } from 'react';
import { parsePatch, splitRows, type PatchRow } from './patchModel';
import type { ChangesMode } from './changesLayout';

const MARK: Record<PatchRow['kind'], string> = {
  add: '+',
  delete: '−',
  context: ' ',
  hunk: '',
  meta: '',
  note: '',
};

function hunkAttributes(row: { hunk?: { ordinal: number; oldStart: number; newStart: number } }) {
  return row.hunk === undefined
    ? {}
    : {
        'data-hunk': row.hunk.ordinal,
        'data-old-start': row.hunk.oldStart,
        'data-new-start': row.hunk.newStart,
      };
}

function lineAttributes(oldLine: number | undefined, newLine: number | undefined) {
  return {
    ...(oldLine === undefined ? {} : { 'data-line-old': oldLine }),
    ...(newLine === undefined ? {} : { 'data-line-new': newLine }),
  };
}

function LineNumber({ value }: { value: number | undefined }) {
  return (
    <td className="changes-patch__number" aria-hidden={value === undefined}>
      {value ?? ''}
    </td>
  );
}

export function PatchView({ text, mode }: { text: string; mode: ChangesMode }) {
  const rows = useMemo(() => parsePatch(text), [text]);
  const split = useMemo(() => (mode === 'side-by-side' ? splitRows(rows) : null), [mode, rows]);

  if (split !== null) {
    return (
      <table className="changes-patch" data-mode="split">
        <thead className="sr-only">
          <tr>
            <th scope="col">Original line</th>
            <th scope="col">Change</th>
            <th scope="col">Original</th>
            <th scope="col">Modified line</th>
            <th scope="col">Change</th>
            <th scope="col">Modified</th>
          </tr>
        </thead>
        <tbody>
          {split.map((row, index) => {
            if (row.kind !== 'line') {
              return (
                <tr key={index} className={`changes-patch__${row.kind}`} {...hunkAttributes(row)}>
                  <td colSpan={6}>{row.text}</td>
                </tr>
              );
            }
            const { left, right } = row;
            return (
              <tr
                key={index}
                className="changes-patch__row"
                {...lineAttributes(left?.oldLine, right?.newLine)}
              >
                <LineNumber value={left?.oldLine} />
                <td className="changes-patch__mark" data-kind={left?.kind ?? 'gap'}>
                  {left === undefined ? '' : MARK[left.kind]}
                </td>
                <td className="changes-patch__code" data-kind={left?.kind ?? 'gap'}>
                  {left?.text ?? ''}
                </td>
                <LineNumber value={right?.newLine} />
                <td className="changes-patch__mark" data-kind={right?.kind ?? 'gap'}>
                  {right === undefined ? '' : MARK[right.kind]}
                </td>
                <td className="changes-patch__code" data-kind={right?.kind ?? 'gap'}>
                  {right?.text ?? ''}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  return (
    <table className="changes-patch" data-mode="unified">
      <thead className="sr-only">
        <tr>
          <th scope="col">Original line</th>
          <th scope="col">Modified line</th>
          <th scope="col">Change</th>
          <th scope="col">Code</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) =>
          row.kind === 'meta' || row.kind === 'hunk' || row.kind === 'note' ? (
            <tr key={index} className={`changes-patch__${row.kind}`} {...hunkAttributes(row)}>
              <td colSpan={4}>{row.text}</td>
            </tr>
          ) : (
            <tr
              key={index}
              className="changes-patch__row"
              {...lineAttributes(row.oldLine, row.newLine)}
            >
              <LineNumber value={row.oldLine} />
              <LineNumber value={row.newLine} />
              <td className="changes-patch__mark" data-kind={row.kind}>
                {MARK[row.kind]}
              </td>
              <td className="changes-patch__code" data-kind={row.kind}>
                {row.text}
              </td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

/** The first numbered row at or below the region's top edge, as a line anchor. */
export function visibleLine(
  container: HTMLElement,
): { side: 'old' | 'new'; number: number } | undefined {
  const top = container.getBoundingClientRect().top;
  const rows = container.querySelectorAll<HTMLElement>('[data-line-new],[data-line-old]');
  // Rows are in document order; binary search the first whose bottom clears the top.
  let low = 0;
  let high = rows.length - 1;
  let found: HTMLElement | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const row = rows[mid]!;
    if (row.getBoundingClientRect().bottom > top + 1) {
      found = row;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (found === undefined) return undefined;
  const newLine = Number(found.dataset.lineNew);
  if (found.dataset.lineNew !== undefined && Number.isInteger(newLine))
    return { side: 'new', number: newLine };
  const oldLine = Number(found.dataset.lineOld);
  return Number.isInteger(oldLine) ? { side: 'old', number: oldLine } : undefined;
}

/** The row carrying a remembered line in either mode. */
export function rowForLine(
  container: HTMLElement,
  line: { side: 'old' | 'new'; number: number },
): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-line-${line.side}="${line.number}"]`);
}
