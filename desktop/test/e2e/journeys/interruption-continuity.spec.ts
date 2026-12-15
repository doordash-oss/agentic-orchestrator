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
 * Interruption continuity against the PACKAGED app, the real bundled server
 * and fixture providers — the two keyboard journeys of the redesign plan.
 *
 * Journey 1 (keyboard first): while reading an older message of a long
 * Supervisor conversation, a multiline draft has a backward selection. Another
 * feature's permission request arrives quietly — focus, selection and the
 * visible record stay put. The request is followed from the attention inbox
 * and answered; on the same feature three files are inspected in its Changes
 * view across two repositories. One Back (the platform key) resumes the
 * Supervisor draft, selection range and direction, composer focus and the
 * visible record; one Forward reopens the third file's comparison. Native
 * Navigate ▸ Back / Forward clicks then each move exactly one stop.
 *
 * Journey 2: a real keystroke in a review draft, then an immediate Back
 * without waiting for disk; Forward returns the exact text, caret and focus.
 * A concurrent server revision made while away is reconciled explicitly on
 * return, and a window reload keeps history and the unsaved draft.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import { featureYamlPath, parseFeatureRepos } from '../helpers/completionFixture';
import { seedPlanReview } from '../helpers/reviewFixture';
import { findFeatureId, showReviewEditor } from '../helpers/reviewHelpers';
import {
  readProviderLog,
  supervisorComposer,
  supervisorPage,
  supervisorRow,
} from '../helpers/supervisor';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  git,
  readDiscovery,
  seedSupervisorConversation,
  seededSupervisorAnswer,
  seededSupervisorQuestion,
  waitFor,
  type JourneyWorld,
} from '../helpers/world';

// Every locator action is bounded so a stuck control fails by name, not by
// soaking the whole test budget.
test.use({ actionTimeout: 30_000 });

const IS_MAC = process.platform === 'darwin';
const BACK_KEY = IS_MAC ? 'Meta+BracketLeft' : 'Alt+ArrowLeft';
const FORWARD_KEY = IS_MAC ? 'Meta+BracketRight' : 'Alt+ArrowRight';

type AttentionItems = Awaited<ReturnType<Window['agentico']['getAttention']>>['items'];

// --- shared locators and probes ----------------------------------------------

function historyButton(page: Page, name: 'Back' | 'Forward'): Locator {
  return page.getByRole('group', { name: 'History' }).getByRole('button', { name, exact: true });
}

/** Both title-bar directions' tooltips: which stop each one would reach. */
async function expectHistoryTitles(page: Page, back: string, forward: string): Promise<void> {
  await expect(historyButton(page, 'Back')).toHaveAttribute('title', back, { timeout: 30_000 });
  await expect(historyButton(page, 'Forward')).toHaveAttribute('title', forward, {
    timeout: 30_000,
  });
}

function attentionBell(page: Page): Locator {
  return page.getByRole('button', { name: /Attention inbox, \d+ pending/ });
}

/**
 * Back and Forward menu items act only while the main window owns focus (a
 * real menu click implies it); focus it first, then click the real item.
 * Mirrors `clickHistoryMenuItem` in menu-bar.spec.ts.
 */
async function clickHistoryMenuItem(
  handle: AppHandle,
  id: 'global.back' | 'global.forward',
): Promise<void> {
  await waitFor(
    () =>
      handle.app.evaluate(({ BrowserWindow }) => {
        const main = BrowserWindow.getAllWindows()[0];
        if (main === undefined) return false;
        if (!main.isFocused()) main.focus();
        return main.isFocused();
      }),
    'the main window to own focus before a history menu click',
    15_000,
  );
  await handle.app.evaluate(
    ({ BrowserWindow, Menu }, { commandId, mainId }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById(commandId);
      if (item == null) throw new Error(`menu item ${commandId} missing`);
      if (!item.enabled) throw new Error(`menu item ${commandId} is disabled`);
      const main = BrowserWindow.getAllWindows().find(
        (candidate) => candidate.webContents.id === mainId,
      );
      item.click(undefined, main, undefined);
    },
    { commandId: id, mainId: handle.mainWebContentsId },
  );
}

/** A request to the bundled server from outside the app, as another client would make it. */
async function serverRequest(
  world: JourneyWorld,
  method: 'POST' | 'PUT',
  apiPath: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const discovery = readDiscovery(world);
  expect(discovery, 'server discovery record should exist').not.toBeNull();
  const response = await fetch(`${discovery!.base_url}${apiPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Agentico-Client': 'local',
      ...(discovery!.auth_token === undefined
        ? {}
        : { Authorization: `Bearer ${discovery!.auth_token}` }),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.ok, `${method} ${apiPath}: ${text}`).toBe(true);
  return text === '' ? null : JSON.parse(text);
}

async function waitForAttention(
  page: Page,
  predicate: (items: AttentionItems) => boolean,
  what: string,
  timeoutMs = 60_000,
): Promise<AttentionItems> {
  let last: AttentionItems = [];
  await waitFor(
    async () => {
      try {
        last = (await page.evaluate(() => window.agentico.getAttention())).items;
        return predicate(last);
      } catch (error) {
        if (error instanceof Error && error.message.includes('E_NOT_CONNECTED')) return false;
        throw error;
      }
    },
    what,
    timeoutMs,
  );
  return last;
}

async function waitForProviderLog(world: JourneyWorld, needle: string): Promise<void> {
  await waitFor(
    () => readProviderLog(world).includes(needle),
    `provider log entry ${needle}`,
    30_000,
  );
}

async function assertNoLeakedProcessesEventually(world: JourneyWorld): Promise<void> {
  await waitFor(
    () => {
      try {
        assertNoLeakedProcesses(world);
        return true;
      } catch {
        return false;
      }
    },
    `no leaked processes for ${world.root}`,
    15_000,
  );
  assertNoLeakedProcesses(world);
}

// --- Journey 1 ---------------------------------------------------------------

const FEATURE_NAME = 'Continuity Requests';
const API_REPO = 'continuity-api';
const WEB_REPO = 'continuity-web';
const SEEDED_RECORDS = 600;
/** A row inside the newest page (turns 251–300), well clear of the earlier-page trigger. */
const OLDER_RECORD = seededSupervisorQuestion(262);
const DRAFT_LINES = ['Continuity keeps this draft', 'across an interruption', 'and back again'];
const DRAFT = DRAFT_LINES.join('\n');
/** "this draft\nacross an interruption", selected from its end back to its start. */
const SELECTION = {
  start: 'Continuity keeps '.length,
  end: DRAFT_LINES[0]!.length + 1 + DRAFT_LINES[1]!.length,
  direction: 'backward',
} as const;
const THIRD_FILE_LINE = 'export const continuityPage = 3;';
const RUNNING_STATUSES = [
  'Researching',
  'Planning',
  'Implementing',
  'Inquiring',
  'Designing',
  'FinalReviewing',
  'SettingUpWorktrees',
];

interface ComposerState {
  value: string;
  start: number;
  end: number;
  direction: string;
  focused: boolean;
}

interface VisibleRecord {
  text: string;
  offset: number;
}

function composerState(page: Page): Promise<ComposerState> {
  return supervisorComposer(page).evaluate((element) => {
    const area = element as HTMLTextAreaElement;
    return {
      value: area.value,
      start: area.selectionStart,
      end: area.selectionEnd,
      direction: area.selectionDirection,
      focused: document.activeElement === area,
    };
  });
}

/** The first transcript row at least partly visible, with its offset from the top. */
function firstVisibleRecord(page: Page): Promise<VisibleRecord | null> {
  return page.evaluate(() => {
    const container = document.querySelector<HTMLElement>(
      'section[aria-label="Supervisor conversation"]',
    );
    if (container === null) return null;
    const top = container.getBoundingClientRect().top;
    for (const row of container.querySelectorAll<HTMLElement>('article.conversation__message')) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top + 1) {
        return {
          text: row.querySelector('p')?.textContent ?? '',
          offset: Math.round(rect.top - top),
        };
      }
    }
    return null;
  });
}

/** Scrolls the transcript so the named row starts exactly at the viewport top. */
async function scrollRecordToTop(page: Page, text: string): Promise<void> {
  await page.evaluate((wanted) => {
    const container = document.querySelector<HTMLElement>(
      'section[aria-label="Supervisor conversation"]',
    );
    if (container === null) throw new Error('no supervisor transcript');
    const row = [...container.querySelectorAll<HTMLElement>('article.conversation__message')].find(
      (candidate) => candidate.querySelector('p')?.textContent === wanted,
    );
    if (row === undefined) throw new Error(`no transcript row ${wanted}`);
    container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top;
  }, text);
}

/** Polls until the first visible row reads the same twice running, then returns it. */
async function settledVisibleRecord(page: Page): Promise<VisibleRecord> {
  let previous: VisibleRecord | null = null;
  let settled: VisibleRecord | null = null;
  await waitFor(
    async () => {
      const current = await firstVisibleRecord(page);
      if (
        current !== null &&
        previous !== null &&
        current.text === previous.text &&
        current.offset === previous.offset
      ) {
        settled = current;
        return true;
      }
      previous = current;
      return false;
    },
    'the transcript to settle on one first visible row',
    15_000,
    300,
  );
  return settled!;
}

/** Commits four changes across the feature's two worktrees on its branch. */
function seedChanges(world: JourneyWorld, featureId: string): Record<string, string> {
  const worktrees = parseFeatureRepos(fs.readFileSync(featureYamlPath(world, featureId), 'utf8'));
  const api = worktrees[API_REPO];
  const web = worktrees[WEB_REPO];
  if (api === undefined || web === undefined) {
    throw new Error(`feature worktrees missing: ${JSON.stringify(worktrees)}`);
  }
  const write = (root: string, relPath: string, content: string): void => {
    const target = path.join(root, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  write(api, 'README.md', `# ${API_REPO}\n\nThe first inspected file changed.\n`);
  write(api, 'src/routes.ts', 'export const continuityRoutes = 2;\n');
  // An uninspected neighbour sorts first, so the third file is never the default.
  write(web, 'docs/guide.md', '# Guide\n\nAn uninspected neighbour.\n');
  // Long and wide enough to scroll the third comparison in both axes.
  const filler = Array.from(
    { length: 160 },
    (_, index) =>
      `export const continuityRow${index} = '${'wide '.repeat(index % 7 === 0 ? 60 : 2)}';`,
  );
  write(web, 'src/page.tsx', `${THIRD_FILE_LINE}\n${filler.join('\n')}\n`);
  for (const root of [api, web]) {
    git(root, 'add', '-A');
    git(root, 'commit', '-m', 'Continuity fixture changes');
  }
  return worktrees;
}

test('one Back resumes the Supervisor draft and reading place after a followed request, one Forward the third comparison', async ({}, testInfo) => {
  test.setTimeout(480_000);
  const transcript = new Transcript(
    'interruption-continuity-keyboard',
    'Interruption continuity — keyboard journey across a followed request',
  );
  const world = createWorld('interruption-continuity-keyboard', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    // Real blocking-control requests from a real feature session.
    attentionProvider: true,
  });
  createRepo(world, API_REPO, { commit: true });
  createRepo(world, WEB_REPO, { commit: true });
  const conversationId = seedSupervisorConversation(world, SEEDED_RECORDS);
  transcript.json('seeded Supervisor conversation', { conversationId, records: SEEDED_RECORDS });
  let handle: AppHandle | null = null;
  let failed = true;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'interruption-continuity-keyboard' });
    const page = handle.page;
    await expect(page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });

    transcript.section('Another feature exists, with committed changes in two repositories');
    const cockpit = await createFeatureViaForm(handle, {
      name: FEATURE_NAME,
      description: 'Raises a real permission request while the Supervisor is being drafted.',
      repoPatterns: [new RegExp(API_REPO), new RegExp(WEB_REPO)],
      waitForReady: true,
    });
    const featureId = await findFeatureId(handle, FEATURE_NAME);
    transcript.json('feature worktrees', seedChanges(world, featureId));
    transcript.step('feature created and set up; four files committed on its branch');

    transcript.section('Reading an older Supervisor message with a multiline draft selected');
    await supervisorRow(page).click();
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await expect(
      page
        .getByRole('region', { name: 'Supervisor conversation' })
        .getByText(seededSupervisorAnswer(SEEDED_RECORDS / 2), { exact: true }),
    ).toBeInViewport({ timeout: 60_000 });
    await scrollRecordToTop(page, OLDER_RECORD);
    const readingPlace = await settledVisibleRecord(page);
    expect(readingPlace.text).toBe(OLDER_RECORD);
    transcript.json('visible record while reading', readingPlace);

    const composer = supervisorComposer(page);
    await composer.click();
    for (const [index, line] of DRAFT_LINES.entries()) {
      if (index > 0) await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(line);
    }
    // Caret to the end of the second line, then select backwards to "this".
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    for (let step = 0; step < SELECTION.end - SELECTION.start; step += 1) {
      await page.keyboard.press('Shift+ArrowLeft');
    }
    const drafted: ComposerState = {
      value: DRAFT,
      start: SELECTION.start,
      end: SELECTION.end,
      direction: SELECTION.direction,
      focused: true,
    };
    expect(await composerState(page)).toEqual(drafted);
    // Typing must not have moved the reader.
    expect(await settledVisibleRecord(page)).toEqual(readingPlace);
    await evidenceShot(handle, 'continuity-draft-selected');
    transcript.step(
      `typed a ${DRAFT_LINES.length}-line draft and selected [${SELECTION.start}, ${SELECTION.end}) backward while "${OLDER_RECORD}" leads the view`,
    );

    transcript.section('Another feature’s request arrives quietly');
    await serverRequest(world, 'POST', `/api/v1/features/${featureId}/actions/start`, {});
    const arrived = await waitForAttention(
      page,
      (items) => items.some((item) => item.id === 'perm-allow-once'),
      'the feature permission request to reach the attention snapshot',
    );
    transcript.json(
      'arrived attention item',
      arrived.find((item) => item.id === 'perm-allow-once'),
    );
    await expect(attentionBell(page)).toHaveAccessibleName(/Attention inbox, [1-9]\d* pending/, {
      timeout: 30_000,
    });
    // Nothing moved: the same page, draft, range, direction, focus and record.
    await expect(supervisorRow(page)).toHaveAttribute('aria-selected', 'true');
    await expect(supervisorPage(page)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await composerState(page)).toEqual(drafted);
    expect(await settledVisibleRecord(page)).toEqual(readingPlace);
    await evidenceShot(handle, 'continuity-request-arrived-quietly');
    transcript.step('the request raised the inbox count only: focus, selection and view held');

    transcript.section('The request is followed from the inbox and answered');
    await attentionBell(page).click();
    const inbox = page.getByRole('complementary', { name: 'Attention inbox' });
    await expect(inbox).toBeVisible();
    const item = inbox.getByRole('button', { name: /Permission/ }).first();
    await expect(item).toBeVisible();
    // A feature-owned item jumps to its feature; an unowned one expands in place.
    const expandable = (await item.getAttribute('aria-expanded')) !== null;
    transcript.json('inbox item routing', { expandable });
    expect(expandable, 'a feature request is followed to its feature, not answered blind').toBe(
      false,
    );
    await item.click();
    await expect(inbox).toHaveCount(0);
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    const request = page.getByRole('region', { name: 'Agent request' }).last();
    await expect(request).toBeVisible({ timeout: 30_000 });
    await expect(request.getByText(/printf allow-once/).first()).toBeVisible();
    await evidenceShot(handle, 'continuity-request-followed');
    await request.getByRole('button', { name: 'Allow once', exact: true }).click();
    await waitForProviderLog(world, 'response:perm-allow-once:');
    await waitForAttention(
      page,
      (items) => !items.some((candidate) => candidate.id === 'perm-allow-once'),
      'the answered request to leave the attention snapshot',
      30_000,
    );
    // History holds while the preview dialog is open; closing it frees it.
    const preview = page.getByRole('dialog', { name: 'Live agent preview' });
    if (await preview.isVisible()) {
      await expect(historyButton(page, 'Back')).toHaveAttribute(
        'title',
        'Close the open dialog first',
      );
      await preview.getByRole('button', { name: 'Close live preview' }).click();
      await expect(preview).toHaveCount(0);
    }
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    transcript.step('followed from the inbox to the feature and answered Allow once');

    // The fixture session keeps raising requests and stays running: the
    // comparison is read while the work continues, never by stopping it.
    const workingStatus = (await page.evaluate((id) => window.agentico.getFeature(id), featureId))
      .status;
    expect(RUNNING_STATUSES).toContain(workingStatus);
    transcript.step(`the feature is still at work (${workingStatus}) while Changes is read`);

    transcript.section(
      'Three files inspected in the feature’s Changes view, across repositories, while work continues',
    );
    const changesTab = cockpit.getByRole('tab', { name: 'Changes', exact: true });
    await expect(changesTab).toBeEnabled({ timeout: 60_000 });
    await changesTab.click();
    await expect(changesTab).toHaveAttribute('aria-selected', 'true');
    const changes = cockpit.getByRole('region', { name: 'Changes', exact: true });
    await expect(changes).toBeVisible({ timeout: 30_000 });
    const repositories = changes.getByRole('tablist', { name: 'Repositories' });
    const files = changes.getByRole('complementary', { name: 'Changed files' });
    const inspect = async (repo: string, file: string): Promise<void> => {
      const tab = repositories.getByRole('tab', { name: new RegExp(repo) });
      if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await files.getByRole('button', { name: new RegExp(file.replaceAll('.', '\\.')) }).click();
      await expect(changes.getByRole('region', { name: `Changes in ${file}` })).toBeVisible({
        timeout: 30_000,
      });
    };
    await inspect(API_REPO, 'README.md');
    await inspect(API_REPO, 'src/routes.ts');
    await inspect(WEB_REPO, 'src/page.tsx');
    const thirdDiff = changes.getByRole('region', { name: 'Changes in src/page.tsx' });
    await expect(thirdDiff).toContainText(THIRD_FILE_LINE);
    // Scroll the third patch in both axes; the place is remembered on scroll.
    await thirdDiff.evaluate((element) => {
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2);
      element.scrollLeft = Math.min(240, element.scrollWidth - element.clientWidth);
      element.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const thirdOffsets = await thirdDiff.evaluate((element) => ({
      top: Math.round(element.scrollTop),
      left: Math.round(element.scrollLeft),
    }));
    expect(thirdOffsets.top, 'the third patch scrolls vertically').toBeGreaterThan(0);
    expect(thirdOffsets.left, 'the third patch scrolls horizontally').toBeGreaterThan(0);
    await page.waitForTimeout(400);
    transcript.json('third patch offsets', thirdOffsets);
    await evidenceShot(handle, 'continuity-changes-third-file');
    transcript.step(
      `inspected ${API_REPO}/README.md, ${API_REPO}/src/routes.ts, then ${WEB_REPO}/src/page.tsx`,
    );

    transcript.section('One Back key resumes the Supervisor exactly');
    await page.keyboard.press(BACK_KEY);
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await expect(supervisorRow(page)).toHaveAttribute('aria-selected', 'true');
    // Exactly one stop: the feature is both behind and ahead.
    await expectHistoryTitles(page, `Back to ${FEATURE_NAME}`, `Forward to ${FEATURE_NAME}`);
    await expect(composer).toHaveValue(DRAFT);
    await expect(composer).toBeFocused();
    await expect.poll(() => composerState(page)).toEqual(drafted);
    await expect.poll(() => firstVisibleRecord(page), { timeout: 30_000 }).toEqual(readingPlace);
    await evidenceShot(handle, 'continuity-back-supervisor-restored');
    transcript.step(
      'one Back: draft, backward range, composer focus and the visible record all came back',
    );

    transcript.section('One Forward key reopens the third comparison');
    await page.keyboard.press(FORWARD_KEY);
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    await expect(changesTab).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await expect(repositories.getByRole('tab', { name: new RegExp(WEB_REPO) })).toHaveAttribute(
      'aria-selected',
      'true',
      { timeout: 30_000 },
    );
    await expect(thirdDiff).toBeVisible({ timeout: 30_000 });
    await expect(thirdDiff).toContainText(THIRD_FILE_LINE);
    await expect
      .poll(
        () =>
          thirdDiff.evaluate((element) => ({
            top: Math.round(element.scrollTop),
            left: Math.round(element.scrollLeft),
          })),
        { timeout: 15_000 },
      )
      .toEqual(thirdOffsets);
    await evidenceShot(handle, 'continuity-forward-third-file');
    transcript.step(`one Forward: ${WEB_REPO}/src/page.tsx is the open comparison again`);

    transcript.section('Native Navigate ▸ Back / Forward clicks each move one stop');
    await clickHistoryMenuItem(handle, 'global.back');
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await expectHistoryTitles(page, `Back to ${FEATURE_NAME}`, `Forward to ${FEATURE_NAME}`);
    await expect(composer).toHaveValue(DRAFT);
    await expect.poll(() => composerState(page)).toEqual(drafted);
    await evidenceShot(handle, 'continuity-menu-back');
    await clickHistoryMenuItem(handle, 'global.forward');
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    await expect(thirdDiff).toBeVisible({ timeout: 30_000 });
    await evidenceShot(handle, 'continuity-menu-forward');
    transcript.step('menu Back and menu Forward each moved exactly one stop');

    transcript.section('A same-feature request taken from Changes, answered, then Return to diff');
    await expect(changesTab).toHaveAttribute('aria-selected', 'true');
    await waitForAttention(
      page,
      (items) => items.some((candidate) => candidate.id === 'perm-stale'),
      'the next fixture request to wait while Changes is open',
    );
    // Its arrival is quiet: the comparison stays where it was.
    await expect(thirdDiff).toBeVisible();
    await attentionBell(page).click();
    const nextInbox = page.getByRole('complementary', { name: 'Attention inbox' });
    await nextInbox
      .getByRole('button', { name: /Permission/ })
      .first()
      .click();
    const nextRequest = page.getByRole('region', { name: 'Agent request' }).last();
    await expect(nextRequest.getByText(/printf stale-resolution/).first()).toBeVisible({
      timeout: 30_000,
    });
    await nextRequest.getByRole('button', { name: 'Allow once', exact: true }).click();
    await waitForProviderLog(world, 'response:perm-stale:');
    // Offered beside the next request on the same owner; never automatic.
    const returnToDiff = page.getByRole('button', { name: 'Return to diff' });
    await expect(returnToDiff).toBeVisible({ timeout: 30_000 });
    await expect(changesTab).not.toHaveAttribute('aria-selected', 'true');
    await evidenceShot(handle, 'continuity-return-to-diff-offered');
    await returnToDiff.click();
    await expect(changesTab).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await expect(thirdDiff).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        () =>
          thirdDiff.evaluate((element) => ({
            top: Math.round(element.scrollTop),
            left: Math.round(element.scrollLeft),
          })),
        { timeout: 15_000 },
      )
      .toEqual(thirdOffsets);
    await expect(returnToDiff).toHaveCount(0);
    // Neither history direction moved.
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    await evidenceShot(handle, 'continuity-return-to-diff');
    transcript.step('answered perm-stale; Return to diff reopened the third comparison in place');

    // Nothing was ever sent from the draft.
    const sent = await page.evaluate(() => window.agentico.getSupervisorTranscript({}));
    expect(JSON.stringify(sent)).not.toContain(DRAFT_LINES[1]);
    transcript.step('journey complete; the draft was never sent');
    failed = false;
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, 'interruption-continuity-keyboard');
      if (failed) await evidenceShot(handle, 'continuity-keyboard-failure').catch(() => {});
    }
    transcript.codeBlock('provider log', readProviderLog(world), 80);
    transcript.write(testInfo);
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcessesEventually(world);
    destroyWorld(world);
  }
});

// --- Journey 2 ---------------------------------------------------------------

const REVIEW_FEATURE = 'Continuity Review';
const CONCURRENT_LINE = 'Concurrent server revision.';

interface EditorPosition {
  lineNumber: number;
  column: number;
}

interface EditorState {
  value: string;
  caret: EditorPosition | null;
  end: EditorPosition | null;
  focused: boolean;
}

/** The review draft's Monaco state: text, caret, document end and text focus. */
function reviewEditorState(page: Page): Promise<EditorState | null> {
  return page.evaluate(() => {
    interface Position {
      lineNumber: number;
      column: number;
    }
    interface CodeEditor {
      getValue(): string;
      getPosition(): Position | null;
      hasTextFocus(): boolean;
      getModel(): { getFullModelRange(): { getEndPosition(): Position } } | null;
    }
    interface Fiber {
      memoizedState: unknown;
      return: Fiber | null;
    }
    // The packaged renderer exposes no Monaco global, so the live instance is
    // read from the hook refs of the component that created it: the nearest
    // React fiber above the editor's host element holding an editor ref.
    const instanceFor = (node: Element): CodeEditor | null => {
      const host = node.parentElement as (HTMLElement & Record<string, unknown>) | null;
      if (host === null) return null;
      const key = Object.keys(host).find((name) => name.startsWith('__reactFiber$'));
      let fiber = (key === undefined ? null : host[key]) as Fiber | null;
      while (fiber !== null) {
        let hook = fiber.memoizedState as { memoizedState: unknown; next: unknown } | null;
        while (hook !== null && typeof hook === 'object' && 'next' in hook) {
          const ref = hook.memoizedState as { current?: { getValue?: unknown } } | null;
          if (typeof ref?.current?.getValue === 'function') return ref.current as CodeEditor;
          hook = hook.next as typeof hook;
        }
        fiber = fiber.return;
      }
      return null;
    };
    // The review buffer, never one side of the reconcile diff.
    const node = [...document.querySelectorAll('.monaco-editor')].find(
      (candidate) => candidate.isConnected && candidate.closest('.review-doc__diff') === null,
    );
    const editor = node === undefined ? null : instanceFor(node);
    if (editor === null) return null;
    const caret = editor.getPosition();
    const end = editor.getModel()?.getFullModelRange().getEndPosition() ?? null;
    return {
      value: editor.getValue(),
      caret: caret === null ? null : { lineNumber: caret.lineNumber, column: caret.column },
      end: end === null ? null : { lineNumber: end.lineNumber, column: end.column },
      focused: editor.hasTextFocus(),
    };
  });
}

/** The editor shows exactly `value`, the caret right after its last character. */
async function expectEditorAt(page: Page, value: string, focused: boolean): Promise<void> {
  await expect(page.getByLabel('Review editor')).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(async () => (await reviewEditorState(page))?.value, { timeout: 30_000 })
    .toBe(value);
  const state = await reviewEditorState(page);
  expect(state?.caret, 'the caret sits right after the last typed character').toEqual(state?.end);
  if (focused) {
    await expect
      .poll(async () => (await reviewEditorState(page))?.focused, { timeout: 15_000 })
      .toBe(true);
  }
}

/** Puts the caret at the end of the draft and types one real character. */
async function typeAtEnd(page: Page, character: string): Promise<void> {
  if ((await reviewEditorState(page))?.focused !== true) {
    await page.getByLabel('Review draft').click({ force: true });
  }
  await page.keyboard.press('Control+End');
  await page.keyboard.type(character);
}

function readReviewSession(page: Page, featureId: string) {
  return page.evaluate((id) => window.agentico.readReview({ featureId: id }), featureId);
}

test('a review keystroke survives an immediate Back, a concurrent revision and a reload', async ({}, testInfo) => {
  test.setTimeout(360_000);
  const transcript = new Transcript(
    'interruption-continuity-review',
    'Interruption continuity — review draft across Back, a concurrent revision and reload',
  );
  const world = createWorld('interruption-continuity-review', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'continuity-review-lab', { commit: true });
  let handle: AppHandle | null = null;
  let failed = true;

  try {
    handle = await launchApp(world, testInfo, {
      traceName: 'interruption-continuity-review-create',
    });
    await createFeatureViaForm(handle, {
      name: REVIEW_FEATURE,
      description: 'A real plan review for the interruption journey.',
      repoPatterns: [/continuity-review-lab/],
    });
    const featureId = await findFeatureId(handle, REVIEW_FEATURE);
    await closeApp(handle);
    handle = null;
    await assertNoLeakedProcessesEventually(world);
    seedPlanReview(world, featureId);
    transcript.step('feature created, app closed, plan review seeded on disk');

    handle = await launchApp(world, testInfo, { traceName: 'interruption-continuity-review' });
    const page = handle.page;
    const featureRow = page.getByRole('option', { name: new RegExp(REVIEW_FEATURE) });
    await expect(featureRow).toBeVisible({ timeout: 60_000 });
    await supervisorRow(page).click();
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await featureRow.click();
    await expect(page.getByLabel('Review editor')).toBeVisible({ timeout: 30_000 });
    // A new app process starts on the Supervisor, so the history is [Supervisor, review].
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    // With no local text the document opens in Preview; Edit loads the editor.
    await showReviewEditor(page);
    await expect
      .poll(async () => (await reviewEditorState(page))?.value ?? '', { timeout: 30_000 })
      .not.toBe('');
    const serverText = (await reviewEditorState(page))!.value;

    transcript.section('A real keystroke, then Back at once; Forward returns it exactly');
    await typeAtEnd(page, 'Q');
    await historyButton(page, 'Back').click();
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await expectHistoryTitles(page, 'Nothing to go back to', `Forward to ${REVIEW_FEATURE}`);
    await page.keyboard.press(FORWARD_KEY);
    let mine = `${serverText}Q`;
    await expectEditorAt(page, mine, true);
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    await evidenceShot(handle, 'continuity-review-keystroke-returned');
    transcript.step('the last character, the caret after it and editor focus came back');

    transcript.section('A concurrent server revision made while away is reconciled on return');
    await typeAtEnd(page, 'W');
    mine = `${mine}W`;
    // Leave through the native menu this time, still without waiting for disk.
    await clickHistoryMenuItem(handle, 'global.back');
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    const session = await readReviewSession(page, featureId);
    await serverRequest(
      world,
      'PUT',
      `/api/v1/features/${featureId}/reviews/${session.reviewId}/draft`,
      { base_revision: session.draftRevision, text: `${session.text}\n${CONCURRENT_LINE}\n` },
    );
    transcript.json('concurrent revision', {
      baseRevision: session.draftRevision,
      appended: CONCURRENT_LINE,
    });
    await page.keyboard.press(FORWARD_KEY);
    const reconcile = page.getByLabel('Reconcile stale review draft');
    await expect(reconcile).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByText('Your unsaved draft needs reconciliation with a newer server draft.'),
    ).toBeVisible();
    for (const choice of ['Cancel', 'Take server draft', 'Keep mine', 'Replace server']) {
      await expect(reconcile.getByRole('button', { name: choice, exact: true })).toBeEnabled();
    }
    await evidenceShot(handle, 'continuity-review-reconcile');
    await reconcile.getByRole('button', { name: 'Keep mine', exact: true }).click();
    await expect(reconcile).toHaveCount(0);
    await expectEditorAt(page, mine, false);
    await page.getByRole('button', { name: 'Save draft' }).click();
    // Kept text replaces a newer server draft only with consent that names it.
    const overwrite = page.getByRole('alertdialog', { name: 'Save over the newer server draft?' });
    await expect(overwrite.getByLabel('Server text that will be replaced')).toContainText(
      CONCURRENT_LINE,
    );
    await overwrite.getByRole('button', { name: 'Save and replace' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved to the server.' })).toBeVisible({
      timeout: 30_000,
    });
    expect((await readReviewSession(page, featureId)).text).toBe(mine);
    await evidenceShot(handle, 'continuity-review-kept-mine');
    transcript.step('the newer server draft was offered explicitly; keeping mine saved it whole');

    transcript.section('A reload keeps history and the unsaved draft');
    await typeAtEnd(page, 'R');
    mine = `${mine}R`;
    await page.reload();
    await expectEditorAt(page, mine, false);
    await expect(page.getByText('Unsaved changes restored.', { exact: true })).toBeVisible();
    await expectHistoryTitles(page, 'Back to Supervisor', 'Nothing to go forward to');
    await evidenceShot(handle, 'continuity-review-after-reload');
    await historyButton(page, 'Back').click();
    await expect(supervisorPage(page)).toBeVisible({ timeout: 30_000 });
    await expectHistoryTitles(page, 'Nothing to go back to', `Forward to ${REVIEW_FEATURE}`);
    await page.keyboard.press(FORWARD_KEY);
    await expectEditorAt(page, mine, false);
    transcript.step('after reload: same destination, same Back/Forward stops, same unsaved text');

    persistAppLogs(handle, 'interruption-continuity-review-app-server');
    failed = false;
  } finally {
    if (handle !== null && failed) {
      persistAppLogs(handle, 'interruption-continuity-review-app-server');
      await evidenceShot(handle, 'continuity-review-failure').catch(() => {});
    }
    transcript.write(testInfo);
    if (handle !== null) await closeApp(handle).catch(() => {});
    await assertNoLeakedProcessesEventually(world);
    destroyWorld(world);
  }
});
