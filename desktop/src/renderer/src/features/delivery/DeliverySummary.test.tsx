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

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { featureCommandViews } from '../../../../shared/commands';
import type { CompletionPreflightResult, FeatureSnapshot } from '../../../../shared/ipc';
import { featureCommandOwnerOf } from '../featureCommands';
import {
  deliveryAction,
  deliveryPreflight,
  deliverySnapshot,
  preflightRepo,
} from './deliveryFixtures';
import { deliveryVerbModels } from './deliveryGate';
import { classifyRepos } from './deliveryRepos';
import type { ConfirmedStep } from './deliverySession';
import { DeliverySummary, type DeliverySummaryProps } from './DeliverySummary';
import type { PreflightState } from './deliverySummaryModel';

afterEach(cleanup);

function verbsFor(
  snapshot: FeatureSnapshot,
  preflight: CompletionPreflightResult | null,
  preflightState: PreflightState,
) {
  return deliveryVerbModels({
    commands: featureCommandViews(snapshot.actions, featureCommandOwnerOf(snapshot), {
      hasSelection: true,
    }),
    preflight,
    repos: classifyRepos(preflight),
    preflightState,
    publishLocked: false,
  });
}

function renderSummary(
  overrides: Partial<DeliverySummaryProps> & {
    snapshot?: FeatureSnapshot;
    preflight?: CompletionPreflightResult | null;
  } = {},
): DeliverySummaryProps {
  const snapshot = overrides.snapshot ?? deliverySnapshot();
  const preflight = overrides.preflight === undefined ? deliveryPreflight() : overrides.preflight;
  const preflightState = overrides.preflightState ?? 'ready';
  const props: DeliverySummaryProps = {
    run: null,
    preflightState,
    verbs: verbsFor(snapshot, preflight, preflightState),
    steps: [],
    onRetryPreflight: vi.fn(),
    onVerb: vi.fn(),
    onRetryRepo: vi.fn(),
    onPassAction: vi.fn(),
    onOpenRunRecord: vi.fn(),
    onOpenChanges: vi.fn(),
    onOpenConfiguration: vi.fn(),
    onOpenPullRequest: vi.fn(),
    ...overrides,
    snapshot,
    preflight,
  };
  render(<DeliverySummary {...props} />);
  return props;
}

const failure = {
  code: 'publish_pull_request_failed',
  class: 'needs_action' as const,
  title: 'Pull request could not be opened',
  summary: 'GitHub refused the request.',
};

describe('DeliverySummary', () => {
  it('keeps the region name and a focusable headline', () => {
    renderSummary();
    const region = screen.getByRole('region', { name: 'Feature aftercare' });
    const heading = within(region).getByRole('heading', { level: 2 });
    expect(heading).toHaveTextContent('Ready for delivery');
    expect(heading).toHaveAttribute('tabindex', '-1');
  });

  it('lists outstanding work first, with failures before first delivery and later work', () => {
    renderSummary({
      snapshot: deliverySnapshot({ repos: ['api', 'web', 'zeta'] }),
      preflight: deliveryPreflight([
        preflightRepo('api'),
        preflightRepo('web', {
          status: 'unpublished_changes',
          prUrl: 'https://x.test/web/pull/41',
          pendingCommits: 3,
        }),
        preflightRepo('zeta', { error: failure }),
      ]),
    });
    const manifest = screen.getByRole('region', { name: 'Still to deliver' });
    const groups = within(manifest).getAllByRole('list');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual([
      'Needs attention',
      'First delivery',
      'Later work',
    ]);
    const failed = within(groups[0]!).getByRole('listitem');
    expect(failed).toHaveTextContent('Failed');
    expect(failed).toHaveTextContent('zeta');
    expect(within(groups[2]!).getByRole('listitem')).toHaveTextContent('3 commits');
    expect(within(groups[2]!).getByRole('link', { name: 'pull request #41' })).toBeVisible();
  });

  it('offers retry publish on a failed repository, held with the Publish reason when needed', async () => {
    const user = userEvent.setup();
    const props = renderSummary({
      snapshot: deliverySnapshot({ repos: ['zeta'] }),
      preflight: deliveryPreflight([preflightRepo('zeta', { error: failure })]),
    });
    await user.click(screen.getByRole('button', { name: 'Retry publish' }));
    expect(props.onRetryRepo).toHaveBeenCalledWith('zeta');
    cleanup();

    const held = deliverySnapshot({
      repos: ['zeta'],
      actions: [
        deliveryAction('publish', false, { code: 'paused', message: 'Publishing is paused' }),
        deliveryAction('cleanup'),
      ],
    });
    renderSummary({
      snapshot: held,
      preflight: deliveryPreflight([preflightRepo('zeta', { error: failure })]),
    });
    expect(screen.queryByRole('button', { name: 'Retry publish' })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Still to deliver' })).getByText(
        /Publishing is paused/,
      ),
    ).toBeVisible();
  });

  it('shows delivered pull requests immediately and keeps not-delivered repositories quiet', () => {
    renderSummary({
      snapshot: deliverySnapshot({ repos: ['api', 'web', 'tools'] }),
      preflight: deliveryPreflight([
        preflightRepo('api', { status: 'already_published', prUrl: 'https://x.test/api/pull/1' }),
        preflightRepo('web', { touched: false }),
        preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
      ]),
    });
    const delivered = screen.getByRole('list', { name: 'Pull requests' });
    expect(within(delivered).getByRole('listitem')).toHaveTextContent('Published');
    expect(
      within(delivered).getByRole('button', { name: 'Open api pull request #1 on GitHub' }),
    ).toBeVisible();
    const quiet = screen.getByRole('list', { name: 'Not delivered' });
    expect(within(quiet).getByText('Untouched')).toBeVisible();
    expect(within(quiet).getByText('Local only')).toBeVisible();
  });

  it('says unavailable, not delivered, when the preflight failed', async () => {
    const user = userEvent.setup();
    const props = renderSummary({ preflight: null, preflightState: 'failed' });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(
      'Delivery status couldn’t be read',
    );
    expect(
      within(screen.getByRole('list', { name: 'Not delivered' })).getAllByText('Unavailable'),
    ).toHaveLength(3);
    expect(screen.queryByText(/^\d+ delivered$/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Refresh delivery status' }));
    expect(props.onRetryPreflight).toHaveBeenCalledOnce();
  });

  it('retires unavailable actions after Done while retaining history and cleanup', () => {
    const disabled = { code: 'closed', message: 'Feature is done' };
    renderSummary({
      snapshot: deliverySnapshot({
        status: 'Done',
        repos: ['api'],
        actions: [
          deliveryAction('cleanup'),
          ...['publish', 'merge', 'mark-done', 'rebase', 'refactor', 'review-feedback'].map((id) =>
            deliveryAction(id, false, disabled),
          ),
        ],
      }),
      preflight: deliveryPreflight([
        preflightRepo('api', { status: 'completed', prUrl: 'https://x.test/api/pull/42' }),
      ]),
    });
    expect(screen.getByRole('heading', { name: 'Feature complete' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Follow-up actions' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Completed steps' })).toHaveTextContent('Published');
    expect(screen.queryByText(disabled.message)).toBeNull();
    expect(screen.getByRole('button', { name: 'Clean up' })).toBeEnabled();
  });

  it('omits unrelated verbs and gives the next action a single primary button', async () => {
    const user = userEvent.setup();
    const props = renderSummary();
    const actions = screen.getByRole('group', { name: 'Delivery actions' });
    const buttons = within(actions).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Mark done', 'Clean up', 'Publish']);
    const publish = within(actions).getByRole('button', { name: 'Publish' });
    expect(buttons.filter((button) => button.closest('[data-primary]'))).toEqual([publish]);
    await user.click(publish);
    expect(props.onVerb).toHaveBeenCalledWith('publish');
  });

  it('leads with the blocker and keeps cleanup secondary before Done', () => {
    const snapshot = deliverySnapshot({
      repos: ['api'],
      actions: [
        deliveryAction('publish', false, { code: 'held', message: 'Publishing is paused' }),
        deliveryAction('merge', false, { code: 'held', message: 'Merging is paused' }),
        deliveryAction('mark-done', false, { code: 'held', message: 'Not ready' }),
        deliveryAction('cleanup'),
      ],
    });
    renderSummary({
      snapshot,
      preflight: deliveryPreflight([
        preflightRepo('api', { status: 'blocked', blocker: 'base branch moved' }),
      ]),
    });
    expect(screen.getByText('api: Base branch moved.')).toBeVisible();
    const cleanupButton = screen.getByRole('button', { name: 'Clean up' });
    expect(cleanupButton).toBeEnabled();
    expect(cleanupButton.closest('[data-primary]')).toBeNull();
  });

  it('keeps pass launchers with their reasons and does not duplicate delivery verbs', async () => {
    const user = userEvent.setup();
    const props = renderSummary();
    const passes = screen.getByRole('region', { name: 'Follow-up actions' });
    expect(within(passes).getByRole('button', { name: /Plan refactor/ })).toBeEnabled();
    expect(within(passes).getByRole('button', { name: /Start rebase pass/ })).toBeDisabled();
    expect(within(passes).getByText('No repository is behind.')).toBeVisible();
    expect(within(passes).getByRole('button', { name: /Address review feedback/ })).toBeDisabled();
    expect(within(passes).queryByRole('button', { name: /Publish|Merge/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Publish' })).toHaveLength(1);
    await user.click(within(passes).getByRole('button', { name: /Plan refactor/ }));
    expect(props.onPassAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'refactor' }));
  });

  it('opens a completed step as a read-only record and shows the outcome without a second live region', async () => {
    const user = userEvent.setup();
    const step: ConfirmedStep = {
      verb: 'publish',
      label: 'Publish',
      confirmedAt: '2026-12-15T10:00:00Z',
      accepted: true,
      repos: [
        { repo: 'api', outcome: 'published', kind: 'new', prUrl: 'https://x.test/api/pull/7' },
      ],
      summary: 'Opened 1 pull request.',
    };
    const preflight = deliveryPreflight([
      preflightRepo('api', {
        status: 'unpublished_changes',
        prUrl: 'https://x.test/api/pull/7',
      }),
    ]);
    const props = renderSummary({
      snapshot: deliverySnapshot({ repos: ['api'] }),
      preflight,
      steps: [step],
      outcome: { message: 'Published 1 pull request.', stepIndex: 0 },
    });
    expect(screen.getByText('Published 1 pull request.')).toBeVisible();
    expect(screen.queryByRole('status', { name: /Published 1 pull request/ })).toBeNull();
    expect(
      screen.getByText('Published 1 pull request.').closest('[role="status"], [aria-live]'),
    ).toBeNull();
    // The outcome opens its record under a stable id for focus.
    const record = screen.getByRole('region', { name: 'Published — record' });
    expect(record).toHaveAttribute('id', 'delivery-step-0');
    expect(within(record).queryByRole('button')).not.toBeInTheDocument();
    expect(within(record).queryByRole('textbox')).not.toBeInTheDocument();
    await user.click(within(record).getByRole('link', { name: /Pull request #7/ }));
    expect(props.onOpenPullRequest).toHaveBeenCalledWith('https://x.test/api/pull/7');
    // New work on the same repository stays in the summary, not the record.
    expect(screen.getByRole('button', { name: 'Publish updates' })).toBeVisible();

    const toggle = screen.getByRole('button', { name: /^.?\s*Published$/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(screen.queryByRole('region', { name: 'Published — record' })).not.toBeInTheDocument();
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('region', { name: 'Published — record' })).toBeVisible();
  });
});
