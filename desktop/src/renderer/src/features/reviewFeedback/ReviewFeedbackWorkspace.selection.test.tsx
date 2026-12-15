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
 * File-scoped entry, the selection ledger and review, save recovery
 * confirmation and the launch gate of the review-feedback workspace.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  featureConfigSnapshot,
  featureSnapshot,
  installAgenticoMock,
  ipcError,
  type AgenticoMock,
} from '../../test/agenticoMock';
import { matchMediaState } from '../../test/setup';
import type { FeatureSnapshot } from '../../../../shared/ipc';
import { resetOperationLedgerForTests } from '../operations/operationLedger';
import { ReviewFeedbackWorkspace } from './ReviewFeedbackWorkspace';
import type {
  ReviewFeedbackDraftCommentView,
  ReviewFeedbackDraftView,
} from './reviewFeedbackDraftApi';

afterEach(() => {
  cleanup();
  resetOperationLedgerForTests();
});
beforeEach(() => {
  matchMediaState.narrowCockpit = false;
});

const PARENT_ID = 'abcd1234ef567890';

function comment(
  overrides: Partial<ReviewFeedbackDraftCommentView> &
    Pick<ReviewFeedbackDraftCommentView, 'stableRef' | 'repo' | 'id'>,
): ReviewFeedbackDraftCommentView {
  return { selected: false, type: 'review', author: 'octocat', ...overrides };
}

/** Two repositories with a renamed file, a substring decoy and pathless feedback. */
function draftView(overrides: Partial<ReviewFeedbackDraftView> = {}): ReviewFeedbackDraftView {
  return {
    revision: 7,
    repos: [
      {
        repo: 'repo-a',
        prUrl: '',
        comments: [
          comment({ stableRef: 'a:1', repo: 'repo-a', id: 1, path: 'src/new.ts', body: 'On new' }),
          comment({ stableRef: 'a:2', repo: 'repo-a', id: 2, path: 'src/old.ts', body: 'On old' }),
          comment({
            stableRef: 'a:3',
            repo: 'repo-a',
            id: 3,
            path: 'src/new.ts.bak',
            body: 'Decoy substring',
          }),
          comment({
            stableRef: 'a:4',
            repo: 'repo-a',
            id: 4,
            type: 'issue',
            body: 'Pathless note',
          }),
          comment({
            stableRef: 'a:5',
            repo: 'repo-a',
            id: 5,
            path: 'SRC/NEW.TS',
            body: 'Different case',
          }),
        ],
      },
      {
        repo: 'repo-b',
        prUrl: '',
        comments: [
          comment({ stableRef: 'b:1', repo: 'repo-b', id: 11, path: 'src/new.ts', body: 'Other' }),
          comment({ stableRef: 'b:2', repo: 'repo-b', id: 12, body: 'B two', selected: true }),
          comment({ stableRef: 'b:3', repo: 'repo-b', id: 13, body: 'B three', selected: true }),
        ],
      },
    ],
    ...overrides,
  };
}

function eligibleFeature() {
  return featureSnapshot({
    id: PARENT_ID,
    actions: [{ id: 'review-feedback', enabled: true, disabledReasons: [] }],
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Reads of any other feature answer as a pass of this parent, so launch validation holds. */
function routeChildReads(mock: AgenticoMock): void {
  const parentRead = mock.api.getFeature.getMockImplementation() as
    ((id: string) => Promise<unknown>) | undefined;
  mock.api.getFeature.mockImplementation((id: string) =>
    id === PARENT_ID || parentRead === undefined
      ? parentRead?.(id)
      : Promise.resolve(featureSnapshot({ id, parentId: PARENT_ID })),
  );
}

async function renderWorkspace({
  mock = installAgenticoMock(),
  draft = draftView(),
  props = {},
  config = true,
}: {
  mock?: AgenticoMock;
  draft?: ReviewFeedbackDraftView;
  props?: Partial<ComponentProps<typeof ReviewFeedbackWorkspace>>;
  config?: boolean;
} = {}) {
  if (config) mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
  mock.api.getFeature.mockResolvedValue(eligibleFeature());
  routeChildReads(mock);
  mock.api.fetchReviewFeedback.mockResolvedValue(draft);
  // A cooperative server by default: every save applies and bumps the revision.
  let server = draft;
  mock.api.updateReviewFeedbackSelection.mockImplementation(
    async ({ updates }: { updates: { stableRef: string; selected: boolean }[] }) => {
      const choices = new Map(updates.map((update) => [update.stableRef, update.selected]));
      server = {
        ...server,
        revision: server.revision + 1,
        repos: server.repos.map((group) => ({
          ...group,
          comments: group.comments.map((entry) => ({
            ...entry,
            selected: choices.get(entry.stableRef) ?? entry.selected,
          })),
        })),
      };
      return { revision: server.revision, repos: server.repos };
    },
  );
  const onBack = vi.fn();
  const onDispatched = vi.fn();
  render(
    <ReviewFeedbackWorkspace
      featureId={PARENT_ID}
      snapshot={featureSnapshot({ repos: ['repo-a', 'repo-b'] })}
      onBack={onBack}
      onDispatched={onDispatched}
      {...props}
    />,
  );
  await screen.findAllByText(/of \d+ comments visible/);
  return { mock, onBack, onDispatched, user: userEvent.setup() };
}

function feed(): HTMLElement {
  return screen.getByRole('main', { name: 'Review feedback' });
}

function visibleBodies(): string[] {
  return within(feed())
    .queryAllByRole('checkbox', { name: /^Select feedback/ })
    .map((box) => box.getAttribute('aria-label')!.replace('Select feedback: ', ''));
}

describe('feedback for one file', () => {
  const fileScope = { repo: 'repo-a', path: 'src/new.ts', oldPath: 'src/old.ts' };

  it('matches the exact repository and current path only, and offers the previous path', async () => {
    const { user } = await renderWorkspace({ props: { fileScope, backLabel: 'Back to changes' } });
    expect(visibleBodies()).toEqual(['On new']);
    expect(screen.getByRole('button', { name: 'Back to changes' })).toBeEnabled();
    expect(
      within(feed()).getByRole('button', { name: 'Remove file filter: src/new.ts' }),
    ).toBeVisible();
    const include = screen.getAllByRole('checkbox', {
      name: 'Include comments on src/old.ts',
    })[0]!;
    expect(include).not.toBeChecked();
    await user.click(include);
    expect(visibleBodies()).toEqual(['On new', 'On old']);
  });

  it('shows a clear empty result with a way to broaden scope', async () => {
    const { user } = await renderWorkspace({
      props: { fileScope: { repo: 'repo-a', path: 'src/none.ts' } },
    });
    expect(screen.getByText('No comments on src/none.ts in repo-a.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show all feedback' }));
    expect(visibleBodies()).toHaveLength(8);
    expect(screen.getByRole('radio', { name: /All feedback/ })).toBeChecked();
  });

  it('keeps the exact file and clears extra filters when a conflict reloads selections', async () => {
    const { mock, user } = await renderWorkspace({ props: { fileScope } });
    await user.click(screen.getByRole('checkbox', { name: 'octocat' }));
    mock.api.updateReviewFeedbackSelection.mockRejectedValueOnce(
      ipcError('review_feedback_revision_conflict', 'another writer'),
    );
    await user.click(screen.getByRole('checkbox', { name: 'Select feedback: On new' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Selections reloaded');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(screen.getByRole('checkbox', { name: 'octocat' })).not.toBeChecked();
    expect(visibleBodies()).toEqual(['On new']);
    expect(screen.getByRole('radio', { name: /repo-a/ })).toBeChecked();
  });

  it('explains when the feature can no longer take feedback and blocks launch', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
    mock.api.fetchReviewFeedback.mockResolvedValue(draftView());
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        id: PARENT_ID,
        actions: [
          {
            id: 'review-feedback',
            enabled: false,
            disabledReasons: [{ code: 'x', message: 'the pull request was closed' }],
          },
        ],
      }),
    );
    render(
      <ReviewFeedbackWorkspace
        featureId={PARENT_ID}
        snapshot={featureSnapshot()}
        onBack={vi.fn()}
        onDispatched={vi.fn()}
      />,
    );
    expect(await screen.findByText(/the pull request was closed/)).toBeVisible();
    expect(screen.getByRole('button', { name: /Address comments \(2\)/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
  });
});

describe('comment detail', () => {
  it('shows attribution and path, and closing restores the invoking comment control', async () => {
    const { user } = await renderWorkspace({
      draft: draftView({
        repos: [
          {
            repo: 'repo-a',
            prUrl: '',
            comments: [
              comment({
                stableRef: 'a:1',
                repo: 'repo-a',
                id: 1,
                path: 'src/new.ts',
                line: 4,
                body: 'Rename this',
                inReplyToId: 9,
              }),
            ],
          },
        ],
      }),
    });
    const opener = screen.getByRole('button', { name: 'View full comment' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Review comment from octocat' });
    expect(within(dialog).getByText('src/new.ts:4')).toBeVisible();
    expect(within(dialog).getByText('Reply to comment 9')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Review comment from octocat' })).toBeNull();
    expect(opener).toHaveFocus();
    // Escape closed only the detail, never the workspace.
    expect(screen.getByRole('dialog', { name: 'Address review feedback' })).toBeVisible();
  });
});

describe('selection ledger and review', () => {
  it('counts selections outside the view and launches all of them', async () => {
    const { user } = await renderWorkspace();
    await user.click(screen.getByRole('radio', { name: /repo-a/ }));
    await user.click(screen.getByRole('checkbox', { name: 'Select feedback: On new' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select feedback: On old' }));
    const ledger = screen.getByRole('group', { name: 'Selection' });
    expect(ledger).toHaveTextContent('5 of 8 comments match');
    expect(ledger).toHaveTextContent('4 selected across all repositories');
    expect(ledger).toHaveTextContent('2 selected outside this view');
    expect(screen.getByRole('button', { name: /Address comments \(4\)/ })).toBeInTheDocument();
    // Zero matches still report hidden selections.
    await user.type(screen.getByRole('searchbox', { name: 'File path' }), 'nothing-matches');
    expect(ledger).toHaveTextContent('0 of 8 comments match');
    expect(ledger).toHaveTextContent('4 selected outside this view');
  });

  it('reviews every selection grouped by repository with stable rows, then restores focus', async () => {
    const { mock, user } = await renderWorkspace();
    mock.api.updateReviewFeedbackSelection.mockImplementation(async () => ({
      revision: 8,
      repos: draftView().repos.map((group) => ({
        ...group,
        comments: group.comments.map((entry) =>
          entry.stableRef === 'b:2' ? { ...entry, selected: false } : entry,
        ),
      })),
    }));
    await user.click(screen.getByRole('checkbox', { name: 'octocat' }));
    const opener = screen.getByRole('button', { name: 'Review selected (2)' });
    await user.click(opener);
    const review = screen.getByRole('region', { name: 'Selected comments' });
    expect(within(review).getByRole('heading', { name: 'repo-b' })).toBeVisible();
    const row = within(review).getByRole('checkbox', { name: 'Select feedback: B two' });
    await user.click(row);
    // The row stays so it can be reselected, and totals update immediately.
    expect(
      within(review).getByRole('checkbox', { name: 'Select feedback: B two' }),
    ).not.toBeChecked();
    expect(screen.getByRole('button', { name: /Address comments \(1\)/ })).toBeInTheDocument();
    await waitFor(() => expect(within(review).getAllByText('Saved').length).toBeGreaterThan(0));
    await user.click(within(review).getByRole('button', { name: 'Back to feedback' }));
    expect(screen.queryByRole('region', { name: 'Selected comments' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'octocat' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Review selected (1)' })).toHaveFocus();
  });
});

describe('save recovery', () => {
  it('confirms how many unsaved choices a reload discards, focusing the safe option', async () => {
    const { mock, user } = await renderWorkspace();
    mock.api.updateReviewFeedbackSelection.mockRejectedValue(ipcError('E_IO', 'disk full'));
    await user.click(screen.getByRole('checkbox', { name: 'Select feedback: On new' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Reload saved selections' }));
    expect(screen.getByText('Discard 1 unsaved choice?')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep my choices' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Keep my choices' }));
    expect(screen.getByRole('checkbox', { name: 'Select feedback: On new' })).toBeChecked();
    expect(mock.api.fetchReviewFeedback).toHaveBeenCalledTimes(1);
    const reload = deferred<ReviewFeedbackDraftView>();
    mock.api.fetchReviewFeedback.mockReturnValueOnce(reload.promise);
    await user.click(screen.getByRole('button', { name: 'Reload saved selections' }));
    await user.click(screen.getByRole('button', { name: 'Discard and reload' }));
    // Choices stay until the reload succeeds.
    expect(screen.getByRole('checkbox', { name: 'Select feedback: On new' })).toBeChecked();
    await act(async () => reload.resolve(draftView()));
    expect(screen.getByRole('checkbox', { name: 'Select feedback: On new' })).not.toBeChecked();
  });

  it('Escape never leaves while a choice is unsaved, and waits for a pending save', async () => {
    const { mock, user, onBack } = await renderWorkspace();
    const save = deferred<{ revision: number; repos: ReviewFeedbackDraftView['repos'] }>();
    mock.api.updateReviewFeedbackSelection.mockReturnValueOnce(save.promise);
    await user.click(screen.getByRole('checkbox', { name: 'Select feedback: On new' }));
    await user.keyboard('{Escape}');
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => save.reject(ipcError('E_IO', 'disk full')));
    await user.keyboard('{Escape}');
    expect(onBack).not.toHaveBeenCalled();
  });

  it(
    'marks pending choices as saving and survives 513 edits followed by a later toggle',
    { timeout: 20_000 },
    async () => {
      const many = Array.from({ length: 513 }, (_, index) =>
        comment({ stableRef: `a:${index}`, repo: 'repo-a', id: index + 1, body: `Item ${index}` }),
      );
      const draft = draftView({ repos: [{ repo: 'repo-a', prUrl: '', comments: many }] });
      const { mock, user } = await renderWorkspace({ draft });
      const first = deferred<{ revision: number; repos: ReviewFeedbackDraftView['repos'] }>();
      const acked = (revision: number) => ({
        revision,
        repos: [
          {
            repo: 'repo-a',
            prUrl: '',
            comments: many.map((entry) => ({ ...entry, selected: true })),
          },
        ],
      });
      mock.api.updateReviewFeedbackSelection
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(acked(9))
        .mockResolvedValueOnce({
          revision: 10,
          repos: [
            {
              repo: 'repo-a',
              prUrl: '',
              comments: many.map((entry) => ({ ...entry, selected: entry.stableRef !== 'a:0' })),
            },
          ],
        });
      await user.click(screen.getByRole('button', { name: 'Select visible (513)' }));
      const target = screen.getByRole('checkbox', { name: 'Select feedback: Item 0' });
      expect(within(target.closest('article')!).getByText('Saving')).toBeVisible();
      await user.click(target);
      await act(async () => first.resolve(acked(8)));
      await waitFor(() => expect(mock.api.updateReviewFeedbackSelection).toHaveBeenCalledTimes(3));
      const calls = mock.api.updateReviewFeedbackSelection.mock.calls.map(
        (call) => call[0] as { expectedRevision: number; updates: unknown[] },
      );
      expect(calls.map((call) => [call.expectedRevision, call.updates.length])).toEqual([
        [7, 512],
        [8, 1],
        [9, 1],
      ]);
      expect(calls[2]!.updates).toEqual([{ stableRef: 'a:0', selected: false }]);
      // The older acknowledgements never revived the later toggle.
      await waitFor(() =>
        expect(screen.getByRole('checkbox', { name: 'Select feedback: Item 0' })).not.toBeChecked(),
      );
      expect(screen.getByRole('button', { name: /Address comments \(512\)/ })).toBeInTheDocument();
    },
  );

  it('marks choices replaced by another writer after a conflict', async () => {
    const { mock, user } = await renderWorkspace();
    mock.api.updateReviewFeedbackSelection.mockRejectedValueOnce(
      ipcError('review_feedback_revision_conflict', 'another writer'),
    );
    await user.click(screen.getByRole('checkbox', { name: 'Select feedback: On new' }));
    await screen.findByRole('alert');
    const card = screen
      .getByRole('checkbox', { name: 'Select feedback: On new' })
      .closest('article')!;
    expect(within(card).getByText('Replaced by a newer change')).toBeVisible();
  });
});

describe('launch gate', () => {
  it('keeps a deliberate choice when the inherited setting arrives late', async () => {
    const mock = installAgenticoMock();
    const config = deferred<ReturnType<typeof featureConfigSnapshot>>();
    mock.api.getFeatureConfig.mockReturnValue(config.promise);
    const { user } = await renderWorkspace({ mock, config: false });
    expect(screen.getByText('Choose whether to pause for review.')).toBeVisible();
    await user.click(screen.getByRole('radio', { name: 'Don’t pause' }));
    await act(async () => config.resolve(featureConfigSnapshot({})));
    const toggle = screen.getByRole('checkbox', {
      name: /Pause for Roadmap and Phase plan review/,
    });
    expect(toggle).not.toBeChecked();
  });

  it('offers Retry and an explicit choice when the setting cannot be read', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockRejectedValueOnce(ipcError('E_IO', 'unreadable'));
    const { user } = await renderWorkspace({ mock, config: false });
    expect(await screen.findByText(/couldn.t read this feature.s review setting/i)).toBeVisible();
    mock.api.getFeatureConfig.mockResolvedValue(featureConfigSnapshot({}));
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('checkbox', { name: /Pause for Roadmap and Phase plan review/ }),
    ).toBeChecked();
  });

  it('shows the gate’s effect on both records and requires consent for a change', async () => {
    const { mock, user } = await renderWorkspace();
    const toggle = await screen.findByRole('checkbox', {
      name: /Pause for Roadmap and Phase plan review/,
    });
    expect(screen.getByText(/stay On on Search revamp and the pass/)).toBeVisible();
    await user.click(toggle);
    expect(screen.getByText(/from On to Off/)).toBeVisible();
    const launch = screen.getByRole('button', { name: /Address comments \(2\)/ });
    expect(launch).toBeDisabled();
    expect(screen.getByText('Confirm the review-pause change first.')).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: /changes on both records/ }));
    expect(launch).toBeEnabled();
    // Changing the choice again withdraws the consent.
    await user.click(toggle);
    await user.click(toggle);
    expect(screen.getByRole('checkbox', { name: /changes on both records/ })).not.toBeChecked();
    expect(mock.api.launchReviewFeedbackChild).not.toHaveBeenCalled();
  });

  it('names the affected repositories and the publishing effects beside Launch', async () => {
    await renderWorkspace();
    const effects = screen.getByLabelText('What launching does');
    expect(effects).toHaveTextContent(/Affects repo-/);
    expect(effects).toHaveTextContent(/even when Search revamp publishes manually/);
  });

  it('rechecks eligibility at dispatch and submits once for repeated clicks', async () => {
    const { mock, user, onDispatched } = await renderWorkspace();
    const launch = deferred<{ childId: string; parentId: string }>();
    mock.api.launchReviewFeedbackChild.mockReturnValue(launch.promise);
    const button = screen.getByRole('button', { name: /Address comments \(2\)/ });
    await user.click(button);
    await user.click(button);
    await waitFor(() => expect(mock.api.launchReviewFeedbackChild).toHaveBeenCalledOnce());
    // Entry, the dispatch-time recheck and the guarded launch's fresh read.
    expect(mock.api.getFeature).toHaveBeenCalledTimes(3);
    expect(mock.api.launchReviewFeedbackChild).toHaveBeenCalledWith({
      parentId: PARENT_ID,
      expectedRevision: 7,
      gate: true,
    });
    await act(async () => launch.resolve({ childId: 'child-1', parentId: PARENT_ID }));
    expect(onDispatched).toHaveBeenCalledOnce();
  });

  it('does not dispatch when the dispatch-time recheck finds the feature ineligible', async () => {
    const { mock, user } = await renderWorkspace();
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        id: PARENT_ID,
        actions: [
          {
            id: 'review-feedback',
            enabled: false,
            disabledReasons: [{ code: 'x', message: 'a pass is already running' }],
          },
        ],
      }),
    );
    await user.click(screen.getByRole('button', { name: /Address comments \(2\)/ }));
    expect(await screen.findByText(/a pass is already running/)).toBeVisible();
    expect(mock.api.launchReviewFeedbackChild).not.toHaveBeenCalled();
  });

  it('recovers a launch whose response was lost only by a deliberate recovery', async () => {
    const { mock, user, onDispatched } = await renderWorkspace();
    mock.api.getFeature.mockResolvedValue(
      featureSnapshot({
        id: PARENT_ID,
        activeChild: {
          id: 'c0ffee00c0ffee00',
          name: 'Address feedback',
          kind: 'review-feedback',
          displayToken: 'RF',
          displayState: 'ready',
          pipeline: 'small',
          status: 'Created',
          startedAt: '2026-12-15T10:00:00Z',
        } as NonNullable<FeatureSnapshot['activeChild']>,
        actions: [
          {
            id: 'review-feedback',
            enabled: false,
            disabledReasons: [{ code: 'active_child', message: 'a pass is already running' }],
          },
        ],
      }),
    );
    routeChildReads(mock);
    mock.api.launchReviewFeedbackChild.mockResolvedValue({
      childId: 'c0ffee00c0ffee00',
      parentId: PARENT_ID,
      changed: 1,
    });
    await user.click(screen.getByRole('button', { name: /Address comments \(2\)/ }));
    // The active feedback pass blocks an ordinary launch: nothing is sent.
    const recover = await screen.findByRole('button', { name: 'Recover the earlier launch' });
    expect(mock.api.launchReviewFeedbackChild).not.toHaveBeenCalled();
    await user.click(recover);
    await waitFor(() =>
      expect(onDispatched).toHaveBeenCalledWith({
        childId: 'c0ffee00c0ffee00',
        receipt: 'Recovered the earlier launch · 1 changed since review',
      }),
    );
    expect(mock.api.launchReviewFeedbackChild).toHaveBeenCalledOnce();
  });

  it('explains the first block beside the launch action', async () => {
    const { user } = await renderWorkspace({
      draft: draftView({
        repos: [
          {
            repo: 'repo-a',
            prUrl: '',
            comments: [comment({ stableRef: 'a:1', repo: 'repo-a', id: 1, body: 'Only' })],
          },
        ],
      }),
    });
    expect(screen.getByText('Select at least one comment to address.')).toBeVisible();
    void user;
  });
});
