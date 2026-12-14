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
import { clampWidth, dockBounds, dockedWidth } from './sidebarWidth';

describe('dockBounds', () => {
  it('uses a drawer below 700 CSS px', () => {
    expect(dockBounds(699)).toBeNull();
    expect(dockBounds(400)).toBeNull();
  });

  it('docks from 700 px, keeping 400 px of work space', () => {
    expect(dockBounds(700)).toEqual({ min: 200, max: 300 });
    expect(dockBounds(701)).toEqual({ min: 200, max: 301 });
  });

  it('caps at half the window, then at 520 px', () => {
    expect(dockBounds(900)).toEqual({ min: 200, max: 450 });
    expect(dockBounds(1080)).toEqual({ min: 200, max: 520 });
    expect(dockBounds(1440)).toEqual({ min: 200, max: 520 });
  });
});

describe('dockedWidth', () => {
  it('starts at 260 px without a preference', () => {
    expect(dockedWidth(undefined, dockBounds(1080)!)).toBe(260);
  });

  it('fits a 350 px preference to a 700 px window as 300 px of list and 400 px of work', () => {
    const bounds = dockBounds(700)!;
    expect(dockedWidth(350, bounds)).toBe(300);
    expect(700 - dockedWidth(350, bounds)).toBe(400);
  });

  it('restores the preference once the window widens again', () => {
    expect(dockedWidth(350, dockBounds(1080)!)).toBe(350);
  });

  it('never docks narrower than 200 px', () => {
    expect(clampWidth(120, dockBounds(1080)!)).toBe(200);
  });
});
