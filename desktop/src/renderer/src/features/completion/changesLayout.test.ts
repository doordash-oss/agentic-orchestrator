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
import { FILE_RAIL_WIDTH, SPLIT_MIN_WIDTH, decideChangesLayout } from './changesLayout';

const withRail = (diff: number) => diff + FILE_RAIL_WIDTH;

describe('decideChangesLayout', () => {
  it('defaults to Unified at or below 900 px of diff width and Split above', () => {
    expect(decideChangesLayout({ width: withRail(SPLIT_MIN_WIDTH), preference: null })).toEqual({
      mode: 'unified',
      list: 'rail',
    });
    expect(decideChangesLayout({ width: withRail(SPLIT_MIN_WIDTH + 1), preference: null })).toEqual(
      { mode: 'side-by-side', list: 'rail' },
    );
  });

  it('favours the docked list with Unified when both fit instead of drawer plus Split', () => {
    // Split would fit if the list moved away, but the default keeps the list.
    expect(decideChangesLayout({ width: SPLIT_MIN_WIDTH + 100, preference: null })).toEqual({
      mode: 'unified',
      list: 'rail',
    });
  });

  it('moves the list to a drawer when an explicit Split then fits', () => {
    expect(
      decideChangesLayout({ width: SPLIT_MIN_WIDTH + 100, preference: 'side-by-side' }),
    ).toEqual({ mode: 'side-by-side', list: 'drawer' });
  });

  it('falls back to Unified with a reason, keeping the Split preference', () => {
    const decision = decideChangesLayout({ width: 700, preference: 'side-by-side' });
    expect(decision.mode).toBe('unified');
    expect(decision.fallback).toBe(true);
  });

  it('keeps a deliberate Unified at any width', () => {
    expect(decideChangesLayout({ width: 2000, preference: 'unified' })).toEqual({
      mode: 'unified',
      list: 'rail',
    });
  });

  it('uses a drawer when even Unified would be cramped beside the list', () => {
    expect(decideChangesLayout({ width: 520, preference: null }).list).toBe('drawer');
  });

  it('holds the current mode inside the hysteresis band instead of oscillating', () => {
    const previous = { mode: 'side-by-side' as const, list: 'rail' as const };
    expect(
      decideChangesLayout({ width: withRail(SPLIT_MIN_WIDTH - 8), preference: null, previous })
        .mode,
    ).toBe('side-by-side');
    expect(
      decideChangesLayout({ width: withRail(SPLIT_MIN_WIDTH - 40), preference: null, previous })
        .mode,
    ).toBe('unified');
  });
});
