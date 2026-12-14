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

import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeatureSnapshot, OwnedError } from '../../../../shared/ipc';
import { featureSnapshot } from '../../test/agenticoMock';
import type { Destination } from '../../navigation/sessionNavigation';
import { FeatureSidebar, type FeatureSidebarProps } from './FeatureSidebar';
import { SidebarDisclosureContext, SidebarDisclosureStore } from './sidebarDisclosure';
import { buildSidebarModel } from './sidebarGroups';

afterEach(cleanup);

let scrolled: string[] = [];
beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.getAttribute('data-key') ?? this.id);
  };
});

function feature(id: string, status: string, overrides: Partial<FeatureSnapshot> = {}) {
  return featureSnapshot({
    id,
    name: `Feature ${id}`,
    status,
    createdAt: '2026-07-01T00:00:00Z',
    setup: { status: 'done', attempt: 1, tasks: [] },
    actions: [],
    ...overrides,
  });
}

function blocking(featureId: string): OwnedError {
  return {
    ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId },
    error: { code: 'iteration_budget_exhausted', class: 'blocking', title: 'Stopped', summary: '' },
  };
}

function setup(
  features: FeatureSnapshot[],
  selection: Destination,
  store = new SidebarDisclosureStore(),
) {
  const handlers = {
    onActivate: vi.fn(),
    onPreview: vi.fn(),
    onEndScan: vi.fn(),
  };
  const props = (rows: FeatureSnapshot[], next: Partial<FeatureSidebarProps> = {}) => ({
    serverKey: 'a',
    model: buildSidebarModel(rows, []),
    loaded: true,
    selection,
    revealToken: 0,
    ...handlers,
    ...next,
  });
  const view = render(
    <SidebarDisclosureContext.Provider value={store}>
      <FeatureSidebar {...props(features)} />
    </SidebarDisclosureContext.Provider>,
  );
  const rerender = (rows: FeatureSnapshot[], next: Partial<FeatureSidebarProps> = {}) =>
    view.rerender(
      <SidebarDisclosureContext.Provider value={store}>
        <FeatureSidebar {...props(rows, next)} />
      </SidebarDisclosureContext.Provider>,
    );
  return { handlers, rerender, store };
}

describe('FeatureSidebar groups', () => {
  it('toggles a heading without navigating, previewing or ending a scan', async () => {
    const { handlers } = setup([feature('r', 'Implementing')], { kind: 'supervisor' });
    const heading = screen.getByRole('button', { name: 'Running, 1 feature' });
    await userEvent.click(heading);
    expect(heading).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('option', { name: 'Feature r' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    expect(heading).toHaveAttribute('aria-expanded', 'true');
    expect(handlers.onActivate).not.toHaveBeenCalled();
    expect(handlers.onPreview).not.toHaveBeenCalled();
  });

  it('keeps a manual choice when its group disappears and returns', async () => {
    const running = [feature('r', 'Implementing')];
    const { rerender } = setup(running, { kind: 'supervisor' });
    await userEvent.click(screen.getByRole('button', { name: 'Running, 1 feature' }));
    rerender([feature('r', 'CodeReady')]);
    expect(screen.queryByRole('group', { name: 'Running' })).not.toBeInTheDocument();
    rerender(running);
    expect(screen.getByRole('button', { name: 'Running, 1 feature' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('opens an untouched done-only group once when resting work arrives', () => {
    const { rerender } = setup([feature('d', 'Done')], { kind: 'supervisor' });
    const heading = () => screen.getByRole('button', { name: /^Ready & past/ });
    expect(heading()).toHaveAttribute('aria-expanded', 'false');
    rerender([feature('d', 'Done'), feature('r', 'CodeReady')]);
    expect(heading()).toHaveAttribute('aria-expanded', 'true');
    rerender([feature('d', 'Done'), feature('r', 'Done')]);
    expect(heading()).toHaveAttribute('aria-expanded', 'true');
  });

  it('says an empty workspace is empty only once a read confirmed it', () => {
    const { rerender } = setup([], { kind: 'supervisor' });
    expect(screen.getByText(/No features on this server yet/)).toBeVisible();
    rerender([], { loaded: false });
    expect(screen.queryByText(/No features on this server yet/)).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Supervisor' })).toBeVisible();
  });
});

describe('FeatureSidebar keeps the keyboard through live moves', () => {
  it('keeps focus on a row that moves between open groups, without ending the scan', () => {
    const { rerender, handlers } = setup([feature('x', 'Implementing')], {
      kind: 'feature',
      featureId: 'x',
    });
    const row = screen.getByRole('option', { name: 'Feature x' });
    act(() => row.focus());
    rerender([feature('x', 'Implementing', { errors: [blocking('x')] })]);
    const moved = within(screen.getByRole('group', { name: 'Needs you' })).getByRole('option', {
      name: 'Feature x',
    });
    expect(moved).toHaveFocus();
    expect(handlers.onEndScan).not.toHaveBeenCalled();
    expect(handlers.onPreview).not.toHaveBeenCalled();
  });

  it('follows a focused row into a closed group by focusing that heading, which names it', async () => {
    const store = new SidebarDisclosureStore();
    store.setOpen('a', 'needs-you', false);
    const rows = [
      feature('x', 'Implementing'),
      feature('f', 'Implementing', { errors: [blocking('f')] }),
    ];
    const { rerender } = setup(rows, { kind: 'feature', featureId: 'x' }, store);
    act(() => screen.getByRole('option', { name: 'Feature x' }).focus());
    rerender([
      feature('x', 'Implementing', { errors: [blocking('x')] }),
      feature('f', 'Implementing', { errors: [blocking('f')] }),
    ]);
    const heading = screen.getByRole('button', {
      name: 'Needs you, 2 features, includes selected Feature x',
    });
    expect(heading).toHaveFocus();
    expect(heading).toHaveAttribute('aria-expanded', 'false');
    // The keyboard scan continues from the heading.
    await userEvent.keyboard('{ArrowUp}');
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveFocus();
  });

  it('hands focus to a nearby survivor when the focused row disappears', () => {
    const rows = [
      feature('a1', 'Implementing', { createdAt: '2026-07-03T00:00:00Z' }),
      feature('a2', 'Implementing', { createdAt: '2026-07-02T00:00:00Z' }),
      feature('a3', 'Implementing', { createdAt: '2026-07-01T00:00:00Z' }),
    ];
    const { rerender } = setup(rows, { kind: 'supervisor' });
    act(() => screen.getByRole('option', { name: 'Feature a2' }).focus());
    rerender([rows[0]!, rows[2]!]);
    expect(screen.getByRole('option', { name: 'Feature a3' })).toHaveFocus();
  });

  it('falls back to Supervisor when the last row and its heading go', () => {
    const { rerender } = setup([feature('only', 'Implementing')], { kind: 'supervisor' });
    act(() => screen.getByRole('option', { name: 'Feature only' }).focus());
    rerender([]);
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveFocus();
  });
});

describe('FeatureSidebar reveal', () => {
  it('reveals the selected row on a deliberate navigation, never on a background update', () => {
    const rows = [feature('x', 'Implementing')];
    const selection: Destination = { kind: 'feature', featureId: 'x' };
    const { rerender } = setup(rows, selection);
    scrolled = [];
    rerender([...rows, feature('y', 'Implementing')]);
    expect(scrolled).not.toContain('x');
    rerender([...rows, feature('y', 'Implementing')], { revealToken: 1 });
    expect(scrolled).toContain('x');
  });

  it('reveals the closed heading instead of reopening the group', () => {
    const store = new SidebarDisclosureStore();
    store.setOpen('a', 'running', false);
    const { rerender } = setup(
      [feature('x', 'Implementing')],
      { kind: 'feature', featureId: 'x' },
      store,
    );
    scrolled = [];
    rerender([feature('x', 'Implementing')], { revealToken: 1 });
    expect(scrolled).toStrictEqual(['group:running']);
    expect(screen.getByRole('button', { name: /^Running/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });
});
