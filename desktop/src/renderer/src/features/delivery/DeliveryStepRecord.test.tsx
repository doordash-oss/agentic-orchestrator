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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeliveryStepRecord } from './DeliveryStepRecord';
import { GAP_PULL_REQUEST, GAP_WHEN_HOW, type CompletedStep } from './deliverySummaryModel';

afterEach(cleanup);

const sessionStep: CompletedStep = {
  id: 'delivery-step-0',
  kind: 'merge',
  verb: 'merge',
  title: 'Merged',
  source: 'session',
  sessionIndex: 0,
  confirmedAt: '2026-12-15T10:00:00Z',
  accepted: true,
  summary: 'Merged 1 repository.',
  repos: [
    { repo: 'lib', result: 'Merged into its base branch.', tone: 'ok' },
    { repo: 'cli', result: 'Failed: Conflicts.', tone: 'bad' },
  ],
  gaps: [],
};

describe('DeliveryStepRecord', () => {
  it('shows a session record with its confirmed time and per-repository results', () => {
    render(<DeliveryStepRecord step={sessionStep} onOpenPullRequest={vi.fn()} />);
    const record = screen.getByRole('region', { name: 'Merged — record' });
    expect(within(record).getByText(/Confirmed/)).toBeVisible();
    expect(record.querySelector('time')).toHaveAttribute('datetime', '2026-12-15T10:00:00Z');
    const repos = within(record).getByRole('list', { name: 'Repositories in this step' });
    expect(
      within(repos)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['✓libMerged into its base branch.', '✕cliFailed: Conflicts.']);
    expect(within(record).queryByRole('button')).not.toBeInTheDocument();
    expect(within(record).queryByRole('list', { name: 'Not recorded' })).not.toBeInTheDocument();
  });

  it('labels a reconstructed record’s gaps and offers only evidence links', () => {
    const onOpen = vi.fn();
    render(
      <DeliveryStepRecord
        step={{
          id: 'delivery-step-reconstructed-publish',
          kind: 'publish',
          verb: 'publish',
          title: 'Published',
          source: 'reconstructed',
          accepted: true,
          summary: '1 repository has a pull request.',
          repos: [
            {
              repo: 'api',
              result: 'Has a pull request.',
              tone: 'ok',
              prUrl: 'https://x.test/api/pull/3',
            },
          ],
          gaps: [GAP_WHEN_HOW, GAP_PULL_REQUEST],
        }}
        onOpenPullRequest={onOpen}
      />,
    );
    const record = screen.getByRole('region', { name: 'Published — record' });
    expect(within(record).getByText('Rebuilt from what the server reports now.')).toBeVisible();
    const gaps = within(record).getByRole('list', { name: 'Not recorded' });
    expect(within(gaps).getByText(GAP_WHEN_HOW)).toBeVisible();
    expect(within(record).queryByRole('button')).not.toBeInTheDocument();
    within(record)
      .getByRole('link', { name: /Pull request #3/ })
      .click();
    expect(onOpen).toHaveBeenCalledWith('https://x.test/api/pull/3');
  });
});
