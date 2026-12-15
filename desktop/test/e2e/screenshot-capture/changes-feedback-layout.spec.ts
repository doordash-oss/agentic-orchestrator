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
 * Reviewing changes across repositories: the Changes comparison (Unified,
 * Split, file drawer, content exceptions, newer work, Split fallback) and the
 * review-feedback workspace (rail, drawer, file scope, detail, selection
 * review, save recovery, unknown gate) — both themes, three reference sizes.
 * Each capture asserts no window overflow, 24 px targets, a 2 px offset focus
 * ring and rendered contrast of text and essential boundaries.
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

async function openChanges(page: Page, theme: string, kind = 'patch'): Promise<Locator> {
  await page.goto(`http://localhost:9871/?scene=changes&variant=${kind}&theme=${theme}`);
  const changes = page.getByRole('region', { name: 'Changes', exact: true });
  await expect(changes).toBeVisible();
  return changes;
}

async function openFeedback(page: Page, theme: string, kind = 'all'): Promise<Locator> {
  await page.goto(`http://localhost:9871/?scene=review-feedback&variant=${kind}&theme=${theme}`);
  const workspace = page.getByRole('dialog', { name: 'Address review feedback' });
  await expect(workspace).toBeVisible();
  await expect(workspace.getByRole('main', { name: 'Review feedback' })).toBeVisible();
  return workspace;
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`changes: in-run snapshot with the default mode (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      const changes = await openChanges(page, theme);
      const diff = changes.getByRole('region', { name: /^Changes in / });
      await expect(diff).toBeVisible();
      await expect(changes).toContainText('read-only snapshot');
      // Line numbers and explicit marks are rendered, never invented.
      await expect(diff).toContainText('removed line 0');
      const mode = await changes.getAttribute('data-mode');
      const list = await changes.getAttribute('data-list');
      const workWidth = await changes.evaluate(
        (element) => element.querySelector('.changes-preview')?.getBoundingClientRect().width ?? 0,
      );
      // Default: Unified at or below 900 px of diff width, Split above it.
      if (workWidth <= 900) expect(mode).toBe('unified');
      testInfo.annotations.push({
        type: 'layout',
        description: `mode=${mode} list=${list} diffWidth=${Math.round(workWidth)}`,
      });
      for (const name of ['Previous file', 'Next file', 'Unified', 'Split']) {
        await targetAtLeast24(changes.getByRole('button', { name, exact: true }));
      }
      await targetAtLeast24(changes.getByRole('button', { name: 'Feedback for this file' }));
      await offsetFocusRing(page, changes.getByRole('button', { name: 'Unified', exact: true }));
      expect(await contrast(changes.locator('.changes__intro h3'), 'text')).toBeGreaterThanOrEqual(
        3,
      );
      expect(await contrast(changes.locator('.changes__intro p'), 'text')).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        await contrast(changes.getByRole('button', { name: 'Previous file' }), 'text'),
      ).toBeGreaterThanOrEqual(4.5);
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `changes-default-${tag}`);
    });

    test(`changes: deliberate Split, or Unified with the reason (${tag})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const changes = await openChanges(page, theme);
      await expect(changes.getByRole('region', { name: /^Changes in / })).toBeVisible();
      await changes.getByRole('button', { name: 'Split', exact: true }).click();
      await expect(changes.getByRole('button', { name: 'Split', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      const mode = await changes.getAttribute('data-mode');
      if (mode === 'unified') {
        await expect(
          changes.getByRole('status').filter({ hasText: 'Split needs more room' }),
        ).toBeVisible();
      } else {
        expect(mode).toBe('side-by-side');
      }
      // Focus never moves on its own after the choice.
      await expect(changes.getByRole('button', { name: 'Split', exact: true })).toBeFocused();
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `changes-split-${tag}`);
    });

    test(`changes: file drawer browses without loading (${tag})`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      const changes = await openChanges(page, theme);
      await expect(changes.getByRole('region', { name: /^Changes in / })).toBeVisible();
      const opener = changes.getByRole('button', { name: /^Files \(/ });
      if ((await opener.count()) === 0) {
        // The rail fits: the list is docked and names equal basenames apart.
        const rail = changes.getByRole('complementary', { name: 'Changed files' });
        await expect(rail).toBeVisible();
        await expect(rail.getByRole('button', { name: /^src\/server\/index\.ts/ })).toBeVisible();
        await noHorizontalOverflow(page);
        await shot(page, testInfo, `changes-rail-${tag}`);
        return;
      }
      await targetAtLeast24(opener);
      await opener.click();
      const drawer = page.getByRole('dialog', { name: 'Changed files' });
      await expect(drawer).toBeVisible();
      const list = drawer.getByRole('listbox', { name: /^Changed files in / });
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await expect(
        list.locator('[aria-selected="true"], [data-active="true"]').first(),
      ).toBeVisible();
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `changes-drawer-${tag}`);
      await page.keyboard.press('Escape');
      await expect(drawer).toHaveCount(0);
      await expect(opener).toBeFocused();
    });
  }

  for (const kind of ['binary', 'unavailable', 'truncated', 'newer'] as const) {
    test(`changes: ${kind} state is distinct (${theme}-1080x720)`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1080, height: 720 });
      const changes = await openChanges(page, theme, kind);
      if (kind === 'newer') {
        const notice = changes.getByRole('status').filter({ hasText: 'Newer work is available' });
        await expect(notice).toBeVisible();
        await targetAtLeast24(notice.getByRole('button', { name: 'Refresh' }));
        expect(await contrast(notice.locator('p'), 'text')).toBeGreaterThanOrEqual(4.5);
      } else if (kind === 'truncated') {
        await expect(changes).toContainText('List truncated');
        await expect(changes).toContainText('too large to show in full');
        await expect(changes.getByRole('region', { name: /^Changes in / })).toBeVisible();
      } else {
        await expect(changes.getByRole('region', { name: /^Changes in / })).toHaveCount(0);
        await expect(changes.locator('.changes-preview')).toContainText(
          kind === 'binary' ? /binary/i : /unavailable|not available/i,
        );
      }
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `changes-${kind}-${theme}-1080x720`);
    });
  }

  for (const size of SIZES) {
    const tag = `${theme}-${size.width}x${size.height}`;

    test(`feedback: scope, filters and ledger beside one launch action (${tag})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const workspace = await openFeedback(page, theme);
      const ledger = workspace.getByRole('group', { name: 'Selection' });
      await expect(ledger).toContainText('selected across all repositories');
      const drawerOpener = workspace.getByRole('button', { name: 'Repositories and filters' });
      if ((await drawerOpener.count()) > 0) {
        await targetAtLeast24(drawerOpener);
        await drawerOpener.click();
        const drawer = page.getByRole('dialog', { name: 'Repositories and filters' });
        await expect(drawer.getByRole('radiogroup', { name: 'Repository scope' })).toBeVisible();
        await drawer.getByRole('radio', { name: /publish-web/ }).check();
        await noHorizontalOverflow(page);
        await shot(page, testInfo, `feedback-drawer-${tag}`);
        await page.keyboard.press('Escape');
        await expect(drawer).toHaveCount(0);
      } else {
        const rail = workspace.getByRole('navigation', { name: 'Feedback scope' });
        await rail.getByRole('radio', { name: /publish-web/ }).check();
        await rail.getByRole('checkbox', { name: 'design-lead' }).check();
      }
      await expect(ledger).toContainText('selected outside this view');
      const review = ledger.getByRole('button', { name: /^Review selected/ });
      await targetAtLeast24(review);
      await offsetFocusRing(page, review);
      expect(await contrast(ledger, 'text')).toBeGreaterThanOrEqual(4.5);
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `feedback-filtered-${tag}`);
    });

    test(`feedback: file scope, detail and selection review (${tag})`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(size);
      const workspace = await openFeedback(page, theme, 'file');
      const chip = workspace
        .getByRole('button', { name: 'Remove file filter: docs/guides/changes-review.md' })
        .first();
      await expect(chip).toBeVisible();
      await targetAtLeast24(chip);
      await expect(workspace.getByRole('button', { name: 'Back to changes' })).toBeVisible();
      await expect(workspace).toContainText('Name the drawer the same way');
      await expect(workspace).not.toContainText('Consider bounding this read.');
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `feedback-file-scope-${tag}`);

      await workspace.getByRole('button', { name: 'View full comment' }).first().click();
      const detail = page.getByRole('dialog').filter({ hasText: 'Name the drawer' }).last();
      await expect(detail).toBeVisible();
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `feedback-detail-${tag}`);
      await page.keyboard.press('Escape');

      await workspace.getByRole('button', { name: /^Review selected/ }).click();
      const selected = workspace.getByRole('region', { name: 'Selected comments' });
      await expect(selected).toBeVisible();
      await expect(selected.getByRole('heading', { level: 4 }).first()).toBeVisible();
      await targetAtLeast24(selected.getByRole('button', { name: 'Back to feedback' }));
      await noHorizontalOverflow(page);
      await shot(page, testInfo, `feedback-selection-review-${tag}`);
    });
  }

  test(`feedback: save failure recovery and discard confirmation (${theme}-1080x720)`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1080, height: 720 });
    const workspace = await openFeedback(page, theme, 'save-failed');
    await workspace
      .getByRole('main', { name: 'Review feedback' })
      .getByRole('checkbox')
      .first()
      .click();
    const recovery = workspace.getByRole('alert').first();
    await expect(recovery).toBeVisible();
    await targetAtLeast24(workspace.getByRole('button', { name: 'Retry save' }));
    await noHorizontalOverflow(page);
    await shot(page, testInfo, `feedback-save-failed-${theme}-1080x720`);
    await workspace.getByRole('button', { name: 'Reload saved selections' }).click();
    const keep = page.getByRole('button', { name: 'Keep my choices' });
    await expect(keep).toBeFocused();
    await expect(page.getByText(/^Discard \d+ unsaved choices?\?/)).toBeVisible();
    await noHorizontalOverflow(page);
    await shot(page, testInfo, `feedback-discard-confirm-${theme}-1080x720`);
  });

  test(`feedback: unknown review setting offers an explicit choice (${theme}-1080x720)`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1080, height: 720 });
    const workspace = await openFeedback(page, theme, 'gate-unknown');
    const gate = workspace.getByRole('group', { name: /Pause for Roadmap and Phase plan review/ });
    await expect(gate.getByRole('radio', { name: 'Pause at both reviews' })).toBeVisible();
    await expect(gate.getByRole('radio', { name: 'Don’t pause' })).toBeVisible();
    await targetAtLeast24(gate.getByRole('button', { name: 'Retry' }));
    await noHorizontalOverflow(page);
    await shot(page, testInfo, `feedback-gate-unknown-${theme}-1080x720`);
  });
}

test('changes and feedback keep outlines and selection under forced colors and reduced motion', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1080, height: 720 });
  const changes = await openChanges(page, 'dark');
  await expect(changes.getByRole('region', { name: /^Changes in / })).toBeVisible();
  await offsetFocusRing(page, changes.getByRole('button', { name: 'Unified', exact: true }));
  const animated = await page.evaluate(
    () =>
      [...document.querySelectorAll('*')].filter((element) => {
        const style = getComputedStyle(element);
        return style.animationName !== 'none' && parseFloat(style.animationDuration) > 0.01;
      }).length,
  );
  expect(animated).toBe(0);
  await shot(page, testInfo, 'changes-forced-colors-reduced-motion');

  const workspace = await openFeedback(page, 'dark', 'file');
  await offsetFocusRing(page, workspace.getByRole('button', { name: /^Review selected/ }));
  await shot(page, testInfo, 'feedback-forced-colors-reduced-motion');
});
