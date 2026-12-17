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

import { waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';

type Listener = (...args: unknown[]) => void;

/**
 * A Monaco stand-in with a real value, selection and scroll, so typing,
 * caret and reading position can be driven and observed.
 */
export function createMockEditor(initial: string) {
  let value = initial;
  let selection = {
    selectionStartLineNumber: 1,
    selectionStartColumn: 1,
    positionLineNumber: 1,
    positionColumn: 1,
  };
  let scrollTop = 0;
  const content: Listener[] = [];
  const cursor: Listener[] = [];
  const scroll: Listener[] = [];
  const offsetAt = ({ lineNumber, column }: { lineNumber: number; column: number }) => {
    const lines = value.split('\n');
    return (
      lines.slice(0, lineNumber - 1).reduce((sum, line) => sum + line.length + 1, 0) + column - 1
    );
  };
  const editor = {
    dispose: vi.fn(),
    focus: vi.fn(),
    layout: vi.fn(),
    updateOptions: vi.fn(),
    getValue: () => value,
    setValue: vi.fn(),
    getModel: () => ({ getOffsetAt: offsetAt }),
    getSelection: () => selection,
    setSelection: vi.fn((next: typeof selection) => {
      selection = next;
    }),
    getScrollTop: () => scrollTop,
    setScrollTop: vi.fn((next: number) => {
      scrollTop = next;
    }),
    getTopForLineNumber: (line: number) => (line - 1) * 20,
    getVisibleRanges: () => [{ startLineNumber: Math.floor(scrollTop / 20) + 1 }],
    onDidChangeModelContent: (listener: Listener) => content.push(listener),
    onDidChangeCursorSelection: (listener: Listener) => cursor.push(listener),
    onDidScrollChange: (listener: Listener) => scroll.push(listener),
    onKeyDown: vi.fn(),
    onMouseDown: vi.fn(),
    /** Types `next` as the whole buffer, caret at its end. */
    type(next: string) {
      value = next;
      for (const listener of content) listener();
    },
    select(next: typeof selection) {
      selection = next;
      for (const listener of cursor) listener();
    },
    scroll(next: number) {
      scrollTop = next;
      for (const listener of scroll) listener({ scrollTopChanged: true });
    },
  };
  return editor;
}

export type MockEditor = ReturnType<typeof createMockEditor>;

/** Every editor the mocked module created, oldest first; clear between tests. */
export const editors: MockEditor[] = [];

/** The `monaco-editor` module stand-in: `vi.mock('monaco-editor', async () => (await import(...)).monacoModule)`. */
export const monacoModule = {
  editor: {
    create: vi.fn((_host: HTMLElement, options: { value: string }) => {
      const editor = createMockEditor(options.value);
      editors.push(editor);
      return editor;
    }),
    createModel: vi.fn(() => ({ dispose: vi.fn() })),
    createDiffEditor: vi.fn(() => ({
      dispose: vi.fn(),
      setModel: vi.fn(),
      updateOptions: vi.fn(),
    })),
    setTheme: vi.fn(),
    defineTheme: vi.fn(),
  },
};

/** The most recently created editor, once the lazy import has resolved. */
export async function currentEditor(): Promise<MockEditor> {
  await waitFor(() => expect(editors.length).toBeGreaterThan(0));
  return editors[editors.length - 1]!;
}
