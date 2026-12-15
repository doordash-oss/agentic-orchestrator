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

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { attentionClickOccurrence, type AttentionClick } from '../../shared/attentionClick';
import { ConnectionStateSchema, type AttentionItem } from '../../shared/ipc';
import App from './App';
import { installAgenticoMock, readySnapshot } from './test/agenticoMock';

const FEATURE = 'abcd1234ef567890';

function permission(id: string, summary: string, featureId?: string): AttentionItem {
  return {
    kind: 'permission',
    id,
    ...(featureId === undefined ? {} : { featureId }),
    sessionId: `session-${id}`,
    toolName: 'Bash',
    summary,
    waitingSince: `2026-12-01T10:00:0${id.slice(-1)}.000Z`,
  };
}

function clickFor(item: AttentionItem, overrides: Partial<AttentionClick> = {}): AttentionClick {
  return {
    clickId: `click-${item.id}`,
    kind: item.kind as AttentionClick['kind'],
    id: item.id,
    occurrence: attentionClickOccurrence(item),
    status: 'live',
    ...overrides,
  };
}

function setup(items: AttentionItem[]) {
  const mock = installAgenticoMock({
    connection: ConnectionStateSchema.parse({
      status: 'ready',
      stage: 'ready',
      detail: 'ready',
      ownership: 'external',
      kind: 'local',
    }),
    readiness: readySnapshot(),
    features: [
      {
        id: FEATURE,
        name: 'Search revamp',
        status: 'Implementing',
        currentPhase: 'Implement',
        repos: ['repo-a'],
        createdAt: '2026-07-14T10:00:00Z',
        activeRun: 1,
        runCount: 1,
        warnings: [],
        errors: [],
      },
    ],
    attention: { items },
  });
  render(<App />);
  return mock;
}

async function ready(mock: ReturnType<typeof setup>) {
  await screen.findByRole('option', { name: 'Supervisor' });
  await waitFor(() =>
    expect(mock.api.setAttentionClickReadiness).toHaveBeenLastCalledWith({ ready: true }),
  );
}

describe('App notification landing', () => {
  it('lands on the exact non-first request and focuses its heading once', async () => {
    const first = permission('perm-1', 'printf first', FEATURE);
    const second = permission('perm-2', 'printf second', FEATURE);
    const mock = setup([first, second]);
    await ready(mock);
    const readsBefore = mock.api.getAttention.mock.calls.length;

    act(() => mock.emitAttentionClick({ type: 'click', click: clickFor(second) }));

    const cockpit = await screen.findByLabelText('Feature Search revamp');
    const request = (await within(cockpit).findAllByRole('region', { name: 'Agent request' })).at(
      -1,
    )!;
    const heading = within(request).getByRole('heading', { level: 3 });
    await waitFor(() => expect(heading).toHaveTextContent('printf second'));
    await waitFor(() => expect(heading).toHaveFocus());
    expect(within(request).getByRole('navigation', { name: 'Waiting requests' })).toHaveTextContent(
      '2 of 2',
    );
    expect(mock.api.acknowledgeAttentionClick).toHaveBeenCalledExactlyOnceWith({
      clickId: 'click-perm-2',
    });
    expect(mock.api.checkAttentionClick).toHaveBeenCalledWith({ clickId: 'click-perm-2' });
    expect(mock.api.getAttention.mock.calls.length).toBeGreaterThan(readsBefore);
    // Nothing was answered on the person's behalf.
    expect(mock.api.answerPermission).not.toHaveBeenCalled();
  });

  it('explains an expired click once, where the person is, without moving', async () => {
    const item = permission('perm-1', 'printf first', FEATURE);
    const mock = setup([item]);
    await ready(mock);
    const supervisor = screen.getByRole('option', { name: 'Supervisor' });
    expect(supervisor).toHaveAttribute('aria-selected', 'true');

    act(() =>
      mock.emitAttentionClick({ type: 'click', click: clickFor(item, { status: 'expired' }) }),
    );

    const notice = await screen.findByText('That request is no longer waiting.');
    expect(notice.closest('[role="status"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(supervisor).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('That request is no longer waiting.')).toBeNull();
  });

  it('names no server details for a click from another server', async () => {
    const item = permission('perm-1', 'printf first', FEATURE);
    const mock = setup([item]);
    await ready(mock);
    act(() =>
      mock.emitAttentionClick({
        type: 'click',
        click: clickFor(item, { status: 'foreign-server' }),
      }),
    );
    expect(
      await screen.findByText(
        'That alert came from another server. Check its inbox after switching to it.',
      ),
    ).toBeVisible();
    expect(mock.api.getAttention).toHaveBeenCalled();
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('offers a keyboard Retry after a failed check, and Retry lands without answering', async () => {
    const item = permission('perm-1', 'printf first', FEATURE);
    const mock = setup([item]);
    await ready(mock);
    mock.api.getAttention.mockImplementation(() => Promise.reject(new Error('offline')));

    act(() => mock.emitAttentionClick({ type: 'click', click: clickFor(item) }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByText('Could not confirm that the request is still waiting.')).toBeVisible();
    // The action never takes focus on its own.
    expect(retry).not.toHaveFocus();

    mock.api.getAttention.mockImplementation(() => Promise.resolve({ items: [item] }));
    retry.focus();
    await userEvent.keyboard('{Enter}');
    const cockpit = await screen.findByLabelText('Feature Search revamp');
    const heading = within(
      (await within(cockpit).findAllByRole('region', { name: 'Agent request' })).at(-1)!,
    ).getByRole('heading', { level: 3 });
    await waitFor(() => expect(heading).toHaveTextContent('printf first'));
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(mock.api.answerPermission).not.toHaveBeenCalled();
  });

  it('keeps a dialog in front, writes the note inside it, and never replays the click', async () => {
    const item = permission('perm-1', 'printf first', FEATURE);
    const mock = setup([item]);
    await ready(mock);
    act(() => mock.emitRouteRequest({ target: 'palette' }));
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    const search = within(palette).getByLabelText('Search features and commands');
    await userEvent.type(search, 'set');
    const readsBefore = mock.api.getAttention.mock.calls.length;

    act(() => mock.emitAttentionClick({ type: 'click', click: clickFor(item) }));

    expect(
      await within(palette).findByText(
        'A request is waiting. Find it in the inbox when you finish here.',
      ),
    ).toBeVisible();
    expect(search).toHaveFocus();
    expect(search).toHaveValue('set');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(mock.api.getAttention.mock.calls.length).toBe(readsBefore);

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByLabelText('Feature Search revamp')).toBeNull();
  });

  it('expands an ownerless request in the inbox over the current destination', async () => {
    const ownerless = permission('perm-1', 'printf orphan');
    const mock = setup([ownerless]);
    await ready(mock);

    act(() => mock.emitAttentionClick({ type: 'click', click: clickFor(ownerless) }));

    const inbox = await screen.findByRole('complementary', { name: 'Attention inbox' });
    const row = within(inbox).getByRole('button', { name: /printf orphan/ });
    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'true'));
    await waitFor(() => expect(row).toHaveFocus());
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('complementary', { name: 'Attention inbox' })).toBeNull(),
    );
  });

  it('turns the jump into an Open action when the person types during the check', async () => {
    const item = permission('perm-1', 'printf first', FEATURE);
    const mock = setup([item]);
    await ready(mock);
    let release!: () => void;
    mock.api.getAttention.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ items: [item] });
        }),
    );

    act(() => mock.emitAttentionClick({ type: 'click', click: clickFor(item) }));
    await userEvent.keyboard('a');
    await act(async () => release());

    const open = await screen.findByRole('button', { name: 'Open' });
    expect(screen.getByText('You kept working, so the request stayed closed.')).toBeVisible();
    expect(screen.queryByLabelText('Feature Search revamp')).toBeNull();
    mock.api.getAttention.mockImplementation(() => Promise.resolve({ items: [item] }));
    await userEvent.click(open);
    expect(await screen.findByLabelText('Feature Search revamp')).toBeVisible();
  });
});
