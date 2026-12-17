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

import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  evidenceShot,
  launchApp,
  type AppHandle,
} from '../helpers/app';
import { createWorld, destroyWorld, seedSupervisorConversation } from '../helpers/world';

test('expanded supervisor activity keeps messages separate and the composer clear', async ({}, testInfo) => {
  const world = createWorld('supervisor-activity-layout', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    supervisorProvider: true,
  });
  const id = seedSupervisorConversation(world, 4);
  const file = path.join(world.stateDir, 'supervisor', 'conversations', id, 'transcript.jsonl');
  const base = {
    conversation_id: id,
    generation: 0,
    turn_id: 'g0.t1',
    visibility: 'content',
    created_at: '2026-01-01T00:00:00Z',
  };
  const records = [
    { kind: 'user', data: { text: 'Review the supervisor transcript layout.' } },
    {
      kind: 'assistant',
      data: {
        content: [
          { type: 'text', text: 'Reviewing the conversation and activity history. '.repeat(24) },
        ],
      },
    },
    ...Array.from({ length: 5 }, (_, index) => ({
      kind: 'tool_use',
      data: {
        content: [
          {
            type: 'tool_use',
            id: `layout-tool-${index}`,
            name: 'Bash',
            input: {
              command: `inspect-${index} ${'desktop/src/renderer/src/features/supervisor/ConversationTranscript.tsx '.repeat(5)}`,
            },
          },
        ],
      },
    })),
    {
      kind: 'assistant',
      data: {
        content: [
          {
            type: 'text',
            text: 'The following reply stays below the expanded tool history. '.repeat(6),
          },
        ],
      },
    },
    {
      kind: 'tool_use',
      data: {
        content: [
          {
            type: 'tool_use',
            id: 'layout-final',
            name: 'Bash',
            input: { command: 'verify-layout' },
          },
        ],
      },
    },
  ];
  fs.writeFileSync(
    file,
    records
      .map((record, index) =>
        JSON.stringify({ ...base, seq: index + 1, id: `layout-${index}`, ...record }),
      )
      .join('\n') + '\n',
  );
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'supervisor-activity-layout' });
    const page = handle.page;
    const feed = page.getByRole('region', { name: 'Supervisor conversation' });
    // Each run of tools folds to one line in the reading column: a recap of
    // the kinds of work and the step count, opened by a single control.
    const toggle = (count: string) =>
      feed.getByRole('button', { name: new RegExp(`^Ran commands ${count}$`) });
    const five = toggle('5 steps');
    await expect(five).toBeVisible({ timeout: 60_000 });
    await expect(five).toHaveAttribute('aria-expanded', 'false');
    await expect(feed.getByRole('button', { name: /^Ran commands \d+ steps?$/ })).toHaveCount(2);
    const group = feed.locator('.conversation__activity').filter({
      has: page.getByRole('button', { name: /^Ran commands 5 steps$/ }),
    });

    for (const width of [1000, 620]) {
      await page.setViewportSize({ width, height: 650 });
      await five.scrollIntoViewIfNeeded();
      const before = await five.boundingBox();
      await five.click();
      await expect(five).toHaveAttribute('aria-expanded', 'true');
      await expect(five).toBeFocused();
      const after = await five.boundingBox();
      expect(Math.abs(after!.y - before!.y)).toBeLessThan(2);
      const steps = group.getByRole('list', { name: 'Steps' });
      await expect(steps.getByRole('listitem')).toHaveCount(5);
      const layout = await group.evaluate((row) => {
        const next = row.nextElementSibling!;
        const list = row.querySelector('ol')!;
        return {
          rowBottom: row.getBoundingClientRect().bottom,
          listBottom: list.getBoundingClientRect().bottom,
          nextTop: next.getBoundingClientRect().top,
          listRight: list.getBoundingClientRect().right,
          rowRight: row.getBoundingClientRect().right,
        };
      });
      expect(layout.listBottom).toBeLessThanOrEqual(layout.rowBottom + 1);
      expect(layout.listRight).toBeLessThanOrEqual(layout.rowRight + 1);
      expect(layout.nextTop - layout.rowBottom).toBeGreaterThanOrEqual(15);
      await feed.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      const clearance = await page.evaluate(() => {
        const activity = [...document.querySelectorAll('.conversation__activity')]
          .filter((row) => row.getClientRects().length > 0)
          .at(-1)!;
        const composer = document.querySelector('.supervisor-page__dock .composer')!;
        return composer.getBoundingClientRect().top - activity.getBoundingClientRect().bottom;
      });
      expect(clearance).toBeGreaterThanOrEqual(32);
      await evidenceShot(handle, `supervisor-activity-layout-${width}`);
      await five.focus();
      await page.keyboard.press('Enter');
      await expect(five).toHaveAttribute('aria-expanded', 'false');
      await expect(group.getByRole('list', { name: 'Steps', includeHidden: true })).toBeHidden();
    }
    const single = toggle('1 step');
    await single.focus();
    await page.keyboard.press('Space');
    await expect(single).toHaveAttribute('aria-expanded', 'true');
    await expect(
      feed
        .locator('.conversation__activity')
        .filter({ has: page.getByRole('button', { name: /^Ran commands 1 step$/ }) })
        .getByRole('listitem'),
    ).toContainText('verify-layout');
  } finally {
    if (handle !== null) await closeApp(handle);
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});
