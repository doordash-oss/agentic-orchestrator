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

/**
 * Reading a moving Supervisor conversation in the packaged app, against the
 * real bundled server with the provider CLI as the only stub. A paused
 * reader keeps their place and their selected draft while a permission
 * request arrives below, sees one quiet cue, and returns by keyboard: the
 * skip link reaches Jump to latest without moving the view, and Jump
 * resumes following. In a 600-record history an earlier page fails, keeps
 * the gap with Retry and the composer usable, and loads on Retry with the
 * first row held; an open tool run split across a page boundary merges in
 * order and holds the exact visible step. A turn cut by a server kill reads
 * as one partial reply, and the next turn replaces its preview once.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  evidenceShot,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import { requireDiscovery, waitForNewServer } from '../helpers/runtime';
import {
  chooseSupervisorModel,
  readProviderLog,
  sendSupervisorMessage,
  supervisorComposer,
  supervisorPage,
  waitForProviderLog,
} from '../helpers/supervisor';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  openSupervisorGate,
  processAlive,
  seedSupervisorConversation,
  seededSupervisorAnswer,
  SUPERVISOR_E2E_MARKERS,
  supervisorStubPartialReply,
  supervisorStubResumedReply,
  waitFor,
  type JourneyWorld,
} from '../helpers/world';

const RUN_NAME = 'supervisor-reading-position';
const SEEDED_RECORDS = 600;
/** The tool run straddles the boundary between the third and fourth pages (301 | 300). */
const TOOL_RUN = { first: 296, last: 303 };
const TRANSCRIPT_CHANNEL = 'agentico:supervisor:transcript-get';
const PAUSED = 'Paused — interrupted before restart. Send a message to continue.';
const DRAFT = 'Keep this draft\nwith its second line';
const EARLIER_FAILED = "Couldn't load earlier messages";

test('supervisor reading: pause, cue and Jump by keyboard; Retry a failed page; hold a step across pages; one partial reply after a kill', async ({}, testInfo) => {
  test.setTimeout(10 * 60_000);
  const transcript = new Transcript(RUN_NAME, 'Supervisor reading position');
  const world = createWorld(RUN_NAME, {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    supervisorProvider: true,
  });
  createRepo(world, 'reading-lab', { commit: true });
  const conversationId = seedSupervisorConversation(world, SEEDED_RECORDS);
  seedToolRun(world, conversationId);
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: RUN_NAME });
    const page = handle.page;
    await expect(supervisorPage(page)).toBeVisible({ timeout: 60_000 });
    await expect(
      conversation(page).getByText(seededSupervisorAnswer(SEEDED_RECORDS / 2), { exact: true }),
    ).toBeInViewport({ timeout: 60_000 });

    transcript.section('A paused reader keeps their place and draft while a request arrives');
    await chooseSupervisorModel(page);
    await sendSupervisorMessage(page, `Check the lab ${SUPERVISOR_E2E_MARKERS.gatedPermission}`);
    await waitForProviderLog(world, 'gated:1');
    await expect.poll(() => distanceToBottom(page)).toBeLessThanOrEqual(40);
    await expect(jumpButton(page)).toHaveCount(0);
    await conversation(page).evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 600;
    });
    await expect(jumpButton(page)).toBeVisible();
    await expect(newActivityCue(page)).toHaveCount(0);
    await supervisorComposer(page).fill(DRAFT);
    await supervisorComposer(page).evaluate((element: HTMLTextAreaElement) => {
      element.focus();
      element.setSelectionRange(5, 20, 'backward');
    });
    const pausedAt = await scrollTop(page);
    openSupervisorGate(world, 1);
    await waitForProviderLog(world, 'pending:supervisor-perm-1');
    await expect(newActivityCue(page)).toBeVisible({ timeout: 30_000 });
    await expect(newActivityCue(page)).toHaveCount(1);
    expect(Math.abs((await scrollTop(page)) - pausedAt)).toBeLessThanOrEqual(1);
    await expect(supervisorComposer(page)).toBeFocused();
    expect(await draftSelection(page)).toEqual({
      value: DRAFT,
      start: 5,
      end: 20,
      direction: 'backward',
    });
    await evidenceShot(handle, 'supervisor-reading-paused-cue');
    transcript.step('paused 600 px up: the request arrived below, one cue, view and draft held');

    transcript.section('The skip link reaches Jump without moving; Jump resumes following');
    await conversation(page).focus();
    await page.keyboard.press('Tab');
    const skip = conversation(page).getByRole('button', {
      name: 'Skip to the end of the conversation',
    });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await evidenceShot(handle, 'supervisor-reading-skip-link');
    await page.keyboard.press('Enter');
    await expect(jumpButton(page)).toBeFocused();
    expect(Math.abs((await scrollTop(page)) - pausedAt)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Enter');
    await expect(jumpButton(page)).toHaveCount(0);
    await expect(newActivityCue(page)).toHaveCount(0);
    await expect.poll(() => distanceToBottom(page)).toBeLessThanOrEqual(40);
    await expect(conversation(page)).toBeFocused();
    expect((await draftSelection(page)).value).toBe(DRAFT);
    await expect(page.getByRole('button', { name: /^Allow/ }).first()).toBeInViewport();
    transcript.step('Tab, Enter, Enter: following again, strip retired, draft kept');

    await page.evaluate(() =>
      window.agentico.answerPermission({
        requestId: 'supervisor-perm-1',
        decision: 'allow_once',
      }),
    );
    await waitForProviderLog(world, 'response:supervisor-perm-1:');
    openSupervisorGate(world, 2);
    await expectReady(page);

    transcript.section('An earlier page fails: the gap keeps Retry and the composer works');
    await loadEarlierPage(page);
    const rowsBefore = await messageRows(page).count();
    await setEarlierPageFailure(handle, true);
    await conversation(page).evaluate((element) => {
      element.scrollTop = 0;
    });
    const failed = conversation(page).getByRole('status').filter({ hasText: EARLIER_FAILED });
    await expect(failed).toBeVisible({ timeout: 30_000 });
    const retry = failed.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await expect(messageRows(page)).toHaveCount(rowsBefore);
    await expect(supervisorComposer(page)).toBeEditable();
    await evidenceShot(handle, 'supervisor-reading-earlier-failed');
    transcript.step('the failed page left the loaded rows, a Retry beside the gap');

    transcript.section('Retry loads the page with the first visible row held');
    await setEarlierPageFailure(handle, false);
    const held = await actAndMeasure(page, 'article.conversation__message', 'retry');
    transcript.json('retry', held);
    expect(held.timedOut).toBe(false);
    expect(Math.abs(held.after! - held.before), held.trace.join('\n')).toBeLessThanOrEqual(1);
    await expect(failed).toHaveCount(0);
    transcript.step(`Retry prepended a page; "${held.text}" moved ${held.after! - held.before} px`);

    transcript.section('An open run split across pages merges and holds the visible step');
    const run = toolRun(page);
    await expect(run).toHaveCount(1);
    await setEarlierPageFailure(handle, true);
    const toggle = run.locator('.conversation__activity-toggle');
    await toggle.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const partial = TOOL_RUN.last - 300;
    await expect(toggle).toHaveAccessibleName(`Ran commands ${partial} ${stepWord(partial)}`);
    await expect(failed).toBeVisible({ timeout: 30_000 });
    await setEarlierPageFailure(handle, false);
    const stepPart = await conversation(page)
      .locator('li[data-anchor-part]', { hasText: `reading-step ${TOOL_RUN.last}` })
      .getAttribute('data-anchor-part');
    expect(stepPart).not.toBeNull();
    const step = await actAndMeasure(page, `[data-anchor-part="${stepPart!}"]`, 'retry');
    transcript.json('step across pages', step);
    expect(step.timedOut).toBe(false);
    expect(Math.abs(step.after! - step.before), step.trace.join('\n')).toBeLessThanOrEqual(1);
    const total = TOOL_RUN.last - TOOL_RUN.first + 1;
    await expect(toolRun(page).locator('.conversation__activity-toggle')).toHaveAccessibleName(
      `Ran commands ${total} steps`,
    );
    await expect(toolRun(page).locator('.conversation__activity-toggle')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(toolRun(page).getByRole('listitem')).toHaveCount(total);
    expect(await toolRun(page).getByRole('listitem').allInnerTexts()).toEqual(
      Array.from({ length: total }, (_, index) =>
        expect.stringContaining(`reading-step ${TOOL_RUN.first + index}`),
      ),
    );
    await evidenceShot(handle, 'supervisor-reading-run-across-pages');
    transcript.step(`the open run grew to ${total} steps and its last step held in place`);

    transcript.section(
      'A server kill mid-turn leaves one partial reply; the next turn settles once',
    );
    await sendSupervisorMessage(page, `Summarise ${SUPERVISOR_E2E_MARKERS.partialHold}`);
    await waitForProviderLog(world, 'partial-holding:');
    const partialTurn = /partial-holding:(\d+)/.exec(readProviderLog(world))?.[1];
    expect(partialTurn).toBeDefined();
    const partialReply = supervisorStubPartialReply(Number(partialTurn));
    await expect(conversation(page)).toContainText(partialReply, { timeout: 30_000 });
    const { pid } = requireDiscovery(world);
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !processAlive(pid), `bundled server ${pid} to exit`, 15_000);
    await waitForNewServer(world, pid);
    await expect(status(page)).toHaveText(PAUSED, { timeout: 60_000 });
    await expect(messageRows(page).filter({ hasText: partialReply })).toHaveCount(1);
    await evidenceShot(handle, 'supervisor-reading-interrupted');
    // The seeded prompts (less the ones the tool run replaced), the gated
    // turn and the cut one all precede the relaunched session.
    const seededPrompts =
      SEEDED_RECORDS / 2 -
      Array.from(
        { length: TOOL_RUN.last - TOOL_RUN.first + 1 },
        (_, i) => TOOL_RUN.first + i,
      ).filter((seq) => seq % 2 === 1).length;
    const resumed = supervisorStubResumedReply(seededPrompts + 2);
    await sendSupervisorMessage(page, 'What did we cover?');
    await expect(messageRows(page).filter({ hasText: resumed })).toHaveCount(1, {
      timeout: 60_000,
    });
    await expectReady(page);
    await expect(messageRows(page).filter({ hasText: resumed })).toHaveCount(1);
    await expect(messageRows(page).filter({ hasText: partialReply })).toHaveCount(1);
    await expect.poll(() => distanceToBottom(page)).toBeLessThanOrEqual(40);
    await evidenceShot(handle, 'supervisor-reading-resumed');
    transcript.step('one partial reply after the relaunch, one settled reply for the next turn');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, RUN_NAME);
      await closeApp(handle).catch(() => {});
    }
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

/** Replaces records TOOL_RUN.first..last with one turn's consecutive Bash calls. */
function seedToolRun(world: JourneyWorld, conversationId: string): void {
  const file = path.join(
    world.stateDir,
    'supervisor',
    'conversations',
    conversationId,
    'transcript.jsonl',
  );
  const lines = fs
    .readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown> & { seq: number });
  const turnId = lines[TOOL_RUN.first - 2]!.turn_id;
  const rewritten = lines.map((record) =>
    record.seq < TOOL_RUN.first || record.seq > TOOL_RUN.last
      ? record
      : {
          ...record,
          id: `reading-tool-${record.seq}`,
          turn_id: turnId,
          kind: 'tool_use',
          client_message_id: undefined,
          data: {
            content: [
              {
                type: 'tool_use',
                id: `reading-tool-${record.seq}`,
                name: 'Bash',
                input: { command: `reading-step ${record.seq}` },
              },
            ],
          },
        },
  );
  fs.writeFileSync(file, `${rewritten.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

/**
 * Makes the main process fail (or stop failing) every earlier-page request
 * for the Supervisor transcript, around the real handler.
 */
async function setEarlierPageFailure(handle: AppHandle, armed: boolean): Promise<void> {
  await handle.app.evaluate(
    ({ ipcMain }, { channel, on }) => {
      type Handler = (event: unknown, ...args: unknown[]) => unknown;
      const global = globalThis as typeof globalThis & { __agenticoEarlierFail?: { on: boolean } };
      const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<string, Handler> })
        ._invokeHandlers;
      if (!(handlers instanceof Map)) throw new Error('ipcMain invoke handlers are not reachable');
      if (global.__agenticoEarlierFail === undefined) {
        const original = handlers.get(channel);
        if (original === undefined) throw new Error(`no handler for ${channel}`);
        const flag = { on: false };
        global.__agenticoEarlierFail = flag;
        handlers.set(channel, (event, ...args) => {
          const request = args[0] as { before?: number } | undefined;
          if (flag.on && request?.before !== undefined) {
            throw new Error('E2E: the earlier page is unavailable');
          }
          return original(event, ...args);
        });
      }
      global.__agenticoEarlierFail.on = on;
    },
    { channel: TRANSCRIPT_CHANNEL, on: armed },
  );
}

/** Scrolls to the top and waits for one more page of message rows. */
async function loadEarlierPage(page: Page): Promise<void> {
  const before = await messageRows(page).count();
  await conversation(page).evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect.poll(() => messageRows(page).count(), { timeout: 30_000 }).toBeGreaterThan(before);
  await expect(conversation(page).getByText('Loading earlier messages…')).toHaveCount(0);
}

interface HeldProbe {
  text: string;
  before: number;
  after: number | null;
  timedOut: boolean;
  /** Diagnostics: the target's row and the container scroll before and after. */
  trace: string[];
}

/**
 * Notes the viewport offset of the first visible element matching
 * `selector`, clicks the gap's Retry without moving focus or the view, and
 * samples that element's offset after every DOM commit until a page is
 * prepended and the layout settles.
 */
async function actAndMeasure(page: Page, selector: string, _action: 'retry'): Promise<HeldProbe> {
  return page.evaluate(
    ({ selector: query }) =>
      new Promise<HeldProbe>((resolve) => {
        const container = document.querySelector<HTMLElement>(
          'section[aria-label="Supervisor conversation"]',
        )!;
        const top = container.getBoundingClientRect().top;
        const target = [...container.querySelectorAll<HTMLElement>(query)].find(
          (element) => element.getBoundingClientRect().bottom > top,
        );
        if (target === undefined) throw new Error(`nothing visible matches ${query}`);
        const offset = (): number => target.getBoundingClientRect().top - top;
        const firstRow = (): Element | null => container.querySelector('[data-item-key]');
        const startRow = firstRow();
        const probe: HeldProbe = {
          text: (target.textContent ?? '').slice(0, 60),
          before: offset(),
          after: null,
          timedOut: false,
          trace: [],
        };
        const note = (label: string): void => {
          const row = target.closest('[data-item-key]');
          const now = query.startsWith('[data-anchor-part')
            ? container.querySelector(query)
            : target;
          probe.trace.push(
            `${label}: scrollTop=${container.scrollTop} row=${row?.getAttribute('data-item-key') ?? '-'} ` +
              `connected=${String(target.isConnected)} now=${String(now?.getBoundingClientRect().top)} ` +
              `open=${String(now?.closest('[data-item-key]')?.querySelector('[aria-expanded]')?.getAttribute('aria-expanded'))} ` +
              `first=${firstRow()?.getAttribute('data-item-key') ?? '-'}`,
          );
        };
        note('before');
        const finish = (timedOut: boolean): void => {
          observer.disconnect();
          clearTimeout(timer);
          probe.timedOut = timedOut;
          // Two frames for the post-commit layout effects to settle.
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              note('settled');
              // A remounted step is the same step under the same selector.
              const now = query.startsWith('[data-anchor-part')
                ? container.querySelector(query)
                : target;
              probe.after =
                now === null || now === target ? offset() : now.getBoundingClientRect().top - top;
              resolve(probe);
            }),
          );
        };
        const observer = new MutationObserver(() => {
          note('mutation');
          if (firstRow() !== startRow) finish(false);
        });
        observer.observe(container, { childList: true, subtree: true });
        const timer = setTimeout(() => finish(true), 20_000);
        const retry = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent === 'Retry',
        );
        if (retry === undefined) throw new Error('no Retry beside the gap');
        retry.click();
      }),
    { selector },
  );
}

function stepWord(count: number): string {
  return count === 1 ? 'step' : 'steps';
}

function conversation(page: Page): Locator {
  return page.getByRole('region', { name: 'Supervisor conversation' });
}

function messageRows(page: Page): Locator {
  return conversation(page).locator('article.conversation__message');
}

function toolRun(page: Page): Locator {
  return conversation(page)
    .locator('.conversation__activity')
    .filter({ has: lastStep(page) });
}

/** The run's last seeded step, by its label (its key is the renderer's own). */
function lastStep(page: Page): Locator {
  return page.locator('li[data-anchor-part]', { hasText: `reading-step ${TOOL_RUN.last}` });
}

function jumpButton(page: Page): Locator {
  return supervisorPage(page).getByRole('button', { name: 'Jump to latest' });
}

function newActivityCue(page: Page): Locator {
  return supervisorPage(page).getByText('New activity below', { exact: true });
}

function status(page: Page): Locator {
  return page.getByTestId('supervisor-status');
}

async function expectReady(page: Page): Promise<void> {
  await expect(status(page)).toHaveAttribute('data-lifecycle', 'idle', { timeout: 30_000 });
  await expect(status(page)).toHaveText('Ready');
}

function scrollTop(page: Page): Promise<number> {
  return conversation(page).evaluate((element) => element.scrollTop);
}

function distanceToBottom(page: Page): Promise<number> {
  return conversation(page).evaluate(
    (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
  );
}

function draftSelection(page: Page): Promise<{
  value: string;
  start: number;
  end: number;
  direction: string;
}> {
  return supervisorComposer(page).evaluate((element: HTMLTextAreaElement) => ({
    value: element.value,
    start: element.selectionStart,
    end: element.selectionEnd,
    direction: element.selectionDirection,
  }));
}
