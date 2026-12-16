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
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';

/**
 * Recovering interrupted work: the Recovery sheet's orphan scan states, the
 * Kill confirmation, the bulk preview, a held queue, its cancellation and the
 * reconciled outcome, in both themes at three reference sizes. Each capture
 * asserts the sheet's title and decisions stay reachable around a locally
 * scrolling body, no window overflow, 24 px targets, a 2 px offset focus ring
 * and rendered contrast of text and essential boundaries.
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

async function openScene(page: Page, theme: string, variant: string): Promise<void> {
  await page.goto(`http://localhost:9871/?scene=recovery&variant=${variant}&theme=${theme}`);
}

function sheetOf(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Recovery', exact: true });
}

/** Header and Close stay on screen; content scrolls inside the sheet body. */
async function sheetReachable(page: Page, sheet: Locator): Promise<void> {
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.recovery-sheet__title')).toBeInViewport();
  const close = sheet.getByRole('button', { name: 'Close' });
  await expect(close).toBeInViewport();
  await targetAtLeast24(close);
  for (const button of await sheet.locator('.recovery-section__head button').all()) {
    await targetAtLeast24(button);
  }
  await noHorizontalOverflow(page);
}

async function measured(sheet: Locator): Promise<void> {
  expect(await contrast(sheet.locator('.recovery-sheet__title'), 'text')).toBeGreaterThanOrEqual(
    4.5,
  );
  expect(await contrast(sheet.locator('.recovery-sheet__lede'), 'text')).toBeGreaterThanOrEqual(
    4.5,
  );
  for (const status of await sheet.locator('.recovery-section__status').all()) {
    expect(await contrast(status, 'text')).toBeGreaterThanOrEqual(4.5);
  }
}

type Act = (page: Page, sheet: Locator) => Promise<void>;

const SCENES: ReadonlyArray<{ variant: string; act?: Act; expectText: RegExp }> = [
  {
    variant: 'orphans',
    act: async (_page, sheet) => {
      await expect(sheet.getByRole('heading', { name: 'Orphan sessions' })).toBeFocused();
      const live = sheet.locator('.orphan-row[data-alive="true"]').first();
      expect(await contrast(live, 'border')).toBeGreaterThanOrEqual(3);
      expect(await contrast(live.locator('.orphan-row__process'), 'text')).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(await contrast(live.locator('.orphan-row__name'), 'text')).toBeGreaterThanOrEqual(4.5);
      await live.getByRole('button', { name: 'Show recent log' }).click();
      await expect(live.locator('.orphan-row__log-text')).toBeVisible();
    },
    expectText: /Running · PID 48213/,
  },
  {
    variant: 'orphans-long',
    act: async (_page, sheet) => {
      const first = sheet.locator('.orphan-row').first();
      await first.getByRole('button', { name: 'Show recent log' }).click();
      const log = first.locator('.orphan-row__log-text');
      await expect(log).toBeVisible();
      // Wide technical content scrolls in its own box, never the window.
      const scrolls = await log.evaluate((node) => node.scrollWidth > node.clientWidth);
      expect(scrolls).toBe(true);
      const body = sheet.locator('.recovery-sheet__body');
      expect(await body.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    },
    expectText: /3 running · 9 stopped/,
  },
  { variant: 'orphans-scan-failed', expectText: /Recovery scan failed/ },
  {
    variant: 'orphans-stale',
    act: async (_page, sheet) => {
      await sheet.locator('.orphan-row').first().getByRole('button', { name: 'Resume' }).click();
      await expect(sheet.locator('.orphan-row__outcome').first()).toContainText(/Resume accepted/);
    },
    expectText: /Cleanup can also remove other stopped session records/,
  },
  {
    variant: 'preview',
    act: async (_page, sheet) => {
      await expect(sheet.getByRole('heading', { name: 'Bulk resume / retry' })).toBeFocused();
      await sheet.getByRole('button', { name: 'Select all eligible' }).click();
      const run = sheet.getByRole('button', { name: 'Run 4 actions' });
      await expect(run).toBeEnabled();
      await targetAtLeast24(run);
      // Enabled colours ease in; measure once the transition settles.
      await expect.poll(() => contrast(run, 'text')).toBeGreaterThanOrEqual(4.5);
      for (const reason of await sheet.locator('.bulk-row__reason').all()) {
        expect(await contrast(reason, 'text')).toBeGreaterThanOrEqual(4.5);
      }
    },
    expectText: /A live session is still running \(PID 48213\)/,
  },
  { variant: 'preview-long', expectText: /Excluded \(15\)/ },
  {
    variant: 'preview-scan-failed',
    act: async (_page, sheet) => {
      await sheet.getByRole('button', { name: 'Select all eligible' }).click();
      await expect(sheet.getByRole('button', { name: /^Run \d+ actions$/ })).toBeDisabled();
    },
    expectText: /Run needs a successful orphan scan/,
  },
];

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    for (const scene of SCENES) {
      test(`${scene.variant} in ${theme} at ${size.width}x${size.height}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(size);
        await openScene(page, theme, scene.variant);
        const sheet = sheetOf(page);
        await expect(sheet).toBeVisible();
        await expect(sheet.locator('.recovery-section__status').first()).not.toContainText(
          'Scanning',
        );
        if (scene.act !== undefined) await scene.act(page, sheet);
        await expect(sheet).toContainText(scene.expectText);
        await sheetReachable(page, sheet);
        await measured(sheet);
        await offsetFocusRing(page, sheet.locator('.recovery-section__head button').first());
        await shot(
          page,
          testInfo,
          `recovery-${scene.variant}-${theme}-${size.width}x${size.height}`,
        );
      });
    }

    test(`kill confirmation in ${theme} at ${size.width}x${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, theme, 'kill');
      const sheet = sheetOf(page);
      await sheet.locator('.orphan-row').first().getByRole('button', { name: 'Kill' }).click();
      const dialog = page.getByRole('dialog', { name: 'Confirm Kill' });
      await expect(dialog).toContainText('PID 48213');
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      const verb = dialog.getByRole('button', { name: 'Kill session' });
      await expect(verb).toBeInViewport();
      await targetAtLeast24(verb);
      expect(await contrast(verb, 'text')).toBeGreaterThanOrEqual(4.5);
      expect(await contrast(verb, 'border')).toBeGreaterThanOrEqual(3);
      expect(
        await contrast(dialog.locator('.operation-sheet__title'), 'text'),
      ).toBeGreaterThanOrEqual(4.5);
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `recovery-kill-${theme}-${size.width}x${size.height}`);
      await dialog.getByRole('button', { name: 'Kill session' }).click();
      await expect(sheet.locator('.orphan-row__outcome').first()).toContainText(/Kill accepted/);
      await shot(page, testInfo, `recovery-kill-result-${theme}-${size.width}x${size.height}`);
    });

    test(`queue progress, cancel and outcome in ${theme} at ${size.width}x${size.height}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, theme, 'queue');
      const sheet = sheetOf(page);
      await sheet.getByRole('button', { name: 'Select all eligible' }).click();
      await sheet.getByRole('button', { name: 'Run 5 actions' }).click();
      await expect(sheet.getByText(/Checking 4 of 5/)).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Close' })).toBeDisabled();
      const cancel = sheet.getByRole('button', { name: 'Cancel after current' });
      await targetAtLeast24(cancel);
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `recovery-queue-progress-${theme}-${size.width}x${size.height}`);
      await cancel.click();
      await expect(sheet.getByRole('button', { name: 'Cancelling after current…' })).toBeVisible();
      await shot(page, testInfo, `recovery-queue-cancelling-${theme}-${size.width}x${size.height}`);
      const summary = sheet.getByRole('region', { name: 'Outcome' });
      await expect(summary).toContainText('Cancelled after the current feature');
      const tally = summary.getByRole('group', { name: 'Selected features by outcome' });
      await expect(tally).toContainText('5 selected');
      await expect(summary.getByRole('heading', { name: 'Outcome' })).toBeFocused();
      for (const cell of await summary.locator('.bulk-summary__cell').all()) {
        expect(await contrast(cell, 'text')).toBeGreaterThanOrEqual(4.5);
      }
      await expect(sheet.getByRole('button', { name: 'Close' })).toBeEnabled();
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `recovery-queue-outcome-${theme}-${size.width}x${size.height}`);
    });
  }

  test(`kill target changed at confirmation in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1080, height: 720 });
    await openScene(page, theme, 'kill-changed');
    await sheetOf(page)
      .locator('.orphan-row')
      .first()
      .getByRole('button', { name: 'Kill' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Confirm Kill' });
    await dialog.getByRole('button', { name: 'Kill session' }).click();
    await expect(dialog.locator('.operation-sheet__notice')).toContainText(
      'The PID changed from 48213 to 48220',
    );
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await shot(page, testInfo, `recovery-kill-changed-${theme}`);
  });

  test(`queue timeout outcome in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1080, height: 720 });
    await openScene(page, theme, 'queue-timeout');
    const sheet = sheetOf(page);
    await sheet.getByRole('button', { name: 'Select all eligible' }).click();
    await sheet.getByRole('button', { name: 'Run 5 actions' }).click();
    const summary = sheet.getByRole('region', { name: 'Outcome' });
    await expect(summary).toContainText('did not confirm its outcome');
    await expect(summary).toContainText('1 unconfirmed');
    await shot(page, testInfo, `recovery-queue-timeout-${theme}`);
  });
}

test('forced colors and reduced motion keep Recovery legible', async ({ page }, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  await openScene(page, 'light', 'orphans-stale');
  const sheet = sheetOf(page);
  await sheet.locator('.orphan-row').first().getByRole('button', { name: 'Resume' }).click();
  // Staleness and liveness are stated in words, never colour alone.
  await expect(sheet.getByText('Stale scan')).toBeVisible();
  await expect(sheet.getByText('Running · PID 48213')).toBeVisible();
  await sheetReachable(page, sheet);
  await shot(page, testInfo, 'recovery-orphans-stale-forced-colors');
});

// Browser zoom at 200% in a 1440x900 window lays out a 720x450 CSS-pixel
// viewport at device scale 2, which is exactly what this context emulates.
test('200% zoom keeps Recovery reachable', async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 720, height: 450 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await openScene(page, 'dark', 'preview-long');
  const sheet = sheetOf(page);
  await expect(sheet).toContainText(/Excluded \(15\)/);
  await sheetReachable(page, sheet);
  await shot(page, testInfo, 'recovery-preview-long-zoom-200');
  await context.close();
});
