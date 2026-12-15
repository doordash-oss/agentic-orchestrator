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
 * Journeys 5 + 2 — partial setup failure, retry on the SAME feature, then
 * restart persistence, all against the packaged app and real bundled server:
 *
 * two discovered repos → the second becomes unusable after discovery but
 * before setup dispatch (the ref behind HEAD is deleted, so worktree
 * creation fails while discovery still sees a git repository) →
 * cockpit shows completed + failed tasks with a safe error → repo fixed
 * externally → Retry re-runs only unfinished work on the same feature id →
 * Ready to start → app relaunch against the same state dir restores the tab
 * and shows the authoritative Ready to start again, with nothing started.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShotBothThemes,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import { setFeatureStatus } from '../helpers/seed';
import { replaceTopLevelBlock, upsertYamlScalar } from '../helpers/yaml';
import { Transcript } from '../helpers/transcript';
import {
  createRepo,
  createWorld,
  destroyWorld,
  git,
  processAlive,
  readDiscovery,
  waitFor,
} from '../helpers/world';

test('partial setup failure, retry on the same feature, restart persistence', async ({}, testInfo) => {
  const transcript = new Transcript(
    'failure-retry-restart',
    'Journeys 5 + 2 — setup failure → retry (same feature) → restart persistence',
  );
  const world = createWorld('failure-retry', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  const alpha = createRepo(world, 'alpha', { commit: true });
  const beta = createRepo(world, 'beta', { commit: true });
  transcript.section('World');
  transcript.step(`isolated world at \`${world.root}\``);
  transcript.step(
    `two committed repositories discovered from the preset workspace root: \`${alpha}\`, \`${beta}\``,
  );

  let handle: AppHandle | null = null;
  try {
    transcript.section('Launch (already-ready runtime goes straight to the workspace)');
    handle = await launchApp(world, testInfo, { traceName: 'failure-retry-restart' });
    await expect(handle.page.getByRole('button', { name: 'New feature' })).toBeVisible({
      timeout: 60_000,
    });
    const mainRef = path.join(beta, '.git', 'refs', 'heads', 'main');

    transcript.section('Create on both repos; invalidate beta between acceptance and dispatch');
    // Creation pins immutable local commits, so a repository broken before
    // submit is refused as a stale source instead of queueing a doomed
    // setup. Break the second repository AFTER acceptance — the journey owns
    // the explicit setup dispatch through the packaged IPC contract — so
    // exactly the second worktree task fails with the engine's safe "no
    // commits yet" error while the first task and the feature survive
    // durably.
    const createdId = await handle.page.evaluate(
      async (name) =>
        (
          await window.agentico.createFeature({
            name,
            description: 'Setup failure, retry, and restart persistence journey.',
            repoKeys: ['alpha', 'beta'],
            useCurrentBranch: false,
          })
        ).featureId,
      'Two Repo Feature',
    );
    // Deleting the ref behind HEAD leaves the repository discoverable and
    // its accepted commit object intact, but strips every ref — so the
    // second worktree task cannot branch from a born HEAD.
    fs.rmSync(mainRef, { force: true });
    fs.rmSync(path.join(beta, '.git', 'packed-refs'), { force: true });
    transcript.step(
      `creation accepted both local sources; then deleted \`${mainRef}\` (and packed-refs): beta now has an unborn HEAD`,
    );
    await handle.page.evaluate(async (id) => window.agentico.dispatchFeatureSetup(id), createdId);
    transcript.step('explicit setup dispatch: the alpha task ran, the beta task failed');

    await handle.page.getByRole('option', { name: /Two Repo Feature/ }).click();
    const cockpit = handle.page.getByLabel('Feature Two Repo Feature');
    await expect(cockpit).toBeVisible({ timeout: 30_000 });
    // The durable failure renders once as the owning card with its canonical
    // code; the card anatomy itself is covered by ErrorSurface's own tests.
    const failureCard = cockpit.getByRole('alert');
    await expect(failureCard).toBeVisible({ timeout: 60_000 });
    await expect(failureCard).toContainText('worktree_setup_failed');
    // The owning card is the page's one alert; the catalog title also rides
    // the presence surfaces (the sidebar sub-line, the attention detail).
    await expect(handle.page.getByRole('alert')).toHaveCount(1);
    transcript.step('the failed card renders the owning task once with its canonical code');
    const retryButton = failureCard.getByRole('button', { name: 'Retry setup' });
    await expect(retryButton).toBeEnabled();
    await evidenceShotBothThemes(handle, 'setup-failure-retry');

    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    expect(features).toHaveLength(1);
    const featureId = features[0]!.id;
    const failed = await handle.page.evaluate((id) => window.agentico.getFeature(id), featureId);
    transcript.json('authoritative snapshot after the partial failure', failed);
    expect(failed.setup?.status).toBe('failed');
    const failedTask = failed.setup?.tasks.find((task) => task.repo === 'beta');
    expect(failedTask?.status).toBe('failed');
    // The owning task carries the full canonical record: code and the raw
    // diagnostics.
    expect(failedTask?.error?.code).toBe('worktree_setup_failed');
    expect(failedTask?.error?.diagnostics).toContain('no commits yet');
    // The run's thin record carries the same code, a setup_task block naming
    // the owning task, and no diagnostics.
    expect(failed.failure?.code).toBe('worktree_setup_failed');
    expect(failed.failure?.context?.setup_task?.key).toBe('worktree:beta');
    expect(failed.failure?.diagnostics).toBeUndefined();
    const doneTask = failed.setup?.tasks.find((task) => task.repo === 'alpha');
    expect(doneTask?.status).toBe('done');

    transcript.section('Fix the repo externally, then Retry the SAME feature');
    const fixOut = git(beta, 'commit', '--allow-empty', '-m', 'Restore main');
    transcript.command(`git -C ${beta} commit --allow-empty -m "Restore main"`, fixOut);
    await retryButton.click();
    await expect(cockpit.getByText('Ready to start')).toBeVisible({ timeout: 60_000 });
    await expect(handle.page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
    await expect(handle.page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    await expect(cockpit.getByText("Starting isn't available in this version yet.")).toHaveCount(0);

    const afterRetry = await handle.page.evaluate(
      (id) => window.agentico.getFeature(id),
      featureId,
    );
    expect(afterRetry.id).toBe(featureId); // same feature — never a duplicate create
    expect(afterRetry.setup?.status).toBe('done');
    expect(afterRetry.setup?.attempt).toBe(2);
    const list = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    expect(list).toHaveLength(1);
    transcript.json('authoritative snapshot after retry (same id, attempt 2)', afterRetry);

    transcript.section('Quit; the app-owned server is reaped');
    const firstDiscovery = readDiscovery(world);
    expect(firstDiscovery).not.toBeNull();
    persistAppLogs(handle, 'failure-retry-first-run');
    await closeApp(handle);
    await waitFor(
      () => !processAlive(firstDiscovery!.pid),
      `first app-owned server ${firstDiscovery!.pid} to be reaped`,
      15_000,
    );
    transcript.step(`first app-owned server pid ${firstDiscovery!.pid} reaped after quit`);
    assertNoLeakedProcesses(world);

    transcript.section('Journey 2 — relaunch against the same state dir');
    handle = await launchApp(world, testInfo, { traceName: 'failure-retry-restart-relaunch' });
    // A fresh app process opens on Supervisor: the selection was session
    // state. Reopening the feature reloads it from the server, not from any
    // local cache.
    await expect(
      handle.page.getByRole('option', { name: 'Supervisor', exact: true }),
    ).toHaveAttribute('aria-selected', 'true', { timeout: 60_000 });
    await expect(handle.page.getByLabel('Feature Two Repo Feature')).toHaveCount(0);
    await handle.page.getByRole('option', { name: /Two Repo Feature/ }).click();
    const restoredCockpit = handle.page.getByLabel('Feature Two Repo Feature');
    await expect(restoredCockpit).toBeVisible({ timeout: 60_000 });
    await expect(restoredCockpit.getByText('Ready to start')).toBeVisible({ timeout: 60_000 });
    await expect(handle.page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
    await expect(handle.page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    await expect(
      restoredCockpit.getByText("Starting isn't available in this version yet."),
    ).toHaveCount(0);

    const restored = await handle.page.evaluate((id) => window.agentico.getFeature(id), featureId);
    expect(restored.id).toBe(featureId);
    expect(restored.setup?.status).toBe('done');
    expect(restored.setup?.attempt).toBe(2);
    const [settings, restoredState] = await handle.page.evaluate(() =>
      Promise.all([window.agentico.getSettings(), window.agentico.getConnectionStatus()]),
    );
    const restoredKey = restoredState.serverKey ?? null;
    // Selecting it again makes it this session's destination for the server.
    expect(
      restoredKey === null ? null : (settings.shell.featureByServer[restoredKey] ?? null),
    ).toBe(featureId);
    transcript.json('shell prefs after reopening (identity only)', settings.shell);
    transcript.step(
      'relaunch opened Supervisor; reopening the feature reloaded the authoritative Ready-to-start state from the server',
    );

    // Still nothing started after failure, retry, and restart.
    expect(findSessionEntries(world.stateDir)).toEqual([]);
    transcript.step('no session material exists under the state dir — orchestration never began');

    const secondDiscovery = readDiscovery(world);
    persistAppLogs(handle, 'failure-retry-second-run');
    await closeApp(handle);
    if (secondDiscovery !== null) {
      await waitFor(
        () => !processAlive(secondDiscovery.pid),
        `second app-owned server ${secondDiscovery.pid} to be reaped`,
        15_000,
      );
    }
    assertNoLeakedProcesses(world);
    transcript.step('second app instance quit cleanly; no leaked processes');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) {
      await closeApp(handle).catch(() => {});
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

function findSessionEntries(root: string): string[] {
  const matches: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (/session/i.test(entry.name)) {
        matches.push(full);
      }
      if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(root);
  return matches;
}

test('failed child review shows diagnostics and focuses its error card', async ({}, testInfo) => {
  const world = createWorld('failed-child-review', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'alpha', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo);
    await createFeatureViaForm(handle, {
      name: 'Review parent',
      repoPatterns: [/alpha/],
      waitForReady: true,
    });
    const features = (await handle.page.evaluate(() => window.agentico.listFeatures())).features;
    const parentId = features[0]!.id;
    await closeApp(handle);
    handle = null;
    setFeatureStatus(world.stateDir, parentId, 'Published');

    handle = await launchApp(world, testInfo);
    // A cold launch opens Supervisor; reopen the parent from the list.
    await openFeatureFromSupervisor(handle, 'Review parent');
    await expect(handle.page.getByLabel('Feature Review parent')).toBeVisible({ timeout: 60_000 });
    const { childId } = await handle.page.evaluate(
      (id) =>
        window.agentico.launchRefactorChild({
          parentId: id,
          name: 'Address review feedback',
          description: 'Review failure fixture',
          pipeline: 'medium',
        }),
      parentId,
    );
    await expect
      .poll(
        async () => {
          const child = await handle!.page.evaluate(
            (id) => window.agentico.getFeature(id),
            childId,
          );
          return child.setup?.status;
        },
        { timeout: 60_000 },
      )
      .toBe('done');
    await closeApp(handle);
    handle = null;

    setFeatureStatus(world.stateDir, childId, 'Failed');
    const childPath = path.join(world.stateDir, childId, 'feature.yaml');
    let childYaml = fs.readFileSync(childPath, 'utf8');
    childYaml = upsertYamlScalar(childYaml, 'current_phase', '8');
    childYaml = upsertYamlScalar(childYaml, 'review_iteration', '5');
    fs.writeFileSync(childPath, childYaml);
    const runPath = path.join(world.stateDir, childId, 'runs', 'run-001', 'run.yaml');
    const diagnostics =
      'running review helper: protocol handshake: opencode initialize timeout: context deadline exceeded';
    fs.writeFileSync(
      runPath,
      replaceTopLevelBlock(fs.readFileSync(runPath, 'utf8'), 'failure', [
        'failure:',
        '  code: safety_rail_tripped',
        '  context:',
        '    phase:',
        '      name: final_review',
        '      iteration: 5',
        `  diagnostics: ${JSON.stringify(diagnostics)}`,
      ]),
    );

    handle = await launchApp(world, testInfo);
    await openFeatureFromSupervisor(handle, 'Review parent');
    const cockpit = handle.page.getByLabel('Feature Review parent');
    await expect(cockpit).toBeVisible({ timeout: 60_000 });
    const card = cockpit.getByRole('alert').filter({ hasText: 'safety_rail_tripped' });
    await expect(card).toBeVisible();
    await expect(card.getByText(diagnostics, { exact: true })).toBeVisible();
    await expect(card.locator('.error-surface__summary')).toContainText('iteration 5');
    await expect(card.getByRole('button', { name: 'Restart', exact: true })).toBeEnabled();
    await expect(cockpit.getByRole('button', { name: 'Open', exact: true })).toHaveCount(0);
    await handle.page
      .getByRole('button', { name: /Safety rail tripped. Focus the error card/ })
      .click();
    await expect(card).toBeFocused();
    await evidenceShotBothThemes(handle, 'failed-child-review-details');

    // Same-run Restart from the error card, keyboard only: the sheet names the
    // run it keeps, focuses Cancel, and Escape sends nothing.
    const restartFromCard = card.getByRole('button', { name: 'Restart', exact: true });
    await restartFromCard.focus();
    await handle.page.keyboard.press('Enter');
    const restartSheet = handle.page.getByRole('dialog', { name: /^Restart / });
    await expect(restartSheet).toBeVisible();
    await expect(restartSheet).toContainText('The run stays the same and its history is kept.');
    await expect(restartSheet.getByRole('region', { name: 'Not what you need?' })).toBeVisible();
    const restartVerb = restartSheet.getByRole('button', { name: 'Restart phase' });
    await expect(restartVerb).toBeEnabled();
    await expect(restartSheet.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await evidenceShotBothThemes(handle, 'restart-same-run-sheet');
    await handle.page.keyboard.press('Escape');
    await expect(restartSheet).toHaveCount(0);
    const runBefore = await handle.page.evaluate(
      (id) => window.agentico.getFeature(id).then((feature) => feature.activeRun),
      childId,
    );

    // Confirm once: the same run is restarted, no successor run is created.
    await restartFromCard.focus();
    await handle.page.keyboard.press('Enter');
    await expect(restartVerb).toBeEnabled();
    await restartVerb.focus();
    await handle.page.keyboard.press('Enter');
    await expect(restartSheet).toHaveCount(0, { timeout: 30_000 });
    // Acceptance is announced on its own; new activity is the page's to show.
    await expect(handle.page.getByText(/^Restart accepted for .+ in Run \d+\./)).toBeAttached({
      timeout: 30_000,
    });
    const runAfter = await handle.page.evaluate(
      (id) => window.agentico.getFeature(id).then((feature) => feature.activeRun),
      childId,
    );
    expect(runAfter).toBe(runBefore);
    const checks = await handle.page.evaluate(() =>
      window.agentico.listOperationChecks('default-runtime'),
    );
    expect(checks).toEqual([]);
    persistAppLogs(handle, 'failed-child-review');
    await closeApp(handle);
    handle = null;
    assertNoLeakedProcesses(world);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

/** After a cold launch (which opens Supervisor), select a feature by name. */
async function openFeatureFromSupervisor(handle: AppHandle, name: string): Promise<void> {
  await expect(
    handle.page.getByRole('option', { name: 'Supervisor', exact: true }),
  ).toHaveAttribute('aria-selected', 'true', { timeout: 60_000 });
  await handle.page
    .getByRole('option', { name: new RegExp(name) })
    .first()
    .click();
}
