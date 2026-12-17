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

/// <reference types="node" />

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { contrastRatio, THEME_CANVAS } from './accentContrast';

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
}

const sheet = new CSSStyleSheet();
sheet.replaceSync(read('./tokens.css'));

function media(condition: string): CSSRuleList {
  for (const rule of sheet.cssRules) {
    if (rule instanceof CSSMediaRule && rule.conditionText === condition) return rule.cssRules;
  }
  throw new Error('Missing @media ' + condition);
}

function palette(selector: string, rules = sheet.cssRules): Record<string, string> {
  for (const rule of rules) {
    if (!(rule instanceof CSSStyleRule)) continue;
    const selectors = rule.selectorText.split(',').map((part) => part.trim().replace(/"/g, "'"));
    if (selectors.includes(selector) && rule.style.getPropertyValue('--material')) {
      return Object.fromEntries(
        Array.from(rule.style, (name) => [name, rule.style.getPropertyValue(name)]),
      );
    }
  }
  throw new Error('Missing palette for ' + selector);
}

describe('first paint before the renderer marks the theme', () => {
  it('uses the dark palette by default and follows a light system appearance', () => {
    expect(read('../../index.html')).not.toMatch(/<html[^>]*data-theme/);
    expect(palette(':root')).toEqual(palette(":root[data-theme='dark']"));
    expect(palette(':root')['color-scheme']).toBe('dark');
    const light = palette(':root:not([data-theme])', media('(prefers-color-scheme: light)'));
    expect(light).toEqual(palette(":root[data-theme='light']"));
    expect(light['color-scheme']).toBe('light');
  });
});

describe.each(['light', 'dark'] as const)('%s palette', (theme) => {
  const selector = `:root[data-theme='${theme}']`;
  const linux = palette(`:root[data-platform='linux'][data-theme='${theme}']`);

  it('uses opaque Linux sidebar colors when transparency is reduced', () => {
    const reduced = media('(prefers-reduced-transparency: reduce)');
    expect(palette(selector, reduced)).toEqual(linux);
    if (theme === 'dark') expect(palette(':root', reduced)).toEqual(linux);
    expect(linux['--material']).toMatch(/^#[0-9a-f]{6}$/i);
    expect(linux['--material-edge']).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('keeps actions, supporting text and essential boundaries legible', () => {
    const colors = { ...palette(selector), ...linux };
    expect(colors['--content']).toBe(THEME_CANVAS[theme]);
    expect(contrastRatio(colors['--accent']!, colors['--accent-ink']!)).toBeGreaterThanOrEqual(4.5);
    for (const surface of ['--content', '--material', '--raised', '--selected']) {
      expect(contrastRatio(colors['--muted']!, colors[surface]!), surface).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrastRatio(colors['--boundary']!, colors[surface]!),
        surface,
      ).toBeGreaterThanOrEqual(3);
    }
  });
});
