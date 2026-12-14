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
import { contrastRatio, readableAccent } from './accentContrast';

describe('contrastRatio', () => {
  it('matches the WCAG extremes and is symmetric', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#fff', '#fff')).toBeCloseTo(1, 5);
    expect(contrastRatio('#234fc7', '#ffffff')).toBe(contrastRatio('#ffffff', '#234fc7'));
  });

  it('rejects colors it cannot parse', () => {
    expect(contrastRatio('rebeccapurple', '#ffffff')).toBeNull();
  });
});

describe('the design palette', () => {
  it('keeps both cobalt actions readable with their inks', () => {
    expect(contrastRatio('#234fc7', '#ffffff')!).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#91b4ff', '#111722')!).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps supporting text and essential boundaries legible on every surface', () => {
    for (const surface of ['#f9fafc', '#ecf0f6', '#ffffff', '#e1eaff']) {
      expect(contrastRatio('#4c5b73', surface)!).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio('#738198', surface)!).toBeGreaterThanOrEqual(3);
    }
    for (const surface of ['#111722', '#191f2d', '#20293b', '#233353']) {
      expect(contrastRatio('#adbbd2', surface)!).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio('#7487a6', surface)!).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('readableAccent', () => {
  it('honours a readable system accent with the better foreground', () => {
    expect(readableAccent('#0a5ad6', 'light')).toEqual({ accent: '#0a5ad6', ink: '#ffffff' });
    expect(readableAccent('#8ab4ff', 'dark')).toEqual({ accent: '#8ab4ff', ink: '#111722' });
  });

  it('keeps the theme cobalt when the accent fades into the canvas', () => {
    expect(readableAccent('#ffd60a', 'light')).toBeNull();
    expect(readableAccent('#0a5ad6', 'dark')).toBeNull();
  });
});
