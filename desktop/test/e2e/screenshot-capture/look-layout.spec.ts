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
import { noHorizontalOverflow } from './layout-checks';

const SIZES = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 760, height: 800 },
  { width: 520, height: 700 },
];

async function openLook(page: Page, query: string): Promise<void> {
  await page.goto(`/?scene=look&${query}`);
  await expect(page.getByRole('radiogroup', { name: 'Pick a look' })).toBeVisible();
}

for (const size of SIZES) {
  for (const query of [
    'screens=1',
    'screens=4',
    'screens=1&shape=desktop',
    'screens=4&shape=desktop',
  ]) {
    test(`pictures are whole and equal at ${String(size.width)}px (${query})`, async ({ page }) => {
      await page.setViewportSize(size);
      await openLook(page, query);
      const screens = Number(/screens=(\d)/.exec(query)?.[1]);
      const pictures = page.locator('.look__frame img');
      await expect(pictures).toHaveCount(3 * screens);
      const frames = await pictures.evaluateAll((images) =>
        images.map((image) => {
          const { width, height } = image.getBoundingClientRect();
          const { naturalWidth, naturalHeight } = image as HTMLImageElement;
          return { width, height, ratio: naturalWidth / naturalHeight };
        }),
      );
      for (const frame of frames) {
        expect(frame.width).toBeCloseTo(frames[0]!.width, 0);
        expect(Math.abs(frame.width - frame.height * frame.ratio)).toBeLessThan(1.5);
      }
      await noHorizontalOverflow(page);
      await expect(page.getByRole('button', { name: 'Use this look' })).toBeInViewport();
    });
  }
}

test('two phone screens per option fit without scrolling at 1280x800', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openLook(page, 'screens=2');
  await expect(page.locator('.look__frame img')).toHaveCount(6);
  await expect
    .poll(() =>
      page.locator('.look__options').evaluate((area) => area.scrollHeight - area.clientHeight),
    )
    .toBeLessThanOrEqual(1);
});

test('the large view shows the whole picture', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openLook(page, 'screens=4&shape=desktop');
  await page.getByRole('button', { name: 'Open Plan, option A' }).click();
  const picture = page.getByRole('dialog', { name: 'Mockup' }).getByRole('img');
  await expect(picture).toBeInViewport({ ratio: 1 });
  const box = (await picture.boundingBox())!;
  expect(box.width / box.height).toBeCloseTo(1440 / 900, 1);
});
