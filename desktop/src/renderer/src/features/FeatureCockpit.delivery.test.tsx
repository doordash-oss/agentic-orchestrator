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
 * Delivery from the cockpit: the summary, the palette and the native menu
 * agree on one gate; Cancel returns focus to the control that opened the
 * review; a confirmed step closes the dialog, is announced once and its
 * record receives focus.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompletionPreflightResult, FeatureSnapshot } from '../../../shared/ipc';
import type { FeatureCommandView } from '../../../shared/commands';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { emptyAttentionDrafts } from './AttentionInbox';
import { FeatureCockpit } from './FeatureCockpit';
import { runFeatureCommand } from './featureCommands';
import { currentResult as current } from './attention/attentionRead';
import { resetDeliverySessionForTests } from './delivery/deliverySession';
import { resetPublishLocksForTests } from './delivery/publishLocks';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

afterEach(() => {
  cleanup();
  resetDeliverySessionForTests();
  resetPublishLocksForTests();
});

const FEATURE_ID = 'abcd1234ef567890';

const DELIVERY_ACTIONS = [
  { id: 'publish', enabled: true, disabledReasons: [] },
  { id: 'merge', enabled: true, disabledReasons: [] },
  { id: 'mark-done', enabled: true, disabledReasons: [] },
  { id: 'cleanup', enabled: true, disabledReasons: [] },
] satisfies FeatureSnapshot['actions'];

function updatesPreflight(): CompletionPreflightResult {
  return {
    featureId: FEATURE_ID,
    sourceRevision: 'rev-updates',
    canMarkDone: true,
    repos: [
      {
        repo: 'repo-a',
        publishable: true,
        touched: true,
        status: 'unpublished_changes',
        prUrl: 'https://github.example/org/repo-a/pull/3',
        pendingCommits: 2,
        pushMode: 'fast_forward',
        pendingDirty: false,
      },
    ],
  };
}

function mountCockpit() {
  const onUiStateChange = vi.fn();
  render(
    <FeatureCockpit
      featureId={FEATURE_ID}
      titleHint="Search revamp"
      onClose={vi.fn()}
      onLoadedName={vi.fn()}
      attentionItems={[]}
      refreshAttention={() => Promise.resolve(current([]))}
      attentionDrafts={emptyAttentionDrafts()}
      setAttentionDrafts={vi.fn()}
      active
      onUiStateChange={onUiStateChange}
    />,
  );
  const lastCommand = (id: string): FeatureCommandView | undefined => {
    const calls = onUiStateChange.mock.calls as [{ commands: FeatureCommandView[] | null }][];
    return calls.at(-1)?.[0].commands?.find((command) => command.id === id);
  };
  return { lastCommand };
}

describe('FeatureCockpit delivery', () => {
  it('gives the summary, the palette and the native menu one label and one availability', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({ status: 'CodeReady', actions: DELIVERY_ACTIONS }),
    });
    mock.api.preflightCompletion.mockResolvedValue(updatesPreflight());
    const { lastCommand } = mountCockpit();

    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    const publish = await within(delivery).findByRole('button', { name: 'Publish updates' });
    await waitFor(() => expect(publish).toBeEnabled());
    await waitFor(() =>
      expect(lastCommand('feature.publish')).toMatchObject({
        label: 'Publish updates',
        effect: 'publish:updates',
        enabled: true,
      }),
    );
    // Nothing to merge yet, so the menu and the summary both withhold Merge.
    const merge = within(delivery).getByRole('button', { name: 'Merge' });
    expect(merge).toBeDisabled();
    expect(lastCommand('feature.merge')?.enabled).toBe(false);
    expect(lastCommand('feature.merge')?.reason).toBe('No repository has work to merge.');
  });

  it('returns focus to the summary control that opened the review on Cancel', async () => {
    const mock = installAgenticoMock({
      feature: featureSnapshot({ status: 'CodeReady', actions: DELIVERY_ACTIONS }),
    });
    mock.api.preflightCompletion.mockResolvedValue(updatesPreflight());
    mountCockpit();
    const user = userEvent.setup();

    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    const publish = await within(delivery).findByRole('button', { name: 'Publish updates' });
    await waitFor(() => expect(publish).toBeEnabled());
    await user.click(publish);
    const dialog = await screen.findByRole('dialog', { name: 'Publish reviewed changes' });
    await user.click(await within(dialog).findByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await waitFor(() => expect(publish).toHaveFocus());
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('closes a confirmed Mark done, announces it once and focuses its step record', async () => {
    const resting = featureSnapshot({ status: 'Published', actions: DELIVERY_ACTIONS });
    const mock = installAgenticoMock({ feature: resting });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-done',
      canMarkDone: true,
      repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'completed' }],
    });
    mock.api.getFeature.mockResolvedValue(resting);
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      mock.api.getFeature.mockResolvedValue({ ...resting, status: 'Done' });
      return Promise.resolve({ featureId: FEATURE_ID, action: 'mark-done', result: 'done' });
    });
    mountCockpit();
    const user = userEvent.setup();

    const delivery = await screen.findByRole('group', { name: 'Delivery actions' });
    const markDone = await within(delivery).findByRole('button', { name: 'Mark done' });
    await waitFor(() => expect(markDone).toBeEnabled());
    await act(async () => {
      expect(runFeatureCommand('feature.mark-done', { featureId: FEATURE_ID })).toBe('executed');
    });
    const dialog = await screen.findByRole('dialog', { name: 'Mark done' });
    const confirm = await within(dialog).findByRole('button', { name: 'Mark done' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledOnce();
    const record = await waitFor(() => {
      const element = document.getElementById('delivery-step-0');
      expect(element).not.toBeNull();
      return element!;
    });
    await waitFor(() => expect(record).toHaveFocus());
    // One announcement: only the cockpit's polite line is live; the summary's
    // copy of the result is visible but silent.
    const announcement = document.querySelector('.cockpit__announcement');
    expect(announcement?.textContent).toMatch(/is Done\.$/);
    const live = [...document.querySelectorAll('[role="status"], [aria-live]')].filter((region) =>
      region.textContent?.includes(announcement!.textContent!),
    );
    expect(live).toHaveLength(1);
  });
});
