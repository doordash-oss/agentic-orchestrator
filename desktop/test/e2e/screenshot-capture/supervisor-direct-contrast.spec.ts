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

import { writeFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/*
 * Rendered contrast of what directing a turn adds, measured from computed
 * styles: every colour is resolved through a canvas (so color-mix, oklab
 * and named colours all land as sRGB) and translucent backgrounds are
 * composited up to the nearest opaque ancestor. Text needs 4.5:1 (3:1 when
 * large); boundaries that carry meaning and the focus ring need 3:1.
 */

interface Probe {
  /** Row label for the ledger. */
  name: string;
  selector: string;
  /** `text` measures color; `boundary` a named property's colour against the backdrop. */
  kind: 'text' | 'boundary';
  /** For boundaries: where the colour comes from. */
  source?: 'box-shadow' | 'border-left' | 'border-top' | 'outline' | 'context-ink' | 'track';
  /** Reported only: the state is also carried by words (no threshold applies). */
  informational?: string;
}

interface Measured {
  name: string;
  fg: string;
  bg: string;
  ratio: number;
  required: number;
  pass: boolean;
  note: string;
}

async function measure(page: Page, probes: Probe[]): Promise<Measured[]> {
  return page.evaluate((list) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const rgba = (color: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255];
    };
    const over = (
      top: [number, number, number, number],
      under: [number, number, number],
    ): [number, number, number] => [
      top[0] * top[3] + under[0] * (1 - top[3]),
      top[1] * top[3] + under[1] * (1 - top[3]),
      top[2] * top[3] + under[2] * (1 - top[3]),
    ];
    const backdrop = (element: Element | null): [number, number, number] => {
      const layers: [number, number, number, number][] = [];
      for (let node = element; node !== null; node = node.parentElement) {
        const color = rgba(getComputedStyle(node).backgroundColor);
        if (color[3] > 0) layers.push(color);
        if (color[3] >= 1) break;
      }
      let base: [number, number, number] = [255, 255, 255];
      const rootBg = rgba(getComputedStyle(document.body).backgroundColor);
      if (layers.length === 0 || layers.at(-1)![3] < 1) base = over(rootBg, base);
      for (const layer of layers.reverse()) base = over(layer, base);
      return base;
    };
    const lum = ([r, g, b]: [number, number, number]): number => {
      const c = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const ratio = (a: [number, number, number], b: [number, number, number]): number => {
      const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (l1! + 0.05) / (l2! + 0.05);
    };
    const hex = (c: [number, number, number]): string =>
      `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
    const leadingColor = (value: string): string => {
      const match = /^((?:rgba?|color|oklab|oklch|lab|lch|hsla?)\([^)]*\)|#[0-9a-f]+|[a-z]+)/i.exec(
        value.trim(),
      );
      return match?.[1] ?? value;
    };
    const results: Measured[] = [];
    for (const probe of list) {
      const element = document.querySelector(probe.selector);
      if (element === null) {
        results.push({
          name: probe.name,
          fg: '',
          bg: '',
          ratio: 0,
          required: 0,
          pass: false,
          note: `missing ${probe.selector}`,
        });
        continue;
      }
      const style = getComputedStyle(element);
      let fgColor: string;
      let bgNode: Element | null = element;
      let required = 4.5;
      let note = '';
      if (probe.kind === 'text') {
        fgColor = style.color;
        const size = parseFloat(style.fontSize);
        const bold = parseInt(style.fontWeight, 10) >= 700;
        const large = size >= 24 || (bold && size >= 18.66);
        required = large ? 3 : 4.5;
        note = `${style.fontSize} / ${style.fontWeight}`;
      } else {
        required = 3;
        switch (probe.source) {
          case 'box-shadow':
            fgColor = leadingColor(style.boxShadow);
            note = style.boxShadow;
            break;
          case 'border-left':
            fgColor = style.borderLeftColor;
            note = `${style.borderLeftWidth} ${style.borderLeftStyle}`;
            bgNode = element.parentElement;
            break;
          case 'border-top':
            fgColor = style.borderTopColor;
            note = `${style.borderTopWidth} ${style.borderTopStyle}`;
            bgNode = element.parentElement;
            break;
          case 'outline':
            fgColor = style.outlineColor;
            note = `outline ${style.outlineWidth} ${style.outlineStyle}, offset ${style.outlineOffset}, backing ${style.boxShadow}`;
            bgNode = element.parentElement;
            break;
          case 'context-ink':
            fgColor = style.getPropertyValue('--context-ink').trim();
            bgNode = element.parentElement;
            break;
          case 'track':
          default:
            fgColor = getComputedStyle(document.documentElement)
              .getPropertyValue('--hairline')
              .trim();
            bgNode = element.parentElement;
            required = 1;
            note = 'unfilled track (decorative; percent is in the accessible name)';
            break;
        }
      }
      if (probe.informational !== undefined) {
        required = 1;
        note = probe.informational;
      }
      const bg = backdrop(bgNode);
      const fg = over(rgba(fgColor), bg);
      const value = ratio(fg, bg);
      results.push({
        name: probe.name,
        fg: hex(fg),
        bg: hex(bg),
        ratio: Math.round(value * 100) / 100,
        required,
        pass: value >= required,
        note,
      });
    }
    return results;
  }, probes);
}

// Keep the Vite module requests from successive scenes out of the same
// renderer. A long sequence of navigations can exhaust Chromium's resources.
async function openScene(context: BrowserContext, supervisor: string, theme: string, extra = '') {
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.goto(`/?scene=overview-lanes&theme=${theme}&supervisor=${supervisor}${extra}`);
  await expect(page.getByRole('textbox', { name: 'Message the supervisor' })).toBeVisible();
  return page;
}

const HELD = '.supervisor-queue__item[data-held="true"]';

for (const theme of ['light', 'dark'] as const) {
  test(`contrast of the directing-a-turn elements (${theme})`, async ({ context }, testInfo) => {
    const rows: Measured[] = [];

    const holds = await openScene(context, 'holds', theme);
    await holds.getByRole('button', { name: 'Show all 4' }).click();
    rows.push(
      ...(await measure(holds, [
        { name: 'Queue row text', selector: '.supervisor-queue__text', kind: 'text' },
        { name: 'Queue row order (meta)', selector: '.supervisor-queue__order', kind: 'text' },
        { name: 'Queue total', selector: '.supervisor-queue__total', kind: 'text' },
        { name: 'Queue hint (meta)', selector: '.supervisor-queue__hint', kind: 'text' },
        { name: 'Hold reason text', selector: `${HELD} p.supervisor-queue__error`, kind: 'text' },
        { name: 'Amber notch vs row', selector: HELD, kind: 'boundary', source: 'box-shadow' },
        {
          name: 'Send now / Edit / Remove',
          selector: '.supervisor-queue__actions button',
          kind: 'text',
        },
        { name: 'Resume queue', selector: '.supervisor-queue__resume', kind: 'text' },
        { name: 'Show all / Show less', selector: '.supervisor-queue__toggle', kind: 'text' },
      ])),
    );
    await holds.getByRole('button', { name: 'Resume queue with Demo' }).focus();
    await holds.keyboard.press('Shift+Tab');
    await holds.keyboard.press('Tab');
    rows.push(
      ...(await measure(holds, [
        {
          name: 'Focus ring (Resume queue)',
          selector: '.supervisor-queue__resume:focus-visible',
          kind: 'boundary',
          source: 'outline',
        },
      ])),
    );
    await holds.close();

    const stopped = await openScene(context, 'held-stopped', theme);
    rows.push(
      ...(await measure(stopped, [
        { name: 'Queue status line', selector: '.supervisor-queue__note', kind: 'text' },
      ])),
    );
    await stopped.close();

    const pending = await openScene(context, 'pending-harness', theme, '&catalogue=multi');
    rows.push(
      ...(await measure(pending, [
        { name: 'Pending tray text', selector: '.supervisor-pending-tray > span', kind: 'text' },
        { name: 'Pending tray target', selector: '.supervisor-pending-tray strong', kind: 'text' },
        { name: 'Pending tray buttons', selector: '.supervisor-pending-tray button', kind: 'text' },
        {
          name: 'Pending tray accent rule',
          selector: '.supervisor-pending-tray',
          kind: 'boundary',
          source: 'border-left',
        },
      ])),
    );
    await pending.getByRole('button', { name: 'Stop turn & apply' }).focus();
    await pending.keyboard.press('Shift+Tab');
    await pending.keyboard.press('Tab');
    rows.push(
      ...(await measure(pending, [
        {
          name: 'Focus ring (Stop turn & apply)',
          selector: '.supervisor-pending-tray button:focus-visible',
          kind: 'boundary',
          source: 'outline',
        },
      ])),
    );
    await pending.close();

    const waiting = await openScene(context, 'waiting', theme);
    await waiting.getByRole('textbox', { name: 'Message the supervisor' }).fill('Draft');
    rows.push(
      ...(await measure(waiting, [
        {
          name: 'Blocked reason line',
          selector: '.supervisor-composer__blocked',
          kind: 'text',
        },
        { name: 'Decision pill label', selector: '.supervisor-composer__decision', kind: 'text' },
        {
          name: 'Decision pill border',
          selector: '.supervisor-composer__decision',
          kind: 'boundary',
          source: 'border-top',
        },
      ])),
    );
    await waiting.close();

    const high = await openScene(context, 'context-high', theme);
    await high.getByTestId('supervisor-model-chip').focus();
    await high.keyboard.press('Tab');
    rows.push(
      ...(await measure(high, [
        {
          name: 'Context ring stroke (82 %, warning)',
          selector: '.supervisor-context-ring',
          kind: 'boundary',
          source: 'context-ink',
        },
        {
          name: 'Context ring track',
          selector: '.supervisor-context-ring',
          kind: 'boundary',
          source: 'track',
        },
        {
          name: 'Focus ring (context ring)',
          selector: '.supervisor-context-ring:focus-visible',
          kind: 'boundary',
          source: 'outline',
        },
        { name: 'Status line text', selector: '.supervisor-status__text', kind: 'text' },
      ])),
    );
    await high.close();

    const running = await openScene(context, 'running', theme);
    rows.push(
      ...(await measure(running, [
        {
          name: 'Context ring stroke (unknown)',
          selector: '.supervisor-context-ring',
          kind: 'boundary',
          source: 'context-ink',
          informational: 'unknown state; named "Context usage unknown" in its accessible name',
        },
      ])),
    );
    await running.close();

    writeFileSync(testInfo.outputPath(`contrast-${theme}.json`), JSON.stringify(rows, null, 2));
    const failures = rows.filter((row) => !row.pass && row.required > 1);
    expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
  });
}
