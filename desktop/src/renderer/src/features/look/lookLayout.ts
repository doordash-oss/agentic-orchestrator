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
 * How large the pictures can be. Every picture gets the same width, so no
 * option looks better for being bigger. Options sit side by side while the
 * pictures stay readable that way, and stack in a narrow window.
 */

interface LookLayoutInput {
  /** The scrolling area, in CSS pixels. */
  width: number;
  height: number;
  optionCount: number;
  screenCount: number;
  /** Picture width / height. */
  aspect: number;
  /** The pictures' own width: they are never enlarged past it. */
  naturalWidth: number;
}

interface LookLayout {
  /** Options side by side. */
  columns: number;
  /** Pictures side by side inside one option. */
  perRow: number;
  pictureWidth: number;
}

/* These mirror the spacing in styles/look.css. */
const AREA_PADDING = 16;
const AREA_PADDING_BLOCK = 8;
const OPTION_GAP = 12;
const OPTION_PADDING = 12;
const OPTION_BORDER = 1;
const PICTURE_GAP = 12;
/** The option's name and summary above its pictures, and a picture's name below it. */
const CAPTIONS_HEIGHT = 68;
/** In a short window the page scrolls rather than showing thumbnails. */
const MIN_PICTURE_HEIGHT = 280;
/** Narrower than this, a picture says too little to choose by. */
const MIN_PORTRAIT_WIDTH = 120;
const MIN_LANDSCAPE_WIDTH = 240;
/** Fewer rows win over larger pictures down to this share of the largest size. */
const ROW_TRADE = 0.7;

export function lookLayout(input: LookLayoutInput): LookLayout {
  const readable = Math.min(
    input.aspect < 1 ? MIN_PORTRAIT_WIDTH : MIN_LANDSCAPE_WIDTH,
    input.naturalWidth,
  );
  const side = arrange(input, input.optionCount, readable);
  if (side.pictureWidth >= readable) return side;
  const stacked = arrange(input, 1, readable);
  return stacked.pictureWidth > side.pictureWidth ? stacked : side;
}

function arrange(input: LookLayoutInput, columns: number, readable: number): LookLayout {
  const optionWidth =
    (input.width - 2 * AREA_PADDING - (columns - 1) * OPTION_GAP) / columns -
    2 * (OPTION_PADDING + OPTION_BORDER);
  const pictureHeight = Math.max(
    input.height - 2 * (AREA_PADDING_BLOCK + OPTION_PADDING + OPTION_BORDER) - CAPTIONS_HEIGHT,
    MIN_PICTURE_HEIGHT,
  );
  const widest = Math.min(pictureHeight * input.aspect, input.naturalWidth);
  const widthFor = (perRow: number): number =>
    Math.max(1, Math.floor(Math.min((optionWidth - (perRow - 1) * PICTURE_GAP) / perRow, widest)));
  const smallest = Math.max(widthFor(1) * ROW_TRADE, Math.min(readable, widthFor(1)));
  const rowsFor = (count: number): number => Math.ceil(input.screenCount / count);
  let perRow = 1;
  for (let count = 2; count <= input.screenCount; count += 1) {
    if (widthFor(count) >= smallest && rowsFor(count) < rowsFor(perRow)) perRow = count;
  }
  return { columns, perRow, pictureWidth: widthFor(perRow) };
}
