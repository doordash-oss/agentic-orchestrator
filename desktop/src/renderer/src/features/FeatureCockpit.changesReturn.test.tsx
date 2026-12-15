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
 * Return to diff: an explicit same-feature request takes the reader from
 * Changes to an inline decision; after an answer the way back is offered
 * beside the next request or the final result, revalidated before use, and
 * retired on use, a deliberate tab choice or a lost target.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem } from '../../../shared/ipc';
import { featureConfigSnapshot, featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { emptyAttentionDrafts } from './AttentionInbox';
import { FeatureCockpit } from './FeatureCockpit';
import { currentResult as current } from './attention/attentionRead';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

afterEach(cleanup);

const FEATURE_ID = 'abcd1234ef567890';

function help(session: string, second: number): AttentionItem {
  return {
    kind: 'help',
    id: `${FEATURE_ID}:${session}`,
    featureId: FEATURE_ID,
    sessionId: session,
    waitingSince: `2026-07-15T10:00:0${second}.000Z`,
    prompt: `Guidance needed for ${session}.`,
  };
}

const FIRST = help('help-one', 1);
const SECOND = help('help-two', 2);

function changesMock(activeRun = 1) {
  const mock = installAgenticoMock({
    feature: featureSnapshot({
      status: 'Running',
      activeRun,
      actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
    }),
  });
  mock.api.preflightCompletion.mockResolvedValue({
    featureId: FEATURE_ID,
    sourceRevision: 'rev-1',
    canMarkDone: false,
    repos: [{ repo: 'repo-a', publishable: true, touched: true, status: 'eligible' }],
  });
  mock.api.getRepositoryDiff.mockImplementation((request: { filePath?: string }) =>
    Promise.resolve({
      featureId: FEATURE_ID,
      repo: 'repo-a',
      sourceRevision: 'rev-1',
      files: [
        { path: 'src/a.ts', operation: 'modify', addedLines: 1, removedLines: 1 },
        { path: 'src/b.ts', operation: 'modify', addedLines: 1, removedLines: 0 },
      ],
      ...(request.filePath === undefined
        ? {}
        : { fileDiff: `@@ -1,1 +1,1 @@\n-old ${request.filePath}\n+new ${request.filePath}` }),
    }),
  );
  return mock;
}

let jump: ((attentionId: string) => void) | undefined;
let arrive: ((items: AttentionItem[]) => void) | undefined;

function Harness({ initial }: { initial: AttentionItem[] }) {
  const [items, setItems] = useState<AttentionItem[]>(initial);
  const [drafts, setDrafts] = useState(emptyAttentionDrafts);
  const [request, setRequest] = useState<{ requestId: number; attentionId: string } | null>(null);
  jump = (attentionId) =>
    setRequest((previous) => ({ requestId: (previous?.requestId ?? 0) + 1, attentionId }));
  arrive = setItems;
  return (
    <FeatureCockpit
      featureId={FEATURE_ID}
      titleHint="Search revamp"
      onClose={vi.fn()}
      onLoadedName={vi.fn()}
      attentionItems={items}
      refreshAttention={() => Promise.resolve(current(latestItems))}
      attentionDrafts={drafts}
      setAttentionDrafts={setDrafts}
      attentionPreviewRequest={request}
    />
  );
}

let latestItems: AttentionItem[] = [];

async function openChanges(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('tab', { name: 'Changes' }));
  const changes = await screen.findByRole('region', { name: /^Changes$/ });
  await within(changes).findByRole('region', { name: 'Changes in src/a.ts' });
  return changes;
}

async function answer(user: ReturnType<typeof userEvent.setup>, text: string) {
  const preview = await screen.findByRole('dialog', { name: 'Live agent preview' });
  const request = within(preview).getByRole('region', { name: 'Agent request' });
  await user.type(within(request).getByLabelText('Help reply'), text);
  await user.click(within(request).getByRole('button', { name: 'Send reply' }));
  return preview;
}

describe('Return to diff', () => {
  it('is offered beside the next request and the result, and resumes Changes once', async () => {
    const mock = changesMock();
    latestItems = [FIRST, SECOND];
    mock.api.sendHelp.mockImplementation((request: { sessionId?: string }) => {
      latestItems = latestItems.filter((item) => item.id !== `${FEATURE_ID}:${request.sessionId}`);
      act(() => arrive?.(latestItems));
      return Promise.resolve({ result: 'sent', request });
    });
    render(<Harness initial={latestItems} />);
    const user = userEvent.setup();
    await openChanges(user);

    act(() => jump?.(FIRST.id));
    await answer(user, 'First answer.');
    // The next request leads; the way back sits beside it without taking focus.
    await screen.findByRole('button', { name: 'Return to diff' });
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 3, name: /help-two/ })).toHaveFocus(),
    );

    await answer(user, 'Second answer.');
    await screen.findByText(/Nothing else is waiting here/);
    const back = screen.getByRole('button', { name: 'Return to diff' });
    const navigations = mock.api.getFeature.mock.calls.length;
    await user.click(back);

    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true'),
    );
    expect(mock.api.getFeature.mock.calls.length).toBeGreaterThan(navigations);
    expect(await screen.findByRole('region', { name: /^Changes$/ })).toBeInTheDocument();
    // Retired on use.
    expect(screen.queryByRole('button', { name: 'Return to diff' })).toBeNull();
  });

  it('leaves the comparison alone on a quiet arrival', async () => {
    changesMock();
    latestItems = [];
    render(<Harness initial={[]} />);
    const user = userEvent.setup();
    await openChanges(user);

    act(() => arrive?.([FIRST]));
    expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('dialog', { name: 'Live agent preview' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Return to diff' })).toBeNull();
  });

  it('retires on a deliberate tab choice', async () => {
    const mock = changesMock();
    latestItems = [FIRST];
    mock.api.sendHelp.mockImplementation((request: unknown) => {
      latestItems = [];
      act(() => arrive?.([]));
      return Promise.resolve({ result: 'sent', request });
    });
    render(<Harness initial={latestItems} />);
    const user = userEvent.setup();
    await openChanges(user);
    act(() => jump?.(FIRST.id));
    const preview = await answer(user, 'Done.');
    await screen.findByRole('button', { name: 'Return to diff' });
    await user.click(within(preview).getByRole('button', { name: 'Close live preview' }));
    await user.click(screen.getByRole('tab', { name: 'Changes' }));
    expect(screen.queryByRole('button', { name: 'Return to diff' })).toBeNull();
  });

  it('names a replaced run instead of returning to another comparison', async () => {
    const mock = changesMock();
    latestItems = [FIRST];
    mock.api.sendHelp.mockImplementation((request: unknown) => {
      latestItems = [];
      act(() => arrive?.([]));
      return Promise.resolve({ result: 'sent', request });
    });
    render(<Harness initial={latestItems} />);
    const user = userEvent.setup();
    await openChanges(user);
    act(() => jump?.(FIRST.id));
    await answer(user, 'Done.');

    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Running',
        activeRun: 2,
        actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Return to diff' }));
    expect(
      await screen.findByText('The comparison you were reading is no longer available.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Return to diff' })).toBeNull();
  });
});

describe('Feedback for this file', () => {
  function feedbackMock() {
    const mock = installAgenticoMock({
      feature: featureSnapshot({
        status: 'Running',
        actions: [
          { id: 'publish', enabled: true, disabledReasons: [] },
          { id: 'review-feedback', enabled: true, disabledReasons: [] },
        ],
      }),
    });
    mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
    mock.api.fetchReviewFeedback.mockResolvedValue({
      revision: 4,
      snapshotId: 'snap-1',
      repos: [
        {
          repo: 'repo-a',
          comments: [
            {
              stableRef: 'repo-a:review:1',
              selected: false,
              repo: 'repo-a',
              id: 1,
              type: 'review',
              path: 'src/a.ts',
              body: 'Rename this.',
            },
            {
              stableRef: 'repo-a:review:2',
              selected: false,
              repo: 'repo-a',
              id: 2,
              type: 'review',
              path: 'src/b.ts',
              body: 'Unrelated.',
            },
          ],
        },
      ],
    });
    const changes = changesMock();
    // changesMock installs its own snapshot; keep the feedback-capable one.
    changes.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Running',
        actions: [
          { id: 'publish', enabled: true, disabledReasons: [] },
          { id: 'review-feedback', enabled: true, disabledReasons: [] },
        ],
      }),
    );
    changes.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
    changes.api.fetchReviewFeedback.mockImplementation(mock.api.fetchReviewFeedback);
    return changes;
  }

  it('opens feedback scoped to the file and Back returns to the same comparison', async () => {
    feedbackMock();
    render(<Harness initial={[]} />);
    const user = userEvent.setup();
    const changes = await openChanges(user);
    await user.click(within(changes).getByRole('button', { name: 'Feedback for this file' }));

    const workspace = await screen.findByRole('dialog', { name: 'Address review feedback' });
    expect(await within(workspace).findByText('Rename this.')).toBeInTheDocument();
    expect(within(workspace).queryByText('Unrelated.')).toBeNull();
    expect(
      within(workspace).getAllByRole('button', { name: 'Remove file filter: src/a.ts' }).length,
    ).toBeGreaterThan(0);

    await user.click(within(workspace).getByRole('button', { name: 'Back to changes' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Address review feedback' })).toBeNull(),
    );
    expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'Changes in src/a.ts' })).toBeInTheDocument();
  });

  it('from the delivery dialog, replaces it with feedback and Back reopens the same file', async () => {
    const changes = feedbackMock();
    changes.api.getFeature.mockResolvedValue(
      featureSnapshot({
        status: 'Published',
        activeRun: 8,
        actions: [{ id: 'review-feedback', enabled: true, disabledReasons: [] }],
      }),
    );
    changes.api.getRun.mockResolvedValue({
      runNumber: 8,
      artifactCount: 1,
      timing: { totalSeconds: 60, byPhase: {} },
      cost: { totalUsd: 1, byPhase: {} },
    });
    render(<Harness initial={[]} />);
    const user = userEvent.setup();

    await screen.findByRole('region', { name: 'Feature aftercare' });
    await user.click(await screen.findByRole('button', { name: 'View changes' }));
    const dialog = await screen.findByRole('dialog', { name: 'Feature changes' });
    // Move to the second file so Back must restore this one, not the first.
    await within(dialog).findByRole('region', { name: 'Changes in src/a.ts' });
    await user.click(within(dialog).getByRole('button', { name: /^Next file/ }));
    await within(dialog).findByRole('region', { name: 'Changes in src/b.ts' });
    await user.click(within(dialog).getByRole('button', { name: 'Feedback for this file' }));

    const workspace = await screen.findByRole('dialog', { name: 'Address review feedback' });
    // One active dialog: the comparison was replaced, not stacked.
    expect(screen.queryByRole('dialog', { name: 'Feature changes' })).toBeNull();
    expect(await within(workspace).findByText('Unrelated.')).toBeInTheDocument();
    expect(within(workspace).queryByText('Rename this.')).toBeNull();

    await user.click(within(workspace).getByRole('button', { name: 'Back to changes' }));
    const reopened = await screen.findByRole('dialog', { name: 'Feature changes' });
    expect(screen.queryByRole('dialog', { name: 'Address review feedback' })).toBeNull();
    expect(
      await within(reopened).findByRole('region', { name: 'Changes in src/b.ts' }),
    ).toBeInTheDocument();
  });
});
