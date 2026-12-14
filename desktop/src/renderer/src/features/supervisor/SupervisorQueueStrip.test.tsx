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

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { SupervisorQueuedMessage } from './supervisorDrafts';
import { QUEUE_COPY, SupervisorQueueStrip } from './SupervisorQueueStrip';
import {
  SupervisorResetDialog,
  resetNeedsConfirmation,
  type SupervisorResetImpact,
} from './SupervisorResetDialog';

const EMPTY = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };

function item(id: string, overrides: Partial<SupervisorQueuedMessage> = {}) {
  return { id, text: id, items: EMPTY, errorReference: null, ...overrides };
}

function strip(): HTMLElement {
  return screen.getByRole('region', { name: 'Queued messages' });
}

const handlers = () => ({
  onEdit: vi.fn(),
  onSendNow: vi.fn(),
  onRemove: vi.fn(),
  onRetryUnconfirmed: vi.fn(),
  onRemoveUnconfirmed: vi.fn(),
  onResumeQueue: vi.fn(),
  onEmptied: vi.fn(),
});

describe('SupervisorQueueStrip', () => {
  it('explains before activation that Send now stops a running turn first', () => {
    render(
      <SupervisorQueueStrip queue={[item('a')]} unconfirmed={null} turnActive {...handlers()} />,
    );
    const sendNow = within(strip()).getByRole('button', { name: 'Send now' });
    expect(sendNow).toHaveAccessibleDescription(QUEUE_COPY.sendNowStopsFirst);
  });

  it('shows the full message and attachments-only rows accessibly, keeping identical rows apart', async () => {
    render(
      <SupervisorQueueStrip
        queue={[
          item('one', { text: 'Same words' }),
          item('two', { text: 'Same words' }),
          item('three', { text: 'First line\nsecond line' }),
          item('four', { text: '', items: { ...EMPTY, images: ['/a.png'] } }),
        ]}
        unconfirmed={null}
        {...handlers()}
      />,
    );
    // Four rows start collapsed to the next one and the total.
    expect(within(strip()).getAllByRole('listitem')).toHaveLength(1);
    expect(within(strip()).getByText('4 queued')).toBeVisible();
    await userEvent.setup().click(within(strip()).getByRole('button', { name: 'Show all 4' }));
    const rows = within(strip()).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText('Same words')).toBeVisible();
    expect(within(rows[1]!).getByText('Same words')).toBeVisible();
    expect(rows[2]).toHaveTextContent(/First line\s*second line/);
    expect(rows[2]!.querySelector('.supervisor-queue__text')).toHaveAttribute(
      'title',
      'First line\nsecond line',
    );
    expect(rows[3]).toHaveTextContent('Attachments only');
    expect(rows[3]).toHaveTextContent('1 attachment');
  });

  it('expands in place and keeps every row action reachable by keyboard', async () => {
    const actions = handlers();
    render(
      <SupervisorQueueStrip
        queue={['a', 'b', 'c', 'd'].map((id) => item(id))}
        unconfirmed={null}
        {...actions}
      />,
    );
    const user = userEvent.setup();
    const toggle = within(strip()).getByRole('button', { name: 'Show all 4' });
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const rows = within(strip()).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    within(rows[3]!).getByRole('button', { name: 'Send now' }).focus();
    await user.keyboard('{Enter}');
    expect(actions.onSendNow).toHaveBeenCalledWith('d');
  });

  it('moves focus to the row that takes a removed row’s place', async () => {
    function Host() {
      const [queue, setQueue] = useState(['a', 'b', 'c'].map((id) => item(id)));
      return (
        <SupervisorQueueStrip
          {...handlers()}
          queue={queue}
          unconfirmed={null}
          onRemove={(id) => setQueue((current) => current.filter((row) => row.id !== id))}
        />
      );
    }
    render(<Host />);
    const user = userEvent.setup();
    const rows = within(strip()).getAllByRole('listitem');
    await user.click(within(rows[1]!).getByRole('button', { name: 'Remove' }));
    const survivors = within(strip()).getAllByRole('listitem');
    expect(survivors).toHaveLength(2);
    expect(within(survivors[1]!).getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  it('hands focus back when the last row goes', async () => {
    const actions = handlers();
    render(<SupervisorQueueStrip queue={[item('only')]} unconfirmed={null} {...actions} />);
    await userEvent.setup().click(within(strip()).getByRole('button', { name: 'Remove' }));
    expect(actions.onEmptied).toHaveBeenCalledTimes(1);
  });

  it('names holds in words and the destination on Send now and Resume queue', async () => {
    const actions = handlers();
    render(
      <SupervisorQueueStrip
        queue={[
          item('old', { destination: 'claude' }),
          item('failed stop', { destination: 'codex', hold: { reason: 'stop-failed' } }),
          item('task', { destination: 'codex', hold: { reason: 'task-review' } }),
        ]}
        unconfirmed={null}
        harness="codex"
        {...actions}
      />,
    );
    const rows = within(strip()).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent(QUEUE_COPY.providerHeld('Claude', 'Codex'));
    expect(rows[1]).toHaveTextContent(QUEUE_COPY.stopFailed);
    expect(rows[2]).toHaveTextContent(QUEUE_COPY.taskReview);
    const user = userEvent.setup();
    await user.click(within(rows[0]!).getByRole('button', { name: 'Send now to Codex' }));
    expect(actions.onSendNow).toHaveBeenCalledWith('old');
    await user.click(within(strip()).getByRole('button', { name: 'Resume queue with Codex' }));
    expect(actions.onResumeQueue).toHaveBeenCalledTimes(1);
  });

  it('disables Send now with a reason that applies to every row', () => {
    render(
      <SupervisorQueueStrip
        queue={[item('a')]}
        unconfirmed={null}
        sendNowBlocked="A harness switch is pending."
        {...handlers()}
      />,
    );
    expect(within(strip()).getByRole('button', { name: 'Send now' })).toBeDisabled();
    expect(within(strip()).getByRole('status')).toHaveTextContent('A harness switch is pending.');
    // Edit and Remove stay available.
    expect(within(strip()).getByRole('button', { name: 'Edit' })).toBeEnabled();
    expect(within(strip()).getByRole('button', { name: 'Remove' })).toBeEnabled();
  });

  it('marks the stop-first row as Next while the turn is stopping', () => {
    render(
      <SupervisorQueueStrip
        queue={[item('jump', { next: true }), item('stays')]}
        unconfirmed={null}
        turnActive
        stopFirst={{ id: 'jump', phase: 'stopping' }}
        {...handlers()}
      />,
    );
    const rows = within(strip()).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Next');
    expect(rows[0]).toHaveTextContent(QUEUE_COPY.stopping);
    expect(within(rows[0]!).getByRole('button', { name: 'Send now' })).toBeDisabled();
  });
});

const NO_IMPACT: SupervisorResetImpact = {
  turnActive: false,
  queued: 0,
  unresolved: false,
  background: [],
  pendingSettings: null,
};

describe('SupervisorResetDialog', () => {
  it('confirms background work even when otherwise idle', () => {
    expect(resetNeedsConfirmation(NO_IMPACT)).toBe(false);
    expect(resetNeedsConfirmation({ ...NO_IMPACT, background: ['Watch CI'] })).toBe(true);
    expect(resetNeedsConfirmation({ ...NO_IMPACT, unresolved: true })).toBe(true);
  });

  it('names what ends and what is kept, with Cancel focused first', () => {
    render(
      <SupervisorResetDialog
        impact={{
          turnActive: true,
          queued: 3,
          unresolved: true,
          background: ['Watch CI', 'Nightly sweep'],
          pendingSettings: 'Codex',
        }}
        onCancel={vi.fn()}
        onConfirm={vi.fn(async () => {})}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Start a new conversation' });
    expect(dialog).toHaveTextContent('The current turn will be stopped.');
    expect(dialog).toHaveTextContent('2 background tasks will end: Watch CI, Nightly sweep.');
    expect(dialog).toHaveTextContent('3 queued messages will be discarded.');
    expect(dialog).toHaveTextContent("A message whose delivery isn't confirmed");
    expect(dialog).toHaveTextContent('The pending change to Codex may apply');
    expect(dialog).toHaveTextContent('Your unsent draft and its attachments stay.');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });
});
