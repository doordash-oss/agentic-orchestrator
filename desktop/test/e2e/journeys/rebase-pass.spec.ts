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
 * Rebase pass journey: aftercare → one-click "Start rebase pass" → kind-aware
 * pass workspace (no modal) → completion → pass history + parent returned to
 * aftercare. A second case parks the pass on a dirty parent worktree and
 * retries it to completion. A third covers the up-to-date case where the
 * server returns `rebase_already_up_to_date` and the cockpit stays in
 * aftercare.
 *
 * The behind case seeds a Published feature whose publishable repo is genuinely
 * behind its target by advancing `origin/main` after feature creation. Its
 * existing pull-request branch stays at the pre-rebase parent tip, so child
 * completion must refresh the aftercare preflight and reveal Publish updates
 * without closing the tab; Mark done then acknowledges that outstanding update,
 * after which the summary holds Publish updates with its reason and still
 * reads back the earlier publish record. The rebase-provider stub resolves the merge during
 * the child's implement phase and approves the review, so the full child
 * lifecycle runs against the real bundled server without network or real
 * provider CLIs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { closeApp, createFeatureViaForm, launchApp, type AppHandle } from '../helpers/app';
import { Transcript } from '../helpers/transcript';
import {
  addBareRemote,
  createRepo,
  createWorld,
  destroyWorld,
  git,
  processAlive,
  readDiscovery,
  waitFor,
} from '../helpers/world';
import { setFeatureStatus } from '../helpers/seed';
import {
  activeRunYamlPath,
  featureYamlPath,
  parseFeatureRepos,
  parseFeatureRepoSources,
  replaceTopLevelBlock,
  setRepoBaseBranch,
  setRepoPublishable,
} from '../helpers/completionFixture';

/**
 * Publishes the current feature tip as the existing pull-request branch, then
 * advances `origin/main` so the feature branch is behind its remote target.
 * Manual publish keeps the post-rebase parent work local until the user chooses
 * Publish updates, and the seeded PR URL makes the preflight classify it as a
 * fast-forward update to an existing pull request rather than a first publication.
 */
function seedBehindFeature(world: ReturnType<typeof createWorld>, featureId: string): void {
  const featurePath = featureYamlPath(world, featureId);
  let featureYaml = fs.readFileSync(featurePath, 'utf8');
  const sources = parseFeatureRepoSources(featureYaml);
  const worktrees = parseFeatureRepos(featureYaml);
  const alphaRepo = sources['alpha'];
  const alphaWorktree = worktrees['alpha'];
  if (alphaRepo === undefined) {
    throw new Error('feature.yaml missing repo alpha');
  }
  if (alphaWorktree === undefined) {
    throw new Error('feature.yaml missing worktree alpha');
  }
  featureYaml = setRepoPublishable(featureYaml, 'alpha', true);
  featureYaml = setRepoBaseBranch(featureYaml, 'alpha', 'main');
  featureYaml = replaceTopLevelBlock(featureYaml, 'checkpoints', [
    'checkpoints:',
    '    inquiry_review: false',
    '    roadmap_review: false',
    '    phase_plan_review: false',
    '    manual_publish: true',
  ]);
  fs.writeFileSync(featurePath, featureYaml);

  let runYaml = fs.readFileSync(activeRunYamlPath(world, featureId), 'utf8');
  runYaml = replaceTopLevelBlock(runYaml, 'repo_states', [
    'repo_states:',
    '    alpha:',
    '        touched: true',
    '        pr_url: https://github.example/agentico/alpha/pull/1',
  ]);
  fs.writeFileSync(activeRunYamlPath(world, featureId), runYaml);

  git(alphaWorktree, 'push', '-u', 'origin', 'HEAD');

  git(alphaRepo, 'checkout', 'main');
  fs.writeFileSync(path.join(alphaRepo, 'README.md'), '# alpha\nRemote advance for rebase\n');
  git(alphaRepo, 'add', '.');
  git(alphaRepo, 'commit', '-m', 'Remote advance for rebase pass journey');
  git(alphaRepo, 'push', 'origin', 'main');
  git(alphaRepo, 'checkout', '-');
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

test('rebase pass: behind feature → card click → pass workspace → completion → history', async ({}, testInfo: TestInfo) => {
  test.setTimeout(300_000);
  const transcript = new Transcript('rebase-pass', 'Rebase pass journey');
  const world = createWorld('rebase-pass', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    rebaseProvider: true,
  });
  const alphaRepo = createRepo(world, 'alpha', { commit: true });
  addBareRemote(world, alphaRepo);
  git(alphaRepo, 'push', '-u', 'origin', 'main');
  transcript.section('World');
  transcript.step(`isolated world at \`${world.root}\``);
  transcript.step('committed repository: alpha');

  let handle: AppHandle | null = null;
  try {
    transcript.section('Launch');
    handle = await launchApp(world, testInfo, { traceName: 'rebase-pass' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    transcript.section('Create feature through the UI form and open cockpit');
    const featureName = `RebasePass${Math.random().toString(16).slice(2, 8)}`;
    const cockpit = await createFeatureViaForm(handle, {
      name: featureName,
      description: 'rebase pass journey',
      repoPatterns: [/alpha/],
      waitForReady: true,
    });
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    transcript.step(`created feature \`${featureName}\` through the form; cockpit visible`);

    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    const featureId = features[0]!.id;
    transcript.json('feature id', featureId);

    transcript.section('Quit, seed Published, advance main, relaunch');
    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `first app-owned server ${discovery.pid} to be reaped`,
        15_000,
      );
    }

    setFeatureStatus(world.stateDir, featureId, 'Published');
    transcript.step('seeded feature to Published status');

    seedBehindFeature(world, featureId);
    transcript.step('advanced local main so the feature is behind its target');

    handle = await launchApp(world, testInfo, { traceName: 'rebase-pass-seeded' });
    const supervisorOption = handle.page.getByRole('option', { name: 'Supervisor', exact: true });
    await expect(supervisorOption).toBeVisible({ timeout: 60_000 });
    await supervisorOption.click();
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 10_000,
    });
    transcript.step('relaunched against seeded Published state with behind repo');

    transcript.section('Open feature cockpit and click "Start rebase pass"');
    const featureOption = handle.page.getByRole('option', { name: featureName });
    await featureOption.click();
    const seededCockpit = handle.page.getByLabel(`Feature ${featureName}`);
    await expect(seededCockpit).toBeVisible({ timeout: 30_000 });

    const aftercare = seededCockpit.getByRole('region', { name: 'Feature aftercare' });
    await expect(aftercare).toBeVisible({ timeout: 15_000 });

    const startRebase = aftercare.getByRole('button', { name: /Start rebase pass/ });
    await expect(startRebase).toBeVisible();
    const verbs = aftercare.getByRole('group', { name: 'Delivery actions' });
    // Nothing is waiting to publish yet: the pull-request branch is at the feature tip.
    await expect(verbs.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    await expect(verbs.getByRole('button', { name: 'Publish updates', exact: true })).toHaveCount(
      0,
    );
    await startRebase.click();
    transcript.step('clicked "Start rebase pass" in aftercare');

    transcript.section('Assert pass workspace appears with Rebase labels, no dialog');
    await expect(handle.page.getByRole('dialog', { name: 'Rebase' })).not.toBeVisible({
      timeout: 5_000,
    });
    const pass = seededCockpit.getByRole('region', { name: 'Rebase pass' });
    await expect(pass).toBeVisible({ timeout: 60_000 });
    transcript.step('rebase pass workspace visible with kind-aware labeling, no modal');

    // A pass with no owned errors renders no error chip: the plain status
    // label stays while the pass runs.
    const statusChip = handle.page.getByRole('status', { name: 'Current feature status' });
    await expect(statusChip).toContainText('Published', { timeout: 30_000 });
    transcript.step('the plain status label stays while the pass owns no errors');

    transcript.section('Wait for the rebase pass to reach a terminal state');
    await waitFor(
      async () => {
        const feature = await handle!.page.evaluate(
          (id: string) => window.agentico.getFeature(id),
          featureId,
        );
        return feature.activeChild === undefined;
      },
      `feature ${featureId} rebase child to complete (Failed is not accepted)`,
      180_000,
    );
    const finalSnapshot = await handle.page.evaluate(
      (id: string) => window.agentico.getFeature(id),
      featureId,
    );
    expect(finalSnapshot.activeChild).toBeUndefined();
    const hasRebase = (finalSnapshot.childHistory ?? []).some((child) => child.kind === 'rebase');
    expect(hasRebase, 'rebase pass should appear in child history after completion').toBe(true);
    await expect(aftercare).toBeVisible({ timeout: 30_000 });
    const publishUpdates = verbs.getByRole('button', { name: 'Publish updates', exact: true });
    await expect(publishUpdates).toBeEnabled({ timeout: 30_000 });
    await expect(
      aftercare.getByRole('list', { name: 'Later work' }).getByText('alpha', { exact: true }),
    ).toBeVisible();
    transcript.step(
      'rebase child completed; parent returned to aftercare with Publish updates and pass history',
    );
    transcript.json('final feature status', finalSnapshot.status);

    transcript.section('Mark done with the update still outstanding');
    const page = handle.page;
    const markDone = verbs.getByRole('button', { name: 'Mark done', exact: true });
    await activate(page, markDone);
    const markDoneDialog = page.getByRole('dialog', { name: 'Mark done' });
    await expect(markDoneDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const outstanding = markDoneDialog.getByRole('region', { name: 'Delivery outstanding' });
    await expect(outstanding.getByRole('listitem', { name: 'alpha' })).toContainText(
      'Publish updates',
      { timeout: 15_000 },
    );
    const confirmDone = markDoneDialog.getByRole('button', { name: 'Mark done', exact: true });
    await expect(confirmDone).toBeDisabled();
    const ack = markDoneDialog.getByRole('checkbox', {
      name: 'Mark done with delivery outstanding',
    });
    await ack.focus();
    await page.keyboard.press('Space');
    await expect(ack).toBeChecked();
    await activate(page, confirmDone);
    await expect(markDoneDialog).toHaveCount(0, { timeout: 30_000 });
    const announced = page.getByRole('status').filter({ hasText: `${featureName} is Done.` });
    await expect(announced).toHaveCount(1, { timeout: 15_000 });
    await expect(announced).toHaveAttribute('aria-live', 'polite');
    const markDoneRecord = aftercare.locator('#delivery-step-0');
    await expect(markDoneRecord).toBeFocused({ timeout: 15_000 });
    await expect(
      markDoneRecord.getByRole('heading', { name: 'Marked done — record' }),
    ).toBeVisible();
    await expect(markDoneRecord).toContainText('Marked done with delivery outstanding in alpha');
    transcript.step('Mark done acknowledged the outstanding update and confirmed Done');

    transcript.section(
      'The pending update is held after Done; the earlier publish stays inspectable',
    );
    await expect(
      aftercare.getByRole('heading', { level: 2, name: 'Done, with updates still to deliver' }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      aftercare.getByRole('list', { name: 'Later work' }).getByText('alpha', { exact: true }),
    ).toBeVisible();
    await expect(publishUpdates).toBeDisabled();
    await expect(publishUpdates).toHaveAccessibleDescription(/status is Done/);
    await expect(verbs.getByText(/status is Done/).first()).toBeVisible();
    const earlierPublish = aftercare.getByRole('button', { name: /^Published · partial record$/ });
    await activate(page, earlierPublish);
    await expect(earlierPublish).toHaveAttribute('aria-expanded', 'true');
    const publishRecord = aftercare.getByRole('region', { name: 'Published — record' });
    await expect(publishRecord).toContainText('1 repository has a pull request.');
    await expect(publishRecord.getByRole('listitem').filter({ hasText: 'alpha' })).toContainText(
      'Has a pull request.',
    );
    await expect(publishRecord.getByRole('link', { name: /Pull request #1/ })).toBeVisible();
    await expect(
      publishRecord.getByText('When and how this happened isn’t recorded.'),
    ).toBeVisible();
    transcript.step(
      'Publish updates is held after Done with its reason; the publish record reads back',
    );
  } finally {
    if (handle !== null) {
      await closeApp(handle);
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});

test('rebase pass dirty parent: one attention card, chip focuses it, retry completes', async ({}, testInfo: TestInfo) => {
  test.setTimeout(300_000);
  const transcript = new Transcript('rebase-pass-dirty', 'Rebase pass dirty-parent journey');
  const world = createWorld('rebase-pass-dirty', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    rebaseProvider: true,
  });
  const alphaRepo = createRepo(world, 'alpha', { commit: true });
  addBareRemote(world, alphaRepo);
  git(alphaRepo, 'push', '-u', 'origin', 'main');
  transcript.section('World');
  transcript.step(`isolated world at \`${world.root}\``);
  transcript.step('committed repository: alpha');

  let handle: AppHandle | null = null;
  try {
    transcript.section('Launch');
    handle = await launchApp(world, testInfo, { traceName: 'rebase-pass-dirty' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    transcript.section('Create feature through the UI form and open cockpit');
    const featureName = `RebaseDirty${Math.random().toString(16).slice(2, 8)}`;
    const cockpit = await createFeatureViaForm(handle, {
      name: featureName,
      description: 'rebase pass dirty-parent journey',
      repoPatterns: [/alpha/],
      waitForReady: true,
    });
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    transcript.step(`created feature \`${featureName}\` through the form; cockpit visible`);

    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    const featureId = features[0]!.id;
    transcript.json('feature id', featureId);

    transcript.section('Quit, seed Published, advance main, relaunch');
    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `first app-owned server ${discovery.pid} to be reaped`,
        15_000,
      );
    }

    setFeatureStatus(world.stateDir, featureId, 'Published');
    transcript.step('seeded feature to Published status');

    seedBehindFeature(world, featureId);
    transcript.step('advanced local main so the feature is behind its target');

    handle = await launchApp(world, testInfo, { traceName: 'rebase-pass-dirty-seeded' });
    const supervisorOption = handle.page.getByRole('option', { name: 'Supervisor', exact: true });
    await expect(supervisorOption).toBeVisible({ timeout: 60_000 });
    await supervisorOption.click();
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 10_000,
    });
    transcript.step('relaunched against seeded Published state with behind repo');

    transcript.section('Open feature cockpit, start the rebase pass, dirty the parent');
    const featureOption = handle.page.getByRole('option', { name: featureName });
    await featureOption.click();
    const seededCockpit = handle.page.getByLabel(`Feature ${featureName}`);
    await expect(seededCockpit).toBeVisible({ timeout: 30_000 });

    const aftercare = seededCockpit.getByRole('region', { name: 'Feature aftercare' });
    await expect(aftercare).toBeVisible({ timeout: 15_000 });

    const startRebase = aftercare.getByRole('button', { name: /Start rebase pass/ });
    await expect(startRebase).toBeVisible();
    await startRebase.click();
    transcript.step('clicked "Start rebase pass" in aftercare');

    const pass = seededCockpit.getByRole('region', { name: 'Rebase pass' });
    await expect(pass).toBeVisible({ timeout: 60_000 });
    transcript.step('rebase pass workspace visible');

    // Dirt the parent worktree before the stub provider finishes
    // implementation and review: integration's preparation preflight then
    // parks the child with the integration_parent_dirty record.
    const parentWorktrees = parseFeatureRepos(
      fs.readFileSync(featureYamlPath(world, featureId), 'utf8'),
    );
    const parentAlpha = parentWorktrees['alpha'];
    if (parentAlpha === undefined) {
      throw new Error('feature.yaml missing parent worktree alpha');
    }
    const strayFile = path.join(parentAlpha, 'stray-parent.txt');
    fs.writeFileSync(strayFile, 'park integration\n');
    transcript.step('wrote an untracked file into the parent worktree');

    transcript.section('Assert exactly one full attention card and the attention chip');
    const card = pass.getByRole('alert');
    await expect(card).toBeVisible({ timeout: 180_000 });
    await expect(pass.getByRole('alert')).toHaveCount(1);
    await expect(card).toContainText('Needs your action');
    await expect(card).toContainText('integration_parent_dirty');
    await expect(card).toContainText('Parent worktree is dirty');
    // The repository and the untracked file sit under the Details disclosure.
    await expect(card).toContainText('alpha');
    await expect(card).toContainText('stray-parent.txt');
    transcript.step('one full ErrorSurface carries the parked condition');

    const chip = handle.page.getByRole('button', {
      name: 'Rebasing — Needs your action. Parent worktree is dirty. Focus the error card.',
    });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await chip.click();
    await expect(card).toBeFocused();
    transcript.step('attention chip focused the card');

    transcript.section('Clean the worktree and retry from the card');
    fs.rmSync(strayFile);
    transcript.step('removed the untracked file');
    await card.getByRole('button', { name: 'Retry integration' }).click();
    transcript.step('clicked the card Retry integration button');

    await waitFor(
      async () => {
        const feature = await handle!.page.evaluate(
          (id: string) => window.agentico.getFeature(id),
          featureId,
        );
        return feature.activeChild === undefined;
      },
      `feature ${featureId} rebase child to complete after retry`,
      180_000,
    );
    const finalSnapshot = await handle.page.evaluate(
      (id: string) => window.agentico.getFeature(id),
      featureId,
    );
    expect(finalSnapshot.activeChild).toBeUndefined();
    const hasRebase = (finalSnapshot.childHistory ?? []).some((child) => child.kind === 'rebase');
    expect(hasRebase, 'rebase pass should appear in child history after retry').toBe(true);
    await expect(aftercare).toBeVisible({ timeout: 30_000 });
    await expect(pass).not.toBeVisible({ timeout: 30_000 });
    transcript.step('retry completed the pass; parent returned to aftercare and the card is gone');
    transcript.json('final feature status', finalSnapshot.status);
  } finally {
    if (handle !== null) {
      await closeApp(handle);
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});

test('rebase pass up-to-date: card click renders inline notice, stays in aftercare', async ({}, testInfo: TestInfo) => {
  const transcript = new Transcript('rebase-pass-up-to-date', 'Rebase pass up-to-date journey');
  const world = createWorld('rebase-pass-uptodate', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    rebaseProvider: true,
  });
  createRepo(world, 'alpha', { commit: true });
  transcript.section('World');
  transcript.step(`isolated world at \`${world.root}\``);
  transcript.step('committed repository: alpha (not advanced)');

  let handle: AppHandle | null = null;
  try {
    transcript.section('Launch');
    handle = await launchApp(world, testInfo, { traceName: 'rebase-pass-uptodate' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    transcript.step('app launched and reached the ready workspace');

    transcript.section('Create feature through the UI form and open cockpit');
    const featureName = `RebaseUptoDate${Math.random().toString(16).slice(2, 8)}`;
    const cockpit = await createFeatureViaForm(handle, {
      name: featureName,
      description: 'rebase pass up-to-date journey',
      repoPatterns: [/alpha/],
    });
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    transcript.step(`created feature \`${featureName}\` through the form; cockpit visible`);

    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    const featureId = features[0]!.id;
    transcript.json('feature id', featureId);

    transcript.section('Quit, seed Published (repo not advanced), relaunch');
    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(
        () => !processAlive(discovery.pid),
        `first app-owned server ${discovery.pid} to be reaped`,
        15_000,
      );
    }

    setFeatureStatus(world.stateDir, featureId, 'Published');
    transcript.step('seeded feature to Published status (repo is up to date)');

    handle = await launchApp(world, testInfo, { traceName: 'rebase-pass-uptodate-seeded' });
    const supervisorOption = handle.page.getByRole('option', { name: 'Supervisor', exact: true });
    await expect(supervisorOption).toBeVisible({ timeout: 60_000 });
    await supervisorOption.click();
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 10_000,
    });
    transcript.step('relaunched against seeded Published state (up to date)');

    transcript.section('Open feature cockpit and click "Start rebase pass"');
    const featureOption = handle.page.getByRole('option', { name: featureName });
    await featureOption.click();
    const seededCockpit = handle.page.getByLabel(`Feature ${featureName}`);
    await expect(seededCockpit).toBeVisible({ timeout: 30_000 });

    const aftercare = seededCockpit.getByRole('region', { name: 'Feature aftercare' });
    await expect(aftercare).toBeVisible({ timeout: 15_000 });

    const startRebase = aftercare.getByRole('button', { name: /Start rebase pass/ });
    await expect(startRebase).toBeVisible();
    await startRebase.click();
    transcript.step('clicked "Start rebase pass" on an up-to-date feature');

    transcript.section('Assert inline already-up-to-date notice, cockpit stays in aftercare');
    // The catalog renders the already-up-to-date rejection as a warning
    // surface, so it reads as a status — not an alert. Scope past the
    // cockpit's other live statuses by the stable code tag.
    const errorStatus = seededCockpit
      .getByRole('status')
      .filter({ hasText: 'rebase_already_up_to_date' });
    await expect(errorStatus).toBeVisible({ timeout: 30_000 });
    await expect(errorStatus).toContainText('rebase_already_up_to_date');
    transcript.step('inline already-up-to-date notice rendered near the aftercare surface');

    await expect(aftercare).toBeVisible({ timeout: 5_000 });
    await expect(seededCockpit.getByRole('region', { name: 'Rebase pass' })).not.toBeVisible({
      timeout: 5_000,
    });
    transcript.step('cockpit stayed in aftercare; no pass workspace was mounted');

    await expect(startRebase).toBeEnabled({ timeout: 5_000 });
    transcript.step('card remains enabled for another click');
  } finally {
    if (handle !== null) {
      await closeApp(handle);
    }
    destroyWorld(world);
  }
  transcript.write(testInfo);
});
