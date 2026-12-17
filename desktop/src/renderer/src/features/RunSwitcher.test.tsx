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

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAgenticoMock } from '../test/agenticoMock';
import { claimTransientPopover } from '../components/transientPopover';
import { RunSwitcher, type RunChoice } from './RunSwitcher';

afterEach(cleanup);

const OWNER = 'abcd1234ef567890';
const PARENT = 'ffff0000eeee1111';

/** A server over runs 1..`current` (newest first), eight per page. */
function serveRuns(current: number, sealReason = 'Completed') {
  return ({ page }: { featureId: string; page: number }) => {
    const all = Array.from({ length: current }, (_, i) => current - i);
    const slice = all.slice((page - 1) * 8, page * 8);
    return Promise.resolve({
      runs: slice.map((runNumber) => ({
        runNumber,
        artifactCount: 0,
        currentPhase: 'implement',
        ...(runNumber === current ? {} : { sealReason, sealedAt: '2026-08-03T11:00:00Z' }),
      })),
      page,
      pageSize: 8,
      total: all.length,
      totalPages: Math.ceil(all.length / 8),
    });
  };
}

function renderSwitcher(selection: RunChoice, onSelect = vi.fn(), withParent = false) {
  const view = render(
    <RunSwitcher
      owner={{
        featureId: OWNER,
        label: 'Refactor pass',
        currentRunNumber: 12,
        currentPhase: 'plan',
      }}
      {...(withParent
        ? { parent: { featureId: PARENT, label: 'Checkout', currentRunNumber: 0 } }
        : {})}
      selection={selection}
      onSelect={onSelect}
    />,
  );
  return { ...view, onSelect };
}

const choices = () =>
  within(screen.getByRole('menu'))
    .getAllByRole('menuitemradio')
    .map((item) => item.getAttribute('aria-label'));

describe('RunSwitcher keyboard', () => {
  it('browses with arrows, Home and End without committing, then commits once on Enter', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns.mockImplementation(serveRuns(12));
    const { onSelect } = renderSwitcher({ featureId: OWNER, runNumber: null });
    const user = userEvent.setup();

    screen.getByRole('button', { name: /^Switch run/ }).focus();
    await user.keyboard('{ArrowDown}');
    const menu = await screen.findByRole('menu', { name: 'Switch run' });
    await waitFor(() => expect(choices()).toHaveLength(9));
    expect(document.activeElement).toHaveAttribute('data-run-switcher-item', 'current');

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.activeElement).toHaveAttribute('data-run-switcher-item', 'run-10');
    await user.keyboard('{End}');
    expect(document.activeElement).toHaveAttribute('data-run-switcher-item', 'more');
    await user.keyboard('{Home}');
    expect(document.activeElement).toHaveAttribute('data-run-switcher-item', 'current');
    expect(onSelect).not.toHaveBeenCalled();
    expect(mock.api.getRun).not.toHaveBeenCalled();

    await user.keyboard('{ArrowDown}{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith({ featureId: OWNER, runNumber: 11 });
    expect(menu).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Switch run/ })).toHaveFocus();
  });

  it('closes on Escape and restores focus to the trigger', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns.mockImplementation(serveRuns(3));
    renderSwitcher({ featureId: OWNER, runNumber: null });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Switch run/ }));
    await screen.findByRole('menu');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Switch run/ })).toHaveFocus();
  });

  it('keeps keyboard focus on Load older while appending, then reaches the end', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns.mockImplementation(serveRuns(12));
    renderSwitcher({ featureId: OWNER, runNumber: null });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Switch run/ }));
    await waitFor(() => expect(choices()).toHaveLength(9));
    await user.keyboard('{End}{Enter}');
    await waitFor(() => expect(choices()).toHaveLength(12));
    // The last step ends the list: focus lands on the first newly revealed run.
    expect(document.activeElement).toHaveAttribute('data-run-switcher-item', 'run-3');
    expect(screen.getByText('Oldest run reached.')).toBeVisible();
  });

  it('reopens on the selected older run with its neighbor while Current stays reachable', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns.mockImplementation(serveRuns(12));
    renderSwitcher({ featureId: OWNER, runNumber: 2 });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Switch run/ }));
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('data-run-switcher-item', 'run-2'),
    );
    expect(choices()).toContain('Run 1 · Implement · sealed by completed · Aug 3, 2026');
    expect(screen.getByRole('menuitemradio', { name: /^Current/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitemradio', { name: /^Run 2 · / })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('closes when another transient popover opens', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns.mockImplementation(serveRuns(3));
    renderSwitcher({ featureId: OWNER, runNumber: null });
    await userEvent.click(screen.getByRole('button', { name: /^Switch run/ }));
    await screen.findByRole('menu');
    act(() => {
      claimTransientPopover(() => {});
    });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});

describe('RunSwitcher owners', () => {
  it('browses the parent list separately and names the owner in every choice', async () => {
    const mock = installAgenticoMock();
    mock.api.listRuns.mockImplementation(
      ({ featureId, page }: { featureId: string; page: number }) =>
        featureId === PARENT
          ? serveRuns(4, 'Shipped')({ featureId, page })
          : serveRuns(12)({ featureId, page }),
    );
    const { onSelect } = renderSwitcher({ featureId: OWNER, runNumber: null }, vi.fn(), true);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Switch run.*of Refactor pass/ }));
    await waitFor(() => expect(choices()).toHaveLength(9));
    expect(choices()[0]).toMatch(/· Refactor pass$/);

    await user.click(screen.getByRole('menuitem', { name: 'Browse runs of parent Checkout' }));
    await waitFor(() => expect(choices()).toHaveLength(4));
    expect(choices()[0]).toBe('Current · Run 4 · Checkout');
    expect(choices()[1]).toMatch(/^Run 3 · Implement · sealed by shipped .*· Checkout$/);
    // Browsing the parent changes nothing until a run is chosen.
    expect(onSelect).not.toHaveBeenCalled();

    await user.click(screen.getByRole('menuitemradio', { name: /^Current · Run 4/ }));
    expect(onSelect).toHaveBeenCalledWith({ featureId: PARENT, runNumber: null });
  });
});
