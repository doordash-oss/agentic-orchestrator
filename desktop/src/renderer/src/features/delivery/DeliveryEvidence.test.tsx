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
import { buildCanonicalError } from '../../../../shared/errors';
import type { RelationshipChildView } from '../../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../../test/agenticoMock';
import { DeliveryEvidence, changesSummary, type DeliveryEvidenceProps } from './DeliveryEvidence';
import { deliveryPreflight, preflightRepo } from './deliveryFixtures';
import { classifyRepos } from './deliveryRepos';
import type { DeliveryEvidence as Evidence, RepoEvidence } from './useDeliveryEvidence';

afterEach(cleanup);

const repo = (name: string, overrides: Partial<RepoEvidence> = {}): RepoEvidence => ({
  repo: name,
  status: 'ready',
  files: 0,
  additions: 0,
  deletions: 0,
  truncated: false,
  ...overrides,
});

const PR = 'https://x.test/api/pull/12';
const snapshot = featureSnapshot({
  status: 'Published',
  activeRun: 3,
  actions: [],
  repos: ['api', 'web', 'tools'],
  repoStatus: [{ name: 'api', publishable: true, prUrl: PR, freshness: 'in sync' }],
});
const repos = classifyRepos(
  deliveryPreflight([preflightRepo('api', { status: 'already_published', prUrl: PR })]),
);

function renderEvidence(evidence: Evidence, overrides: Partial<DeliveryEvidenceProps> = {}) {
  const props: DeliveryEvidenceProps = {
    snapshot,
    run: null,
    repos,
    evidence,
    onRetryRepo: vi.fn(),
    onRetryReview: vi.fn(),
    onOpenRunRecord: vi.fn(),
    onOpenChanges: vi.fn(),
    onOpenConfiguration: vi.fn(),
    onOpenPullRequest: vi.fn(),
    ...overrides,
  };
  render(<DeliveryEvidence {...props} />);
  return props;
}

describe('changesSummary', () => {
  it('shows partial totals with their coverage', () => {
    expect(
      changesSummary([
        repo('api', { files: 10, additions: 70, deletions: 8 }),
        repo('web', { files: 2, additions: 10, deletions: 2 }),
        repo('tools', { status: 'failed' }),
      ]),
    ).toBe('12 files · +80 −10 across 2 of 3 repositories');
  });

  it('distinguishes loading, a known zero, reclaimed worktrees and failed reads', () => {
    expect(changesSummary([repo('api', { status: 'loading' })])).toBe('Reading changes…');
    expect(changesSummary([repo('api', { status: 'empty' })])).toBe('0 files · +0 −0');
    expect(changesSummary([repo('api', { status: 'reclaimed' })])).toMatch(
      /Worktrees were removed/,
    );
    expect(changesSummary([repo('api', { status: 'failed' })])).toBe('Changes couldn’t be read.');
  });
});

describe('DeliveryEvidence', () => {
  it('names missing repositories and retries only recoverable reads', async () => {
    const user = userEvent.setup();
    const props = renderEvidence({
      repos: [
        repo('api', { files: 1, additions: 3 }),
        repo('web', {
          status: 'failed',
          error: buildCanonicalError('E_GATEWAY'),
        }),
        repo('tools', { status: 'reclaimed' }),
      ],
      review: { status: 'none' },
    });
    const notes = screen.getByRole('list', { name: 'Repositories not fully read' });
    expect(within(notes).getByText(/Worktree removed/)).toBeVisible();
    expect(within(notes).getByText(/Couldn’t read changes/)).toBeVisible();
    expect(within(notes).getAllByRole('button')).toHaveLength(1);
    await user.click(within(notes).getByRole('button', { name: 'Retry reading web changes' }));
    expect(props.onRetryRepo).toHaveBeenCalledWith('web');
    expect(screen.getByText('1 file · +3 −0 across 1 of 3 repositories')).toBeVisible();
  });

  it('says comments could not be read, never zero, when the feedback read failed', async () => {
    const user = userEvent.setup();
    const props = renderEvidence({
      repos: [repo('api')],
      review: { status: 'failed', error: buildCanonicalError('E_GATEWAY') },
    });
    expect(screen.getByText('Comments unavailable')).toBeVisible();
    expect(screen.queryByText(/no unresolved comments/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry reading comments' }));
    expect(props.onRetryReview).toHaveBeenCalledOnce();
  });

  it('reports zero comments only after a successful read', () => {
    renderEvidence({
      repos: [repo('api')],
      review: {
        status: 'ready',
        result: { featureId: snapshot.id, revision: 1, snapshotId: 's', repos: [] },
      },
    });
    expect(screen.getByText('No unresolved comments')).toBeVisible();
  });

  it('copies the exact PR URL and refreshes feedback independently of changes', async () => {
    const user = userEvent.setup();
    const { api } = installAgenticoMock();
    const props = renderEvidence({
      repos: [repo('api')],
      review: {
        status: 'ready',
        result: { featureId: snapshot.id, revision: 1, snapshotId: 's', repos: [] },
      },
    });
    await user.click(screen.getByRole('button', { name: 'Copy api pull request link' }));
    expect(api.writeClipboardText).toHaveBeenCalledWith(PR);
    expect(await screen.findByText('Copied')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Refresh review comments' }));
    expect(props.onRetryReview).toHaveBeenCalledOnce();
    expect(props.onRetryRepo).not.toHaveBeenCalled();
  });

  it('opens the feedback workflow from a pending comment count', async () => {
    const user = userEvent.setup();
    const onReviewComments = vi.fn();
    renderEvidence(
      {
        repos: [repo('api')],
        review: {
          status: 'ready',
          result: {
            featureId: snapshot.id,
            revision: 1,
            snapshotId: 's',
            repos: [
              {
                repo: 'api',
                prUrl: PR,
                comments: [
                  { stableRef: 'api:review:1', selected: true, repo: 'api', id: 1, type: 'review' },
                ],
              },
            ],
          },
        },
      },
      { onReviewComments },
    );
    await user.click(screen.getByRole('button', { name: '1 unresolved comment' }));
    expect(onReviewComments).toHaveBeenCalledOnce();
  });

  it('distinguishes missing phases from recorded zero time or cost', async () => {
    const user = userEvent.setup();
    renderEvidence(
      { repos: [], review: { status: 'none' } },
      {
        run: {
          runNumber: 3,
          artifactCount: 0,
          timing: { totalSeconds: 120, byPhase: { Plan: 0, Implement: 120 } },
          cost: { totalUsd: 0, byPhase: { Review: 0 } },
        },
      },
    );
    await user.click(screen.getByText(/3 of .* phases recorded/));
    const table = screen.getByRole('table', { name: 'Time and cost by phase' });
    expect(within(table).getByRole('row', { name: /Plan 0s —/ })).toBeVisible();
    expect(within(table).getByRole('row', { name: /Review — \$0.00/ })).toBeVisible();
  });

  it('keeps changes, verification, pull requests, phases and past passes reachable', async () => {
    const user = userEvent.setup();
    const closedPass: RelationshipChildView = {
      id: 'child0000ef567890',
      name: 'Earlier pass',
      kind: 'refactor',
      displayToken: 'refactor:child0000ef567890',
      displayState: 'Closed — Completed',
      pipeline: 'large',
      status: 'Done',
      relationshipState: 'closed',
      startedAt: '2026-07-28T10:00:00Z',
      closedAt: '2026-07-29T10:00:00Z',
      outcome: 'completed',
      cost: { totalUsd: 1.25, byPhase: {} },
      integrationState: 'merged',
      warnings: [],
    };
    const props = renderEvidence(
      { repos: [repo('api')], review: { status: 'none' } },
      { snapshot: { ...snapshot, childHistory: [closedPass] } },
    );
    await user.click(screen.getByRole('button', { name: 'View changes' }));
    await user.click(screen.getByRole('button', { name: 'View run record' }));
    await user.click(screen.getByRole('button', { name: /Open api pull request #12 on GitHub/ }));
    await user.click(screen.getByRole('button', { name: 'Configuration' }));
    expect(props.onOpenChanges).toHaveBeenCalledOnce();
    expect(props.onOpenRunRecord).toHaveBeenCalledOnce();
    expect(props.onOpenPullRequest).toHaveBeenCalledWith(PR);
    expect(props.onOpenConfiguration).toHaveBeenCalledOnce();
    expect(screen.getByText('Phase details unavailable')).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Phases run' })).not.toBeInTheDocument();
    await user.click(screen.getByText('Pass history'));
    expect(screen.getByText(/Closed — Completed/)).toBeVisible();
  });
});
