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

import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type * as Monaco from 'monaco-editor';

type ThemeMode = 'light' | 'dark';

/**
 * The paper and ink canvases as Monaco themes, so syntax, selection, gutters
 * and the caret match the surrounding document from the first paint. The
 * values mirror tokens.css (Monaco cannot read custom properties).
 */
const PAPER_THEME = 'agentico-paper';
const INK_THEME = 'agentico-ink';

type MonacoModule = typeof Monaco;

const themesDefined = new WeakSet<object>();

function defineThemes(monaco: MonacoModule): void {
  // Test doubles of the module may not carry the theme API.
  if (typeof monaco.editor.defineTheme !== 'function' || themesDefined.has(monaco.editor)) return;
  themesDefined.add(monaco.editor);
  monaco.editor.defineTheme(PAPER_THEME, {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'keyword.md', foreground: '234FC7', fontStyle: 'bold' },
      { token: 'string.link.md', foreground: '4C5B73' },
      { token: 'variable.md', foreground: '875000' },
      { token: 'comment', foreground: '5D6A80' },
    ],
    colors: {
      'editor.background': '#F9FAFC',
      'editor.foreground': '#162038',
      'editorGutter.background': '#F9FAFC',
      'editorLineNumber.foreground': '#5D6A80',
      'editorLineNumber.activeForeground': '#162038',
      'editorCursor.foreground': '#234FC7',
      'editor.selectionBackground': '#C9D8FF',
      'editor.inactiveSelectionBackground': '#E1EAFF',
      'editor.lineHighlightBackground': '#F1F4F9',
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#DCE2EC',
      'editorWidget.background': '#FFFFFF',
      'editorWidget.border': '#738198',
      focusBorder: '#234FC7',
      'diffEditor.insertedTextBackground': '#13654926',
      'diffEditor.removedTextBackground': '#A22D4326',
      'diffEditor.insertedLineBackground': '#1365491A',
      'diffEditor.removedLineBackground': '#A22D431A',
    },
  });
  monaco.editor.defineTheme(INK_THEME, {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'keyword.md', foreground: '91B4FF', fontStyle: 'bold' },
      { token: 'string.link.md', foreground: 'ADBBD2' },
      { token: 'variable.md', foreground: 'F5BC64' },
      { token: 'comment', foreground: '7D8BA3' },
    ],
    colors: {
      'editor.background': '#111722',
      'editor.foreground': '#F2F5FC',
      'editorGutter.background': '#111722',
      'editorLineNumber.foreground': '#7D8BA3',
      'editorLineNumber.activeForeground': '#F2F5FC',
      'editorCursor.foreground': '#91B4FF',
      'editor.selectionBackground': '#2F4877',
      'editor.inactiveSelectionBackground': '#233353',
      'editor.lineHighlightBackground': '#171E2B',
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#2A3449',
      'editorWidget.background': '#20293B',
      'editorWidget.border': '#7487A6',
      focusBorder: '#91B4FF',
      'diffEditor.insertedTextBackground': '#66D7AC33',
      'diffEditor.removedTextBackground': '#FF909B33',
      'diffEditor.insertedLineBackground': '#66D7AC1A',
      'diffEditor.removedLineBackground': '#FF909B1A',
    },
  });
}

function monacoThemeFor(theme: ThemeMode): string {
  return theme === 'dark' ? INK_THEME : PAPER_THEME;
}

/** Loads Monaco with the app themes defined, so `monacoThemeFor` names exist. */
async function loadMonaco(): Promise<MonacoModule> {
  const monaco = await import('monaco-editor');
  defineThemes(monaco);
  return monaco;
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

/** Imperative access for a host that hides and reveals the editor in place. */
export interface MonacoBufferHandle {
  /** Puts a reading position back (after the host was hidden, or a layout change). */
  applyView(view: MonacoBufferInitialView): void;
  /** The current reading position, or null before the lazy editor exists. */
  readView(): MonacoBufferView | null;
  focus(): void;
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
  handleRef,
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
  handleRef?: MutableRefObject<MonacoBufferHandle | null>;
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
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    if (handleRef === undefined) return;
    handleRef.current = {
      applyView: (view) => {
        if (editor.current === null) return;
        editor.current.layout();
        applyView(editor.current, view);
      },
      readView: () => (editor.current === null ? null : readView(editor.current)),
      focus: () => editor.current?.focus(),
    };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef]);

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
    void loadMonaco().then((monaco) => {
      if (disposed || host.current === null) return;
      editor.current = monaco.editor.create(host.current, {
        value: defaultValue,
        language,
        minimap: { enabled: false },
        automaticLayout: true,
        wordWrap: 'on',
        // Monaco takes a plain font list, not a custom property, so the Bench
        // mono stack is spelled out here to match --bench-font-mono.
        fontFamily: 'ui-monospace, SF Mono, Menlo, monospace',
        fontSize: 14,
        lineHeight: 21,
        scrollBeyondLastLine: false,
        readOnly: readOnlyRef.current,
        ariaLabel,
        // The theme follows the window from the first paint; later changes
        // go through `setTheme` below and never touch the model.
        theme: monacoThemeFor(themeRef.current),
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
    void loadMonaco().then((monaco) => {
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
 * Read-only Monaco comparison: the current server text as the original and
 * the local text as the modified side. Side by side when there is room,
 * otherwise inline; either way each changed line keeps its +/− mark, so the
 * change never depends on colour alone. The texts recreate the models; the
 * theme and layout change in place.
 */
export function MonacoDiff({
  localText,
  currentText,
  language,
  theme,
  ariaLabel,
  className,
  sideBySide = true,
  originalLabel = 'Current server draft',
  modifiedLabel = 'Your local draft',
}: {
  localText: string;
  currentText: string;
  language: string;
  theme: ThemeMode;
  ariaLabel: string;
  className: string;
  sideBySide?: boolean;
  originalLabel?: string;
  modifiedLabel?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const diffRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const sideBySideRef = useRef(sideBySide);
  sideBySideRef.current = sideBySide;
  useEffect(() => {
    let disposed = false;
    let diff: Monaco.editor.IStandaloneDiffEditor | null = null;
    let original: Monaco.editor.ITextModel | null = null;
    let modified: Monaco.editor.ITextModel | null = null;
    void loadMonaco().then((monaco) => {
      if (disposed || host.current === null) return;
      original = monaco.editor.createModel(currentText, language);
      modified = monaco.editor.createModel(localText, language);
      diff = monaco.editor.createDiffEditor(host.current, {
        automaticLayout: true,
        readOnly: true,
        originalEditable: false,
        minimap: { enabled: false },
        renderSideBySide: sideBySideRef.current,
        // Inline mode would otherwise switch itself back to side by side.
        useInlineViewWhenSpaceIsLimited: false,
        renderIndicators: true,
        wordWrap: 'on',
        fontFamily: 'ui-monospace, SF Mono, Menlo, monospace',
        fontSize: 14,
        lineHeight: 21,
        theme: monacoThemeFor(themeRef.current),
        ariaLabel,
        originalAriaLabel: originalLabel,
        modifiedAriaLabel: modifiedLabel,
      });
      diff.setModel({ original, modified });
      diffRef.current = diff;
    });
    return () => {
      disposed = true;
      diffRef.current = null;
      diff?.dispose();
      original?.dispose();
      modified?.dispose();
    };
  }, [currentText, localText, language, ariaLabel, originalLabel, modifiedLabel]);
  useEffect(() => {
    diffRef.current?.updateOptions({ renderSideBySide: sideBySide });
  }, [sideBySide]);
  useEffect(() => {
    if (diffRef.current === null) return;
    void loadMonaco().then((monaco) => monaco.editor.setTheme(monacoThemeFor(theme)));
  }, [theme]);
  return <div className={className} ref={host} aria-label={ariaLabel} role="group" />;
}
