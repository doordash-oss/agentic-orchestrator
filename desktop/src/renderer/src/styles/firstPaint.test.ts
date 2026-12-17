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

/*
 * The document's earliest frames are painted before the module script that
 * marks <html data-theme> has run: a stylesheet in <head> blocks rendering,
 * a deferred module does not. Those frames must already wear the saved
 * appearance. Chromium's prefers-color-scheme follows nativeTheme's
 * themeSource, which main sets from the stored preference before any window
 * exists, so the CSS alone can pick the right canvas — as long as the HTML
 * carries no hard-coded theme and the unmarked root answers to the query.
 */

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
}

const tokens = read('./tokens.css');
const html = read('../../index.html');

/** Strips comments so braces and selectors inside them never confuse the scan. */
function withoutComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

interface Rule {
  prelude: string;
  body: string;
}

/** Top-level rules (or at-rules) of a stylesheet, with brace-matched bodies. */
function rules(css: string): Rule[] {
  const source = withoutComments(css);
  const found: Rule[] = [];
  let start = 0;
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf('{', index);
    if (open === -1) break;
    let depth = 1;
    let cursor = open + 1;
    while (depth > 0 && cursor < source.length) {
      if (source[cursor] === '{') depth += 1;
      if (source[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    found.push({
      prelude: source.slice(start, open).trim(),
      body: source.slice(open + 1, cursor - 1),
    });
    start = cursor;
    index = cursor;
  }
  return found;
}

function selectors(prelude: string): string[] {
  return prelude.split(',').map((selector) => selector.trim().replace(/"/g, "'"));
}

/** Custom-property declarations of a rule body, as a name → value map. */
function declarations(body: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [, name, value] of body.matchAll(/(--[A-Za-z0-9-]+)\s*:\s*([^;]+);/g)) {
    if (name !== undefined && value !== undefined) result[name] = value.trim();
  }
  return result;
}

function ruleFor(css: string, selector: string): Rule | undefined {
  return rules(css).find((rule) => selectors(rule.prelude).includes(selector));
}

function mediaBlocks(css: string, condition: RegExp): Rule[] {
  return rules(css).filter(
    (rule) => rule.prelude.startsWith('@media') && condition.test(rule.prelude),
  );
}

describe('first paint before the renderer marks the theme', () => {
  it('ships no hard-coded appearance in the HTML', () => {
    // A static data-theme would win over the OS-resolved query and paint the
    // wrong canvas for a saved Light (or Dark) choice until the script runs.
    expect(html).not.toMatch(/<html[^>]*data-theme/);
  });

  it('paints the unmarked root dark by default', () => {
    const dark = ruleFor(tokens, ":root[data-theme='dark']");
    expect(dark).toBeDefined();
    expect(selectors(dark!.prelude)).toContain(':root');
    expect(declarations(dark!.body)['--content']).toBe('#1a1d27');
  });

  it('paints the unmarked root with the full paper set when the resolved scheme is light', () => {
    const light = ruleFor(tokens, ":root[data-theme='light']");
    expect(light).toBeDefined();
    const media = mediaBlocks(tokens, /prefers-color-scheme:\s*light/);
    const unmarked = media
      .flatMap((block) => rules(block.body))
      .find((rule) => selectors(rule.prelude).includes(':root:not([data-theme])'));
    expect(unmarked).toBeDefined();
    // Every paper token, with the same values: the two sets can never drift.
    expect(declarations(unmarked!.body)).toEqual(declarations(light!.body));
    expect(unmarked!.body).toMatch(/color-scheme:\s*light/);
  });
});

describe('sidebar material when transparency is reduced', () => {
  const OPAQUE = /^#[0-9a-f]{6}$/i;

  function reducedRule(selector: string): Rule | undefined {
    return mediaBlocks(tokens, /prefers-reduced-transparency:\s*reduce/)
      .flatMap((block) => rules(block.body))
      .find((rule) => selectors(rule.prelude).includes(selector));
  }

  it.each([
    [':root', 'dark'],
    [":root[data-theme='dark']", 'dark'],
    [":root[data-theme='light']", 'light'],
  ])('makes the material opaque for %s', (selector) => {
    const rule = reducedRule(selector);
    expect(rule).toBeDefined();
    const values = declarations(rule!.body);
    expect(values['--material']).toMatch(OPAQUE);
    expect(values['--material-edge']).toMatch(OPAQUE);
  });

  it('uses the same flattened tones as the solid Linux panes', () => {
    const linux = (theme: string): Record<string, string> =>
      declarations(ruleFor(tokens, `:root[data-platform='linux'][data-theme='${theme}']`)!.body);
    expect(declarations(reducedRule(":root[data-theme='dark']")!.body)).toEqual(linux('dark'));
    expect(declarations(reducedRule(":root[data-theme='light']")!.body)).toEqual(linux('light'));
  });
});
