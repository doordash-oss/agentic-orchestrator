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
import {
  blockForLine,
  lineForBlock,
  openingView,
  reviewKindLabel,
  selectionFits,
  shownView,
  splitAvailable,
} from './reviewLayout';

describe('review layout', () => {
  it('offers Split only above 900 px of actual document space', () => {
    expect(splitAvailable(899)).toBe(false);
    expect(splitAvailable(900)).toBe(false);
    expect(splitAvailable(901)).toBe(true);
    expect(splitAvailable(null)).toBe(false);
  });

  it('shows the last deliberate pane for a preferred Split without room, Edit when unknown', () => {
    expect(shownView('split', false, null)).toBe('edit');
    expect(shownView('split', false, 'preview')).toBe('preview');
    expect(shownView('split', true, 'preview')).toBe('split');
    expect(shownView('preview', false, 'edit')).toBe('preview');
  });

  it('opens saved documents in Preview and recovered text in Edit', () => {
    expect(openingView(false)).toBe('preview');
    expect(openingView(true)).toBe('edit');
  });

  it('maps source lines to rendered blocks and back', () => {
    const blocks = [1, 3, 6, 10];
    expect(blockForLine(blocks, 1)).toBe(0);
    expect(blockForLine(blocks, 2)).toBe(0);
    expect(blockForLine(blocks, 7)).toBe(2);
    expect(blockForLine(blocks, 99)).toBe(3);
    expect(lineForBlock(blocks, 2)).toBe(6);
    expect(lineForBlock(blocks, 9)).toBe(10);
    expect(lineForBlock([], 0)).toBe(1);
  });

  it('names the review kind in words', () => {
    expect(reviewKindLabel('phase_plan')).toBe('Phase plan review');
    expect(reviewKindLabel('design-review')).toBe('Design review');
    expect(reviewKindLabel('')).toBe('Review');
  });

  it('restores only selections that still fit the text', () => {
    const text = 'one\ntwo three';
    expect(
      selectionFits(text, { anchorLine: 2, anchorColumn: 10, headLine: 1, headColumn: 1 }),
    ).toBe(true);
    expect(
      selectionFits(text, { anchorLine: 3, anchorColumn: 1, headLine: 1, headColumn: 1 }),
    ).toBe(false);
    expect(
      selectionFits(text, { anchorLine: 1, anchorColumn: 9, headLine: 1, headColumn: 1 }),
    ).toBe(false);
  });
});
