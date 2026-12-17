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
import { captureBoth, editMonaco, findFeatureId } from '../helpers/reviewHelpers';
import { Transcript } from '../helpers/transcript';
import { createRepo, createWorld, destroyWorld, waitFor } from '../helpers/world';

test('packaged review recovers unsaved drafts and keeps hostile markdown inert', async ({}, testInfo) => {
  const transcript = new Transcript('review-draft-recovery', 'Local review-draft recovery journey');
  const world = createWorld('review-draft-recovery', {
    auth: { loggedIn: true, authMethod: 'oauth', email: 'e2e@example.invalid' },
    presetWorkspaceRoot: true,
  });
  createRepo(world, 'recovery-lab', { commit: true });
  let handle: AppHandle | null = null;
  try {
    handle = await launchApp(world, testInfo, { traceName: 'review-draft-recovery-create' });
    await createFeatureViaForm(handle, {
      name: 'Packaged recovery review',
      description: 'A real local-draft recovery fixture.',
      repoPatterns: [/recovery-lab/],
    });
    const featureId = await findFeatureId(handle, 'Packaged recovery review');
    await closeApp(handle);
    handle = null;

    const hostile = `${VALID_PLAN}\n<script>window.__escaped = true</script>\n[unsafe](javascript:alert(1))\n![unsafe](https://example.invalid/image.png)\n`;
    seedPlanReview(world, featureId, hostile);
    handle = await launchApp(world, testInfo, { traceName: 'review-draft-recovery-edit' });
    await openReview(handle, 'Packaged recovery review');
    // A document with no local text opens in Preview.
    const views = handle.page.getByRole('group', { name: 'Review view' });
    await expect(views.getByRole('button', { name: 'Preview' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const preview = handle.page.getByLabel('Sanitized Markdown preview');
    await expect(preview).toContainText('window.__escaped = true');
    await expect(preview.locator('script')).toHaveCount(0);
    await expect(preview.locator('a[href^="javascript:"]')).toHaveCount(0);
    await expect(preview.locator('img')).toHaveCount(0);
    await views.getByRole('button', { name: 'Edit' }).click();
    await editMonaco(handle, `${hostile}\nRecovered after relaunch.\n`);
    const session = await handle.page.evaluate(
      (id) => window.agentico.readReview({ featureId: id }),
      featureId,
    );
    await waitFor(
      () =>
        handle!.page
          .evaluate(
            async ({ id, review }) =>
              window.agentico.loadLocalReviewDraft({
                // Local review drafts are keyed by the connected server's identity.
                runtimeId:
                  (await window.agentico.getConnectionStatus()).serverKey ?? 'default-runtime',
                featureId: id,
                reviewId: review.reviewId,
              }),
            { id: featureId, review: session },
          )
          .then((draft) => draft?.text.includes('Recovered after relaunch.') === true),
      'owner-local review draft persisted before relaunch',
      10_000,
    );

    // Leave on the final keystroke: one real key, then Supervisor in the same
    // interaction, before the 350 ms recovery debounce could fire. A window
    // with room for the docked list beside the review keeps Supervisor one
    // click away (the default window tucks the list during a review).
    await setWindowSize(handle, 1440, 900);
    await expect(
      handle.page.getByRole('option', { name: 'Supervisor', exact: true }),
    ).toBeVisible();
    await handle.page.getByLabel('Review draft').click({ force: true });
    await handle.page.keyboard.press('Control+End');
    await handle.page.keyboard.type('Z');
    await handle.page.getByRole('option', { name: 'Supervisor', exact: true }).click();
    await waitFor(
      () =>
        handle!.page
          .evaluate(
            async ({ id, review }) =>
              window.agentico.loadLocalReviewDraft({
                runtimeId:
                  (await window.agentico.getConnectionStatus()).serverKey ?? 'default-runtime',
                featureId: id,
                reviewId: review.reviewId,
              }),
            { id: featureId, review: session },
          )
          .then((draft) => draft?.text.trimEnd().endsWith('Z') === true),
      'the final keystroke reached the owner-local copy after leaving the review',
      10_000,
    );
    await openReview(handle, 'Packaged recovery review');
    await expect(handle.page.getByText('Unsaved changes', { exact: true })).toBeVisible();
    await expect(handle.page.getByText('Unsaved changes restored.', { exact: true })).toBeVisible();
    transcript.step(
      'the last keystroke survived leaving the review at once and came back in place',
    );
    await closeApp(handle);
    handle = null;

    handle = await launchApp(world, testInfo, { traceName: 'review-draft-recovery' });
    await openReview(handle, 'Packaged recovery review');
    await expect(handle.page.getByText('Recovered unsaved draft', { exact: true })).toBeVisible();
    await expect(
      handle.page.getByRole('button', { name: 'Discard recovered draft' }),
    ).toBeVisible();
    await expect(handle.page.getByRole('button', { name: 'Compare to server' })).toBeVisible();
    await setWindowSize(handle, 1440, 900);
    await captureBoth(handle, 'visual_423c997270af', 'visual_0e4c3aa31ec2');
    await setWindowSize(handle, 760, 900);
    await expect(
      handle.page
        .getByRole('group', { name: 'Review view' })
        .getByRole('button', { name: 'Split' }),
    ).toHaveCount(0);
    await captureBoth(handle, 'visual_2227f2e34e7a', 'visual_096964bea111');
    await handle.page.getByRole('button', { name: 'Discard recovered draft' }).click();
    // Discarding names the local text that goes and waits for consent.
    const discard = handle.page.getByRole('alertdialog', { name: 'Discard recovered draft?' });
    await expect(discard.getByLabel('Local text that will be removed')).toContainText(
      'Recovered after relaunch.',
    );
    await discard.getByRole('button', { name: 'Discard recovered draft' }).click();
    await expect(discard).toHaveCount(0);
    await expect(handle.page.getByText('Saved draft', { exact: true })).toBeVisible();
    await expect(handle.page.getByText('Recovered unsaved draft', { exact: true })).toHaveCount(0);
    // After discard the editor buffer must reflect the server draft, not the discarded text.
    const editorText = await handle.page.evaluate(() => {
      const editors = (
        window as unknown as {
          monaco?: { editor: { getEditors: () => { getValue: () => string }[] } };
        }
      ).monaco;
      const ed = editors?.editor.getEditors()[0];
      return ed ? ed.getValue() : '';
    });
    expect(editorText).not.toContain('Recovered after relaunch.');
    transcript.step(
      'unsaved owner-local text survived app shutdown, was explicitly labeled, compared, then discarded',
    );
    persistAppLogs(handle, 'review-draft-recovery-app-server');
    transcript.write(testInfo);
  } finally {
    if (handle !== null) await closeApp(handle).catch(() => {});
    assertNoLeakedProcesses(world);
    destroyWorld(world);
  }
});

async function openReview(handle: AppHandle, name: string): Promise<void> {
  // Reachable even while an open review has tucked the list.
  await clickListRow(handle.page, name, { timeout: 60_000 });
  await expect(handle.page.getByLabel('Review editor')).toBeVisible({ timeout: 30_000 });
  await expect(
    handle.page
      .getByRole('group', { name: 'Review view' })
      .getByRole('button', { name: 'Preview' }),
  ).toBeVisible({
    timeout: 30_000,
  });
}
