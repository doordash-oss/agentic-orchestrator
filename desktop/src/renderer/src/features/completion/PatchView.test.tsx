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
import { render } from '@testing-library/react';
import { PatchView, rowForLine } from './PatchView';

const PATCH = ['@@ -5,3 +5,3 @@', ' same', '-  old\tline', '+  new\tline', ' end'].join('\n');

function cells(row: Element): string[] {
  return Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent ?? '');
}

describe('PatchView', () => {
  it('shows original and modified numbers with explicit marks in Unified', () => {
    const { container } = render(<PatchView text={PATCH} mode="unified" />);
    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows[0]).toHaveAttribute('data-hunk', '0');
    expect(rows[0]).toHaveAttribute('data-new-start', '5');
    expect(cells(rows[1]!)).toEqual(['5', '5', ' ', 'same']);
    expect(cells(rows[2]!)).toEqual(['6', '', '−', '  old\tline']);
    expect(cells(rows[3]!)).toEqual(['', '6', '+', '  new\tline']);
  });

  it('keeps both sides of a replacement on one Split row', () => {
    const { container } = render(<PatchView text={PATCH} mode="side-by-side" />);
    const replaced = container.querySelector('[data-line-old="6"]')!;
    expect(cells(replaced)).toEqual(['6', '−', '  old\tline', '6', '+', '  new\tline']);
    // The same passage is found by line in either mode.
    expect(rowForLine(container as HTMLElement, { side: 'new', number: 7 })).not.toBeNull();
  });

  it('leaves a gap where one side has no counterpart', () => {
    const { container } = render(
      <PatchView text={'@@ -1,1 +1,2 @@\n-a\n+b\n+c'} mode="side-by-side" />,
    );
    const added = container.querySelector('[data-line-new="2"]')!;
    expect(cells(added)).toEqual(['', '', '', '2', '+', 'c']);
    expect(added.querySelector('[data-kind="gap"]')).not.toBeNull();
  });
});
