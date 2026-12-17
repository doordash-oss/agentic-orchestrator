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

import { expect, test } from '@playwright/test';

for (const theme of ['light', 'dark'] as const) {
  test(`the pending question reads as a conversation turn in ${theme} mode`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?scene=feature-question&theme=${theme}`);

    await expect(page.getByRole('group', { name: 'Run phases' })).toBeVisible();
    await expect(page.locator('.phase-rail__segment')).toHaveCount(8);

    // The question is the agent's next turn inside the live transcript.
    const turn = page.getByRole('group', { name: 'Agent question' });
    await expect(turn).toBeVisible();
    await expect(
      turn.getByRole('heading', { name: /For the agentic-orchestrator project/ }),
    ).toBeVisible();
    await expect(turn.getByText('Recommended')).toBeVisible();
    await expect(turn.getByText(/\(Recommended\)/)).toHaveCount(0);
    // The topic label is the question header alone, in the attention color,
    // with the mono phase/waiting note beside it.
    await expect(turn.locator('.question-turn__topic')).toHaveText('Project direction');
    await expect(turn.locator('.question-turn__meta')).toHaveText('Design · waiting on you');

    const cards = turn.locator('.attention-option');
    await expect(cards).toHaveCount(5);
    for (const card of await cards.all()) {
      const box = await card.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(1440);
    }

    // Custom answers belong to the question card; the docked Send waits for an answer.
    const composer = page.getByRole('region', { name: 'Agent request' });
    await expect(composer.getByRole('button', { name: 'Send' })).toBeDisabled();
    await expect(turn.getByRole('textbox', { name: 'Project direction free text' })).toBeVisible();

    await cards.last().scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`feature-question-${theme}.png`),
      fullPage: false,
    });

    const selectedOption = turn.getByRole('radio', { name: /Build user-facing features/ });
    const selectedCard = selectedOption.locator('..');
    const unselectedGround = await selectedCard.evaluate(
      (card) => getComputedStyle(card).backgroundColor,
    );
    await selectedCard.click();
    await expect(selectedOption).toBeChecked();
    // Selection fills the row with the system accent: the row itself is the
    // indicator, so it has to change ground rather than gain a ring.
    const selectedGround = await selectedCard.evaluate(
      (card) => getComputedStyle(card).backgroundColor,
    );
    expect(selectedGround).not.toBe(unselectedGround);
    expect(selectedGround).not.toBe('rgba(0, 0, 0, 0)');
    // The check and label remain legible on the filled row in both themes.
    const contrast = await selectedCard.evaluate((card) => {
      function luminance(color: string): number {
        const [r = 0, g = 0, b = 0] = (color.match(/\d+/g) ?? []).map((n) => {
          const c = Number(n) / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const ink = luminance(getComputedStyle(card).color);
      const fill = luminance(getComputedStyle(card).backgroundColor);
      return (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    expect(
      await selectedCard.evaluate((card) => getComputedStyle(card, '::after').content),
    ).not.toBe('none');

    // The choice previews as your drafted reply and arms Send.
    await expect(page.getByText('Your reply — not sent yet')).toBeVisible();
    await expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled();

    await cards.last().scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`feature-question-${theme}-selected.png`),
      fullPage: false,
    });

    const customAnswer = turn.getByRole('textbox', { name: 'Project direction free text' });
    await customAnswer.fill('Prioritize 2 accessibility improvements');
    await expect(selectedOption).not.toBeChecked();
    await expect(
      page.getByText('Prioritize 2 accessibility improvements', { exact: true }),
    ).toBeVisible();
    await expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled();

    await page.setViewportSize({ width: 760, height: 900 });
    await customAnswer.scrollIntoViewIfNeeded();
    await expect(customAnswer).toBeInViewport();
    const box = await customAnswer.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(760);
  });
}
