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

import { describe, expect, it } from 'vitest';
import { parsePatch, splitRows } from './patchModel';

const PATCH = [
  'diff --git a/x b/x',
  '--- a/x',
  '+++ b/x',
  '@@ -10,4 +10,5 @@ func main()',
  ' keep',
  '-old one',
  '-old two',
  '+new one',
  '+new two',
  '+new three',
  ' tail',
  '@@ -40,2 +41,2 @@',
  '-gone',
  ' end',
  '\\ No newline at end of file',
].join('\n');

describe('parsePatch', () => {
  it('numbers each side from the hunk headers', () => {
    const rows = parsePatch(PATCH);
    const body = rows.filter((row) => row.kind !== 'meta');
    expect(body.map((row) => [row.kind, row.oldLine ?? null, row.newLine ?? null])).toEqual([
      ['hunk', null, null],
      ['context', 10, 10],
      ['delete', 11, null],
      ['delete', 12, null],
      ['add', null, 11],
      ['add', null, 12],
      ['add', null, 13],
      ['context', 13, 14],
      ['hunk', null, null],
      ['delete', 40, null],
      ['context', 41, 41],
      ['note', null, null],
    ]);
    const hunks = rows.filter((row) => row.kind === 'hunk');
    expect(hunks.map((row) => row.hunk)).toEqual([
      { ordinal: 0, oldStart: 10, newStart: 10 },
      { ordinal: 1, oldStart: 40, newStart: 41 },
    ]);
  });

  it('keeps file headers as metadata and preserves whitespace verbatim', () => {
    const rows = parsePatch(['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-\tx  ', '+  x\t'].join('\n'));
    expect(rows.slice(0, 2).every((row) => row.kind === 'meta')).toBe(true);
    expect(rows.find((row) => row.kind === 'delete')?.text).toBe('\tx  ');
    expect(rows.find((row) => row.kind === 'add')?.text).toBe('  x\t');
  });

  it('invents no line numbers before the first hunk header', () => {
    const rows = parsePatch(['+orphan', ' text'].join('\n'));
    expect(rows.every((row) => row.oldLine === undefined && row.newLine === undefined)).toBe(true);
  });

  it('ignores a trailing newline instead of adding an empty context row', () => {
    const rows = parsePatch('@@ -1 +1 @@\n-a\n+b\n');
    expect(rows.map((row) => row.kind)).toEqual(['hunk', 'delete', 'add']);
  });
});

describe('splitRows', () => {
  it('pairs adjacent removals and additions in order, with gaps for the unmatched', () => {
    const rows = splitRows(parsePatch(PATCH)).filter((row) => row.kind !== 'meta');
    const pairs = rows.map((row) =>
      row.kind === 'hunk' || row.kind === 'note'
        ? row.kind
        : `${row.left?.text ?? '·'}|${row.right?.text ?? '·'}`,
    );
    expect(pairs).toEqual([
      'hunk',
      'keep|keep',
      'old one|new one',
      'old two|new two',
      '·|new three',
      'tail|tail',
      'hunk',
      'gone|·',
      'end|end',
      'note',
    ]);
  });

  it('keeps both sides on one row with each side numbered', () => {
    const rows = splitRows(parsePatch(PATCH));
    const paired = rows.find((row) => row.left?.text === 'old two');
    expect(paired?.left?.oldLine).toBe(12);
    expect(paired?.right?.newLine).toBe(12);
  });
});
