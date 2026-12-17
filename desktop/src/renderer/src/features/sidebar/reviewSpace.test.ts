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
import { claimsKey, reviewSpaceLayout, reviewSpaceTucks } from './reviewSpace';
import { dockBounds } from './sidebarWidth';

function layout(
  viewport: number,
  options: Partial<Parameters<typeof reviewSpaceLayout>[0]> = {},
): ReturnType<typeof reviewSpaceLayout> {
  return reviewSpaceLayout({
    viewport,
    dock: dockBounds(viewport),
    preferredWidth: 260,
    preferenceCollapsed: false,
    claimed: true,
    override: null,
    ...options,
  });
}

describe('reviewSpaceTucks', () => {
  it('tucks under 960 px of remaining work and docks at exactly 960 px', () => {
    expect(reviewSpaceTucks(1219, 260, dockBounds(1219)!)).toBe(true);
    expect(reviewSpaceTucks(1220, 260, dockBounds(1220)!)).toBe(false);
    expect(reviewSpaceTucks(1221, 260, dockBounds(1221)!)).toBe(false);
    expect(reviewSpaceTucks(1080, 260, dockBounds(1080)!)).toBe(true);
  });

  it('measures the preference fitted to the dock', () => {
    // A 600 px preference docks at 520 px: 1480 − 520 = 960 stays docked.
    expect(reviewSpaceTucks(1480, 600, dockBounds(1480)!)).toBe(false);
    expect(reviewSpaceTucks(1479, 600, dockBounds(1479)!)).toBe(true);
  });
});

describe('reviewSpaceLayout', () => {
  it('leaves the list alone without a claim', () => {
    expect(layout(1080, { claimed: false })).toEqual({
      tucked: false,
      collapsed: false,
      width: 260,
    });
    expect(layout(1080, { claimed: false, override: { collapsed: true, width: 400 } })).toEqual({
      tucked: false,
      collapsed: false,
      width: 260,
    });
  });

  it('tucks at 1219 px but not at 1220 or 1221 px with a 260 px preference', () => {
    expect(layout(1219).tucked).toBe(true);
    expect(layout(1220).tucked).toBe(false);
    expect(layout(1221).tucked).toBe(false);
  });

  it('measures against the preference, not a temporary width', () => {
    // A wide temporary list never re-tucks itself.
    expect(layout(1220, { override: { width: 500 } })).toEqual({
      tucked: false,
      collapsed: false,
      width: 500,
    });
  });

  it('keeps a prior collapse and applies a temporary reopen', () => {
    expect(layout(1440, { preferenceCollapsed: true }).collapsed).toBe(true);
    expect(
      layout(1440, { preferenceCollapsed: true, override: { collapsed: false } }).collapsed,
    ).toBe(false);
  });

  it('leaves drawer mode to the window below 700 px', () => {
    expect(layout(600).tucked).toBe(false);
  });
});

describe('claimsKey', () => {
  it('is null without claims and stable across registration order', () => {
    expect(claimsKey(new Map())).toBeNull();
    expect(
      claimsKey(
        new Map([
          ['a', 'x'],
          ['b', 'y'],
        ]),
      ),
    ).toBe(
      claimsKey(
        new Map([
          ['b', 'y'],
          ['a', 'x'],
        ]),
      ),
    );
  });
});
