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

import { useLayoutEffect, useRef, type MutableRefObject } from 'react';
import type { MonacoBufferHandle } from '../../components/monaco';
import { defined } from '../../../../shared/defined';
import type { ReviewPreviewHandle } from './ReviewPreview';
import type { ViewMemory } from './reviewSession';

/**
 * Puts a revealed pane back where it was, or — the first time it appears —
 * at the passage the other pane shows. Afterwards each pane keeps its own
 * position: nothing here follows the other pane's scroll.
 */
export function AlignOnReveal({
  showsEditor,
  showsPreview,
  editor,
  preview,
  memory,
  pendingAlign,
}: {
  showsEditor: boolean;
  showsPreview: boolean;
  editor: MutableRefObject<MonacoBufferHandle | null>;
  preview: MutableRefObject<ReviewPreviewHandle | null>;
  memory: MutableRefObject<ViewMemory>;
  /** An editor line the preview lines up with when it first appears. */
  pendingAlign: MutableRefObject<number | null>;
}): null {
  const wasEditor = useRef(showsEditor);
  const wasPreview = useRef(showsPreview);
  useLayoutEffect(() => {
    if (showsEditor && !wasEditor.current) {
      const remembered = memory.current;
      editor.current?.applyView({
        ...defined('selection', remembered.selection),
        ...defined('topLine', remembered.topLine),
      });
    }
    if (showsPreview && !wasPreview.current) {
      const line = pendingAlign.current;
      pendingAlign.current = null;
      if (line !== null) preview.current?.alignToLine(line);
      else if (memory.current.preview !== undefined) preview.current?.apply(memory.current.preview);
    }
    wasEditor.current = showsEditor;
    wasPreview.current = showsPreview;
  }, [showsEditor, showsPreview, editor, preview, memory, pendingAlign]);
  return null;
}
