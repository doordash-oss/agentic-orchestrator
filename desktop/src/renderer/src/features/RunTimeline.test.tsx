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
import type { TranscriptMessage } from '../../../shared/ipc';
import { HistoricalTimeline } from './RunTimeline';
import { SourceDetailHost, SourceDetailSlot, WithoutSourceDetailHost } from './sourceDetailHost';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const MESSAGES: TranscriptMessage[] = [
  { index: 0, role: 'assistant', type: 'text', text: 'Backfilled message' },
  { index: 1, role: 'assistant', type: 'text', text: '<script>replacement</script>' },
  { index: 2, role: 'tool', type: 'tool_use', tool: '\u001b[31mRead\u001b[0m' },
  { index: 3, role: 'tool', type: 'tool_use', tool: 'Grep' },
];

describe('HistoricalTimeline', () => {
  it('opens the validated source as inert fields beside the timeline', async () => {
    const user = userEvent.setup();
    render(<HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />);

    expect(screen.getByText('Backfilled message')).toBeVisible();
    // Text is rendered as escaped content, never as live markup.
    expect(screen.getByText('<script>replacement</script>')).toBeVisible();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Validated source' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Inspect raw record 1' }));
    const source = screen.getByRole('complementary', { name: 'Validated source' });
    expect(source).toHaveTextContent('Session impl-1');
    expect(source).toHaveTextContent('Record1');
    expect(within(source).getByText('<script>replacement</script>')).toBeVisible();
    expect(source.querySelector('script')).toBeNull();
  });

  it('groups a turn of routine work with keyboard disclosure and clean labels', async () => {
    const user = userEvent.setup();
    render(<HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />);
    const summary = screen.getByText('2 routine activities');
    summary.focus();
    await user.keyboard('{Enter}');
    const read = screen.getByRole('button', { name: 'Read' });
    expect(read.textContent).toBe('Read');
    await user.click(read);
    expect(screen.getByRole('complementary', { name: 'Validated source' })).toHaveTextContent(
      'Tool' + 'Read',
    );
  });

  it('restores the event focus on Escape and keeps a valid selection across updates', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />);
    const opener = screen.getByRole('button', { name: 'Inspect raw record 0' });
    await user.click(opener);
    rerender(
      <HistoricalTimeline
        messages={[...MESSAGES, { index: 4, role: 'assistant', type: 'text', text: 'More' }]}
        sessionId="impl-1"
      />,
    );
    const source = screen.getByRole('complementary', { name: 'Validated source' });
    expect(source).toHaveTextContent('Record0');
    within(source).getByRole('button', { name: 'Close validated source' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Validated source' })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Inspect raw record 0' }),
      ),
    );
  });

  it('never substitutes by row number when the source is replaced or the session changes', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />);
    await user.click(screen.getByRole('button', { name: 'Inspect raw record 1' }));
    // Same index, different record: a reused row number.
    rerender(
      <HistoricalTimeline
        messages={[MESSAGES[0]!, { index: 1, role: 'system', type: 'error', text: 'Other' }]}
        sessionId="impl-1"
      />,
    );
    expect(screen.queryByRole('complementary', { name: 'Validated source' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('That record changed or left this view');

    await user.click(screen.getByRole('button', { name: 'Inspect raw record 0' }));
    rerender(<HistoricalTimeline messages={MESSAGES} sessionId="review-2" />);
    expect(screen.queryByRole('complementary', { name: 'Validated source' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Inspect raw record 0' }));
    rerender(
      <HistoricalTimeline messages={MESSAGES} sessionId="review-2" sourceGeneration="saved" />,
    );
    expect(screen.queryByRole('complementary', { name: 'Validated source' })).toBeNull();
  });

  it('opens one focused drawer when the timeline is narrow', async () => {
    const observers: Array<(entries: Array<{ contentRect: { width: number } }>) => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: (typeof observers)[number]) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const user = userEvent.setup();
    render(<HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />);
    act(() => {
      for (const observer of observers) observer([{ contentRect: { width: 400 } }]);
    });
    await user.click(screen.getByRole('button', { name: 'Inspect raw record 0' }));
    const drawer = await screen.findByRole('dialog', { name: 'Validated source' });
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Validated source' })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Inspect raw record 0' }),
      ),
    );
  });

  it('takes the place of the docked inspector facts while open and restores them on close', async () => {
    const user = userEvent.setup();
    render(
      <SourceDetailHost>
        <HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />
        <aside aria-label="Feature inspector">
          <SourceDetailSlot>
            <p>Branch facts</p>
          </SourceDetailSlot>
        </aside>
      </SourceDetailHost>,
    );
    const dock = screen.getByRole('complementary', { name: 'Feature inspector' });
    expect(screen.getByText('Branch facts')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Inspect raw record 1' }));
    const source = within(dock).getByRole('complementary', { name: 'Validated source' });
    expect(source).toHaveAttribute('data-signal-source', 'dock');
    expect(source).toHaveTextContent('Session impl-1');
    // One detail pane: the facts step aside rather than sitting beside it.
    expect(screen.getByText('Branch facts')).not.toBeVisible();
    expect(screen.getAllByRole('complementary', { name: 'Validated source' })).toHaveLength(1);

    within(source).getByRole('button', { name: 'Close validated source' }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Validated source' })).toBeNull();
    expect(screen.getByText('Branch facts')).toBeVisible();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Inspect raw record 1' }),
      ),
    );
  });

  it('lets a newer source displace an older one from the dock', async () => {
    const user = userEvent.setup();
    render(
      <SourceDetailHost>
        <section aria-label="First">
          <HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />
        </section>
        <section aria-label="Second">
          <HistoricalTimeline messages={MESSAGES} sessionId="review-2" />
        </section>
        <aside aria-label="Feature inspector">
          <SourceDetailSlot>
            <p>Branch facts</p>
          </SourceDetailSlot>
        </aside>
      </SourceDetailHost>,
    );
    const first = screen.getByRole('region', { name: 'First' });
    const second = screen.getByRole('region', { name: 'Second' });
    await user.click(within(first).getByRole('button', { name: 'Inspect raw record 0' }));
    await user.click(within(second).getByRole('button', { name: 'Inspect raw record 0' }));
    await waitFor(() =>
      expect(screen.getAllByRole('complementary', { name: 'Validated source' })).toHaveLength(1),
    );
    expect(screen.getByRole('complementary', { name: 'Validated source' })).toHaveTextContent(
      'Session review-2',
    );
    expect(screen.getByText('Branch facts')).not.toBeVisible();
  });

  it('keeps its own pane above the dock, as in expanded preview', async () => {
    const user = userEvent.setup();
    render(
      <SourceDetailHost>
        <WithoutSourceDetailHost>
          <HistoricalTimeline messages={MESSAGES} sessionId="impl-1" />
        </WithoutSourceDetailHost>
        <aside aria-label="Feature inspector">
          <SourceDetailSlot>
            <p>Branch facts</p>
          </SourceDetailSlot>
        </aside>
      </SourceDetailHost>,
    );
    await user.click(screen.getByRole('button', { name: 'Inspect raw record 0' }));
    expect(screen.getByRole('complementary', { name: 'Validated source' })).toHaveAttribute(
      'data-signal-source',
      'pane',
    );
    expect(screen.getByText('Branch facts')).toBeVisible();
  });

  it('shows an empty state when the session has no records', () => {
    render(<HistoricalTimeline messages={[]} />);
    expect(screen.getByText('This session has no transcript records yet.')).toBeVisible();
  });
});
