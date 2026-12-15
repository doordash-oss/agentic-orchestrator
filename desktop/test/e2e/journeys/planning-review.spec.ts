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

import { expect, test } from '@playwright/test';
import {
  assertNoLeakedProcesses,
  clickListRow,
  closeApp,
  createFeatureViaForm,
  launchApp,
  persistAppLogs,
  setWindowSize,
  type AppHandle,
} from '../helpers/app';
import { VALID_PLAN, seedPlanReview } from '../helpers/reviewFixture';
import {
  captureAtSize,
  captureBoth,
  editMonaco,
  findFeatureId,
  waitForFeatureStatus,
  waitForFeatureToLeaveStatus,
} from '../helpers/reviewHelpers';
import { Transcript } from '../helpers/transcript';
import { createRepo, createWorld, destroyWorld } from '../helpers/world';

test('packaged planning review saves, reconciles, iterates, and approves deliberately', async ({}, testInfo) => {
  const transcript = new Transcript('planning-review', 'Conflict-safe planning review journey');
  const world = createWorld('planning-review', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
    workflowProvider: true,
  });
  createRepo(world, 'review-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'planning-review-create' });
    const feature = await createFeatureViaForm(handle, {
      name: 'Packaged planning review',
      description: 'A real bundled-server review fixture.',
      repoPatterns: [/review-lab/],
    });
    await expect(feature).toBeVisible();
    const featureId = await findFeatureId(handle, 'Packaged planning review');
    await closeApp(handle);
    handle = null;
    seedPlanReview(world, featureId);

    handle = await launchApp(world, testInfo, { traceName: 'planning-review' });
    await waitForReview(handle, 'Packaged planning review');
    await clickListRow(handle.page, 'Supervisor', { exact: true });
    await handle.page.getByRole('button', { name: /Attention inbox, 1 pending/ }).click();
    const inbox = handle.page.getByRole('complementary', { name: 'Attention inbox' });
    await inbox.getByRole('button', { name: /^Review:/ }).click();
    await expect(inbox).toHaveCount(0);
    await expect(handle.page.getByLabel('Review editor')).toBeVisible();
    await setWindowSize(handle, 1440, 900);
    await captureBoth(handle, 'visual_a86879bee8f1', 'visual_64bb02b54688');

    // Validation failure with findings and proceed disabled with reason.
    // The strip names the count and the first blocker; Details lists the rest.
    await editMonaco(handle, '# invalid');
    const strip = handle.page.getByRole('region', { name: 'Review decision' });
    await expect(strip.locator('.review-doc__count')).toContainText(/^\d+ issues?/, {
      timeout: 15_000,
    });
    await expect(handle.page.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await strip.getByRole('button', { name: 'Details' }).click();
    await expect(handle.page.getByLabel('Validation findings')).toBeVisible();
    await setWindowSize(handle, 1440, 900);
    await captureBoth(handle, 'visual_f01a4f700061', 'visual_c1bd3b890004');
    await handle.page.keyboard.press('Escape');
    await expect(handle.page.getByLabel('Validation findings')).toHaveCount(0);

    // Edit mode with unsaved changes and dirty state.
    await editMonaco(handle, `${VALID_PLAN}\nUnsaved edit before capture.\n`);
    await expect(handle.page.getByRole('button', { name: 'Save draft' })).toBeEnabled();
    await captureAtSize(handle, 1440, 900, 'visual_8bb6c56c9453', 'visual_de8458c48d42');

    // Sanitized Markdown preview of the plan artifact.
    const views = handle.page.getByRole('group', { name: 'Review view' });
    await views.getByRole('button', { name: 'Preview' }).click();
    await expect(handle.page.getByLabel('Sanitized Markdown preview')).toBeVisible();
    await captureAtSize(handle, 1440, 900, 'visual_21029b374925', 'visual_917f1838402a');
    await views.getByRole('button', { name: 'Edit' }).click();

    // Save the draft with the expected revision.
    await handle.page.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      handle.page.getByRole('status').filter({ hasText: 'Saved to the server.' }),
    ).toBeVisible();

    // Side-by-side edit and preview split at wide width.
    await setWindowSize(handle, 1728, 1117);
    await views.getByRole('button', { name: 'Split' }).click();
    await expect(handle.page.getByRole('region', { name: 'Preview' })).toBeVisible();
    await captureBoth(handle, 'visual_59cf5a463325', 'visual_2282eb0674a2');
    await views.getByRole('button', { name: 'Edit' }).click();
    await editMonaco(handle, `${VALID_PLAN}\nLocal revision before conflict.\n`);
    const session = await handle.page.evaluate(
      (id) => window.agentico.readReview({ featureId: id }),
      featureId,
    );
    await handle.page.evaluate(
      ({ id, review }) =>
        window.agentico.saveReview({
          featureId: id,
          reviewId: review.reviewId,
          baseRevision: review.draftRevision,
          text: `${review.text}\nConcurrent server change.\n`,
        }),
      { id: featureId, review: session },
    );
    await handle.page.getByRole('button', { name: 'Save draft' }).click();
    await expect(handle.page.getByLabel('Reconcile stale review draft')).toBeVisible();
    await captureAtSize(handle, 1440, 900, 'visual_d77d4cf593b2', 'visual_0081a79aab16');
    // Replacing names what is lost and waits for consent.
    await handle.page
      .getByLabel('Reconcile stale review draft')
      .getByRole('button', { name: 'Replace server', exact: true })
      .click();
    const replace = handle.page.getByRole('alertdialog', { name: 'Replace the server draft?' });
    await expect(replace).toContainText('Concurrent server change.');
    await replace.getByRole('button', { name: 'Replace server', exact: true }).click();
    await expect(
      handle.page.getByRole('status').filter({ hasText: 'replaced the server draft' }),
    ).toBeVisible();

    await handle.page.getByRole('button', { name: 'Iterate' }).click();
    await waitForFeatureToLeaveStatus(handle.page, featureId, 'PlanNeedsReview');
    transcript.step(
      'saved revision, exposed validation failure, reconciled a concurrent change, then iterated',
    );

    // Create the follow-up feature through the running server, then stop it
    // before writing its deterministic review fixture. The iterated feature
    // intentionally remains under live planning supervision; mutating its
    // run files while that session is active would violate server ownership.
    await clickListRow(handle.page, 'Supervisor', { exact: true });
    await createFeatureViaForm(handle, {
      name: 'Follow-up planning review',
      description: 'A fresh review gate after an iterate decision.',
      repoPatterns: [/review-lab/],
    });
    const followUpFeatureId = await findFeatureId(handle, 'Follow-up planning review');
    await closeApp(handle);
    handle = null;
    seedPlanReview(world, followUpFeatureId, VALID_PLAN);
    handle = await launchApp(world, testInfo, { traceName: 'planning-review-approve' });
    await waitForReview(handle, 'Follow-up planning review');
    await editMonaco(handle, `${VALID_PLAN}\nApproved follow-up revision.\n`);
    await handle.page.getByRole('button', { name: 'Save draft' }).click();
    await expect(
      handle.page.getByRole('status').filter({ hasText: 'Saved to the server.' }),
    ).toBeVisible();
    // Approve stays disabled until the debounced validation reports on the
    // saved revision; wait on that observable result.
    await expect(handle.page.getByRole('button', { name: 'Approve' })).toBeEnabled({
      timeout: 15_000,
    });
    await handle.page.getByRole('button', { name: 'Approve' }).click();
    await waitForFeatureStatus(handle.page, followUpFeatureId, 'Implementing');
    transcript.step('fresh authoritative snapshot cleared the review and resumed implementation');
    await expect(handle.page.getByLabel('Feature Follow-up planning review')).toBeVisible();
    await expect(handle.page.getByRole('button', { name: 'Stop' })).toBeEnabled({
      timeout: 60_000,
    });
    await handle.page.getByRole('button', { name: 'Stop' }).click();
    const stopDialog = handle.page.getByRole('dialog', { name: 'Stop Follow-up planning review?' });
    await expect(
      stopDialog.getByRole('region', { name: /^Interrupts \d+ live sessions?$/ }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await stopDialog.getByRole('button', { name: 'Stop feature' }).click();
    await expect(stopDialog).toHaveCount(0);
    await waitForFeatureToLeaveStatus(handle.page, followUpFeatureId, 'Implementing');
    persistAppLogs(handle, 'planning-review-app-server');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) {
      persistAppLogs(handle, 'planning-review-app-server');
      await closeApp(handle).catch(() => {});
    }
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

async function waitForReview(handle: AppHandle, featureName: string): Promise<void> {
  // Reachable even while an open review has tucked the list.
  await clickListRow(handle.page, featureName, { timeout: 60_000 });
  await expect(handle.page.getByLabel('Review editor')).toBeVisible({ timeout: 30_000 });
  await expect(
    handle.page
      .getByRole('group', { name: 'Review view' })
      .getByRole('button', { name: 'Preview' }),
  ).toBeVisible({
    timeout: 30_000,
  });
}
