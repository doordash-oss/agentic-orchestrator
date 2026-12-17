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

async function openScene(
  page: Page,
  supervisor: string,
  size: { width: number; height: number },
): Promise<void> {
  await page.clock.setFixedTime(new Date('2026-10-08T14:00:00'));
  await page.setViewportSize(size);
  await page.goto(`/?scene=overview-lanes&theme=light&supervisor=${supervisor}`);
  await expect(composer(page)).toBeVisible();
}

function composer(page: Page) {
  return page.getByRole('textbox', { name: 'Message the supervisor' });
}

async function expectLayout(page: Page, height: number): Promise<void> {
  const box = await page.locator('.supervisor-composer').boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  // Every footer control stays whole inside the composer, at least 24 px
  // wide: a docked sidebar must wrap the footer, not clip Queue or crush
  // the model chip.
  const clipped = await page.evaluate(() => {
    const composer = document.querySelector('.supervisor-composer')!.getBoundingClientRect();
    return Array.from(document.querySelectorAll<HTMLElement>('.supervisor-composer__footer button'))
      .filter((node) => node.offsetParent !== null)
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.right > composer.right + 0.5 || rect.left < composer.left - 0.5 || rect.width < 24
        );
      })
      .map((node) => node.getAttribute('aria-label') ?? node.textContent);
  });
  expect(clipped).toEqual([]);
}

async function expandHolds(page: Page): Promise<void> {
  const queue = page.getByRole('region', { name: 'Queued messages' });
  await queue.getByRole('button', { name: 'Show all 4' }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(4);
}

async function queueFour(page: Page): Promise<void> {
  for (const text of [
    'Then rerun the lint step on Sidebar density',
    'Summarize what changed for the release notes',
    'Ping me when the review comments are resolved',
    'Also check the Release notes delivery plan',
  ]) {
    await composer(page).fill(text);
    await composer(page).press('Enter');
  }
  await composer(page).fill('A fifth thought, still drafting');
}

test('first send keeps focus and aligns the outgoing message with the composer', async ({
  page,
}) => {
  await openScene(page, 'sending', { width: 1080, height: 720 });
  await expect(page.getByRole('heading', { name: 'Good afternoon.' })).toBeVisible();
  await composer(page).fill('Plan the sidebar density release');
  await composer(page).press('Enter');
  const row = page.locator('.conversation__message[data-role="user"]', {
    hasText: 'Plan the sidebar density release',
  });
  await expect(row).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Good afternoon.' })).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  const bubble = (await row.locator('p').first().boundingBox())!;
  const dock = (await page.locator('.supervisor-composer').boundingBox())!;
  expect(Math.abs(bubble.x + bubble.width - (dock.x + dock.width))).toBeLessThan(1);
  await expectLayout(page, 720);
  await expect(page.locator('.supervisor-handoff')).toHaveCount(0);
});

test('the live action and clock wrap beside the landscape at maximum zoom', async ({ page }) => {
  await openScene(page, 'running', { width: 200, height: 360 });
  const line = page.locator(
    '.conversation__activity[data-active="true"] .conversation__activity-line',
  );
  await expect(line.getByText('Working through your message')).toBeVisible();
  await expect(line.getByText(/Turn time/)).toBeVisible();
  expect(await line.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
});

// The minimum window at normal size and at maximum zoom use different footer layouts.
for (const size of [
  { zoom: '100%', width: 400, height: 480 },
  { zoom: '200%', width: 200, height: 240 },
]) {
  test(`a zoomed 400 × 480 window keeps replies readable and the model picker inside it (${size.zoom})`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await page.goto(`/?scene=overview-lanes&theme=light&supervisor=returning`);
    // The harness stacks a placeholder title bar the app does not have.
    await page.addStyleTag({ content: '.app-frame > header.toolbar { display: none; }' });
    await expect(composer(page)).toBeVisible();
    await expectLayout(page, size.height);

    // At least three lines of the reply stay readable above the composer.
    const reading = await page.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('.supervisor-page__transcript')!;
      const prose = transcript.querySelector('.conversation__message[data-role="assistant"] p')!;
      return {
        height: transcript.getBoundingClientRect().height,
        line: parseFloat(getComputedStyle(prose).lineHeight),
      };
    });
    expect(reading.height).toBeGreaterThanOrEqual(3 * reading.line);

    // The picker opens and is searched and changed from the keyboard,
    // all of it inside the window.
    const chip = page.getByTestId('supervisor-model-chip');
    await chip.focus();
    await page.keyboard.press('Enter');
    const search = page.getByRole('textbox', { name: 'Filter models' });
    await expect(search).toBeFocused();
    for (const target of [search, page.locator('#supervisor-model-popover')]) {
      const box = (await target.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    }
    await page.keyboard.press('Tab');
    await expect(page.getByRole('radio', { name: 'Demo Builder' })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(page.getByRole('radio', { name: /Demo Planner/ })).toBeChecked();
    await expect(chip).toContainText('Demo Planner');
  });
}

test('the expanded queue leaves the composer reachable at 540 × 360', async ({ page }) => {
  const size = { width: 540, height: 360 };
  await openScene(page, 'holds', size);
  await expandHolds(page);
  await expectLayout(page, size.height);
});

test('at the docked sidebar threshold the queue and decision fit the composer', async ({
  page,
}) => {
  const size = { width: 701, height: 720 };
  await openScene(page, 'running', size);
  await queueFour(page);
  await expect(
    page.getByRole('region', { name: 'Queued messages' }).getByText('4 queued'),
  ).toBeVisible();
  await expectLayout(page, size.height);
  await openScene(page, 'waiting', size);
  await composer(page).fill('When this passes, open the review');
  const jump = page.getByRole('button', { name: 'Go to request' });
  await expect(jump).toBeInViewport();
  await expectLayout(page, size.height);
  await jump.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Waiting for your permission' })).toBeFocused();
});
