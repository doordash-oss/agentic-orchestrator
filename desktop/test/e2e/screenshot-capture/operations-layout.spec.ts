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
 * Changing a run safely: the shared Operations sheet (Stop, Restart, Delete,
 * Rewind), the rewind landing and the unresolved-check notice, in both themes at three reference sizes. Each
 * capture asserts the target, warnings and decisions stay reachable around a
 * locally scrolling body, no window overflow, 24 px targets, a 2 px offset
 * focus ring and rendered contrast of text and essential boundaries.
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
  await page.goto(`http://localhost:9871/?scene=operations&variant=${variant}&theme=${theme}`);
}

/** The sheet keeps its title and decisions inside the window at every size. */
async function decisionsReachable(page: Page, dialog: Locator): Promise<void> {
  await expect(dialog).toBeVisible();
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
  const title = dialog.locator('.operation-sheet__title');
  // Below 560 px the identity strip scrolls with the sheet (only the footer
  // stays put), so the title must be reachable rather than always on screen.
  if (viewport.height <= 560) await title.scrollIntoViewIfNeeded();
  await expect(title).toBeInViewport();
  for (const button of await dialog.locator('.operation-sheet__footer button').all()) {
    await expect(button).toBeInViewport();
    await targetAtLeast24(button);
  }
  await noHorizontalOverflow(page);
}

async function measured(dialog: Locator): Promise<void> {
  expect(await contrast(dialog.locator('.operation-sheet__title'), 'text')).toBeGreaterThanOrEqual(
    4.5,
  );
  expect(
    await contrast(dialog.locator('.operation-sheet__body p').first(), 'text'),
  ).toBeGreaterThanOrEqual(4.5);
  const footer = dialog.locator('.operation-sheet__footer button');
  expect(await contrast(footer.first(), 'text')).toBeGreaterThanOrEqual(4.5);
  // Labels identify the neutral buttons; the decision verb's edge is essential.
  const verb = dialog.locator(
    '.operation-sheet__button--destructive, .operation-sheet__button--primary',
  );
  if ((await verb.count()) > 0) {
    expect(await contrast(verb.first(), 'text')).toBeGreaterThanOrEqual(4.5);
    if (!(await verb.first().isDisabled())) {
      expect(await contrast(verb.first(), 'border')).toBeGreaterThanOrEqual(3);
    }
  }
  const removed = dialog.locator('.operation-ledger__group[data-rail="removed"]');
  if ((await removed.count()) > 0) {
    expect(await contrast(removed.first(), 'border')).toBeGreaterThanOrEqual(3);
  }
}

const SHEETS: ReadonlyArray<{
  variant: string;
  name: RegExp;
  act?: (dialog: Locator) => Promise<void>;
  expectText: RegExp;
}> = [
  { variant: 'stop', name: /^Stop Search revamp\?$/, expectText: /Interrupts 2 live sessions/ },
  { variant: 'stop-many-long', name: /^Stop Rework/, expectText: /Interrupts 24 live sessions/ },
  {
    variant: 'stop-zero',
    name: /^Stop Search revamp\?$/,
    expectText: /No sessions are running right now/,
  },
  {
    variant: 'stop-changed',
    name: /^Stop Search revamp\?$/,
    act: async (dialog) => {
      await dialog.getByRole('button', { name: 'Stop feature' }).click();
      await expect(dialog.getByText('New since you opened this')).toBeVisible();
    },
    expectText: /No longer affected/,
  },
  { variant: 'stop-read-failed', name: /^Stop Search revamp\?$/, expectText: /could not be read/ },
  {
    variant: 'stop-uncertain',
    name: /^Stop Search revamp\?$/,
    act: async (dialog) => {
      await dialog.getByRole('button', { name: 'Stop feature' }).click();
    },
    expectText: /Stop will not be sent again/,
  },
  { variant: 'restart', name: /^Restart Search revamp\?$/, expectText: /The run stays the same/ },
  {
    variant: 'restart-budget',
    name: /^Restart Search revamp\?$/,
    expectText: /Adds 10 more iterations\./,
  },
  {
    variant: 'restart-budget-plan',
    name: /^Restart Search revamp\?$/,
    expectText: /2 more planning iterations/,
  },
  {
    variant: 'restart-autoresume-long',
    name: /^Restart Rework/,
    expectText: /scheduled automatic resume is cancelled/,
  },
  { variant: 'delete', name: /^Delete Search revamp\?$/, expectText: /Deletes Search revamp/ },
  {
    variant: 'delete-passes',
    name: /^Delete Search revamp\?$/,
    expectText: /Deletes Search revamp and 2 passes/,
  },
  {
    variant: 'delete-passes-many-long',
    name: /^Delete Rework/,
    expectText: /and 9 passes/,
  },
  {
    variant: 'delete-uncertain',
    name: /^Delete Search revamp\?$/,
    act: async (dialog) => {
      const verb = dialog.getByRole('button', { name: /^Delete feature/ });
      await expect(verb).toBeEnabled();
      await verb.click();
    },
    expectText: /will not be sent again|not sent again|unknown/i,
  },
  {
    variant: 'delete-passes-incomplete',
    name: /^Delete Search revamp\?$/,
    act: async (dialog) => {
      const verb = dialog.getByRole('button', { name: /^Delete feature/ });
      await expect(verb).toBeEnabled();
      await verb.click();
    },
    expectText: /still cleaning up|cleanup|locked by git/i,
  },
  {
    variant: 'rewind',
    name: /^Rewind Search revamp/,
    expectText: /Start again from/,
  },
  {
    variant: 'rewind-preview',
    name: /^Rewind Search revamp/,
    act: async (dialog) => {
      await dialog.getByRole('radio', { name: 'Plan' }).check();
      await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
    },
    expectText: /Working copies at risk/,
  },
  {
    variant: 'rewind-implement-scope',
    name: /^Rewind Search revamp/,
    act: async (dialog) => {
      await dialog.getByRole('radio', { name: 'Implement' }).check();
      await dialog
        .getByRole('radiogroup', { name: 'Implement scope' })
        .getByRole('radio', { name: 'All of Implement' })
        .check();
      await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
    },
    expectText: /All of Implement/,
  },
  {
    variant: 'rewind-many-long',
    name: /^Rewind Rework/,
    act: async (dialog) => {
      await dialog.getByRole('radio', { name: 'Plan' }).check();
      await expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
    },
    expectText: /Working copies at risk \(6\)/,
  },
  {
    variant: 'rewind-confirm',
    name: /^Rewind Search revamp/,
    act: async (dialog) => {
      await dialog.getByRole('radio', { name: 'Plan' }).check();
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await dialog.getByLabel(/Type REWIND to confirm/).fill('REWIND');
    },
    expectText: /REWIND/,
  },
  {
    variant: 'rewind-uncertain',
    name: /^Rewind Search revamp/,
    act: async (dialog) => {
      await dialog.getByRole('radio', { name: 'Plan' }).check();
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await dialog.getByLabel(/Type REWIND to confirm/).fill('REWIND');
      await dialog.getByRole('button', { name: 'Rewind', exact: true }).click();
      await expect(dialog.getByRole('button', { name: 'Check again' })).toBeVisible();
    },
    expectText: /may already have changed/,
  },
];

for (const theme of ['light', 'dark'] as const) {
  for (const variant of ['rewind-landing', 'rewind-landing-warnings'] as const) {
    test(`${variant} in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1080, height: 720 });
      await openScene(page, theme, variant);
      const heading = page.locator('div.cockpit h3').first();
      await expect(heading).toBeFocused();
      await expect(page.locator('div.cockpit')).toContainText(/Run 4/);
      expect(await contrast(heading, 'text')).toBeGreaterThanOrEqual(4.5);
      for (const button of await page.locator('div.cockpit button').all()) {
        await targetAtLeast24(button);
      }
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `operations-${variant}-${theme}`);
    });
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    for (const sheet of SHEETS) {
      test(`${sheet.variant} sheet in ${theme} at ${size.width}x${size.height}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(size);
        await openScene(page, theme, sheet.variant);
        const dialog = page.getByRole('dialog', { name: sheet.name });
        await expect(dialog).toBeVisible();
        if (sheet.act !== undefined) await sheet.act(dialog);
        await expect(dialog).toContainText(sheet.expectText);
        await decisionsReachable(page, dialog);
        await measured(dialog);
        // Long ledgers scroll inside the sheet (its body, or on short windows
        // the whole sheet under a sticky footer), never the window.
        if (sheet.variant.includes('many')) {
          const scrolls = await dialog.evaluate((element) =>
            [element, element.querySelector('.operation-sheet__body')!].some(
              (node) => node.scrollHeight > node.clientHeight,
            ),
          );
          if (size.height <= 720) expect(scrolls).toBe(true);
        }
        await offsetFocusRing(page, dialog.locator('.operation-sheet__footer button').first());
        await shot(
          page,
          testInfo,
          `operations-${sheet.variant}-${theme}-${size.width}x${size.height}`,
        );
      });
    }
  }

  for (const variant of ['notice-stop', 'notice-delete-incomplete'] as const) {
    test(`${variant} in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1080, height: 720 });
      await openScene(page, theme, variant);
      const notice = page.locator('.operation-check');
      await expect(notice).toBeVisible();
      await expect(notice.getByRole('button', { name: 'Check again' })).toBeEnabled();
      await targetAtLeast24(notice.getByRole('button', { name: 'Check again' }));
      expect(await contrast(notice.locator('h3'), 'text')).toBeGreaterThanOrEqual(4.5);
      expect(await contrast(notice.locator('p').first(), 'text')).toBeGreaterThanOrEqual(4.5);
      expect(await contrast(notice, 'border')).toBeGreaterThanOrEqual(3);
      await shot(page, testInfo, `operations-${variant}-${theme}`);
    });
  }
}

test('forced colors and reduced motion keep the sheet legible', async ({ page }, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  await openScene(page, 'light', 'stop-changed');
  const dialog = page.getByRole('dialog', { name: /^Stop Search revamp\?$/ });
  await dialog.getByRole('button', { name: 'Stop feature' }).click();
  // Movement is stated in text, never colour alone.
  await expect(dialog.getByText('New since you opened this')).toBeVisible();
  await decisionsReachable(page, dialog);
  await shot(page, testInfo, 'operations-stop-changed-forced-colors');
});

// Browser zoom at 200% in a 1440x900 window lays out a 720x450 CSS-pixel
// viewport at device scale 2, which is exactly what this context emulates.
test('200% zoom keeps the decisions reachable', async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 720, height: 450 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await openScene(page, 'dark', 'stop-many-long');
  const dialog = page.getByRole('dialog', { name: /^Stop Rework/ });
  await expect(dialog).toContainText(/Interrupts 24 live sessions/);
  await expect(dialog.getByRole('button', { name: 'Keep running' })).toBeInViewport();
  await expect(dialog.getByRole('button', { name: 'Stop feature' })).toBeInViewport();
  await decisionsReachable(page, dialog);
  await shot(page, testInfo, 'operations-stop-many-long-zoom-200');
  await context.close();
});
