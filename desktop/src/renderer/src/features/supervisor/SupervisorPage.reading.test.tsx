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
 * Resuming the Supervisor transcript at the same message: the 600-record
 * conversation in pages of 100 (as the packaged long-conversation journey
 * seeds it), a remembered view in the session store, and jsdom given a
 * fixed block layout.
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
  ipcError,
  supervisorCompactedMarkerRecord,
  supervisorRecord,
  supervisorState,
  supervisorTranscriptPage,
} from '../../test/agenticoMock';
import {
  installTranscriptLayout,
  ROW_HEIGHT_PX,
  VIEWPORT_HEIGHT_PX,
  viewportOffset,
} from '../../test/transcriptLayout';
import { emptyAttentionDrafts, type AttentionDrafts } from '../AttentionInbox';
import { SupervisorPage } from './SupervisorPage';
import { READING_COPY, SUPERVISOR_READING_SLOT } from './supervisorReading';
import { resetSupervisorEntriesForTest } from './supervisorEntry';
import { currentResult as current } from '../attention/attentionRead';

const CHOSEN = { harness: 'claude', model: 'claude-opus', effort: 'high' };
const CONVERSATION = 'supervisor-conversation-1';
const TOTAL = 600;
const PAGE_SIZE = 100;
const SERVER = 'server-a';

let restoreLayout: () => void = () => undefined;
let rowHeight = (_row: Element): number => ROW_HEIGHT_PX;

beforeEach(() => {
  rowHeight = () => ROW_HEIGHT_PX;
  restoreLayout = installTranscriptLayout(
    (element) => element.getAttribute('aria-label') === 'Supervisor conversation',
    (row) => rowHeight(row),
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

function conversationRecords(skip: ReadonlySet<number> = new Set()): SupervisorRecord[] {
  return Array.from({ length: TOTAL }, (_, index) => index + 1)
    .filter((seq) => !skip.has(seq))
    .map(userRecord);
}

/** The page before `before` (or the newest page), as the server pages the records. */
function pageOf(records: readonly SupervisorRecord[], before?: number): SupervisorTranscriptPage {
  const older = records.filter((record) => before === undefined || record.seq < before);
  const items = older.slice(-PAGE_SIZE);
  return supervisorTranscriptPage({
    conversationId: items[0]?.conversationId ?? CONVERSATION,
    items,
    firstSeq: items[0]?.seq ?? 0,
    lastSeq: items.at(-1)?.seq ?? 0,
    headSeq: records.at(-1)?.seq ?? 0,
    hasMoreBefore: older.length > items.length,
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
}

function Harness({ navigation, serverKey }: { navigation: SessionNavigation; serverKey: string }) {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  return (
    <SessionNavigationContext.Provider value={navigation}>
      <SupervisorPage
        key={serverKey}
        serverKey={serverKey}
        attentionDrafts={drafts}
        setAttentionDrafts={setDrafts}
        refreshAttention={async () => current([])}
      />
    </SessionNavigationContext.Provider>
  );
}

type Pager = (request: { before?: number }) => Promise<SupervisorTranscriptPage>;

type Mounted = ReturnType<typeof installAgenticoMock> & {
  unmount(): void;
  /** Every transcript read's cursor, in order. */
  before: (number | undefined)[];
  /** The transcript's scrollTop when each earlier page was requested. */
  scrollsAtRequest: number[];
};

/** Mounts the page; `pager` answers every transcript read. */
async function mount(
  navigation: SessionNavigation,
  pager: Pager,
  serverKey = SERVER,
): Promise<Mounted> {
  const mock = installAgenticoMock({
    supervisorState: supervisorState({ settings: CHOSEN, headSeq: TOTAL, generation: 1 }),
  });
  const before: (number | undefined)[] = [];
  const scrollsAtRequest: number[] = [];
  mock.api.getSupervisorTranscript.mockImplementation((request: { before?: number }) => {
    before.push(request.before);
    const region = screen.queryByRole('region', { name: 'Supervisor conversation' });
    if (request.before !== undefined && region !== null) scrollsAtRequest.push(region.scrollTop);
    return pager(request);
  });
  const { unmount } = render(<Harness navigation={navigation} serverKey={serverKey} />);
  await screen.findByTestId('supervisor-model-chip');
  return Object.assign(mock, { unmount, before, scrollsAtRequest });
}

function transcript(): HTMLElement {
  return screen.getByRole('region', { name: 'Supervisor conversation' });
}

function messageRow(text: string): HTMLElement {
  const row = within(transcript())
    .getAllByRole('article')
    .find((article) => within(article).queryByText(text, { exact: true }) !== null);
  if (row === undefined) throw new Error(`No conversation row shows ${text}`);
  return row;
}

function shownMessages(): string[] {
  return within(transcript())
    .queryAllByText(/^Message \d+$/)
    .map((node) => node.textContent ?? '');
}

function range(from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, index) => `Message ${String(from + index)}`);
}

function scrollTo(top: number): void {
  const region = transcript();
  region.scrollTop = top;
  fireEvent.scroll(region);
}

/** Scrolls so `text`'s row starts `offset` px from the viewport top. */
function scrollRowTo(text: string, offset: number): void {
  scrollTo(transcript().scrollTop + viewportOffset(messageRow(text)) - offset);
}

function atBottom(): boolean {
  const region = transcript();
  return region.scrollHeight - region.scrollTop - region.clientHeight < 40;
}

function remembered(navigation: SessionNavigation, serverKey = SERVER): unknown {
  return navigation.recallView(serverKey, SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT);
}

function rememberAt(
  navigation: SessionNavigation,
  seq: number,
  offset: number,
  overrides: Partial<SupervisorReadingView> = {},
): void {
  const view: SupervisorReadingView = {
    conversationId: CONVERSATION,
    generation: 1,
    follow: false,
    anchor: { key: `message-${String(seq)}:0`, seq, live: false, offset },
    disclosures: [],
    ...overrides,
  };
  navigation.rememberView(SERVER, SUPERVISOR_DESTINATION, SUPERVISOR_READING_SLOT, view);
}

const records = conversationRecords();
const serve: Pager = (request) => Promise.resolve(pageOf(records, request.before));

function failingUntil(ready: () => boolean): Pager {
  return (request) =>
    request.before !== undefined && !ready()
      ? Promise.reject(ipcError('transcript_unavailable', 'The transcript could not be read.'))
      : serve(request);
}

describe('SupervisorPage resume reading: position', () => {
  it(
    'returns across a multi-page history to the same row and offset after visiting another server',
    { timeout: 20_000 },
    async () => {
      const navigation = new SessionNavigation();
      const first = await mount(navigation, serve);
      await within(transcript()).findByText('Message 600', {}, { timeout: 5000 });
      expect(atBottom()).toBe(true);

      // The reader pages back three times to Message 250 and stops mid-row.
      for (const oldest of [401, 301, 201]) {
        scrollTo(0);
        await within(transcript()).findByText(`Message ${String(oldest)}`);
      }
      scrollRowTo('Message 250', -20);
      expect(viewportOffset(messageRow('Message 250'))).toBe(-20);
      first.unmount();

      // Server A to B: B has nothing remembered and follows its newest row.
      const other = await mount(navigation, serve, 'server-b');
      await within(transcript()).findByText('Message 600', {}, { timeout: 5000 });
      expect(atBottom()).toBe(true);
      other.unmount();

      // Back to A: the ordinary earlier pages, in order, reach the row.
      const second = await mount(navigation, serve);
      await within(transcript()).findByText('Message 250', {}, { timeout: 5000 });
      await waitFor(() => expect(viewportOffset(messageRow('Message 250'))).toBe(-20));
      expect(second.before).toEqual([undefined, 501, 401, 301]);
      // Waiting at the gap above the oldest loaded row, never at the bottom.
      expect(second.scrollsAtRequest).toEqual([0, 0, 0]);
      expect(shownMessages()).toEqual(range(201, 600));
      expect(atBottom()).toBe(false);
      expect(screen.queryByText(READING_COPY.missing)).toBeNull();
    },
  );

  it('keeps following the newest row when the reader was within 40 px of the bottom', async () => {
    const navigation = new SessionNavigation();
    const first = await mount(navigation, serve);
    await within(transcript()).findByText('Message 600', {}, { timeout: 5000 });
    const region = transcript();
    scrollTo(region.scrollHeight - region.clientHeight - 39);
    first.unmount();
    expect(remembered(navigation)).toMatchObject({ follow: true });

    await mount(navigation, serve);
    await within(transcript()).findByText('Message 600', {}, { timeout: 5000 });
    expect(atBottom()).toBe(true);
  });

  it('survives a window reload through the session handoff', async () => {
    const navigation = new SessionNavigation();
    navigation.seed(SERVER, SUPERVISOR_DESTINATION);
    const first = await mount(navigation, serve);
    await within(transcript()).findByText('Message 600', {}, { timeout: 5000 });
    scrollRowTo('Message 560', 30);
    first.unmount();

    const reloaded = new SessionNavigation();
    reloaded.importHandoff(navigation.exportHandoff());
    await mount(reloaded, serve);
    await within(transcript()).findByText('Message 560', {}, { timeout: 5000 });
    await waitFor(() => expect(viewportOffset(messageRow('Message 560'))).toBe(30));
  });

  it('restores disclosures before measuring, so a taller opened row above keeps the offset', async () => {
    const withSummary = [
      ...records.slice(0, 569),
      supervisorCompactedMarkerRecord('Earlier work, summarised.', { seq: 570 }),
      ...records.slice(570),
    ];
    rowHeight = (row) =>
      row.querySelector('.conversation__notice-summary') === null
        ? ROW_HEIGHT_PX
        : 4 * ROW_HEIGHT_PX;
    const pager: Pager = (request) => Promise.resolve(pageOf(withSummary, request.before));
    const navigation = new SessionNavigation();
    const first = await mount(navigation, pager);
    await within(transcript()).findByText('Message 600', {}, { timeout: 5000 });
    await userEvent
      .setup()
      .click(within(transcript()).getByRole('button', { name: 'Show summary' }));
    scrollRowTo('Message 580', 10);
    first.unmount();
    expect(remembered(navigation)).toMatchObject({
      follow: false,
      disclosures: [['notice-570', true]],
    });

    await mount(navigation, pager);
    await within(transcript()).findByText('Earlier work, summarised.', {}, { timeout: 5000 });
    expect(within(transcript()).getByRole('button', { name: 'Hide summary' })).toBeVisible();
    expect(viewportOffset(messageRow('Message 580'))).toBe(10);
  });

  it('holds a reader above the follow line through arrivals, live text and its commit, then follows on send', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 560, 0);
    const mock = await mount(navigation, serve);
    await waitFor(() => expect(viewportOffset(messageRow('Message 560'))).toBe(0));
    const envelope = {
      conversationId: CONVERSATION,
      generation: 1,
      streamEpoch: 'supervisor-epoch-1',
    };

    act(() => mock.emitSupervisorEvent({ type: 'record', ...envelope, record: userRecord(601) }));
    act(() =>
      mock.emitSupervisorEvent({
        type: 'delta',
        ...envelope,
        delta: { turnId: 't', streamMessageId: 'stream-1', chunkIndex: 0, text: 'Live reply' },
      }),
    );
    await within(transcript()).findByText('Live reply', {}, { timeout: 5000 });
    expect(viewportOffset(messageRow('Message 560'))).toBe(0);
    act(() =>
      mock.emitSupervisorEvent({
        type: 'record',
        ...envelope,
        record: supervisorRecord({
          seq: 602,
          kind: 'assistant',
          streamMessageId: 'stream-1',
          messages: [{ index: 602, role: 'assistant', type: 'text', text: 'Committed reply' }],
        }),
      }),
    );
    await within(transcript()).findByText('Committed reply', {}, { timeout: 5000 });
    expect(within(transcript()).queryByText('Live reply')).toBeNull();
    expect(viewportOffset(messageRow('Message 560'))).toBe(0);
    expect(atBottom()).toBe(false);

    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'Message the supervisor' }), 'Next');
    await user.click(screen.getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(atBottom()).toBe(true));
  });

  it('keeps the reader on their row and a follower at the bottom through a resize', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 560, -20);
    await mount(navigation, serve);
    await waitFor(() => expect(viewportOffset(messageRow('Message 560'))).toBe(-20));

    // Taller rows above would push the first visible row down.
    rowHeight = () => ROW_HEIGHT_PX + 10;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(viewportOffset(messageRow('Message 560'))).toBe(-20);

    scrollTo(transcript().scrollHeight);
    rowHeight = () => ROW_HEIGHT_PX + 20;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(atBottom()).toBe(true);
  });
});

describe('SupervisorPage resume reading: paging failures and resets', () => {
  it('on an earlier-page failure keeps the composer usable, shows the nearest row beside Retry, and Retry recovers the row', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 450, 40);
    let ready = false;
    const mock = await mount(
      navigation,
      failingUntil(() => ready),
    );

    await within(transcript()).findByText(READING_COPY.earlierFailed);
    expect(screen.queryByRole('alert')).toBeNull();
    const nearest = viewportOffset(messageRow('Message 501'));
    expect(nearest).toBeGreaterThanOrEqual(0);
    expect(nearest).toBeLessThan(VIEWPORT_HEIGHT_PX);
    // No endless fetch: one failed page waits for Retry.
    expect(mock.before).toEqual([undefined, 501]);
    const user = userEvent.setup();
    const composer = screen.getByRole('textbox', { name: 'Message the supervisor' });
    await user.type(composer, 'Still here');
    expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled();

    ready = true;
    await user.click(within(transcript()).getByRole('button', { name: 'Retry' }));
    await within(transcript()).findByText('Message 450', {}, { timeout: 5000 });
    await waitFor(() => expect(viewportOffset(messageRow('Message 450'))).toBe(40));
    expect(screen.queryByText(READING_COPY.earlierFailed)).toBeNull();
    expect(mock.before).toEqual([undefined, 501, 501]);
  });

  it('after the reader moves on, Retry loads the page without jumping to the remembered row', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 250, 0);
    let ready = false;
    const mock = await mount(
      navigation,
      failingUntil(() => ready),
    );
    await within(transcript()).findByText(READING_COPY.earlierFailed);

    fireEvent.wheel(transcript());
    scrollTo(10);
    expect(within(transcript()).getByText("Couldn't load earlier messages")).toBeVisible();
    ready = true;
    await userEvent.setup().click(within(transcript()).getByRole('button', { name: 'Retry' }));
    await within(transcript()).findByText('Message 401', {}, { timeout: 5000 });

    // One page, held where the reader was; the old target is not chased.
    expect(mock.before).toEqual([undefined, 501, 501]);
    expect(shownMessages()).toEqual(range(401, 600));
    expect(viewportOffset(messageRow('Message 501'))).toBe(ROW_HEIGHT_PX - 10);
  });

  it('discards a stale page when the conversation resets during restoration and explains the newest landing', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 250, 0, { disclosures: [['notice-570', true]] });
    const stale = deferred<SupervisorTranscriptPage>();
    const fresh = [1, 2, 3].map((seq) =>
      supervisorRecord({
        seq,
        conversationId: 'supervisor-conversation-2',
        messages: [{ index: seq, role: 'user', type: 'text', text: `Message ${String(seq)}` }],
      }),
    );
    let swapped = false;
    const mock = await mount(navigation, (request) => {
      if (swapped) return Promise.resolve(pageOf(fresh, request.before));
      return request.before === undefined ? serve(request) : stale.promise;
    });
    await within(transcript()).findByText('Loading earlier messages…', {}, { timeout: 5000 });

    swapped = true;
    mock.api.getSupervisorState.mockResolvedValue(
      supervisorState({ settings: CHOSEN, conversationId: 'supervisor-conversation-2' }),
    );
    act(() => mock.emitSupervisorEvent({ type: 'reset' }));
    await within(transcript()).findByText('Message 3', {}, { timeout: 5000 });
    await act(async () => stale.resolve(pageOf(records, 501)));

    expect(shownMessages()).toEqual(['Message 1', 'Message 2', 'Message 3']);
    expect(screen.getByText(READING_COPY.reset)).toBeVisible();
    expect(atBottom()).toBe(true);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(READING_COPY.reset)).toBeNull();
  });

  it('resumes paging after a same-conversation reset without a stale page or duplicate row', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 350, 0);
    const stale = deferred<SupervisorTranscriptPage>();
    let reset = false;
    const mock = await mount(navigation, (request) =>
      request.before !== undefined && !reset ? stale.promise : serve(request),
    );
    await within(transcript()).findByText('Loading earlier messages…', {}, { timeout: 5000 });

    reset = true;
    act(() => mock.emitSupervisorEvent({ type: 'reset' }));
    await act(async () => stale.resolve(pageOf(records.slice(0, 200), 101)));
    await within(transcript()).findByText('Message 350', {}, { timeout: 5000 });
    await waitFor(() => expect(viewportOffset(messageRow('Message 350'))).toBe(0));

    expect(shownMessages()).toEqual(range(301, 600));
    expect(screen.queryByText(READING_COPY.reset)).toBeNull();
  });

  it('asks for no earlier page while a reset reload is in flight, so no gap opens below the new head', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 350, 0);
    const grown = [
      ...records,
      ...Array.from({ length: 10 }, (_, index) => userRecord(601 + index)),
    ];
    const stale = deferred<SupervisorTranscriptPage>();
    const reload = deferred<SupervisorTranscriptPage>();
    let resetting = false;
    const mock = await mount(navigation, (request) => {
      if (!resetting) return request.before === undefined ? serve(request) : stale.promise;
      return request.before === undefined
        ? reload.promise
        : Promise.resolve(pageOf(grown, request.before));
    });
    await within(transcript()).findByText('Loading earlier messages…', {}, { timeout: 5000 });

    resetting = true;
    act(() => mock.emitSupervisorEvent({ type: 'reset' }));
    await act(async () => stale.resolve(pageOf(records, 501)));
    expect(mock.before).toEqual([undefined, 501, undefined]);
    await act(async () => reload.resolve(pageOf(grown)));
    await within(transcript()).findByText('Message 350', {}, { timeout: 5000 });

    expect(mock.before).toEqual([undefined, 501, undefined, 511, 411]);
    expect(shownMessages()).toEqual(range(311, 610));
  });

  // Two mounts that each page a long history: the inner finds alone may use
  // the default per-test budget under full-suite load.
  it(
    'lands on the nearest row with an explanation when history is exhausted or the row is gone',
    {
      timeout: 30_000,
    },
    async () => {
      const trimmed = records.slice(100);
      const navigation = new SessionNavigation();
      rememberAt(navigation, 50, 0);
      const first = await mount(navigation, (request) =>
        Promise.resolve(pageOf(trimmed, request.before)),
      );
      await within(transcript()).findByText('Message 101', {}, { timeout: 5000 });
      await waitFor(() => expect(viewportOffset(messageRow('Message 101'))).toBe(0));
      expect(screen.getByText(READING_COPY.missing)).toBeVisible();
      first.unmount();

      const missing = conversationRecords(new Set([550]));
      rememberAt(navigation, 550, 15);
      await mount(navigation, (request) => Promise.resolve(pageOf(missing, request.before)));
      await within(transcript()).findByText('Message 551', {}, { timeout: 5000 });
      await waitFor(() => expect(viewportOffset(messageRow('Message 551'))).toBe(15));
      expect(screen.getByText(READING_COPY.missing)).toBeVisible();
    },
  );

  it('resumes after leaving before restoration completed, without overwriting the remembered row', async () => {
    const navigation = new SessionNavigation();
    rememberAt(navigation, 250, 5);
    const view = remembered(navigation);
    const late = deferred<SupervisorTranscriptPage>();
    const first = await mount(navigation, (request) =>
      request.before === undefined ? serve(request) : late.promise,
    );
    await within(transcript()).findByText('Loading earlier messages…', {}, { timeout: 5000 });
    first.unmount();
    await act(async () => late.resolve(pageOf(records, 501)));
    expect(remembered(navigation)).toEqual(view);

    await mount(navigation, serve);
    await within(transcript()).findByText('Message 250', {}, { timeout: 5000 });
    await waitFor(() => expect(viewportOffset(messageRow('Message 250'))).toBe(5));
  });
});
