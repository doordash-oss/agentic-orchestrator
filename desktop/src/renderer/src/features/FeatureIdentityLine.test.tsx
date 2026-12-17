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
import { afterEach, describe, expect, it } from 'vitest';
import { FeatureIdentityLine } from './FeatureIdentityLine';

afterEach(cleanup);

describe('FeatureIdentityLine', () => {
  it('keeps the repository, its branch and the extra count together', () => {
    render(
      <FeatureIdentityLine
        identity={{ repo: 'api', branch: 'feat/long-branch', others: ['web', 'docs'] }}
      />,
    );
    const group = screen.getByRole('group', { name: 'Repository and branch' });
    expect(within(group).getByText('api')).toHaveAttribute('title', 'api');
    expect(within(group).getByText('feat/long-branch')).toHaveAttribute(
      'title',
      'feat/long-branch',
    );
    expect(within(group).getByRole('button', { name: '+2 repositories' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('lists every repository in full from the keyboard and closes on Escape', async () => {
    render(<FeatureIdentityLine identity={{ repo: 'api', branch: null, others: ['web'] }} />);
    const user = userEvent.setup();
    await user.tab();
    const more = screen.getByRole('button', { name: '+1 repository' });
    expect(more).toHaveFocus();
    await user.keyboard('{Enter}');
    const list = screen.getByRole('list', { name: 'All repositories' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['api', 'web']);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('list', { name: 'All repositories' })).not.toBeInTheDocument();
  });

  it('renders nothing for a feature without repositories', () => {
    const { container } = render(
      <FeatureIdentityLine identity={{ repo: null, branch: null, others: [] }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
