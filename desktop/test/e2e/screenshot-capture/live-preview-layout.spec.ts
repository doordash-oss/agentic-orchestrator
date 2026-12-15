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

import { expect, test, type Page } from '@playwright/test';

type LiveScene = 'run-gauge' | 'run-gauge-reviewing';

interface LayoutSection {
  name: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface ScrollMeasurements {
  clientHeight: number;
  scrollHeight: number;
  overflowY: string;
  movedScrollTop: number;
}

interface LayoutMeasurements {
  scene: LiveScene;
  viewportHeight: number;
  previewHeight: number;
  previewContainerHeight: number;
  previewGridTemplateRows: string;
  columnGridRow: string;
  transcript: ScrollMeasurements | null;
  roster: ScrollMeasurements | null;
  surfaceClientHeight: number;
  surfaceScrollHeight: number;
  surfaceTop: number;
  surfaceBottom: number;
  inspectionMinHeight: number;
  reviewSummary: LayoutSection | null;
  /** The rail sits above the stage — its own row, not one of `sections`. */
  phaseRail: LayoutSection;
  sections: LayoutSection[];
}

async function measureLayout(
  shared: Page,
  scene: LiveScene,
  height: number,
): Promise<LayoutMeasurements> {
  // A fresh page per measurement: repeated dev-server navigations in one
  // renderer pile up hundreds of unbundled module requests until Chromium
  // refuses them (net::ERR_INSUFFICIENT_RESOURCES).
  const page = await shared.context().newPage();
  try {
    return await measureLayoutOn(page, scene, height);
  } finally {
    await page.close();
  }
}

async function measureLayoutOn(
  page: Page,
  scene: LiveScene,
  height: number,
): Promise<LayoutMeasurements> {
  await page.setViewportSize({ width: 1440, height });
  await page.goto(`http://localhost:9871/?scene=${scene}&theme=dark`);
  await expect(page.locator('.phase-rail')).toBeVisible();
  await expect(page.locator('.conversation__scroll > *')).toHaveCount(5);
  await expect(page.locator('.live-preview__strip [role="tab"]')).toHaveCount(3);
  return page.evaluate(
    async ({ measuredScene, measuredHeight }) => {
      const requireElement = (selector: string, label: string): HTMLElement => {
        const element = document.querySelector(selector);
        if (!(element instanceof HTMLElement)) throw new Error(`${label} missing`);
        return element;
      };
      const toSection = (name: string, element: HTMLElement): LayoutSection => {
        const rect = element.getBoundingClientRect();
        return { name, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
      };
      const measureScroll = (element: HTMLElement): ScrollMeasurements => {
        const initialScrollTop = element.scrollTop;
        const initialScrollBehavior = element.style.scrollBehavior;
        element.style.scrollBehavior = 'auto';
        element.scrollTop = 0;
        element.scrollTop = element.scrollHeight;
        const movedScrollTop = element.scrollTop;
        element.scrollTop = initialScrollTop;
        element.style.scrollBehavior = initialScrollBehavior;
        return {
          clientHeight: element.clientHeight,
          scrollHeight: element.scrollHeight,
          overflowY: getComputedStyle(element).overflowY,
          movedScrollTop,
        };
      };

      const surface = requireElement('.cockpit__surface--live', 'live surface');
      const inspection = requireElement('.current-inspection', 'current inspection');
      // The rail lives above the stage (sibling of `.cockpit__content`), not
      // inside the live surface or `.current-inspection` — it now owns phase
      // and trio display for every run-facing view, not just the live one.
      const phaseRailElement = requireElement('.phase-rail', 'phase rail');
      const previewContainer = requireElement('.current-inspection__preview', 'preview container');
      // There is no framed panel any more: the reading column itself is the
      // measured region, sitting directly in the content pane.
      const preview = requireElement('.live-preview__transcript', 'live reading column');
      const transcript = document.querySelector('.conversation__scroll');
      const roster = document.querySelector('.live-preview__strip');
      const activity = document.querySelector('.current-inspection__activity');
      const reviewSummaryElement = document.querySelector('.review-gate');
      const surfaceRect = surface.getBoundingClientRect();
      const reviewSummary =
        reviewSummaryElement instanceof HTMLElement
          ? toSection('review summary', reviewSummaryElement)
          : null;
      const sections = [
        toSection('live column', preview),
        ...(activity instanceof HTMLElement ? [toSection('activity', activity)] : []),
        ...(reviewSummary === null ? [] : [reviewSummary]),
      ];
      return {
        scene: measuredScene,
        viewportHeight: measuredHeight,
        previewHeight: preview.getBoundingClientRect().height,
        previewContainerHeight: previewContainer.getBoundingClientRect().height,
        previewGridTemplateRows: getComputedStyle(previewContainer).gridTemplateRows,
        columnGridRow: getComputedStyle(preview).gridRow,
        transcript: transcript instanceof HTMLElement ? measureScroll(transcript) : null,
        roster: roster instanceof HTMLElement ? measureScroll(roster) : null,
        surfaceClientHeight: surface.clientHeight,
        surfaceScrollHeight: surface.scrollHeight,
        surfaceTop: surfaceRect.top,
        surfaceBottom: surfaceRect.bottom,
        inspectionMinHeight: Number.parseFloat(getComputedStyle(inspection).minHeight),
        reviewSummary,
        phaseRail: toSection('phase rail', phaseRailElement),
        sections,
      };
    },
    { measuredScene: scene, measuredHeight: height },
  );
}

function expectOrderedSections(layout: LayoutMeasurements, contained: boolean): void {
  for (const [index, section] of layout.sections.entries()) {
    const context = `${layout.scene} at ${layout.viewportHeight}px (container=${layout.previewContainerHeight.toFixed(1)}, rows=${layout.previewGridTemplateRows}, column-row=${layout.columnGridRow}): ${layout.sections
      .map(
        ({ name, top, bottom, left, right }) =>
          `${name}=(${left.toFixed(1)},${top.toFixed(1)})-(${right.toFixed(1)},${bottom.toFixed(1)})`,
      )
      .join(', ')}`;
    if (contained) {
      expect(section.top, context).toBeGreaterThanOrEqual(layout.surfaceTop);
      expect(section.bottom, context).toBeLessThanOrEqual(layout.surfaceBottom);
    }
    if (index > 0) {
      const previous = layout.sections[index - 1]!;
      const separated =
        section.top >= previous.bottom ||
        section.left >= previous.right ||
        section.right <= previous.left;
      expect(separated, context).toBe(true);
    }
  }
}

test('all collapsed live phases fit ordinary surfaces and summaries reduce preview height', async ({
  page,
}) => {
  const heights = [600, 900, 1200] as const;
  const byScene = new Map<LiveScene, LayoutMeasurements[]>();
  for (const scene of ['run-gauge', 'run-gauge-reviewing'] as const) {
    const layouts: LayoutMeasurements[] = [];
    for (const height of heights) {
      layouts.push(await measureLayout(page, scene, height));
    }
    byScene.set(scene, layouts);
  }

  for (const [scene, layouts] of byScene) {
    const context = `${scene}: ${layouts
      .map(
        (layout) =>
          `${layout.viewportHeight}px column=${layout.previewHeight.toFixed(1)} container=${layout.previewContainerHeight.toFixed(1)} rows=${layout.previewGridTemplateRows} column-row=${layout.columnGridRow}`,
      )
      .join(', ')}`;
    expect(layouts[2]!.previewHeight, context).toBeGreaterThan(layouts[1]!.previewHeight + 200);
    expect(layouts[1]!.previewHeight, context).toBeGreaterThan(layouts[0]!.previewHeight);
    for (const layout of layouts) {
      expect(layout.inspectionMinHeight).toBe(320);
      expect(layout.surfaceScrollHeight).toBeLessThanOrEqual(layout.surfaceClientHeight);
      expectOrderedSections(layout, true);
      // The rail sits above the toolbar-adjacent stage, never inside the live
      // surface it used to own phase/metrics chrome for.
      expect(layout.phaseRail.bottom).toBeLessThanOrEqual(layout.surfaceTop);
    }
  }

  const active = byScene.get('run-gauge')!;
  const reviewing = byScene.get('run-gauge-reviewing')!;
  for (const [index] of heights.entries()) {
    expect(reviewing[index]!.previewHeight).toBeLessThanOrEqual(active[index]!.previewHeight);
    expect(reviewing[index]!.reviewSummary).toBeNull();
  }
  expect(active[0]!.reviewSummary).toBeNull();
  expect(active[0]!.sections.map(({ name }) => name)).toEqual(['live column', 'activity']);
  expect(reviewing[0]!.sections.map(({ name }) => name)).toEqual(['live column', 'activity']);
});

test('surface owns scrolling only below the complete-panel floor', async ({ page }) => {
  const belowFloor = await measureLayout(page, 'run-gauge', 480);

  expect(belowFloor.surfaceClientHeight).toBeLessThan(320);
  expect(belowFloor.inspectionMinHeight).toBe(320);
  expect(belowFloor.surfaceScrollHeight).toBeGreaterThan(belowFloor.surfaceClientHeight);
  expectOrderedSections(belowFloor, false);
});

test('expanded artifact content floats without changing the live surface scroll owner', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Files is a top-level stage segment now, not reachable via a button
  // inside this scene's live surface — go straight to the files scene.
  await page.goto('http://localhost:9871/?scene=run-gauge-files&theme=dark');
  await page
    .getByRole('button', { name: /Open artifact/ })
    .first()
    .click();
  await expect(page.getByRole('dialog', { name: /artifact/ })).toBeVisible();

  const overflow = await page.locator('.cockpit__surface--live').evaluate((surface) => ({
    clientHeight: surface.clientHeight,
    scrollHeight: surface.scrollHeight,
  }));
  expect(overflow.scrollHeight).toBeLessThanOrEqual(overflow.clientHeight);
});

test('transcript accepts wheel and focused keyboard scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto('http://localhost:9871/?scene=run-gauge&theme=dark');
  const transcript = page.getByRole('region', { name: 'Live agent transcript' });
  await expect(transcript).toBeVisible();
  await expect(transcript).toHaveAttribute('tabindex', '0');

  await transcript.focus();
  await expect(transcript).toBeFocused();
  await transcript.press('Home');
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(0);

  await transcript.hover();
  await page.mouse.wheel(0, 200);
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await transcript.focus();
  await transcript.press('Home');
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(0);
  await transcript.press('PageDown');
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
});

test('aftercare keeps its delivery summary legible at rest', async ({ page }) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 760, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('http://localhost:9871/?scene=aftercare&theme=dark');

    const desk = page.getByRole('region', { name: 'Feature aftercare' });
    await expect(desk).toBeVisible();
    await expect(page.getByRole('tablist', { name: 'Stage view' })).toHaveCount(0);
    await expect(page.getByLabel('Feature pipeline')).toHaveCount(0);
    // The rail is a run-facing instrument — aftercare has no active run to
    // show, so it renders none of the rail's DOM either.
    await expect(page.locator('.phase-rail')).toHaveCount(0);
    await expect(
      desk.getByRole('heading', { level: 2, name: 'Everything is delivered' }),
    ).toBeVisible();
    // The summary is the surface's own content: completed steps and evidence
    // stay inspectable, and the facts live behind the inspector toggle.
    await expect(desk.getByRole('region', { name: 'Completed steps' })).toBeVisible();
    const evidence = desk.getByRole('region', { name: 'Evidence' });
    await expect(evidence.getByRole('button', { name: 'View run record' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Feature facts' })).toHaveCount(0);
    await expect(page.getByText('Waiting for the agent to respond…')).toHaveCount(0);
    const followUps = desk.getByRole('region', { name: 'Follow-up actions' });
    await expect(followUps.getByRole('button', { name: /Start rebase pass/ })).toBeVisible();
    await expect(followUps.getByRole('button', { name: /Address review feedback/ })).toBeVisible();
    await expect(followUps.getByRole('button', { name: /Plan refactor/ })).toBeVisible();

    const dimensions = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
    }));
    expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
    const deskBox = await desk.boundingBox();
    expect(deskBox?.width ?? 0).toBeGreaterThan(0);
  }
});

test('aftercare already-up-to-date notice sits above its pass and stays reachable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('http://localhost:9871/?scene=aftercare-rebase-up-to-date&theme=dark');

  const aftercare = page.getByRole('region', { name: 'Feature aftercare' });
  await expect(aftercare).toBeVisible();

  const startRebase = aftercare.getByRole('button', { name: /Start rebase pass/ });
  await expect(startRebase).toBeVisible();
  await startRebase.click();

  // Already up to date is a quiet result line on the summary, not an error:
  // no pass was created and nothing needs repair.
  const alert = aftercare.locator('.delivery-summary__outcome');
  await expect(alert).toBeVisible({ timeout: 10_000 });
  await expect(alert).toContainText('no pass was created');
  await expect(aftercare.locator('.error-surface')).toHaveCount(0);

  const reviewFeedback = aftercare.getByRole('button', { name: /Address review feedback/ });
  await expect(reviewFeedback).toBeVisible();

  const alertBox = await alert.boundingBox();
  const rebaseBox = await startRebase.boundingBox();
  const reviewFeedbackBox = await reviewFeedback.boundingBox();
  expect(alertBox).not.toBeNull();
  expect(rebaseBox).not.toBeNull();
  expect(reviewFeedbackBox).not.toBeNull();

  expect(alertBox!.y + alertBox!.height).toBeLessThanOrEqual(rebaseBox!.y);
  expect(rebaseBox!.y + rebaseBox!.height).toBeLessThanOrEqual(reviewFeedbackBox!.y);
  // The summary scrolls in its own region: the window never does, and the
  // last follow-up is reachable there.
  const windowOverflow = await page.evaluate(
    () => document.documentElement.scrollHeight - document.documentElement.clientHeight,
  );
  expect(windowOverflow).toBeLessThanOrEqual(0);
  await reviewFeedback.scrollIntoViewIfNeeded();
  const reached = await reviewFeedback.boundingBox();
  expect(reached!.y + reached!.height).toBeLessThanOrEqual(900);
});

test('aftercare names later unpublished work apart from first delivery', async ({ page }) => {
  await page.goto('http://localhost:9871/?scene=aftercare-unpublished&theme=dark');

  const aftercare = page.getByRole('region', { name: 'Feature aftercare' });
  await expect(aftercare).toBeVisible();
  await expect(
    aftercare.getByRole('heading', { level: 2, name: 'New work is waiting to be delivered' }),
  ).toBeVisible();
  const later = aftercare.getByRole('list', { name: 'Later work' });
  await expect(later).toContainText('3 commits');
  await expect(aftercare.getByRole('list', { name: 'First delivery' })).toHaveCount(0);
  // The earlier publish stays inspectable alongside the new work.
  await expect(
    aftercare
      .getByRole('region', { name: 'Completed steps' })
      .getByRole('button', { name: /^Published/ }),
  ).toBeVisible();

  // Delivery verbs live on the summary; the wide toolbar carries none.
  const verbs = aftercare.getByRole('group', { name: 'Delivery actions' });
  await expect(verbs.getByRole('button', { name: 'Publish updates', exact: true })).toBeVisible();
  const toolbar = page.getByRole('group', { name: 'Feature actions' });
  await expect(toolbar.getByRole('button', { name: 'Publish updates', exact: true })).toHaveCount(
    0,
  );
  await expect(toolbar.getByRole('button', { name: 'Mark done', exact: true })).toHaveCount(0);
});
