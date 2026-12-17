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

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StageTabs, type StageTab } from './StageTabs';

afterEach(cleanup);

const TABS: StageTab[] = [
  { id: 'live', label: 'Live', available: true },
  { id: 'changes', label: 'Changes', available: false, reason: 'Nothing to deliver yet.' },
  { id: 'document', label: 'Review doc', available: true },
  { id: 'files', label: 'Files', available: true },
];

function renderTabs(onSelect = vi.fn()) {
  render(
    <>
      <StageTabs tabs={TABS} selected="live" idPrefix="stage" onSelect={onSelect} />
      <div role="tabpanel" id="stage-panel" aria-labelledby="stage-tab-live" />
    </>,
  );
  return onSelect;
}

describe('StageTabs', () => {
  it('keeps all four tabs in order with one tab stop and a linked panel', () => {
    renderTabs();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Live', 'Changes', 'Review doc', 'Files']);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(tabs[0]).toHaveAttribute('aria-controls', 'stage-panel');
    expect(screen.getByRole('tabpanel', { name: 'Live' })).toBeInTheDocument();
  });

  it('browses with the arrow keys, Home and End without switching', async () => {
    const onSelect = renderTabs();
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    const changes = screen.getByRole('tab', { name: 'Changes' });
    expect(changes).toHaveFocus();
    // An unavailable tab is focusable and explains itself.
    expect(changes).toHaveAttribute('aria-disabled', 'true');
    expect(changes).toHaveAccessibleDescription('Nothing to deliver yet.');
    await user.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}{Home}');
    expect(screen.getByRole('tab', { name: 'Live' })).toHaveFocus();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('opens only an available tab on Enter, Space or click', async () => {
    const onSelect = renderTabs();
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard('{ArrowRight}{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
    await user.click(screen.getByRole('tab', { name: 'Changes' }));
    expect(onSelect).not.toHaveBeenCalled();
    await user.keyboard('{ArrowRight} ');
    expect(onSelect).toHaveBeenCalledWith('document');
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    expect(onSelect).toHaveBeenLastCalledWith('files');
  });
});
