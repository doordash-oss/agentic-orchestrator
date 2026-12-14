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
 * The last meaningful focus inside the content pane, as a lightweight,
 * serialisable position: which element (by its stable id), and for a text
 * control its selection endpoints, direction and internal scroll. Text and
 * drafts are never copied here — their owners keep them.
 */
export interface PaneFocusSnapshot {
  key: string;
  selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' };
  scrollTop?: number;
}

type TextControl = HTMLTextAreaElement | HTMLInputElement;

function isTextControl(element: Element): element is TextControl {
  if (element instanceof HTMLTextAreaElement) return true;
  if (!(element instanceof HTMLInputElement)) return false;
  // Only input types that expose a selection.
  return ['text', 'search', 'url', 'tel', 'password', ''].includes(element.type);
}

/** The element's restorable position, or null when it is not a pane element with an id. */
export function capturePaneFocus(
  pane: HTMLElement,
  element: Element | null,
): PaneFocusSnapshot | null {
  if (element === null || element.id === '' || !pane.contains(element)) return null;
  if (!isTextControl(element)) return { key: element.id };
  return {
    key: element.id,
    selection: {
      start: element.selectionStart ?? 0,
      end: element.selectionEnd ?? 0,
      direction: element.selectionDirection ?? 'none',
    },
    scrollTop: element.scrollTop,
  };
}

/**
 * Puts a remembered position back: content geometry (selection, scroll)
 * first, then — only when asked — focus, without scrolling the page. A
 * target that is gone or disabled is reported as missing and nothing moves.
 */
export function restorePaneFocus(
  pane: HTMLElement,
  snapshot: PaneFocusSnapshot,
  options: { focus: boolean },
): 'restored' | 'missing' {
  const element = pane.ownerDocument.getElementById(snapshot.key);
  if (element === null || !pane.contains(element)) return 'missing';
  if ((element as HTMLButtonElement).disabled === true) return 'missing';
  if (options.focus) element.focus({ preventScroll: true });
  if (isTextControl(element) && snapshot.selection !== undefined) {
    const length = element.value.length;
    const start = Math.min(snapshot.selection.start, length);
    const end = Math.min(snapshot.selection.end, length);
    element.setSelectionRange(start, end, snapshot.selection.direction);
  }
  if (snapshot.scrollTop !== undefined) element.scrollTop = snapshot.scrollTop;
  return 'restored';
}
