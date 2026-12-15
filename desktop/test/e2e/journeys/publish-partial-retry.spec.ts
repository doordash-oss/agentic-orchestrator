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
 * Packaged publish partial retry journey: exercises the real publish mutation
 * against hermetic fixture repositories, pushes to local bare origins while a
 * journey-owned fake GitHub API rejects publish-web's first pull-request
 * creation, and verifies — mostly from the keyboard — the delivery summary,
 * the Publish review (selection subtotal, narrative, commit consent), a mixed
 * result (one pull request opened, one branch pushed without a pull request),
 * the repository-owned failure on the summary and in the inspector, and a
 * single-repository "Retry publish <repo>" review that publishes only the
 * failed repository without republishing the confirmed success.
 */
import fs from 'node:fs';
import http from 'node:http';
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
import { findFeatureId } from '../helpers/reviewHelpers';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  git,
  processAlive,
  readDiscovery,
  waitFor,
  type JourneyWorld,
} from '../helpers/world';
import {
  activeRunYamlPath,
  clearRunFailures,
  featureYamlPath,
  parseFeatureRepos,
  parseFeatureRepoSources,
  replaceTopLevelBlock,
  setRepoPublishable,
  upsertYamlScalar,
  writeWorktreeChange,
  type CompletionWorktrees,
} from '../helpers/completionFixture';

interface PublishFixture extends CompletionWorktrees {
  origins: Record<string, string>;
}

interface FakePublishGitHubApi {
  server: http.Server;
  /** Pull-request creations the fake API received, per repository. */
  creations: Map<string, number>;
}

/** The repository whose first pull-request creation the fake API rejects. */
const FAILING_REPO = 'publish-web';

/**
 * Starts the journey-owned fake GitHub API the publish flow talks to through
 * AGENTICO_GITHUB_API_BASE. It answers each repository's default-branch
 * lookup, rejects publish-web's first pull-request creation with a 502 and
 * accepts every other one with a fixture URL. No git traffic reaches it: each
 * repository's remote is split per worktree (see seedPublishFixture) so
 * pushes and remote inspection stay on the local bare origin.
 */
function startFakePublishGitHubApi(): Promise<FakePublishGitHubApi> {
  const creations = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0]!;
    const create = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(url);
    if (req.method === 'POST' && create !== null) {
      const repo = create[2]!;
      const count = (creations.get(repo) ?? 0) + 1;
      creations.set(repo, count);
      if (repo === FAILING_REPO && count === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: 'fake GitHub API rejected the first pull-request creation',
          }),
        );
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          html_url: `https://github.example/${create[1]}/${repo}/pull/9`,
          number: 9,
        }),
      );
      return;
    }
    const repoInfo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url);
    if (req.method === 'GET' && repoInfo !== null) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ default_branch: 'main' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `unexpected path: ${url}` }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, creations }));
  });
}

function serverBaseUrl(server: http.Server): string {
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('fake GitHub API server is not listening on an inet addr');
  }
  return `http://127.0.0.1:${addr.port}`;
}

/**
 * A delivery evidence capture with the pointer parked in the window's lower
 * corner, so a sidebar hover card left by the last click does not cover the
 * view being recorded.
 */
async function deliveryShot(handle: AppHandle, name: string): Promise<void> {
  const corner = await handle.page.evaluate(() => [window.innerWidth - 4, window.innerHeight - 4]);
  await handle.page.mouse.move(corner[0]!, corner[1]!);
  await evidenceShot(handle, name);
}

test('packaged publish partial retry: mixed result, repository-owned failure, and one-repository retry', async ({}, testInfo) => {
  test.setTimeout(300_000);
  const transcript = new Transcript('publish-partial-retry', 'Publish partial retry journey');
  const world = createWorld('publish-partial-retry', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'publish-api', { commit: true });
  createRepo(world, 'publish-web', { commit: true });
  createRepo(world, 'local-only', { commit: true });

  const featureName = `PublishRetry ${Math.random().toString(16).slice(2, 8)}`;
  let handle: AppHandle | null = null;
  let seeded: PublishFixture | null = null;
  let fakeGitHub: FakePublishGitHubApi | null = null;

  try {
    transcript.section('Create feature through packaged UI');
    handle = await launchApp(world, testInfo, { traceName: 'publish-retry-create' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    await createFeatureViaForm(handle, {
      name: featureName,
      description: 'publish partial retry fixture',
      repoPatterns: [/publish-api/, /publish-web/, /local-only/],
      waitForReady: true,
    });
    const featureId = await findFeatureId(handle, featureName);
    transcript.step(`created feature \`${featureName}\` (${featureId}) and reached Ready`);

    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `app-owned server ${discovery.pid} to stop before seeding`,
        15_000,
      );
    }

    transcript.section('Seed publish fixture, start the fake GitHub API, and relaunch against it');
    fakeGitHub = await startFakePublishGitHubApi();
    const creations = fakeGitHub.creations;
    const apiBase = serverBaseUrl(fakeGitHub.server);
    transcript.step(`fake GitHub API listening at \`${apiBase}\``);
    seeded = seedPublishFixture(world, featureId);
    transcript.json('seeded worktrees', seeded.worktrees);

    transcript.section('Relaunch and read the delivery summary');
    handle = await launchApp(world, testInfo, {
      traceName: 'publish-partial-retry',
      env: { AGENTICO_GITHUB_API_BASE: apiBase },
    });
    const page = handle.page;
    const cockpit = await openCompletion(handle, featureName);
    const summary = page.getByRole('region', { name: 'Feature aftercare' });
    await expect(
      summary.getByRole('heading', { level: 2, name: 'The work is ready to go out' }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(summary.getByText(/^Run #\d+ /)).toContainText('2 repositories still to deliver');
    const verbs = summary.getByRole('group', { name: 'Delivery actions' });
    const publishVerb = verbs.getByRole('button', { name: 'Publish', exact: true });
    await expect(publishVerb).toBeEnabled({ timeout: 30_000 });
    // A publishable feature cannot merge locally; the reason is visible text
    // linked to the native-disabled control.
    const mergeVerb = verbs.getByRole('button', { name: 'Merge', exact: true });
    await expect(mergeVerb).toBeDisabled();
    await expect(mergeVerb).toHaveAccessibleDescription(/only available for local-only features/);
    await expect(verbs.getByText(/only available for local-only features/)).toBeVisible();
    await expect(verbs.getByRole('button', { name: 'Clean up', exact: true })).toBeEnabled();
    // Wide window during aftercare: delivery verbs live on the summary, not in the toolbar.
    const toolbar = page.getByRole('group', { name: 'Feature actions' });
    await expect(toolbar.getByRole('button', { name: 'Publish', exact: true })).toHaveCount(0);
    await expect(toolbar.getByLabel('Delivery', { exact: true })).toHaveCount(0);
    const firstDelivery = summary.getByRole('list', { name: 'First delivery' });
    await expect(firstDelivery.getByText('publish-api', { exact: true })).toBeVisible();
    await expect(firstDelivery.getByText('publish-web', { exact: true })).toBeVisible();
    const followUps = summary.getByRole('region', { name: 'Follow-up actions' });
    await expect(followUps.getByRole('button', { name: /Start rebase pass/ })).toBeVisible();
    await deliveryShot(handle, 'delivery-packaged-summary-ready');
    transcript.step('summary leads with the outstanding repositories and one primary Publish');

    transcript.section('Inspect repository scope and diffs');
    await cockpit.getByRole('button', { name: 'View changes', exact: true }).click();
    const changesModal = page.getByRole('dialog', { name: 'Feature changes' });
    const changes = changesModal.getByRole('region', { name: 'Changes', exact: true });
    await expect(changes).toBeVisible({ timeout: 15_000 });
    await expect(changes.getByRole('tab', { name: /publish-api/ })).toBeVisible();
    await expect(changes.getByRole('tab', { name: /publish-web/ })).toBeVisible();
    await expect(changes.getByRole('tab', { name: /local-only/ })).toBeVisible();

    const preflightSnapshot = await page.evaluate(
      (id) => window.agentico.preflightCompletion({ featureId: id }),
      featureId,
    );
    transcript.json('preflightCompletion response', preflightSnapshot);
    await changesModal.getByRole('button', { name: 'Close' }).click();
    await expect(changesModal).toHaveCount(0);

    transcript.section('Open Publish from the keyboard and review the scope');
    await activate(page, publishVerb);
    const publishModal = page.getByRole('dialog', { name: 'Publish reviewed changes' });
    await expect(publishModal).toBeVisible();
    await expect(publishModal.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const newPullRequests = publishModal.getByRole('region', { name: 'New pull requests' });
    const apiBox = newPullRequests.getByRole('checkbox', { name: 'publish-api' });
    const webBox = newPullRequests.getByRole('checkbox', { name: 'publish-web' });
    await expect(apiBox).toBeChecked({ timeout: 15_000 });
    await expect(webBox).toBeChecked();
    const notIncluded = publishModal.getByRole('region', { name: 'Not in this publish' });
    await expect(notIncluded.getByText('local-only', { exact: true })).toBeVisible();
    await expect(notIncluded.getByText('No changes from this feature')).toBeVisible();
    await expect(publishModal.getByRole('checkbox', { name: 'local-only' })).toHaveCount(0);
    await expect(publishModal.getByText('2 selected · 2 new pull requests')).toBeVisible();

    // A partial selection recomputes the subtotal and the narrative's scope.
    await apiBox.focus();
    await page.keyboard.press('Space');
    await expect(apiBox).not.toBeChecked();
    await expect(publishModal.getByText('1 selected · 1 new pull request')).toBeVisible();
    await expect(publishModal.getByText('Used for publish-web.')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(apiBox).toBeChecked();
    await expect(publishModal.getByText('2 selected · 2 new pull requests')).toBeVisible();
    transcript.step('a partial selection showed its own subtotal; both repositories reselected');

    const narrative = publishModal.getByRole('region', { name: 'Pull request text' });
    await activate(page, narrative.getByRole('button', { name: 'Generate narrative' }));
    await expect(narrative.getByRole('textbox', { name: 'PR title' })).not.toHaveValue('', {
      timeout: 30_000,
    });
    await expect(narrative.getByPlaceholder('Enter PR description')).not.toHaveValue('');
    await deliveryShot(handle, 'delivery-packaged-publish-review');
    transcript.step('generated the pull-request narrative for the selected new pull requests');

    // The server omits a clean worktree's `pending_dirty: false` (and cannot
    // measure one before the first push), so Publish asks for consent first
    // and moves focus to it.
    const dirty = publishModal.getByRole('region', { name: 'Uncommitted changes' });
    const consent = dirty.getByRole('checkbox', { name: 'Commit uncommitted files' });
    await expect(consent).not.toBeChecked();
    const publishButton = publishModal.getByRole('button', { name: 'Publish', exact: true });
    await activate(page, publishButton);
    await expect(consent).toBeFocused();
    await expect(dirty.getByText('Confirm committing these files to publish.')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(consent).toBeChecked();
    expect(creations.size).toBe(0);
    await deliveryShot(handle, 'delivery-packaged-publish-consent');
    transcript.step('Publish asked for consent before committing unverified files');

    transcript.section('Publish and read the mixed result');
    await activate(page, publishButton);
    const results = publishModal.getByRole('region', { name: 'Publish results' });
    await expect(results).toBeVisible({ timeout: 60_000 });
    const apiResult = results.getByRole('listitem').filter({ hasText: 'publish-api' });
    const webResult = results.getByRole('listitem').filter({ hasText: 'publish-web' });
    await expect(apiResult.getByText('Pull request opened')).toBeVisible();
    await expect(
      apiResult.getByRole('button', { name: 'Open pull request for publish-api' }),
    ).toBeVisible();
    await expect(webResult.getByText('Branch pushed, pull request not created')).toBeVisible();
    await expect(webResult.getByText('Needs your action')).toBeVisible();
    await expect(webResult.getByText('publish_pull_request_failed')).toBeVisible();
    await expect(webResult.getByText('Pull-request creation failed').first()).toBeVisible();
    // The raw server error (the fake API's 502) stays behind the Diagnostics disclosure.
    await webResult.getByText('Diagnostics').click();
    await expect(webResult).toContainText('502');
    await expect(publishModal.getByRole('button', { name: 'Close' })).toBeVisible();
    await expect(publishModal.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
    await expect(publishModal.getByRole('button', { name: 'Publish', exact: true })).toHaveCount(0);
    assertPublishedBranch(seeded, 'publish-api');
    assertPublishedBranch(seeded, 'publish-web');
    expect(Object.fromEntries(creations)).toEqual({ 'publish-api': 1, 'publish-web': 1 });
    await deliveryShot(handle, 'delivery-packaged-publish-partial-result');
    transcript.step('publish-api opened its pull request; publish-web pushed without one');

    transcript.section('Retry publish-web opens a single-repository review');
    await activate(page, webResult.getByRole('button', { name: 'Retry publish publish-web' }));
    const retryModal = page.getByRole('dialog', { name: 'Retry publish publish-web' });
    await expect(retryModal).toBeVisible();
    await expect(publishModal).toHaveCount(0);
    const retryScope = retryModal.getByRole('region', { name: 'Repository to retry' });
    await expect(retryScope.getByText('publish-web', { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      retryScope.getByText('Last attempt failed: Pull-request creation failed'),
    ).toBeVisible();
    await expect(retryModal.getByText('publish-api', { exact: true })).toHaveCount(0);
    await expect(
      retryModal.getByRole('button', { name: 'Retry publish', exact: true }),
    ).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(retryModal).toHaveCount(0);
    expect(Object.fromEntries(creations)).toEqual({ 'publish-api': 1, 'publish-web': 1 });
    transcript.step('the single-repository review cancelled with Escape; nothing was sent');

    transcript.section('The summary and the IPC snapshot carry the repository-owned failure');
    await expect(
      summary.getByRole('heading', { level: 2, name: 'Publishing publish-web failed' }),
    ).toBeVisible({ timeout: 30_000 });
    const attention = summary.getByRole('list', { name: 'Needs attention' });
    await expect(attention.getByRole('code').filter({ hasText: 'publish-web' })).toBeVisible();
    await expect(attention.getByText('Publishing publish-web failed')).toBeVisible();
    await expect(attention.getByRole('button', { name: 'Retry publish' })).toBeEnabled();
    await summary.getByText('1 delivered', { exact: true }).click();
    await expect(
      summary.getByRole('list', { name: 'Delivered' }).getByText('publish-api', { exact: true }),
    ).toBeVisible();
    const failedSnapshot = await page.evaluate((id) => window.agentico.getFeature(id), featureId);
    transcript.json('getFeature response after the mixed publish', failedSnapshot);
    const failedRepo = failedSnapshot.repoStatus?.find((repo) => repo.name === 'publish-web');
    expect(failedRepo?.error?.code).toBe('publish_pull_request_failed');
    expect(failedRepo?.error?.class).toBe('needs_action');
    expect(failedSnapshot.status).not.toBe('Failed');
    await deliveryShot(handle, 'delivery-packaged-summary-failed-repo');
    transcript.step('the failed repository leads the summary with its own Retry publish');

    transcript.section('The repository instrument links to the same single-repository review');
    await page.getByRole('button', { name: 'Toggle inspector' }).click();
    const instrument = page.getByRole('region', { name: 'Repository status' });
    await expect(instrument).toBeVisible();
    await expect(instrument.getByText('Pull-request creation failed')).toBeVisible();
    await expect(instrument.getByRole('alert')).toHaveCount(0);
    await instrument.getByRole('button', { name: 'Open publish' }).click();
    await expect(retryModal).toBeVisible();
    await expect(retryModal.getByRole('button', { name: 'Cancel' })).toBeFocused();

    transcript.section('Retry publishes only the failed repository');
    const retryText = retryModal.getByRole('region', { name: 'Pull request text' });
    const retryTitle = retryText.getByRole('textbox', { name: 'PR title' });
    await expect(retryTitle).toBeVisible({ timeout: 15_000 });
    await retryTitle.fill('Publish retry journey');
    await retryText
      .getByPlaceholder('Enter PR description')
      .fill('Single-repository retry after the owned failure.');
    const retryButton = retryModal.getByRole('button', { name: 'Retry publish', exact: true });
    // The pushed branch's clean worktree is not reported either (see above),
    // so the retry asks for the same consent before sending.
    const retryConsent = retryModal
      .getByRole('region', { name: 'Uncommitted changes' })
      .getByRole('checkbox', { name: 'Commit uncommitted files' });
    await activate(page, retryButton);
    await expect(retryConsent).toBeFocused();
    await page.keyboard.press('Space');
    await expect(retryConsent).toBeChecked();
    await deliveryShot(handle, 'delivery-packaged-publish-retry-review');
    expect(Object.fromEntries(creations)).toEqual({ 'publish-api': 1, 'publish-web': 1 });
    await activate(page, retryButton);
    await expect(retryModal).toHaveCount(0, { timeout: 60_000 });
    await expectAnnounced(page, 'Opened a pull request for publish-web.');
    const record = summary.locator('#delivery-step-0');
    await expect(record).toBeFocused({ timeout: 15_000 });
    await expect(record.getByRole('heading', { name: 'Published — record' })).toBeVisible();
    await expect(record.getByText('Opened a pull request.')).toBeVisible();
    await expect(record.getByText('publish-api', { exact: true })).toHaveCount(0);
    expect(Object.fromEntries(creations)).toEqual({ 'publish-api': 1, 'publish-web': 2 });
    assertPublishedBranch(seeded, 'publish-web');
    const retrySnapshot = await page.evaluate((id) => window.agentico.getFeature(id), featureId);
    transcript.json('getFeature response after the single-repository retry', retrySnapshot);
    const retryRepo = retrySnapshot.repoStatus?.find((repo) => repo.name === 'publish-web');
    expect(retryRepo?.error).toBeUndefined();
    expect(retryRepo?.prUrl).toBe('https://github.example/e2e/publish-web/pull/9');
    const apiRepo = retrySnapshot.repoStatus?.find((repo) => repo.name === 'publish-api');
    expect(apiRepo?.prUrl).toBe('https://github.example/e2e/publish-api/pull/9');
    await expect(summary.getByRole('list', { name: 'Needs attention' })).toHaveCount(0);
    await deliveryShot(handle, 'delivery-packaged-publish-retry-success-record');
    transcript.step('the retry published publish-web alone; publish-api was not republished');

    persistAppLogs(handle, 'publish-partial-retry-app-server');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    fakeGitHub?.server.close();
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

test('packaged publish existing pull-request updates omit title and narrative fields', async ({}, testInfo) => {
  test.setTimeout(300_000);
  const transcript = new Transcript(
    'publish-existing-pr-update',
    'Publish existing pull-request update journey',
  );
  const existingPrRepo = 'existing-pr-repo';
  const world = createWorld('publish-existing-pr-update', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, existingPrRepo, { commit: true });

  const featureName = `PublishExistingPR ${Math.random().toString(16).slice(2, 8)}`;
  let handle: AppHandle | null = null;
  let seeded: PublishFixture | null = null;

  try {
    transcript.section('Create feature through packaged UI');
    handle = await launchApp(world, testInfo, { traceName: 'publish-existing-pr-create' });
    await createFeatureViaForm(handle, {
      name: featureName,
      description: 'title-less existing pull-request update fixture',
      repoPatterns: [new RegExp(existingPrRepo)],
      waitForReady: true,
    });
    const featureId = await findFeatureId(handle, featureName);

    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `app-owned server ${discovery.pid} to stop before seeding`,
        15_000,
      );
    }

    transcript.section(
      'Seed a published pull-request branch, then add an unpublished local commit',
    );
    seeded = seedExistingPRUpdateFixture(world, featureId, existingPrRepo);
    transcript.json('seeded worktrees', seeded.worktrees);

    transcript.section('Publish the existing pull-request update through the packaged app');
    handle = await launchApp(world, testInfo, { traceName: 'publish-existing-pr-update' });
    const page = handle.page;
    await openCompletion(handle, featureName);
    const summary = page.getByRole('region', { name: 'Feature aftercare' });
    await expect(
      summary.getByRole('heading', { level: 2, name: 'New work is waiting to be delivered' }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      summary.getByRole('list', { name: 'Later work' }).getByText(existingPrRepo, { exact: true }),
    ).toBeVisible();
    const publishUpdates = summary
      .getByRole('group', { name: 'Delivery actions' })
      .getByRole('button', { name: 'Publish updates', exact: true });
    await expect(publishUpdates).toBeEnabled({ timeout: 30_000 });
    await activate(page, publishUpdates);

    const publishModal = page.getByRole('dialog', { name: 'Publish reviewed changes' });
    await expect(publishModal.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const updates = publishModal.getByRole('region', { name: 'Updates to open pull requests' });
    await expect(updates.getByRole('checkbox', { name: existingPrRepo })).toBeChecked({
      timeout: 15_000,
    });
    await expect(updates.getByText('1 commit', { exact: true })).toBeVisible();
    await expect(publishModal.getByText('1 selected · 1 update · 1 commit')).toBeVisible();
    await expect(publishModal.getByRole('region', { name: 'New pull requests' })).toHaveCount(0);
    await expect(publishModal.getByRole('region', { name: 'Pull request text' })).toHaveCount(0);
    await expect(publishModal.getByLabel('PR title')).toHaveCount(0);
    await expect(publishModal.getByLabel('PR body')).toHaveCount(0);
    await expect(publishModal.getByRole('button', { name: 'Generate narrative' })).toHaveCount(0);
    // The server omits a clean worktree's `pending_dirty: false`, so the sheet
    // cannot rule out uncommitted files and asks for consent.
    const consent = publishModal
      .getByRole('region', { name: 'Uncommitted changes' })
      .getByRole('checkbox', { name: 'Commit uncommitted files' });
    await expect(consent).not.toBeChecked();
    await consent.focus();
    await page.keyboard.press('Space');
    await expect(consent).toBeChecked();
    const confirm = publishModal.getByRole('button', { name: 'Publish updates', exact: true });
    await expect(confirm).toBeEnabled();
    await activate(page, confirm);

    // Full success closes the dialog, announces once and lands on the step record.
    await expect(publishModal).toHaveCount(0, { timeout: 60_000 });
    await expectAnnounced(page, `Updated ${existingPrRepo}.`);
    const record = summary.locator('#delivery-step-0');
    await expect(record).toBeFocused({ timeout: 15_000 });
    await expect(record.getByRole('heading', { name: 'Published updates — record' })).toBeVisible();
    await expect(record.getByText('Pushed updates to its pull request.')).toBeVisible();
    await expect(record.getByText(`Updated ${existingPrRepo}.`)).toBeVisible();
    assertPublishedBranch(seeded, existingPrRepo);
    await expect(summary.getByRole('list', { name: 'Later work' })).toHaveCount(0, {
      timeout: 30_000,
    });
    transcript.step(
      'existing pull-request branch was updated without PR title or narrative controls',
    );

    persistAppLogs(handle, 'publish-existing-pr-update-app-server');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

async function openCompletion(handle: AppHandle, featureName: string): Promise<Locator> {
  await expect(handle.page.getByRole('option', { name: featureName })).toBeVisible({
    timeout: 60_000,
  });
  await handle.page.getByRole('option', { name: featureName }).click();
  const cockpit = handle.page.getByLabel(`Feature ${featureName}`);
  await expect(cockpit).toBeVisible({ timeout: 30_000 });
  return cockpit;
}

/**
 * Activates a control from the keyboard: waits until it can act (a fresh
 * re-read briefly holds a sheet's primary button), focuses it and presses Enter.
 */
async function activate(page: Page, control: Locator): Promise<void> {
  await expect(async () => {
    await expect(control).toBeEnabled({ timeout: 1_000 });
    await control.focus();
    await expect(control).toBeFocused({ timeout: 500 });
  }).toPass({ timeout: 30_000 });
  await page.keyboard.press('Enter');
}

/** The cockpit's one polite line carries a confirmed delivery's result. */
async function expectAnnounced(page: Page, message: string): Promise<void> {
  const line = page.getByRole('status').filter({ hasText: message });
  await expect(line).toHaveCount(1, { timeout: 15_000 });
  await expect(line).toHaveAttribute('aria-live', 'polite');
}

function seedPublishFixture(world: JourneyWorld, featureId: string): PublishFixture {
  const featurePath = featureYamlPath(world, featureId);
  let featureYaml = fs.readFileSync(featurePath, 'utf8');
  const repos = parseFeatureRepos(featureYaml);
  const sources = parseFeatureRepoSources(featureYaml);
  const origins: Record<string, string> = {};
  for (const repoName of ['publish-api', 'publish-web', 'local-only']) {
    if (repos[repoName] === undefined) {
      throw new Error(`feature.yaml missing repo ${repoName}`);
    }
  }

  featureYaml = upsertYamlScalar(featureYaml, 'status', 'CodeReady');
  featureYaml = upsertYamlScalar(featureYaml, 'current_phase', '3');
  featureYaml = replaceTopLevelBlock(featureYaml, 'checkpoints', [
    'checkpoints:',
    '  manual_publish: true',
    '  draft_publish: false',
  ]);
  featureYaml = setRepoPublishable(featureYaml, 'publish-api', true);
  featureYaml = setRepoPublishable(featureYaml, 'publish-web', true);
  featureYaml = setRepoPublishable(featureYaml, 'local-only', true);
  fs.writeFileSync(featurePath, featureYaml);

  const runPath = activeRunYamlPath(world, featureId);
  let runYaml = fs.readFileSync(runPath, 'utf8');
  runYaml = clearRunFailures(runYaml);
  runYaml = replaceTopLevelBlock(runYaml, 'repo_states', [
    'repo_states:',
    '  publish-api:',
    '    touched: true',
    '  publish-web:',
    '    touched: true',
    '  local-only:',
    '    touched: false',
  ]);
  fs.writeFileSync(runPath, runYaml);

  for (const repoName of ['publish-api', 'publish-web', 'local-only']) {
    const repoPath = sources[repoName]!;
    const worktree = repos[repoName]!;
    const barePath = path.join(world.root, `${repoName}-origin.git`);
    origins[repoName] = barePath;
    git(world.root, 'init', '--bare', barePath, '--initial-branch=main');
    // Split the remote per worktree: the linked feature worktree resolves
    // origin to the dead-end bare repo (pushes and remote inspection stay
    // local), while the source checkout resolves origin to a github.com URL
    // whose owner/repository the fake GitHub API serves — a github.com host
    // keeps go-gh's REST paths unprefixed, so the fake server sees the same
    // paths it serves.
    git(repoPath, 'config', 'extensions.worktreeConfig', 'true');
    git(
      repoPath,
      'config',
      '--worktree',
      'remote.origin.url',
      `https://github.com/e2e/${repoName}.git`,
    );
    git(worktree, 'config', '--worktree', 'remote.origin.url', barePath);
  }

  for (const repoName of ['publish-api', 'publish-web']) {
    const worktree = repos[repoName]!;
    writeWorktreeChange(worktree, 'README.md', `# ${repoName}\nfeature change\n`);
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-m', `Feature change on ${repoName}`);
  }

  return { worktrees: repos, sources, origins };
}

function seedExistingPRUpdateFixture(
  world: JourneyWorld,
  featureId: string,
  repoName: string,
): PublishFixture {
  const featurePath = featureYamlPath(world, featureId);
  let featureYaml = fs.readFileSync(featurePath, 'utf8');
  const repos = parseFeatureRepos(featureYaml);
  const sources = parseFeatureRepoSources(featureYaml);
  const worktree = repos[repoName];
  const source = sources[repoName];
  if (worktree === undefined || source === undefined) {
    throw new Error(`feature.yaml missing repo ${repoName}`);
  }

  featureYaml = upsertYamlScalar(featureYaml, 'status', 'CodeReady');
  featureYaml = upsertYamlScalar(featureYaml, 'current_phase', '3');
  featureYaml = replaceTopLevelBlock(featureYaml, 'checkpoints', [
    'checkpoints:',
    '  manual_publish: true',
    '  draft_publish: false',
  ]);
  featureYaml = setRepoPublishable(featureYaml, repoName, true);
  fs.writeFileSync(featurePath, featureYaml);

  const runPath = activeRunYamlPath(world, featureId);
  let runYaml = clearRunFailures(fs.readFileSync(runPath, 'utf8'));
  runYaml = replaceTopLevelBlock(runYaml, 'repo_states', [
    'repo_states:',
    `  ${repoName}:`,
    '    touched: true',
    `    pr_url: https://github.example/local-bare/${repoName}/pull/1`,
  ]);
  fs.writeFileSync(runPath, runYaml);

  const origin = path.join(world.root, `${repoName}-origin.git`);
  git(world.root, 'init', '--bare', origin, '--initial-branch=main');
  git(source, 'remote', 'add', 'origin', origin);
  git(source, 'push', '-u', 'origin', 'main');

  writeWorktreeChange(worktree, 'README.md', '# existing pull request\npublished change\n');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-m', 'Published pull-request change');
  const branch = git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  git(worktree, 'push', '-u', 'origin', branch);

  writeWorktreeChange(worktree, 'README.md', '# existing pull request\nunpublished update\n');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-m', 'Unpublished pull-request update');

  return { worktrees: repos, sources, origins: { [repoName]: origin } };
}

function assertPublishedBranch(seeded: PublishFixture, repoName: string): void {
  const worktree = seeded.worktrees[repoName];
  const origin = seeded.origins[repoName];
  if (worktree === undefined || origin === undefined) {
    throw new Error(`missing publish fixture paths for ${repoName}`);
  }
  const branch = git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  const localHead = git(worktree, 'rev-parse', 'HEAD').trim();
  const remoteHead = git(worktree, '--git-dir', origin, 'rev-parse', branch).trim();
  expect(remoteHead).toBe(localHead);
}
