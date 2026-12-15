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
import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  closeApp,
  createFeatureViaForm,
  evidenceShot,
  launchApp,
  persistAppLogs,
  type AppHandle,
} from '../helpers/app';
import {
  activeRunYamlPath,
  clearRunFailures,
  featureYamlPath,
  parseFeatureRepos,
  replaceTopLevelBlock,
  setRepoPublishable,
  upsertYamlScalar,
  writeWorktreeChange,
} from '../helpers/completionFixture';
import { worldProcessPIDs } from '../helpers/processes';
import {
  createRepo,
  createWorld,
  destroyWorld,
  processAlive,
  readDiscovery,
  waitFor,
} from '../helpers/world';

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

test('zero-gap completion and global parity: diff, irreversible impact, recovery, and keyboard', async ({}, testInfo) => {
  test.setTimeout(300_000);
  const world = createWorld('zero-gap-completion-global', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    workflowProvider: true,
  });
  createRepo(world, 'completion-lab', { commit: true });
  createRepo(world, 'completion-ready', { commit: true });
  const featureName = `Zero Gap Completion ${Math.random().toString(16).slice(2, 8)}`;
  let handle: AppHandle | null = null;

  try {
    handle = await launchApp(world, testInfo, { traceName: 'zero-gap-completion-create' });
    await createFeatureViaForm(handle, {
      name: featureName,
      description: 'Exercise completion and global recovery controls.',
      repoPatterns: [/completion-lab/, /completion-ready/],
      waitForReady: true,
    });
    const feature = (
      await handle.page.evaluate(() => window.agentico.listFeatures())
    ).features.find((candidate) => candidate.name === featureName);
    expect(feature).toBeDefined();

    const discovery = readDiscovery(world);
    await closeApp(handle);
    handle = null;
    if (discovery !== null) {
      await waitFor(() => !processAlive(discovery.pid), 'app-owned server shutdown', 15_000);
    }
    seedCompletion(world, feature!.id);

    handle = await launchApp(world, testInfo, { traceName: 'zero-gap-completion-global' });
    await expect(handle.page.getByRole('option', { name: featureName })).toBeVisible({
      timeout: 60_000,
    });
    await handle.page.getByRole('option', { name: featureName }).click();
    const cockpit = handle.page.getByLabel(`Feature ${featureName}`);
    await expect(cockpit).toBeVisible({ timeout: 30_000 });

    const page = handle.page;
    const aftercare = page.getByRole('region', { name: 'Feature aftercare' });
    await expect(aftercare).toBeVisible({ timeout: 30_000 });
    await expect(
      aftercare.getByRole('heading', { level: 2, name: 'The work is ready to go out' }),
    ).toBeVisible({ timeout: 30_000 });

    // A feature mixing a local and a publishable repository cannot publish
    // (native-disabled, reason as visible text linked to the control), but the
    // server authorizes a local Merge that visits every member.
    const verbs = aftercare.getByRole('group', { name: 'Delivery actions' });
    const publish = verbs.getByRole('button', { name: 'Publish', exact: true });
    const merge = verbs.getByRole('button', { name: 'Merge', exact: true });
    await expect(publish).toBeDisabled({ timeout: 30_000 });
    await expect(publish).toHaveAccessibleDescription('feature has at least one local-only repo');
    await expect(verbs.getByText('feature has at least one local-only repo')).toBeVisible();
    await expect(merge).toBeEnabled();

    await expect(verbs.getByRole('button', { name: 'Mark done', exact: true })).toBeEnabled();
    await expect(verbs.getByRole('button', { name: 'Clean up', exact: true })).toBeEnabled();
    const toolbar = page.getByRole('group', { name: 'Feature actions' });
    await expect(toolbar.getByRole('button', { name: 'Publish', exact: true })).toHaveCount(0);

    // completion-ready's worktree directory is gone. The server reports that
    // as a failed read (not a reclaimed record), so the change subtotal counts
    // only the repository it could read, names the one it could not, and
    // offers a read-only Retry rather than inferring a zero.
    const evidence = aftercare.getByRole('region', { name: 'Evidence' });
    await expect(
      evidence.getByText(/^\d+ files? · \+\d+ −\d+ across 1 of 2 repositories$/),
    ).toBeVisible({ timeout: 30_000 });
    const notRead = evidence.getByRole('list', { name: 'Repositories not fully read' });
    await expect(notRead.getByRole('listitem')).toHaveCount(1);
    await expect(notRead.getByRole('listitem')).toContainText('completion-ready');
    await expect(notRead.getByRole('listitem')).toContainText('Couldn’t read changes');
    await expect(notRead.getByRole('button', { name: /Retry/ })).toBeEnabled();

    await deliveryShot(handle, 'delivery-packaged-evidence-partial-subtotal');

    // The Merge review names the remote-capable member it would also visit;
    // with cleanliness unreported, Merge waits for explicit consent.
    await merge.focus();
    await page.keyboard.press('Enter');
    const mergeModal = page.getByRole('dialog', { name: 'Merge locally' });
    await expect(mergeModal.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const scope = mergeModal.getByRole('region', { name: 'Repositories Merge visits' });
    await expect(scope.getByRole('listitem', { name: 'completion-lab' })).toBeVisible({
      timeout: 15_000,
    });
    const readyRow = scope.getByRole('listitem', { name: 'completion-ready' });
    await expect(readyRow).toContainText('Publishable');
    await expect(
      mergeModal.getByRole('checkbox', { name: 'Commit uncommitted changes before merging' }),
    ).not.toBeChecked();
    await expect(mergeModal.getByRole('button', { name: 'Merge', exact: true })).toBeDisabled();
    await deliveryShot(handle, 'delivery-packaged-merge-mixed-scope');
    await page.keyboard.press('Escape');
    await expect(mergeModal).toHaveCount(0);
    await expect(merge).toBeFocused();

    // Read-only repository + diff inspection opens from the Evidence Changes
    // row, from the keyboard, and Escape returns focus to it.
    const viewChanges = cockpit.getByRole('button', { name: 'View changes', exact: true });
    await viewChanges.focus();
    await page.keyboard.press('Enter');
    const changesModal = page.getByRole('dialog', { name: 'Feature changes' });
    const changes = changesModal.getByRole('region', { name: 'Changes', exact: true });
    await expect(changes).toBeVisible({ timeout: 15_000 });
    await changes.getByRole('tab', { name: /completion-lab/ }).click();
    await expect(changes.getByText('Inspecting')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(changesModal).toHaveCount(0);
    await expect(viewChanges).toBeFocused();
    persistAppLogs(handle, 'zero-gap-completion-global-app-server');
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    await waitFor(() => !hasWorldProcesses(world.root), 'provider and server child reap', 10_000);
    await assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

function seedCompletion(world: ReturnType<typeof createWorld>, featureId: string): void {
  const featurePath = featureYamlPath(world, featureId);
  let featureYaml = fs.readFileSync(featurePath, 'utf8');
  const worktree = parseFeatureRepos(featureYaml)['completion-lab'];
  const readyWorktree = parseFeatureRepos(featureYaml)['completion-ready'];
  if (worktree === undefined) throw new Error('completion fixture worktree missing');
  if (readyWorktree === undefined) throw new Error('completion-ready fixture worktree missing');
  featureYaml = upsertYamlScalar(featureYaml, 'status', 'CodeReady');
  featureYaml = upsertYamlScalar(featureYaml, 'current_phase', '3');
  featureYaml = setRepoPublishable(featureYaml, 'completion-lab', false);
  featureYaml = setRepoPublishable(featureYaml, 'completion-ready', true);
  fs.writeFileSync(featurePath, featureYaml);

  const runPath = activeRunYamlPath(world, featureId);
  let runYaml = clearRunFailures(fs.readFileSync(runPath, 'utf8'));
  runYaml = replaceTopLevelBlock(runYaml, 'repo_states', [
    'repo_states:',
    '  completion-lab:',
    '    touched: true',
    '  completion-ready:',
    '    touched: true',
  ]);
  fs.writeFileSync(runPath, runYaml);
  writeWorktreeChange(worktree, 'README.md', '# completion-lab\nzero-gap completion change\n');
  // The publishable repository's worktree was reclaimed out from under the
  // feature: its changes can no longer be read.
  fs.rmSync(readyWorktree, { recursive: true, force: true });
}

function hasWorldProcesses(worldRoot: string): boolean {
  return worldProcessPIDs(worldRoot).length > 0;
}
