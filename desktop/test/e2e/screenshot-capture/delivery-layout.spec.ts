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
 * Delivering a finished feature: the delivery summary (routing slips,
 * delivered count, step record, all-delivered rest), the Publish, Merge,
 * Mark done and Clean up sheets with their consent and partial results, and
 * the narrow Delivery menu — in both themes at three reference sizes. Each
 * capture asserts no window overflow, reachable decisions around a locally
 * scrolling body, 24 px targets, a 2 px offset focus ring, Tab from Cancel to
 * the decision, and rendered contrast of text and essential boundaries; 200%
 * zoom and forced colours are checked separately.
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

/** The window itself never scrolls: long content scrolls inside its own region. */
async function noWindowScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollHeight - document.documentElement.clientHeight,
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

async function openScene(page: Page, theme: string, variant: string): Promise<void> {
  await page.goto(`http://localhost:9871/?scene=delivery&variant=${variant}&theme=${theme}`);
}

// --- Sheets -------------------------------------------------------------------------

const COMMIT_FILES = 'Commit uncommitted files';
const MERGE_CONSENT = 'Commit uncommitted changes before merging';
const MARK_DONE_ACK = 'Mark done with delivery outstanding';
const LOSS_ACK = 'I understand uncommitted work may be lost';

/** The sheet keeps its title and decisions inside the window at every size. */
async function decisionsReachable(page: Page, dialog: Locator): Promise<void> {
  await expect(dialog).toBeVisible();
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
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
  for (const checkbox of await dialog.locator('input[type="checkbox"]').all()) {
    // A checkbox sits inside its label; the label is the pointer target.
    const label = checkbox.locator('xpath=ancestor::label[1]');
    await checkbox.scrollIntoViewIfNeeded();
    await targetAtLeast24((await label.count()) > 0 ? label : checkbox);
  }
  await noHorizontalOverflow(page);
}

async function sheetContrast(dialog: Locator, variant: string): Promise<void> {
  await atLeast(`${variant}: title`, dialog.locator('.operation-sheet__title'), 'text', 4.5);
  await atLeast(`${variant}: eyebrow`, dialog.locator('.operation-sheet__eyebrow'), 'text', 4.5);
  await atLeast(
    `${variant}: body`,
    dialog.locator('.operation-sheet__body p:visible').first(),
    'text',
    4.5,
  );
  const footer = dialog.locator('.operation-sheet__footer button');
  await atLeast(`${variant}: cancel`, footer.first(), 'text', 4.5);
  const primary = dialog.locator('.operation-sheet__button--primary');
  if ((await primary.count()) > 0) {
    await atLeast(`${variant}: primary`, primary, 'text', 4.5);
    if (!(await primary.first().isDisabled())) {
      await atLeast(`${variant}: primary edge`, primary, 'border', 3);
    }
  }
  // Routing slips, their state words and the consent frame.
  for (const selector of [
    '.delivery-sheet__repo',
    '.delivery-sheet__state',
    '.delivery-sheet__branches',
    '.delivery-sheet__pending',
    '.delivery-sheet__changes',
    '.delivery-sheet__ack-detail',
    '.delivery-publish__totals',
    '.delivery-publish__repo',
    '.delivery-publish__route',
    '.delivery-publish__rewrite',
    '.delivery-publish__label',
    '.delivery-publish__count',
    '.delivery-publish__hint',
    '.delivery-publish__dirty-lead',
    '.delivery-publish__result-status',
    '.delivery-publish__rewrite-confirm',
  ]) {
    const nodes = dialog.locator(`${selector}:visible`);
    const count = Math.min(await nodes.count(), 6);
    for (let index = 0; index < count; index += 1) {
      await atLeast(`${variant}: ${selector}`, nodes.nth(index), 'text', 4.5);
    }
  }
  await atLeast(`${variant}: consent edge`, dialog.locator('.delivery-sheet__ack'), 'border', 3);
}

interface SheetCase {
  variant: string;
  /** The dialog's name once `act` has run. */
  name: string;
  /** The dialog's name when it opens, when `act` changes it. */
  openName?: string;
  act?: (dialog: Locator, page: Page) => Promise<void>;
  expectText: RegExp[];
  /** The decision Tab reaches from Cancel; null when only Close remains or it is held. */
  primary: RegExp | null;
}

async function publishWithPartialFailure(dialog: Locator): Promise<void> {
  const publish = dialog.getByRole('button', { name: 'Publish', exact: true });
  await expect(publish).toBeEnabled();
  await dialog.getByRole('textbox', { name: 'PR title' }).fill('Rank search results by recency');
  await dialog.getByRole('checkbox', { name: COMMIT_FILES }).check();
  await publish.click();
  await expect(dialog.getByRole('region', { name: 'Publish results' })).toBeVisible();
}

async function reviewMerge(dialog: Locator): Promise<void> {
  await expect(
    dialog.getByRole('region', { name: 'Repositories Merge visits', exact: true }),
  ).toBeVisible();
}

const SHEETS: readonly SheetCase[] = [
  {
    variant: 'publish',
    name: 'Publish reviewed changes',
    act: async (dialog) => {
      await expect(dialog.getByRole('button', { name: 'Publish', exact: true })).toBeEnabled();
      await dialog
        .getByRole('textbox', { name: 'PR title' })
        .fill('Rank search results by recency');
      await dialog
        .getByRole('textbox', { name: 'PR body' })
        .fill('Search now weighs recency alongside relevance, with a decay tuned per index.');
    },
    expectText: [/Uncommitted changes/, /rewrites this branch/, /Not in this publish/],
    primary: /^Publish$/,
  },
  {
    variant: 'publish-results',
    name: 'Publish reviewed changes',
    act: publishWithPartialFailure,
    expectText: [/Pull request opened/, /Branch pushed, pull request not created/],
    primary: null,
  },
  {
    variant: 'publish-retry',
    openName: 'Publish reviewed changes',
    name: 'Retry publish ranker',
    act: async (dialog, page) => {
      await publishWithPartialFailure(dialog);
      await dialog.getByRole('button', { name: 'Retry publish ranker' }).click();
      const retry = page.getByRole('dialog', { name: 'Retry publish ranker' });
      await expect(retry.getByRole('button', { name: 'Retry publish', exact: true })).toBeEnabled();
    },
    expectText: [/ranker/],
    primary: /^Retry publish$/,
  },
  {
    variant: 'merge',
    name: 'Merge locally',
    act: async (dialog) => {
      await reviewMerge(dialog);
      await dialog.getByRole('checkbox', { name: MERGE_CONSENT }).check();
      await expect(dialog.getByRole('button', { name: /^Merge$/ })).toBeEnabled();
    },
    expectText: [/Will merge/, /Behind base/, /Start rebase pass/],
    primary: /^Merge$/,
  },
  {
    variant: 'merge-blocked',
    name: 'Merge locally',
    act: async (dialog) => {
      await reviewMerge(dialog);
      await expect(dialog.getByRole('button', { name: /^Merge$/ })).toBeDisabled();
    },
    expectText: [/Behind base/, /Blocked/, /Merge is unavailable until these are resolved/],
    primary: null,
  },
  {
    variant: 'merge-results',
    name: 'Merge locally',
    act: async (dialog) => {
      await reviewMerge(dialog);
      await dialog.getByRole('checkbox', { name: MERGE_CONSENT }).check();
      await dialog.getByRole('button', { name: /^Merge$/ }).click();
      await expect(dialog.getByRole('region', { name: 'What Merge did' })).toBeVisible();
    },
    expectText: [/Merged — the refreshed status confirms it/, /Not attempted/, /no partial merge/],
    primary: null,
  },
  {
    variant: 'mark-done',
    name: 'Mark done',
    act: async (dialog) => {
      await expect(
        dialog.getByRole('region', { name: 'Delivery outstanding', exact: true }),
      ).toBeVisible();
      const confirm = dialog.getByRole('button', { name: 'Mark done' });
      await expect(confirm).toBeDisabled();
      await dialog.getByRole('checkbox', { name: MARK_DONE_ACK }).check();
      await expect(confirm).toBeEnabled();
    },
    expectText: [/Publish updates/, /Publish and Merge may become unavailable/],
    primary: /^Mark done$/,
  },
  {
    variant: 'cleanup',
    name: 'Clean up worktrees',
    act: async (dialog) => {
      await expect(
        dialog.getByRole('region', { name: 'Working copies removed', exact: true }),
      ).toBeVisible();
      const remove = dialog.getByRole('button', { name: 'Remove worktrees' });
      await expect(remove).toBeDisabled();
      await dialog.getByRole('checkbox', { name: LOSS_ACK }).check();
      await expect(remove).toBeEnabled();
    },
    expectText: [/Kept/, /Branches/, /2 uncommitted files/],
    primary: /^Remove worktrees$/,
  },
];

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;
    for (const sheet of SHEETS) {
      test(`${sheet.variant} sheet in ${tag}`, async ({ page }, testInfo) => {
        await page.setViewportSize(size);
        await openScene(page, theme, sheet.variant);
        const opened = page.getByRole('dialog', { name: sheet.openName ?? sheet.name });
        await expect(opened).toBeVisible();
        // Every delivery sheet opens on Cancel: nothing happens by accident.
        await expect(opened.getByRole('button', { name: 'Cancel' })).toBeFocused();
        if (sheet.act !== undefined) await sheet.act(opened, page);
        const dialog = page.getByRole('dialog', { name: sheet.name });
        for (const text of sheet.expectText) await expect(dialog).toContainText(text);
        await decisionsReachable(page, dialog);
        await sheetContrast(dialog, sheet.variant);

        const cancel = dialog.locator('.operation-sheet__footer button').first();
        await offsetFocusRing(page, cancel);
        if (sheet.primary !== null) {
          const primary = dialog.getByRole('button', { name: sheet.primary });
          await offsetFocusRing(page, primary);
          // Keyboard order: Tab from Cancel lands on the decision.
          await cancel.focus();
          await page.keyboard.press('Tab');
          await expect(primary).toBeFocused();
        }
        await cancel.focus();
        await shot(page, testInfo, `delivery-${sheet.variant}-${tag}`);
      });
    }
  }
}

// --- Summary and menu -------------------------------------------------------------

const markOf = (scope: Locator, list: string) =>
  scope.getByRole('list', { name: list }).locator('.delivery-slip__mark');

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`summary with outstanding work in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, theme, 'summary');
      const region = page.getByRole('region', { name: 'Feature aftercare' });
      await expect(region.getByRole('heading', { level: 2 })).toBeVisible();
      const outstanding = region.getByRole('region', { name: 'Still to deliver' });
      // Marks pair a glyph with a word, so state never rides on colour.
      await expect(markOf(outstanding, 'Needs attention').first()).toHaveText(/✕\s*Failed/);
      await expect(markOf(outstanding, 'Needs attention').nth(1)).toHaveText(/⊘\s*Blocked/);
      await expect(markOf(outstanding, 'First delivery')).toHaveText(/●\s*Ready/);
      await expect(markOf(outstanding, 'Later work')).toHaveText(/↑\s*Updates/);
      await expect(region.getByRole('button', { name: 'Retry publish' })).toBeVisible();
      await expect(region.locator('.delivery-summary__disclosure')).toHaveText('1 delivered');
      await expect(region.getByRole('region', { name: 'Evidence' })).toBeAttached();

      // The primary verb is reachable inside the summary's own scroller.
      const actions = region.getByRole('group', { name: 'Delivery actions' });
      const primary = actions.locator('.delivery-summary__button--primary');
      await expect(primary).toHaveCount(1);
      await primary.scrollIntoViewIfNeeded();
      await expect(primary).toBeInViewport();
      for (const button of await actions.getByRole('button').all()) await targetAtLeast24(button);
      await offsetFocusRing(page, primary);

      // The step record opens read-only in place.
      const toggle = region.getByRole('button', { name: 'Publish didn’t go through' });
      await toggle.scrollIntoViewIfNeeded();
      await targetAtLeast24(toggle);
      await toggle.click();
      const record = page.locator('#delivery-step-0');
      await expect(record).toBeVisible();
      await expect(record.getByRole('button')).toHaveCount(0);
      await expect(record).toContainText('infra');

      await atLeast('summary: headline', region.locator('h2'), 'text', 4.5);
      await atLeast('summary: subline', region.locator('.delivery-summary__subline'), 'text', 4.5);
      const blocker = region.locator('.delivery-summary__blocker');
      await atLeast('summary: blocker', blocker, 'text', 4.5);
      await atLeast('summary: blocker rule', blocker, 'border', 3);
      await atLeast('summary: primary', primary, 'text', 4.5);
      await atLeast('summary: primary edge', primary, 'border', 3);
      await atLeast(
        'summary: secondary edge',
        actions.locator('.delivery-summary__button:not(.delivery-summary__button--primary)'),
        'border',
        3,
      );
      await atLeast('summary: reason', actions.locator('.delivery-summary__reason'), 'text', 4.5);
      await atLeast(
        'summary: group title',
        region.locator('.delivery-summary__group-title'),
        'text',
        4.5,
      );
      for (const tone of ['bad', 'attention', 'ok', 'muted']) {
        const mark = region.locator(`.delivery-slip[data-tone="${tone}"] .delivery-slip__mark`);
        await atLeast(`summary: ${tone} mark`, mark, 'text', 4.5);
        await atLeast(`summary: ${tone} mark rule`, mark, 'border', 3);
      }
      await atLeast('summary: repo', region.locator('.delivery-slip__repo'), 'text', 4.5);
      await atLeast('summary: route', region.locator('.delivery-slip__path'), 'text', 4.5);
      await atLeast('summary: remedy', region.locator('.delivery-slip__remedy'), 'text', 4.5);
      await atLeast(
        'summary: record meta',
        record.locator('.delivery-step-record__meta'),
        'text',
        4.5,
      );

      await noHorizontalOverflow(page);
      await noWindowScroll(page);
      await region.locator('h2').scrollIntoViewIfNeeded();
      await shot(page, testInfo, `delivery-summary-${tag}`);
      await record.scrollIntoViewIfNeeded();
      await shot(page, testInfo, `delivery-summary-record-${tag}`);
    });

    test(`summary when everything is delivered in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, theme, 'summary-delivered');
      const region = page.getByRole('region', { name: 'Feature aftercare' });
      await expect(region.getByRole('heading', { name: 'Everything is delivered' })).toBeVisible();
      await expect(region.getByRole('region', { name: 'Still to deliver' })).toHaveCount(0);
      const disclosure = region.locator('.delivery-summary__disclosure');
      await expect(disclosure).toHaveText('3 delivered');
      await targetAtLeast24(disclosure);
      await disclosure.click();
      const delivered = region.getByRole('list', { name: 'Delivered', exact: true });
      await expect(delivered).toContainText(/✓\s*Published/);
      await expect(delivered).toContainText(/✓\s*Merged/);
      await expect(region.getByRole('region', { name: 'Not delivered' })).toContainText('tools');
      const actions = region.getByRole('group', { name: 'Delivery actions' });
      for (const button of await actions.getByRole('button').all()) await targetAtLeast24(button);
      await atLeast('delivered: headline', region.locator('h2'), 'text', 4.5);
      for (const tone of ['ok', 'muted']) {
        const mark = region.locator(`.delivery-slip[data-tone="${tone}"] .delivery-slip__mark`);
        await atLeast(`delivered: ${tone} mark`, mark, 'text', 4.5);
      }
      await atLeast(
        'delivered: quiet section',
        region.locator('.delivery-summary__section--quiet .delivery-summary__section-title'),
        'text',
        4.5,
      );
      await noHorizontalOverflow(page);
      await noWindowScroll(page);
      await region.locator('h2').scrollIntoViewIfNeeded();
      await shot(page, testInfo, `delivery-summary-delivered-${tag}`);
    });

    test(`Delivery menu open in ${tag}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      await openScene(page, theme, 'menu');
      const trigger = page.locator('.delivery-menu__summary');
      await expect(trigger).toBeVisible();
      await expect(trigger).toContainText('search-api');
      await targetAtLeast24(trigger);
      await offsetFocusRing(page, trigger);
      await page.keyboard.press('Enter');
      const menu = page.getByRole('menu', { name: 'Delivery' });
      await expect(menu).toBeVisible();
      const items = menu.getByRole('menuitem');
      await expect(items).toHaveCount(4);
      await expect(items.first()).toContainText('Publish');
      const viewport = page.viewportSize()!;
      const box = (await menu.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      for (const item of await items.all()) await targetAtLeast24(item);
      // Arrow keys walk the items; focus stays visible on each.
      await items.first().focus();
      await page.keyboard.press('ArrowDown');
      await expect(items.nth(1)).toBeFocused();
      const ring = await items.nth(1).evaluate((element) => getComputedStyle(element).outlineStyle);
      expect(ring).not.toBe('none');
      await atLeast('menu: trigger', trigger, 'text', 4.5);
      await atLeast('menu: trigger edge', trigger, 'border', 3);
      await atLeast('menu: attention repo', page.locator('.delivery-menu__attention'), 'text', 4.5);
      await atLeast('menu: label', menu.locator('.delivery-menu__label').first(), 'text', 4.5);
      await atLeast('menu: reason', menu.locator('.delivery-menu__reason'), 'text', 4.5);
      await atLeast('menu: edge', menu, 'border', 3);
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `delivery-menu-${tag}`);
    });
  }
}

// --- 200% zoom --------------------------------------------------------------------

// Browser zoom at 200% in a 1080x720 window lays out a 540x360 CSS-pixel
// viewport at device scale 2, which is exactly what this context emulates.
for (const variant of ['summary', 'publish', 'merge', 'cleanup'] as const) {
  test(`200% zoom keeps the ${variant} decisions reachable`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: 540, height: 360 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await openScene(page, 'light', variant);
    if (variant === 'summary') {
      const region = page.getByRole('region', { name: 'Feature aftercare' });
      await expect(region).toBeVisible();
      const primary = region.locator('.delivery-summary__button--primary');
      await primary.scrollIntoViewIfNeeded();
      await expect(primary).toBeInViewport();
      const slip = region.locator('.delivery-slip').first();
      await slip.scrollIntoViewIfNeeded();
      await expect(slip).toBeInViewport();
      await noWindowScroll(page);
      await noHorizontalOverflow(page);
    } else {
      const dialog = page.getByRole('dialog').first();
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await expect(dialog.locator('.operation-sheet__footer button').last()).toBeVisible();
      await decisionsReachable(page, dialog);
      // The body scrolls on its own under the fixed footer.
      const scrolls = await dialog.evaluate((element) =>
        [element, element.querySelector('.operation-sheet__body')!].some(
          (node) => node.scrollHeight > node.clientHeight,
        ),
      );
      expect(scrolls).toBe(true);
    }
    await shot(page, testInfo, `delivery-${variant}-zoom-200`);
    await context.close();
  });
}

// --- Forced colours ---------------------------------------------------------------

test('forced colours keep the summary marks and focus legible', async ({ page }, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  await openScene(page, 'light', 'summary');
  const region = page.getByRole('region', { name: 'Feature aftercare' });
  const marks = region.locator('.delivery-slip__mark');
  await expect(marks.first()).toHaveText(/✕\s*Failed/);
  const texts = (await marks.allTextContents()).map((text) => text.trim());
  // Each state stays distinguishable by its glyph and word alone.
  expect(new Set(texts).size).toBeGreaterThanOrEqual(4);
  for (const text of texts) expect(text).toMatch(/^\S\s+\S/);
  // The rule beside each mark stays drawn.
  const rule = await marks.first().evaluate((element) => getComputedStyle(element).borderLeftStyle);
  expect(rule).toBe('solid');
  await offsetFocusRing(page, region.locator('.delivery-summary__button--primary'));
  await noHorizontalOverflow(page);
  await shot(page, testInfo, 'delivery-summary-forced-colors');
});

test('forced colours keep the sheet states, consent and focus legible', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  await openScene(page, 'dark', 'merge');
  const dialog = page.getByRole('dialog', { name: 'Merge locally' });
  await reviewMerge(dialog);
  // States are words beside glyphs, not colours.
  await expect(dialog).toContainText('Will merge');
  await expect(dialog).toContainText('Behind base');
  await dialog.getByRole('checkbox', { name: MERGE_CONSENT }).check();
  await offsetFocusRing(page, dialog.getByRole('button', { name: 'Cancel' }));
  await offsetFocusRing(page, dialog.getByRole('button', { name: /^Merge$/ }));
  await decisionsReachable(page, dialog);
  await shot(page, testInfo, 'delivery-merge-forced-colors');
});

test.afterAll(() => {
  if (LEDGER_DIR === undefined || Object.keys(measuredRatios).length === 0) return;
  const lines = Object.entries(measuredRatios)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, ratio]) => `${label}\t${ratio.toFixed(2)}`);
  mkdirSync(path.dirname(LEDGER_DIR), { recursive: true });
  appendFileSync(
    path.join(path.dirname(LEDGER_DIR), 'delivery-contrast.tsv'),
    `${lines.join('\n')}\n`,
  );
});
