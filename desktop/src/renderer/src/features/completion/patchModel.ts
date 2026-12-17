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
 * The lightweight patch model behind the Changes viewer. One unified diff
 * becomes numbered rows: line numbers come only from hunk headers, so text
 * before the first header (or a header that does not parse) is never
 * numbered. Split view pairs each run of removals with the run of additions
 * that follows it, in order, leaving gaps where one side has no counterpart.
 */
import { parseHunkHeader } from './changesView';

export interface PatchHunk {
  ordinal: number;
  oldStart: number;
  newStart: number;
}

export type PatchRowKind = 'meta' | 'hunk' | 'context' | 'add' | 'delete' | 'note';

export interface PatchRow {
  kind: PatchRowKind;
  /** The line without its diff marker; headers and notes keep their full text. */
  text: string;
  oldLine?: number;
  newLine?: number;
  hunk?: PatchHunk;
}

const META_PREFIXES = [
  'diff ',
  'index ',
  '--- ',
  '+++ ',
  'new file',
  'deleted file',
  'similarity',
  'rename ',
  'old mode',
  'new mode',
  'Binary files',
];

export function parsePatch(text: string): PatchRow[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const rows: PatchRow[] = [];
  let ordinal = 0;
  // Undefined until a hunk header gives real starting lines.
  let oldLine: number | undefined;
  let newLine: number | undefined;
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      const starts = parseHunkHeader(line);
      if (starts === null) {
        rows.push({ kind: 'hunk', text: line });
        oldLine = undefined;
        newLine = undefined;
      } else {
        rows.push({ kind: 'hunk', text: line, hunk: { ordinal: ordinal++, ...starts } });
        oldLine = starts.oldStart;
        newLine = starts.newStart;
      }
      inHunk = true;
      continue;
    }
    if (!inHunk && META_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      rows.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('\\')) {
      rows.push({ kind: 'note', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), ...lineNumber('newLine', newLine) });
      if (newLine !== undefined) newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      rows.push({ kind: 'delete', text: line.slice(1), ...lineNumber('oldLine', oldLine) });
      if (oldLine !== undefined) oldLine += 1;
      continue;
    }
    rows.push({
      kind: 'context',
      text: line.startsWith(' ') ? line.slice(1) : line,
      ...lineNumber('oldLine', oldLine),
      ...lineNumber('newLine', newLine),
    });
    if (oldLine !== undefined) oldLine += 1;
    if (newLine !== undefined) newLine += 1;
  }
  return rows;
}

function lineNumber<K extends 'oldLine' | 'newLine'>(
  key: K,
  value: number | undefined,
): Partial<Record<K, number>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, number>);
}

/** One aligned Split row: a side is absent where it has no counterpart. */
export interface SplitRow {
  kind: 'meta' | 'hunk' | 'note' | 'line';
  /** Full-width text for meta, hunk and note rows. */
  text?: string;
  hunk?: PatchHunk;
  left?: PatchRow;
  right?: PatchRow;
}

export function splitRows(rows: readonly PatchRow[]): SplitRow[] {
  const out: SplitRow[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.kind === 'meta' || row.kind === 'hunk' || row.kind === 'note') {
      out.push({
        kind: row.kind,
        text: row.text,
        ...(row.hunk === undefined ? {} : { hunk: row.hunk }),
      });
      index += 1;
      continue;
    }
    if (row.kind === 'context') {
      out.push({ kind: 'line', left: row, right: row });
      index += 1;
      continue;
    }
    // A change block: removals, then the additions that replace them.
    const removed: PatchRow[] = [];
    const added: PatchRow[] = [];
    while (rows[index]?.kind === 'delete') removed.push(rows[index++]!);
    while (rows[index]?.kind === 'add') added.push(rows[index++]!);
    const length = Math.max(removed.length, added.length);
    for (let pair = 0; pair < length; pair += 1) {
      const left = removed[pair];
      const right = added[pair];
      out.push({
        kind: 'line',
        ...(left === undefined ? {} : { left }),
        ...(right === undefined ? {} : { right }),
      });
    }
  }
  return out;
}
