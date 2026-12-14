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

/**
 * Following the newest line and pausing to read: the 40 px follow line,
 * the Jump to latest strip and its new-activity cue, the skip link, which
 * sends move the reader, and a paused view's cue surviving a detour. jsdom
 * is given a fixed block layout (50 px rows in a 400 px viewport).
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  SupervisorReadingView,
  SupervisorRecord,
  SupervisorTranscriptPage,
} from '../../../../shared/ipc';
import {
  SessionNavigation,
  SessionNavigationContext,
  SUPERVISOR_DESTINATION,
} from '../../navigation/sessionNavigation';
import {
  installAgenticoMock,
  supervisorRecord,
  supervisorState,
  supervisorTranscriptPage,
} from '../../test/agenticoMock';
import { installTranscriptLayout, viewportOffset } from '../../test/transcriptLayout';
import { emptyAttentionDrafts, type AttentionDrafts } from '../AttentionInbox';
import { SupervisorPage } from './SupervisorPage';
import { SUPERVISOR_COPY } from './supervisorModel';
import { SUPERVISOR_READING_SLOT } from './supervisorReading';
import { resetSupervisorEntriesForTest } from './supervisorEntry';
import { currentResult as current } from '../attention/attentionRead';

const CHOSEN = { harness: 'claude', model: 'claude-opus', effort: 'high' };
const CONVERSATION = 'supervisor-conversation-1';
const SERVER = 'server-a';
const ENVELOPE = { conversationId: CONVERSATION, generation: 1, streamEpoch: 'supervisor-epoch-1' };

let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  restoreLayout = installTranscriptLayout(
    (element) => element.getAttribute('aria-label') === 'Supervisor conversation',
  );
});

afterEach(() => {
  cleanup();
  restoreLayout();
  resetSupervisorEntriesForTest();
});

function userRecord(seq: number): SupervisorRecord {
  return supervisorRecord({
    seq,
    generation: 1,
    messages: [{ index: seq, role: 'user', type: 'text', text: `Message ${String(seq)}` }],
  });
}

const RECORDS = Array.from({ length: 100 }, (_, index) => userRecord(index + 1));

function page(records: readonly SupervisorRecord[]): SupervisorTranscriptPage {
  return supervisorTranscriptPage({
    conversationId: CONVERSATION,
    items: [...records],
    firstSeq: records[0]?.seq ?? 0,
    lastSeq: records.at(-1)?.seq ?? 0,
    headSeq: records.at(-1)?.seq ?? 0,
    hasMoreBefore: false,
  });
}

function Harness({ navigation }: { navigation: SessionNavigation }) {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  return (
    <SessionNavigationContext.Provider value={navigation}>
      <SupervisorPage
        serverKey={SERVER}
        attentionDrafts={drafts}
        setAttentionDrafts={setDrafts}
        refreshAttention={async () => current([])}
      />
    </SessionNavigationContext.Provider>
  );
}

async function mount(
  navigation = new SessionNavigation(),
  state: Parameters<typeof supervisorState>[0] = {},
) {
  const mock = installAgenticoMock({
    supervisorState: supervisorState({
      settings: CHOSEN,
      headSeq: 100,
      generation: 1,
      lifecycle: 'idle',
      ...state,
    }),
  });
  mock.api.getSupervisorTranscript.mockImplementation(() => Promise.resolve(page(RECORDS)));
  const view = render(<Harness navigation={navigation} />);
  await within(transcript()).findByText('Message 100', {}, { timeout: 5000 });
  return Object.assign(mock, { unmount: view.unmount });
}

function transcript(): HTMLElement {
  return screen.getByRole('region', { name: 'Supervisor conversation' });
}

function row(text: string): HTMLElement {
  return within(transcript()).getByText(text, { exact: true }).closest('article')!;
}

/** jsdom does not clamp scrollTop, so a pin to the bottom reads as zero or less. */
function distance(): number {
  const region = transcript();
  return region.scrollHeight - region.scrollTop - region.clientHeight;
}

function scrollToDistance(px: number): void {
  const region = transcript();
  region.scrollTop = region.scrollHeight - region.clientHeight - px;
  fireEvent.scroll(region);
}

function jump(): HTMLElement | null {
  return screen.queryByRole('button', { name: SUPERVISOR_COPY.jumpToLatest });
}

function arrive(mock: Awaited<ReturnType<typeof mount>>, seq: number): void {
  act(() => mock.emitSupervisorEvent({ type: 'record', ...ENVELOPE, record: userRecord(seq) }));
}

describe('SupervisorPage following and pausing', () => {
  it.each([39, 40])('keeps following new work from %i px above the bottom', async (px) => {
    const mock = await mount();
    scrollToDistance(px);
    arrive(mock, 101);
    await within(transcript()).findByText('Message 101');
    expect(distance()).toBeLessThanOrEqual(0);
    expect(jump()).toBeNull();
  });

  it('holds the reader at 41 px, reserves Jump to latest before anything arrives, then cues once', async () => {
    const mock = await mount();
    scrollToDistance(41);
    expect(jump()).toBeVisible();
    expect(screen.queryByText(SUPERVISOR_COPY.newActivity)).toBeNull();
    const before = viewportOffset(row('Message 95'));

    arrive(mock, 101);
    await within(transcript()).findByText('Message 101');
    expect(viewportOffset(row('Message 95'))).toBe(before);
    expect(await screen.findByText(SUPERVISOR_COPY.newActivity)).toBeVisible();
    expect(screen.getAllByText(SUPERVISOR_COPY.newActivity)).toHaveLength(1);

    // A replay of the same record is not new work.
    arrive(mock, 101);
    expect(screen.getAllByText(SUPERVISOR_COPY.newActivity)).toHaveLength(1);

    // Scrolling back within 40 px resumes following and clears the cue.
    scrollToDistance(20);
    expect(jump()).toBeNull();
    expect(screen.queryByText(SUPERVISOR_COPY.newActivity)).toBeNull();
  });

  it('Jump to latest by keyboard follows, focuses the conversation and keeps the draft and selection', async () => {
    const mock = await mount();
    const user = userEvent.setup();
    const composer = screen.getByRole('textbox', { name: 'Message the supervisor' });
    await user.type(composer, 'Half a thought\nand a second line');
    (composer as HTMLTextAreaElement).setSelectionRange(5, 12, 'backward');
    scrollToDistance(200);
    arrive(mock, 101);
    await screen.findByText(SUPERVISOR_COPY.newActivity);

    jump()!.focus();
    await user.keyboard('{Enter}');

    expect(transcript()).toHaveFocus();
    expect(distance()).toBeLessThanOrEqual(0);
    expect(jump()).toBeNull();
    expect(composer).toHaveValue('Half a thought\nand a second line');
    expect((composer as HTMLTextAreaElement).selectionStart).toBe(5);
    expect((composer as HTMLTextAreaElement).selectionEnd).toBe(12);
    expect((composer as HTMLTextAreaElement).selectionDirection).toBe('backward');
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('skips from history to Jump while paused, or to the composer while following, without scrolling', async () => {
    await mount();
    const user = userEvent.setup();
    const skip = screen.getByRole('button', { name: SUPERVISOR_COPY.skipToEnd });

    skip.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Message the supervisor' })).toHaveFocus();

    scrollToDistance(300);
    const top = transcript().scrollTop;
    skip.focus();
    await user.keyboard('{Enter}');
    expect(jump()).toHaveFocus();
    expect(transcript().scrollTop).toBe(top);
  });

  it('an automatic queued delivery leaves a paused reader in place; Send now follows at the click', async () => {
    const mock = await mount(undefined, { lifecycle: 'running' });
    const user = userEvent.setup();
    const composer = screen.getByRole('textbox', { name: 'Message the supervisor' });
    await user.type(composer, 'Queued one{Enter}');
    await user.type(composer, 'Queued two{Enter}');
    await screen.findByRole('region', { name: 'Queued messages' });

    scrollToDistance(300);
    const top = transcript().scrollTop;
    act(() =>
      mock.emitSupervisorEvent({
        type: 'state',
        ...ENVELOPE,
        state: supervisorState({
          settings: CHOSEN,
          headSeq: 100,
          generation: 1,
          lifecycle: 'idle',
          lastTurnOutcome: 'completed',
        }),
      }),
    );
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(transcript()).getByText('Queued one')).toBeInTheDocument());
    expect(transcript().scrollTop).toBe(top);
    expect(jump()).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Send now' }));
    await waitFor(() => expect(distance()).toBeLessThanOrEqual(0));
    expect(jump()).toBeNull();
  });

  it('a delayed stop and delivery after Send now never override a later scroll choice', async () => {
    const mock = await mount(undefined, { lifecycle: 'running' });
    const user = userEvent.setup();
    let acknowledge: (() => void) | undefined;
    mock.api.interruptSupervisor.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = () =>
            resolve({
              result: 'interrupted',
              state: supervisorState({ settings: CHOSEN, headSeq: 100, generation: 1 }),
            });
        }),
    );
    await user.type(
      screen.getByRole('textbox', { name: 'Message the supervisor' }),
      'Priority{Enter}',
    );
    await user.click(await screen.findByRole('button', { name: 'Send now' }));
    await waitFor(() => expect(distance()).toBeLessThanOrEqual(0));

    // The reader scrolls away while the stop is still on its way.
    scrollToDistance(300);
    const top = transcript().scrollTop;
    await act(async () => acknowledge!());
    act(() =>
      mock.emitSupervisorEvent({
        type: 'state',
        ...ENVELOPE,
        state: supervisorState({
          settings: CHOSEN,
          headSeq: 100,
          generation: 1,
          lifecycle: 'idle',
          lastTurnOutcome: 'interrupted',
        }),
      }),
    );
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(transcript()).getByText('Priority')).toBeInTheDocument());
    expect(transcript().scrollTop).toBe(top);
    expect(jump()).toBeVisible();
  });

  it('a send that queues behind a running turn keeps the reader paused', async () => {
    await mount(undefined, { lifecycle: 'running' });
    const user = userEvent.setup();
    scrollToDistance(300);
    const top = transcript().scrollTop;
    await user.type(
      screen.getByRole('textbox', { name: 'Message the supervisor' }),
      'Later{Enter}',
    );
    await screen.findByRole('region', { name: 'Queued messages' });
    expect(transcript().scrollTop).toBe(top);
  });
});

describe('SupervisorPage paused view across a detour', () => {
  function remember(navigation: SessionNavigation, view: Partial<SupervisorReadingView>): void {
    navigation.rememberView(SERVER, SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT, {
      conversationId: CONVERSATION,
      generation: 1,
      follow: false,
      anchor: { key: 'message-60:0', seq: 60, live: false, offset: 0 },
      disclosures: [],
      ...view,
    });
  }

  it('returns paused with the cue when work arrived while away', async () => {
    const navigation = new SessionNavigation();
    remember(navigation, { seenSeq: 90 });
    await mount(navigation);
    await waitFor(() => expect(viewportOffset(row('Message 60'))).toBe(0));
    expect(jump()).toBeVisible();
    expect(screen.getByText(SUPERVISOR_COPY.newActivity)).toBeVisible();
  });

  it('returns paused without a cue when nothing new arrived', async () => {
    const navigation = new SessionNavigation();
    remember(navigation, { seenSeq: 100 });
    await mount(navigation);
    await waitFor(() => expect(viewportOffset(row('Message 60'))).toBe(0));
    expect(jump()).toBeVisible();
    expect(screen.queryByText(SUPERVISOR_COPY.newActivity)).toBeNull();
  });

  it('a reset conversation inherits neither the position nor the cue', async () => {
    const navigation = new SessionNavigation();
    remember(navigation, { conversationId: 'an-older-conversation', newActivity: true });
    await mount(navigation);
    await waitFor(() => expect(distance()).toBeLessThanOrEqual(0));
    expect(jump()).toBeNull();
    expect(screen.queryByText(SUPERVISOR_COPY.newActivity)).toBeNull();
  });
});
