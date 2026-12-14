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
 * The system interaction accent is honoured only where it stays readable:
 * it must separate from the theme canvas as an essential boundary (3:1) and
 * carry a foreground — white or the dark ink — at text contrast (4.5:1).
 * Otherwise the theme's own cobalt action color stays in effect.
 */

/** The canvas each theme paints first; matches tokens.css. */
export const THEME_CANVAS = { light: '#f9fafc', dark: '#111722' } as const;
const INKS = ['#ffffff', '#111722'] as const;

const BOUNDARY_CONTRAST = 3;
const TEXT_CONTRAST = 4.5;

/** WCAG relative luminance of `#rgb` / `#rrggbb`, or null when unparseable. */
export function relativeLuminance(color: string): number | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (match === null) return null;
  const hex = match[1]!;
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((digit) => digit + digit)
          .join('')
      : hex;
  const channels = [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16) / 255);
  const [r, g, b] = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two colors, or null when either is unparseable. */
export function contrastRatio(a: string, b: string): number | null {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  const [light, dark] = la > lb ? [la, lb] : [lb, la];
  return (light + 0.05) / (dark + 0.05);
}

/**
 * The accent and foreground to apply for a system accent under a theme, or
 * null to keep the theme's cobalt and its ink.
 */
export function readableAccent(
  color: string,
  theme: 'light' | 'dark',
): { accent: string; ink: string } | null {
  const againstCanvas = contrastRatio(color, THEME_CANVAS[theme]);
  if (againstCanvas === null || againstCanvas < BOUNDARY_CONTRAST) return null;
  let best: { ink: string; ratio: number } | null = null;
  for (const ink of INKS) {
    const ratio = contrastRatio(color, ink) ?? 0;
    if (best === null || ratio > best.ratio) best = { ink, ratio };
  }
  if (best === null || best.ratio < TEXT_CONTRAST) return null;
  return { accent: color, ink: best.ink };
}
