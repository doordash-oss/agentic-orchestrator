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

import { useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';

type ThemeMode = 'light' | 'dark';

const MONACO_LIGHT_THEME = 'vs';
const MONACO_DARK_THEME = 'vs-dark';

function monacoThemeFor(theme: ThemeMode): string {
  return theme === 'dark' ? MONACO_DARK_THEME : MONACO_LIGHT_THEME;
}

/**
 * Tracks the resolved theme on <html data-theme> without duplicating the
 * MutationObserver listener across renderer features.
 */
export function useResolvedTheme(): ThemeMode {
  const [theme, setTheme] = useState<ThemeMode>(() =>
    document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light',
  );
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light');
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** The editor's selection as anchor and caret, so its direction survives. */
export interface MonacoBufferSelection {
  anchorLine: number;
  anchorColumn: number;
  headLine: number;
  headColumn: number;
}

/** Where the editor is being read and edited: selection, first visible line, scroll. */
export interface MonacoBufferView {
  selection: MonacoBufferSelection;
  /** The selection as text offsets (start is the anchor). */
  offsets: { start: number; end: number };
  topLine: number;
  scrollTop: number;
}

/** A remembered view to put back once the lazy editor exists. */
export interface MonacoBufferInitialView {
  selection?: MonacoBufferSelection;
  topLine?: number;
  scrollTop?: number;
}

function readView(editor: Monaco.editor.IStandaloneCodeEditor): MonacoBufferView | null {
  const selection = editor.getSelection();
  const model = editor.getModel();
  if (selection === null || model === null) return null;
  return {
    selection: {
      anchorLine: selection.selectionStartLineNumber,
      anchorColumn: selection.selectionStartColumn,
      headLine: selection.positionLineNumber,
      headColumn: selection.positionColumn,
    },
    offsets: {
      start: model.getOffsetAt({
        lineNumber: selection.selectionStartLineNumber,
        column: selection.selectionStartColumn,
      }),
      end: model.getOffsetAt({
        lineNumber: selection.positionLineNumber,
        column: selection.positionColumn,
      }),
    },
    topLine: editor.getVisibleRanges()[0]?.startLineNumber ?? 1,
    scrollTop: editor.getScrollTop(),
  };
}

function applyView(
  editor: Monaco.editor.IStandaloneCodeEditor,
  view: MonacoBufferInitialView,
): void {
  if (view.selection !== undefined) {
    editor.setSelection({
      selectionStartLineNumber: view.selection.anchorLine,
      selectionStartColumn: view.selection.anchorColumn,
      positionLineNumber: view.selection.headLine,
      positionColumn: view.selection.headColumn,
    });
  }
  if (view.topLine !== undefined) editor.setScrollTop(editor.getTopForLineNumber(view.topLine));
  else if (view.scrollTop !== undefined) editor.setScrollTop(view.scrollTop);
}

/**
 * Monaco editor wrapper.
 *
 * `defaultValue` is read only at mount. To reset the editor's content
 * (after save, discard, or reconcile resolution), change the `key` prop
 * so React remounts a fresh instance. Do not call `setValue` after mount
 * — it fires `onDidChangeModelContent` during typing and corrupts state.
 *
 * When `exposeForE2E` is set, the editor instance is attached to the host
 * element as `__monacoEditor` so e2e tests can call `setValue` and bypass
 * Monaco's auto-indent, which corrupts multi-line YAML inserted via the
 * textarea.
 *
 * `initialView` is put back once the lazy editor exists (and again after its
 * first layout frame), and `onViewChange` reports selection and scroll moves.
 * With an `id`, the host is a focus target for pane restoration: focusing it
 * forwards to the editor, even before the editor has loaded.
 */
export function MonacoBuffer({
  defaultValue,
  language,
  theme,
  readOnly = false,
  ariaLabel,
  className,
  exposeForE2E = false,
  id,
  initialView,
  onViewChange,
  onChange,
}: {
  defaultValue: string;
  language: string;
  theme: ThemeMode;
  readOnly?: boolean;
  ariaLabel: string;
  className: string;
  exposeForE2E?: boolean;
  id?: string;
  initialView?: MonacoBufferInitialView;
  onViewChange?(view: MonacoBufferView): void;
  onChange(value: string): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const initialViewRef = useRef(initialView);

  useEffect(() => {
    let disposed = false;
    const bindView = (instance: Monaco.editor.IStandaloneCodeEditor): void => {
      const report = (): void => {
        const view = readView(instance);
        if (view !== null) onViewChangeRef.current?.(view);
      };
      const remembered = initialViewRef.current;
      if (remembered !== undefined) {
        applyView(instance, remembered);
        // Lazy layout can clamp the first scroll; put it back once laid out,
        // unless the reader has already moved.
        let moved = false;
        requestAnimationFrame(() => {
          if (!moved && !disposed) applyView(instance, remembered);
        });
        instance.onKeyDown(() => {
          moved = true;
        });
        instance.onMouseDown(() => {
          moved = true;
        });
      }
      instance.onDidChangeCursorSelection(report);
      instance.onDidScrollChange((event) => {
        if (event.scrollTopChanged) report();
      });
    };
    void import('monaco-editor').then((monaco) => {
      if (disposed || host.current === null) return;
      editor.current = monaco.editor.create(host.current, {
        value: defaultValue,
        language,
        theme: monacoThemeFor(theme),
        minimap: { enabled: false },
        automaticLayout: true,
        wordWrap: 'on',
        // Monaco takes a plain font list, not a custom property, so the Bench
        // mono stack is spelled out here to match --bench-font-mono.
        fontFamily: 'ui-monospace, SF Mono, Menlo, monospace',
        fontSize: 14,
        scrollBeyondLastLine: false,
        readOnly: readOnlyRef.current,
        ariaLabel,
      });
      if (exposeForE2E) {
        (host.current as unknown as Record<string, unknown>).__monacoEditor = editor.current;
      }
      editor.current.onDidChangeModelContent(() =>
        onChangeRef.current(editor.current?.getValue() ?? ''),
      );
      if (onViewChangeRef.current !== undefined) bindView(editor.current);
      // Focus that reached the host while the editor was loading moves in.
      if (document.activeElement === host.current) editor.current.focus();
    });
    return () => {
      disposed = true;
      editor.current?.dispose();
      editor.current = null;
    };
    // The editor is created once; theme/readOnly changes are handled by the
    // effects below, and language/ariaLabel changes remount via `key`.
  }, []);

  useEffect(() => {
    if (editor.current === null) return;
    editor.current.updateOptions({ readOnly });
  }, [readOnly]);

  useEffect(() => {
    if (editor.current === null) return;
    void import('monaco-editor').then((monaco) => {
      monaco.editor.setTheme(monacoThemeFor(theme));
    });
  }, [theme]);

  return id === undefined ? (
    <div className={className} ref={host} />
  ) : (
    <div
      id={id}
      className={className}
      ref={host}
      tabIndex={-1}
      data-focus-host=""
      onFocus={(event) => {
        if (event.target === event.currentTarget) editor.current?.focus();
      }}
    />
  );
}

/**
 * Read-only side-by-side Monaco diff editor. The host div is rendered with
 * the supplied `className` and `ariaLabel`; callers that need surrounding
 * chrome (pane labels, wrappers) compose it around this component.
 */
export function MonacoDiff({
  localText,
  currentText,
  language,
  theme,
  ariaLabel,
  className,
}: {
  localText: string;
  currentText: string;
  language: string;
  theme: ThemeMode;
  ariaLabel: string;
  className: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let diff: Monaco.editor.IStandaloneDiffEditor | null = null;
    let original: Monaco.editor.ITextModel | null = null;
    let modified: Monaco.editor.ITextModel | null = null;
    void import('monaco-editor').then((monaco) => {
      if (disposed || host.current === null) return;
      original = monaco.editor.createModel(currentText, language);
      modified = monaco.editor.createModel(localText, language);
      diff = monaco.editor.createDiffEditor(host.current, {
        automaticLayout: true,
        readOnly: true,
        minimap: { enabled: false },
        renderSideBySide: true,
        theme: monacoThemeFor(theme),
        ariaLabel,
      });
      diff.setModel({ original, modified });
    });
    return () => {
      disposed = true;
      diff?.dispose();
      original?.dispose();
      modified?.dispose();
    };
  }, [currentText, localText, language, theme, ariaLabel]);
  return <div className={className} ref={host} aria-label={ariaLabel} />;
}
