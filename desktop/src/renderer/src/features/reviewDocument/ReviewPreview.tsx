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

import { useLayoutEffect, useMemo, useRef, type MutableRefObject } from 'react';
import { renderSanitizedMarkdown } from '../sanitizedMarkdown';
import { blockForLine, lineForBlock } from './reviewLayout';

/** The first visible block, how far past its top the preview is scrolled, and the raw scroll. */
export interface PreviewPosition {
  anchor: number;
  offset: number;
  scrollTop: number;
}

export interface ReviewPreviewHandle {
  /** Puts a position back (after reveal or a layout change). */
  apply(position: PreviewPosition): void;
  /** Scrolls so the block holding this 1-based source line is at the top. */
  alignToLine(line: number): void;
  /** The source line of the first visible block. */
  topLine(): number;
  read(): PreviewPosition | null;
}

function blocksOf(node: HTMLElement): HTMLElement[] {
  return Array.from(node.children) as HTMLElement[];
}

function blockLines(node: HTMLElement): number[] {
  return blocksOf(node).map((block) => Number(block.dataset['line'] ?? '1'));
}

function readPosition(node: HTMLElement): PreviewPosition {
  const scrollTop = node.scrollTop;
  const blocks = blocksOf(node);
  let anchor = Math.max(0, blocks.length - 1);
  for (const [index, block] of blocks.entries()) {
    if (block.offsetTop + block.offsetHeight > scrollTop) {
      anchor = index;
      break;
    }
  }
  return { anchor, offset: scrollTop - (blocks[anchor]?.offsetTop ?? 0), scrollTop };
}

/**
 * The sanitized, inert Markdown reading of the draft. Its scroll belongs to
 * it alone: an edit above the visible passage keeps the same block (matched
 * by its text, near its old index) at the same offset, and nothing here
 * follows the editor's scroll.
 */
export function ReviewPreview({
  id,
  text,
  initialPosition,
  onPosition,
  onDeliberate,
  handleRef,
}: {
  id: string;
  text: string;
  initialPosition?: PreviewPosition | undefined;
  onPosition?(position: PreviewPosition): void;
  /** The reader scrolled or focused this pane themselves. */
  onDeliberate?(): void;
  handleRef?: MutableRefObject<ReviewPreviewHandle | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderSanitizedMarkdown(text, { sourceLines: true }), [text]);
  const positionRef = useRef<PreviewPosition | undefined>(initialPosition);
  const anchorTextRef = useRef<string | null>(null);
  // A scroll this component set itself is not the reader's.
  const settingRef = useRef(false);

  const setScroll = (node: HTMLElement, top: number): void => {
    if (Math.abs(node.scrollTop - top) < 0.5) return;
    settingRef.current = true;
    node.scrollTop = top;
  };

  const apply = (node: HTMLElement, position: PreviewPosition): void => {
    const blocks = blocksOf(node);
    let index = position.anchor;
    const anchorText = anchorTextRef.current;
    if (anchorText !== null && blocks[index]?.textContent !== anchorText) {
      // The block moved: take the nearest one with the same text.
      let best = -1;
      for (const [candidate, block] of blocks.entries()) {
        if (block.textContent !== anchorText) continue;
        if (best === -1 || Math.abs(candidate - index) < Math.abs(best - index)) best = candidate;
      }
      if (best !== -1) index = best;
    }
    const block = blocks[Math.min(index, blocks.length - 1)];
    setScroll(
      node,
      block === undefined ? position.scrollTop : Math.max(0, block.offsetTop + position.offset),
    );
  };

  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const position = positionRef.current;
    if (position !== undefined) apply(node, position);
  }, [html]);

  useLayoutEffect(() => {
    if (handleRef === undefined) return;
    handleRef.current = {
      apply: (position) => {
        const node = ref.current;
        if (node === null) return;
        positionRef.current = position;
        anchorTextRef.current = null;
        apply(node, position);
      },
      alignToLine: (line) => {
        const node = ref.current;
        if (node === null) return;
        const lines = blockLines(node);
        const index = blockForLine(lines, line);
        const block = blocksOf(node)[index];
        setScroll(node, block?.offsetTop ?? 0);
        positionRef.current = { anchor: index, offset: 0, scrollTop: node.scrollTop };
        anchorTextRef.current = block?.textContent ?? null;
      },
      topLine: () => {
        const node = ref.current;
        if (node === null) return 1;
        return lineForBlock(blockLines(node), readPosition(node).anchor);
      },
      read: () => (ref.current === null ? null : readPosition(ref.current)),
    };
    return () => {
      handleRef.current = null;
    };
  }, [handleRef]);

  return (
    <div
      ref={ref}
      id={id}
      className="review-doc__preview"
      aria-label="Sanitized Markdown preview"
      // A scrollable reading region is reachable from the keyboard.
      tabIndex={0}
      onFocus={() => onDeliberate?.()}
      onScroll={(event) => {
        const node = event.currentTarget;
        const position = readPosition(node);
        positionRef.current = position;
        anchorTextRef.current = blocksOf(node)[position.anchor]?.textContent ?? null;
        if (settingRef.current) {
          settingRef.current = false;
        } else {
          onDeliberate?.();
        }
        onPosition?.(position);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
