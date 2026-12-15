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
 * Packaged local-merge-rebase completion journey, driven from the keyboard
 * where practical: a repository mid-rebase is shown as a blocker in Merge's
 * scope; once cleared, an actual local merge stops on a conflict in a later
 * repository and "What Merge did" separates the stop, what was visited
 * before it and what was never attempted; the sheet's rebase guidance
 * launches the rebase pass; a fresh "Merge again" (with the re-attempt
 * acknowledgment) reaches authoritative Done; Mark done is then gated; Clean
 * up opens with Cancel focused, Escape removes nothing, and an acknowledged
 * "Remove worktrees" removes them; finally the ordinary-feature delete
 * confirmation removes the durable record.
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
import { findFeatureId, waitForFeatureStatus } from '../helpers/reviewHelpers';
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
  setRepoBaseBranch,
  setRepoPublishable,
  upsertYamlScalar,
  writeWorktreeChange,
  type CompletionWorktrees,
} from '../helpers/completionFixture';

/** Server visiting order: the merge stops at the conflict in the second. */
const REPOS = ['local-aux', 'local-core', 'local-tail'] as const;

interface LocalMergeFixture extends CompletionWorktrees {
  /** The marker that makes git (and the preflight) see a rebase in local-tail. */
  rebaseMarker: string;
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

test('packaged local-merge-rebase completion: blocker, partial stop, rebase, merge again, done, cleanup, delete', async ({}, testInfo) => {
  test.setTimeout(420_000);
  const transcript = new Transcript(
    'local-merge-rebase-completion',
    'Local merge rebase completion journey',
  );
  const world = createWorld('local-merge-rebase-completion', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    rebaseProvider: true,
  });
  for (const repo of REPOS) createRepo(world, repo, { commit: true });

  const featureName = `LocalMerge ${Math.random().toString(16).slice(2, 8)}`;
  let handle: AppHandle | null = null;
  let seeded: LocalMergeFixture | null = null;

  try {
    transcript.section('Create feature through packaged UI');
    handle = await launchApp(world, testInfo, { traceName: 'local-merge-create' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const createdCockpit = await createFeatureViaForm(handle, {
      name: featureName,
      description: 'local merge rebase completion fixture',
      repoPatterns: REPOS.map((repo) => new RegExp(repo)),
    });
    await expect(createdCockpit.getByText('Ready to start')).toBeVisible({ timeout: 60_000 });
    const featureId = await findFeatureId(handle, featureName);
    transcript.step(
      `created feature \`${featureName}\` (${featureId}) with durable setup complete`,
    );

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

    transcript.section('Seed a conflict in local-core and a rebase in progress in local-tail');
    seeded = seedLocalMergeFixture(world, featureId);
    transcript.json('seeded worktrees', seeded.worktrees);

    transcript.section('Relaunch and read the delivery summary');
    handle = await launchApp(world, testInfo, { traceName: 'local-merge-rebase-completion' });
    const page = handle.page;
    await openCompletion(handle, featureName);
    const summary = page.getByRole('region', { name: 'Feature aftercare' });
    await expect(
      summary.getByRole('heading', { level: 2, name: 'Delivery is blocked in local-tail' }),
    ).toBeVisible({ timeout: 30_000 });
    const verbs = summary.getByRole('group', { name: 'Delivery actions' });
    const mergeVerb = verbs.getByRole('button', { name: 'Merge', exact: true });
    await expect(mergeVerb).toBeEnabled({ timeout: 30_000 });
    const publishVerb = verbs.getByRole('button', { name: 'Publish', exact: true });
    await expect(publishVerb).toBeDisabled();
    await expect(publishVerb).toHaveAccessibleDescription(/local-only repo/);
    // Wide window during aftercare: no delivery verbs in the toolbar.
    const toolbar = page.getByRole('group', { name: 'Feature actions' });
    await expect(toolbar.getByRole('button', { name: 'Merge', exact: true })).toHaveCount(0);
    const preflight = await page.evaluate(
      (id) => window.agentico.preflightCompletion({ featureId: id }),
      featureId,
    );
    transcript.json('preflightCompletion response', preflight);
    expect(preflight.repos.map((repo) => repo.repo)).toEqual([...REPOS]);

    transcript.section('Merge scope shows the blocker and holds Merge');
    await activate(page, mergeVerb);
    const mergeModal = page.getByRole('dialog', { name: 'Merge locally' });
    await expect(mergeModal).toBeVisible();
    await expect(mergeModal.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const scope = mergeModal.getByRole('region', { name: 'Repositories Merge visits' });
    for (const repo of REPOS) {
      await expect(scope.getByRole('listitem', { name: repo })).toBeVisible({ timeout: 15_000 });
    }
    await expect(scope.getByRole('listitem', { name: 'local-tail' })).toContainText(
      'Rebase in progress',
    );
    await expect(scope.getByRole('listitem', { name: 'local-core' })).toContainText('Behind base');
    await expect(
      mergeModal.getByText('Merge is unavailable until these are resolved:'),
    ).toBeVisible();
    await expect(
      mergeModal.getByText(
        'local-tail: A rebase is in progress in this working copy. Finish or abort it before merging.',
      ),
    ).toBeVisible();
    // local-core is behind its base: the sheet offers the rebase pass as guidance.
    await expect(mergeModal.getByRole('button', { name: 'Start rebase pass' })).toBeVisible();
    await deliveryShot(handle, 'delivery-packaged-merge-blocked');
    await expect(mergeModal.getByRole('button', { name: 'Merge', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(mergeModal).toHaveCount(0);
    await deliveryShot(handle, 'delivery-packaged-summary-blocked');
    transcript.step('the blocker held Merge; Escape closed the sheet without merging');

    transcript.section('Clear the blocker and merge: the stop is in a later repository');
    fs.rmSync(seeded.rebaseMarker, { recursive: true, force: true });
    await activate(page, mergeVerb);
    await expect(mergeModal.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(
      mergeModal.getByText('Merge is unavailable until these are resolved:'),
    ).toHaveCount(0, { timeout: 15_000 });
    await expect(scope.getByRole('listitem', { name: 'local-tail' })).toContainText('Will merge');
    const mergeButton = mergeModal.getByRole('button', { name: 'Merge', exact: true });
    // The server omits a clean worktree's `pending_dirty: false`, so Merge
    // cannot rule out uncommitted changes and asks before committing them.
    const commitConsent = mergeModal.getByRole('checkbox', {
      name: 'Commit uncommitted changes before merging',
    });
    await expect(commitConsent).not.toBeChecked();
    await expect(mergeButton).toBeDisabled();
    await commitConsent.focus();
    await page.keyboard.press('Space');
    await expect(commitConsent).toBeChecked();
    await activate(page, mergeButton);

    const outcome = mergeModal.getByRole('region', { name: 'Merge outcome' });
    await expect(outcome).toBeVisible({ timeout: 60_000 });
    await expect(outcome.getByText('Merge stopped at local-core').first()).toBeVisible();
    const did = outcome.getByRole('region', { name: 'What Merge did' });
    await expect(did.getByRole('listitem', { name: 'local-core' })).toContainText('Failed');
    await expect(did.getByRole('listitem', { name: 'local-tail' })).toContainText(
      'Not attempted — Merge stopped before reaching it.',
    );
    await expect(did.getByRole('listitem', { name: 'local-aux' })).toContainText(
      /Merged|Visited before the stop/,
    );
    await expect(mergeModal.getByRole('button', { name: 'Close' })).toBeFocused();
    transcript.json('What Merge did', await did.innerText());
    await deliveryShot(handle, 'delivery-packaged-merge-partial-stop');
    transcript.step('merge stopped at local-core; local-tail was never attempted');

    transcript.section('Follow the rebase guidance from the stopped Merge');
    await expect(outcome.getByText(/resolved with a rebase pass/)).toBeVisible();
    await activate(page, outcome.getByRole('button', { name: 'Start rebase pass' }));
    await expect(mergeModal).toHaveCount(0);
    const rebasePass = page.getByRole('region', { name: 'Rebase pass' });
    await expect(rebasePass).toBeVisible({ timeout: 60_000 });
    transcript.step('the sheet’s rebase guidance launched the rebase pass workspace');

    // Wait for the rebase child to reach a terminal state (completed or
    // failed). The child's full Plan → Implement → Review lifecycle depends on
    // the provider stub handling multiple plan sub-phases; if the stub cannot
    // complete them the child fails, and the merge retry is skipped.
    await waitForRebaseChildTerminal(handle, featureId);
    const rebaseTerminalSnapshot = await page.evaluate(
      (id) => window.agentico.getFeature(id),
      featureId,
    );
    const rebaseSucceeded = rebaseTerminalSnapshot.activeChild === undefined;
    transcript.json('post-rebase feature snapshot', rebaseTerminalSnapshot);
    if (!rebaseSucceeded) {
      persistAppLogs(handle, 'local-merge-rebase-completion-app-server');
      transcript.write(testInfo);
      expect(
        rebaseSucceeded,
        'rebase child ended Failed — merge retry/Done/cleanup/delete flow cannot be exercised',
      ).toBe(true);
    }
    transcript.step('rebase child completed and returned to the delivery summary');

    transcript.section('A fresh full Merge again reaches Done');
    // Re-enter the feature after the pass's persisted terminal state so the
    // retry stands on a fresh snapshot.
    await page.getByRole('option', { name: 'Supervisor', exact: true }).click();
    await openCompletion(handle, featureName);
    const earlierStop = summary.getByRole('button', { name: /Merge didn’t go through/ });
    await expect(earlierStop).toBeVisible({ timeout: 30_000 });
    await activate(page, mergeVerb);
    await expect(mergeModal.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const mergeAgain = mergeModal.getByRole('button', { name: 'Merge again', exact: true });
    await expect(mergeAgain).toBeDisabled({ timeout: 15_000 });
    await expect(
      mergeModal.getByText('Merge is unavailable until these are resolved:'),
    ).toHaveCount(0);
    const revisit = mergeModal.getByRole('checkbox', {
      name: 'Merge visits every repository again, including ones that may already be merged',
    });
    await expect(revisit).not.toBeChecked();
    await revisit.focus();
    await page.keyboard.press('Space');
    await expect(revisit).toBeChecked();
    await expect(mergeAgain).toBeDisabled();
    await commitConsent.focus();
    await page.keyboard.press('Space');
    await expect(commitConsent).toBeChecked();
    await activate(page, mergeAgain);
    await expect(mergeModal).toHaveCount(0, { timeout: 60_000 });
    await expectAnnounced(page, 'Merged. The feature is Done.');
    await waitForFeatureStatus(page, featureId, 'Done');
    const mergeRecord = summary.locator('#delivery-step-1');
    await expect(mergeRecord).toBeFocused({ timeout: 15_000 });
    await expect(mergeRecord.getByRole('heading', { name: 'Merged — record' })).toBeVisible();
    for (const repo of REPOS) {
      await expect(mergeRecord.getByRole('listitem').filter({ hasText: repo })).toContainText(
        'Merged into its base branch.',
      );
    }
    await deliveryShot(handle, 'delivery-packaged-merge-done-record');
    // The confirmed Merge explains Done; no separate Done step is invented.
    const completed = summary.getByRole('region', { name: 'Completed steps' });
    await expect(completed.getByRole('button', { name: /Marked done|^Done/ })).toHaveCount(0);
    transcript.step('Merge again visited every repository and the feature is Done');

    transcript.section('The earlier stop stays inspectable; Mark done is gated after Done');
    await activate(page, earlierStop);
    const stopRecord = summary.locator('#delivery-step-0');
    await expect(stopRecord).toBeVisible();
    await expect(
      stopRecord.getByText('Merge stopped at local-core. The feature is not Done.'),
    ).toBeVisible();
    await expect(stopRecord.getByRole('listitem').filter({ hasText: 'local-tail' })).toContainText(
      'Not attempted.',
    );
    await expect(
      summary.getByRole('heading', { level: 2, name: 'This feature is closed out' }),
    ).toBeVisible({ timeout: 30_000 });
    const markDone = verbs.getByRole('button', { name: 'Mark done', exact: true });
    await expect(markDone).toBeDisabled();
    await expect(markDone).toHaveAccessibleDescription(/.+/);
    await expect(verbs.getByRole('button', { name: 'Merge', exact: true })).toBeDisabled();
    await deliveryShot(handle, 'delivery-packaged-done-earlier-stop-record');
    transcript.step('Mark done and Merge are held after Done, each with its visible reason');

    transcript.section('Clean up: Cancel first, Escape removes nothing');
    const cleanUp = verbs.getByRole('button', { name: 'Clean up', exact: true });
    await activate(page, cleanUp);
    const cleanupDialog = page.getByRole('dialog', { name: 'Clean up worktrees' });
    await expect(cleanupDialog).toBeVisible();
    await expect(cleanupDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const removed = cleanupDialog.getByRole('region', { name: 'Working copies removed' });
    for (const repo of REPOS) {
      await expect(removed.getByRole('listitem', { name: repo })).toBeVisible({ timeout: 15_000 });
    }
    const kept = cleanupDialog.getByRole('region', { name: 'Kept' });
    for (const item of [
      'Branches',
      'Feature and run history',
      'Artifacts',
      'Pull request metadata',
    ]) {
      await expect(kept.getByText(item, { exact: true })).toBeVisible();
    }
    const removeButton = cleanupDialog.getByRole('button', { name: 'Remove worktrees' });
    await deliveryShot(handle, 'delivery-packaged-cleanup-review');
    await expect(removeButton).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(cleanupDialog).toHaveCount(0);
    await expect(cleanUp).toBeFocused();
    expect(Object.values(seeded.worktrees).every((wt) => fs.existsSync(wt))).toBe(true);
    transcript.step('Escape cancelled Clean up and every worktree is still on disk');

    transcript.section('Clean up removes the worktrees after the acknowledgment');
    await activate(page, cleanUp);
    await expect(cleanupDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const lossAck = cleanupDialog.getByRole('checkbox', {
      name: 'I understand uncommitted work may be lost',
    });
    await expect(lossAck).not.toBeChecked({ timeout: 15_000 });
    await lossAck.focus();
    await page.keyboard.press('Space');
    await expect(lossAck).toBeChecked();
    await activate(page, removeButton);
    await expect(cleanupDialog).toHaveCount(0, { timeout: 30_000 });
    await expectAnnounced(page, 'Removed this feature’s worktrees.');
    await waitFor(
      () => Object.values(seeded!.worktrees).every((wt) => !fs.existsSync(wt)),
      'completion worktrees to be removed',
      30_000,
    );
    await expect(summary.getByRole('heading', { name: 'Cleaned up — record' })).toBeVisible();
    transcript.step('cleanup removed every feature worktree while keeping feature state live');

    transcript.section('Delete feature through the cockpit overflow');
    // Deletion lives in the cockpit overflow menu; the confirm dialog is named
    // after the feature and gates only on the explicit confirm button.
    await page.getByLabel('More actions').click();
    await page.getByRole('menuitem', { name: 'Delete feature' }).click();
    const deleteDialog = page.getByRole('dialog', { name: /Delete .+\?/ });
    await expect(deleteDialog).toBeVisible({ timeout: 15_000 });
    const deleteButton = deleteDialog.getByRole('button', { name: 'Delete feature' });
    await expect(deleteButton).toBeEnabled();
    await deleteButton.click();
    await waitForFeatureMissing(handle, featureId);
    // Deleting the open feature lands back home on the Supervisor page.
    await expect(page.getByRole('option', { name: 'Supervisor', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.toolbar__title-name')).toHaveText('Supervisor');
    await expect(page.getByRole('option', { name: featureName })).toHaveCount(0);
    transcript.step(
      'delete confirmed through the overflow menu and removed server-side feature state',
    );

    persistAppLogs(handle, 'local-merge-rebase-completion-app-server');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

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

async function openCompletion(handle: AppHandle, featureName: string): Promise<Locator> {
  await expect(handle.page.getByRole('option', { name: featureName })).toBeVisible({
    timeout: 60_000,
  });
  await handle.page.getByRole('option', { name: featureName }).click();
  const cockpit = handle.page.getByLabel(`Feature ${featureName}`);
  await expect(cockpit).toBeVisible({ timeout: 30_000 });
  return cockpit;
}

async function waitForFeatureMissing(handle: AppHandle, featureId: string): Promise<void> {
  await waitFor(
    async () =>
      handle.page
        .evaluate((id) => window.agentico.getFeature(id), featureId)
        .then(() => false)
        .catch(() => true),
    `feature ${featureId} deletion`,
    30_000,
  );
}

async function waitForRebaseChildTerminal(handle: AppHandle, featureId: string): Promise<void> {
  await waitFor(
    async () => {
      const feature = await handle.page.evaluate(
        (id: string) => window.agentico.getFeature(id),
        featureId,
      );
      return feature.activeChild === undefined || feature.activeChild.status === 'Failed';
    },
    `feature ${featureId} rebase child terminal state`,
    180_000,
  );
}

function seedLocalMergeFixture(world: JourneyWorld, featureId: string): LocalMergeFixture {
  const featurePath = featureYamlPath(world, featureId);
  let featureYaml = fs.readFileSync(featurePath, 'utf8');
  const repos = parseFeatureRepos(featureYaml);
  const sources = parseFeatureRepoSources(featureYaml);
  for (const repoName of REPOS) {
    if (repos[repoName] === undefined) {
      throw new Error(`feature.yaml missing repo ${repoName}`);
    }
  }

  featureYaml = upsertYamlScalar(featureYaml, 'status', 'CodeReady');
  featureYaml = upsertYamlScalar(featureYaml, 'current_phase', '3');
  featureYaml = featureYaml.replace(/^(\s+review:).+$/m, '$1 sonnet[200K]');
  featureYaml = replaceTopLevelBlock(featureYaml, 'checkpoints', [
    'checkpoints:',
    '  manual_publish: true',
    '  draft_publish: false',
  ]);
  for (const repoName of REPOS) {
    featureYaml = setRepoPublishable(featureYaml, repoName, false);
    featureYaml = setRepoBaseBranch(featureYaml, repoName, 'main');
  }
  fs.writeFileSync(featurePath, featureYaml);

  const runPath = activeRunYamlPath(world, featureId);
  let runYaml = fs.readFileSync(runPath, 'utf8');
  runYaml = clearRunFailures(runYaml);
  runYaml = replaceTopLevelBlock(runYaml, 'repo_states', [
    'repo_states:',
    ...REPOS.flatMap((repoName) => [`  ${repoName}:`, '    touched: true']),
  ]);
  fs.writeFileSync(runPath, runYaml);

  for (const repoName of REPOS) {
    const worktree = repos[repoName]!;
    writeWorktreeChange(worktree, 'README.md', `# ${repoName}\nfeature change\n`);
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-m', `Feature change on ${repoName}`);
  }

  // main moves under local-core's feature change: the merge conflicts there.
  const coreRepo = sources['local-core']!;
  git(coreRepo, 'checkout', 'main');
  fs.writeFileSync(path.join(coreRepo, 'README.md'), '# local-core\nconflicting change on main\n');
  git(coreRepo, 'add', '.');
  git(coreRepo, 'commit', '-m', 'Conflicting change on main');
  git(coreRepo, 'checkout', '-');

  // A rebase-merge directory in local-tail's git dir is how git (and the
  // completion preflight) recognise a rebase in progress.
  const tailGitDir = path.resolve(
    repos['local-tail']!,
    git(repos['local-tail']!, 'rev-parse', '--git-dir').trim(),
  );
  const rebaseMarker = path.join(tailGitDir, 'rebase-merge');
  fs.mkdirSync(rebaseMarker, { recursive: true });

  return { worktrees: repos, sources, rebaseMarker };
}
