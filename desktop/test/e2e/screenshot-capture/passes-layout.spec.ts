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

import { appendFileSync, copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';

/**
 * Following a child pass: the refactor launcher's Review step with changes
 * that land on the parent (and the same step while another pass holds the
 * parent), the parent summary while a pass holds it, and the closure result
 * focused on the parent summary — in both themes at three reference sizes.
 * Each capture asserts no horizontal overflow, reachable decisions, 24 px
 * targets, a 2 px offset focus ring and rendered contrast; 200% zoom and
 * forced colours are checked separately.
 */
const SIZES = [
  { width: 1440, height: 900 },
  { width: 1080, height: 720 },
  { width: 400, height: 480 },
] as const;

const LEDGER_DIR = process.env['PHASE_SCREENSHOT_DIR'];

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const file = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: file });
  if (LEDGER_DIR !== undefined) {
    mkdirSync(LEDGER_DIR, { recursive: true });
    copyFileSync(file, path.join(LEDGER_DIR, `${name}.png`));
  }
}

async function noHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function targetAtLeast24(control: Locator): Promise<void> {
  const box = await control.boundingBox();
  expect(box, 'control is laid out').not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(24);
  expect(box!.width).toBeGreaterThanOrEqual(24);
}

/** Keyboard modality, then focus: the ring must be a 2 px outline offset outward. */
async function offsetFocusRing(page: Page, control: Locator): Promise<void> {
  await page.keyboard.press('Shift');
  await control.focus();
  const ring = await control.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      width: parseFloat(style.outlineWidth),
      offset: parseFloat(style.outlineOffset),
      style: style.outlineStyle,
    };
  });
  expect(ring.style).not.toBe('none');
  expect(ring.width).toBeGreaterThanOrEqual(2);
  expect(ring.offset).toBeGreaterThanOrEqual(2);
}

/**
 * Rendered contrast: colours resolve through a canvas, translucent layers
 * composite up to the nearest opaque ancestor. `text` measures color;
 * `border` measures the left/top border colour against the backdrop.
 */
async function contrast(target: Locator, kind: 'text' | 'border'): Promise<number> {
  return target.first().evaluate((element, measure) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const rgba = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0]!, data[1]!, data[2]!, data[3]! / 255];
    };
    const over = (top: number[], under: number[]): number[] => [
      top[0]! * top[3]! + under[0]! * (1 - top[3]!),
      top[1]! * top[3]! + under[1]! * (1 - top[3]!),
      top[2]! * top[3]! + under[2]! * (1 - top[3]!),
    ];
    const start = measure === 'border' ? element.parentElement : element;
    const layers: number[][] = [];
    for (let node: Element | null = start; node !== null; node = node.parentElement) {
      const color = rgba(getComputedStyle(node).backgroundColor);
      if (color[3]! > 0) layers.push(color);
      if (color[3]! >= 1) break;
    }
    let base = rgba(getComputedStyle(document.documentElement).backgroundColor);
    if (base[3]! < 1) base = over(base, [255, 255, 255]);
    for (const layer of layers.reverse()) base = over(layer, base);
    const style = getComputedStyle(element);
    const source =
      measure === 'text'
        ? style.color
        : parseFloat(style.borderLeftWidth) > 0
          ? style.borderLeftColor
          : style.borderTopColor;
    const fg = over(rgba(source), base);
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const [a, b] = [lum(fg), lum(base)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, kind);
}

/** Lowest measured ratio per label, written beside the captures for the ledger. */
const measuredRatios: Record<string, number> = {};

async function atLeast(
  label: string,
  target: Locator,
  kind: 'text' | 'border',
  floor: number,
): Promise<void> {
  if ((await target.count()) === 0) return;
  const ratio = await contrast(target, kind);
  measuredRatios[label] = Math.min(measuredRatios[label] ?? Infinity, ratio);
  expect(ratio, `${label} ${kind} contrast`).toBeGreaterThanOrEqual(floor);
}

async function openScene(
  page: Page,
  scene: 'passes' | 'delivery',
  theme: string,
  variant: string,
): Promise<void> {
  await page.goto(`http://localhost:9871/?scene=${scene}&variant=${variant}&theme=${theme}`);
}

/** The launcher dialog keeps its heading and decisions inside the window. */
async function launcherReachable(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Start refactor' });
  await expect(dialog).toBeVisible();
  const form = dialog.getByRole('form', { name: 'Start refactor' });
  await expect(form.getByRole('heading', { name: 'Review the run contract' })).toBeVisible();
  const launch = form.getByRole('button', { name: /Launch and start|Launch child/ });
  await launch.scrollIntoViewIfNeeded();
  await expect(launch).toBeInViewport();
  return form;
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`launcher review with parent changes in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, 'passes', theme, 'launcher-review');
      const form = await launcherReachable(page);
      await expect(form.getByText(/unfinished refactor is restored/)).toBeVisible();
      const shared = form.getByRole('region', { name: /^Changes to / });
      await expect(shared.getByRole('row')).toHaveCount(4);
      await expect(shared).toContainText('Risk');
      await expect(shared).toContainText('Manual publish');
      const launch = form.getByRole('button', { name: 'Launch and start' });
      // Consent comes before launch while the parent will change.
      await expect(launch).toBeDisabled();
      const ack = shared.getByRole('checkbox', { name: /stay on/ });
      await ack.scrollIntoViewIfNeeded();
      await ack.check();
      await expect(launch).toBeEnabled();
      await targetAtLeast24(launch);
      await targetAtLeast24(form.getByRole('button', { name: 'Discard draft' }));
      await offsetFocusRing(page, form.getByRole('button', { name: 'Discard draft' }));
      await offsetFocusRing(page, launch);
      await noHorizontalOverflow(page);
      await atLeast('launcher: notice', form.locator('.refactor-wizard__notice'), 'text', 4.5);
      await atLeast('launcher: notice rule', form.locator('.refactor-wizard__notice'), 'border', 3);
      await atLeast('launcher: change rule', shared, 'border', 3);
      await atLeast('launcher: change row', shared.locator('tbody th'), 'text', 4.5);
      await atLeast('launcher: before value', shared.locator('tbody td').first(), 'text', 4.5);
      await shared.scrollIntoViewIfNeeded();
      await shot(page, testInfo, `passes-launcher-review-${tag}`);
    });

    test(`launcher blocked by another pass in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, 'passes', theme, 'launcher-locked');
      const form = await launcherReachable(page);
      const lock = form.locator('.pass-lock');
      await expect(lock).toContainText('Rebase onto main');
      await expect(form.getByRole('button', { name: 'Launch and start' })).toBeDisabled();
      const open = lock.getByRole('button', { name: 'Open pass' });
      await targetAtLeast24(open);
      await offsetFocusRing(page, open);
      await noHorizontalOverflow(page);
      await atLeast('launcher: lock text', lock.locator('p'), 'text', 4.5);
      await atLeast('launcher: lock rule', lock, 'border', 3);
      await lock.scrollIntoViewIfNeeded();
      await shot(page, testInfo, `passes-launcher-locked-${tag}`);
    });

    test(`parent summary while a pass holds it in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, 'delivery', theme, 'summary-pass-lock');
      const region = page.getByRole('region', { name: 'Feature aftercare' });
      const lock = region.getByRole('region', { name: 'Active pass' });
      await expect(lock).toContainText('Rebase onto main');
      const back = lock.getByRole('button', { name: 'Return to pass' });
      await back.scrollIntoViewIfNeeded();
      await targetAtLeast24(back);
      await offsetFocusRing(page, back);
      await noHorizontalOverflow(page);
      await atLeast('summary: lock rule', lock, 'border', 3);
      await shot(page, testInfo, `passes-summary-lock-${tag}`);
    });

    test(`closure result on the parent summary in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, 'delivery', theme, 'summary-pass-result');
      const region = page.getByRole('region', { name: 'Feature aftercare' });
      const result = region.getByRole('region', { name: 'Pass result' });
      await expect(result).toContainText('Rebase onto main');
      for (const name of ['View in pass history', 'Dismiss']) {
        await targetAtLeast24(result.getByRole('button', { name }));
      }
      await offsetFocusRing(page, result.getByRole('button', { name: 'View in pass history' }));
      await noHorizontalOverflow(page);
      await atLeast('summary: result rule', result, 'border', 3);
      await shot(page, testInfo, `passes-summary-result-${tag}`);
    });
  }
}

test('200% zoom keeps the launcher decisions reachable', async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 720, height: 450 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await openScene(page, 'passes', 'light', 'launcher-review');
  await launcherReachable(page);
  await noHorizontalOverflow(page);
  await shot(page, testInfo, 'passes-launcher-review-zoom-200');
  await context.close();
});

test('forced colours keep the launcher changes and focus legible', async ({ page }, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  await openScene(page, 'passes', 'dark', 'launcher-review');
  const form = await launcherReachable(page);
  const shared = form.getByRole('region', { name: /^Changes to / });
  const rule = await shared.evaluate((element) => getComputedStyle(element).borderLeftStyle);
  expect(rule).toBe('solid');
  await offsetFocusRing(page, form.getByRole('button', { name: 'Discard draft' }));
  await noHorizontalOverflow(page);
  await shared.scrollIntoViewIfNeeded();
  await shot(page, testInfo, 'passes-launcher-review-forced-colors');
});

test.afterAll(() => {
  if (LEDGER_DIR === undefined || Object.keys(measuredRatios).length === 0) return;
  const lines = Object.entries(measuredRatios)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, ratio]) => `${label}\t${ratio.toFixed(2)}`);
  mkdirSync(path.dirname(LEDGER_DIR), { recursive: true });
  appendFileSync(
    path.join(path.dirname(LEDGER_DIR), 'passes-contrast.tsv'),
    `${lines.join('\n')}\n`,
  );
});
