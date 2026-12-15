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

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SessionSummary,
  SessionTranscript,
  SessionTranscriptRequest,
  TranscriptMessage,
} from '../../../../shared/ipc';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { RecordedSessionReader } from './RecordedSessionReader';

const FEATURE_ID = 'abcd1234ef567890';
const RUN = 4;

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'f-phase-02-impl-01',
    featureId: FEATURE_ID,
    runNumber: RUN,
    phase: 'implement',
    kind: 'phase',
    label: 'Implementer',
    provider: 'claude',
    status: 'Done',
    startedAt: '2026-08-03T10:00:00Z',
    iteration: 2,
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
    ...overrides,
  } as SessionSummary;
}

/** Every fifth record is assistant prose; the four after it are one routine turn. */
function record(index: number): TranscriptMessage {
  if (index % 5 === 0) {
    return { index, role: 'assistant', type: 'text', text: `Passage ${index}` };
  }
  return { index, blockIndex: index - (index % 5), role: 'tool', type: 'tool_use', tool: 'Read' };
}

function page(
  request: SessionTranscriptRequest,
  total: number,
  make: (index: number) => TranscriptMessage = record,
): SessionTranscript {
  const start = Math.min(request.offset ?? 0, total);
  const end = Math.min(start + (request.limit ?? 500), total);
  return {
    sessionId: request.sessionId,
    cursor: { total, start, end },
    messages: Array.from({ length: end - start }, (_, i) => make(start + i)),
  };
}

function ranges(mock: ReturnType<typeof installAgenticoMock>) {
  return mock.api.getSessionTranscript.mock.calls.map(([request]) => {
    const { offset, limit } = request as SessionTranscriptRequest;
    return { offset, limit };
  });
}

let scrolled: Element[] = [];
beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
});
afterEach(cleanup);

function serveSession(total: number) {
  const mock = installAgenticoMock();
  mock.api.getSessionTranscript.mockImplementation((request: SessionTranscriptRequest) =>
    Promise.resolve(page(request, total)),
  );
  return mock;
}

// Traversing 1,200 records renders hundreds of rows; allow for a loaded suite.
describe('RecordedSessionReader', { timeout: 30_000 }, () => {
  it('identifies the session and opens near the end without attaching to live output', async () => {
    const mock = serveSession(1200);
    render(
      <RecordedSessionReader
        featureId={FEATURE_ID}
        runNumber={RUN}
        session={summary()}
        ownerLabel="Run 4"
        onReturnToActive={vi.fn()}
      />,
    );
    expect(await screen.findByText('Records 701–1,200 of 1,200')).toBeVisible();
    expect(ranges(mock)).toEqual([
      { offset: 0, limit: 500 },
      { offset: 700, limit: 500 },
    ]);
    expect(mock.api.getSessionTranscript).toHaveBeenLastCalledWith({
      sessionId: 'f-phase-02-impl-01',
      featureId: FEATURE_ID,
      runNumber: RUN,
      offset: 700,
      limit: 500,
    });
    expect(mock.api.openSessionOutput).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Implement · Iteration 2' })).toBeVisible();
    expect(screen.getByText('Implementer')).toBeVisible();
    expect(screen.getByText('f-phase-02-impl-01')).toBeVisible();
    expect(screen.getByText('End of session')).toBeVisible();
    expect(screen.getByText('Passage 1195')).toBeVisible();
    expect(screen.queryByText('Passage 695')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to active agents' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true');
  });

  it('pages Show earlier through to the beginning of the session', async () => {
    const mock = serveSession(1200);
    render(<RecordedSessionReader featureId={FEATURE_ID} runNumber={RUN} session={summary()} />);
    await screen.findByText('Records 701–1,200 of 1,200');
    for (
      let click = 0;
      click < 10 && screen.queryByText('Beginning of session') === null;
      click++
    ) {
      const button = await screen.findByRole('button', { name: 'Show earlier' });
      await waitFor(() => expect(button).toBeEnabled());
      await userEvent.click(button);
      await waitFor(() => expect(screen.queryByText(/^Loading records/)).toBeNull());
    }
    expect(screen.getByText('Beginning of session')).toBeVisible();
    expect(screen.getByText('Passage 0')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent(/^Records 1–\d/);
    expect(ranges(mock).slice(2)).toEqual([
      { offset: 200, limit: 500 },
      { offset: 0, limit: 200 },
    ]);
    // At most 200 timeline entries are rendered at once.
    expect(document.querySelectorAll('.signal-trace__entry').length).toBeLessThanOrEqual(200);
  });

  it('keeps the readable section on failure and retries the same range', async () => {
    const mock = serveSession(1200);
    render(<RecordedSessionReader featureId={FEATURE_ID} runNumber={RUN} session={summary()} />);
    await screen.findByText('Records 701–1,200 of 1,200');
    mock.api.getSessionTranscript.mockRejectedValueOnce(ipcError('server_unavailable', 'Down'));
    await userEvent.click(screen.getByRole('button', { name: 'Show earlier' }));
    expect(await screen.findByText("Couldn't load records 201–700")).toBeVisible();
    expect(screen.getByText('Passage 1195')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(ranges(mock).slice(2)).toEqual([
      { offset: 200, limit: 500 },
      { offset: 200, limit: 500 },
    ]);
    expect(await screen.findByText('Passage 500')).toBeVisible();
    expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
  });

  it('drops a response that resolves after a newer selection', async () => {
    const mock = installAgenticoMock();
    const pending = new Map<string, () => void>();
    mock.api.getSessionTranscript.mockImplementation(
      (request: SessionTranscriptRequest) =>
        new Promise<SessionTranscript>((resolve) => {
          pending.set(request.sessionId, () =>
            resolve(
              page(request, 3, (index) => ({
                index,
                role: 'assistant',
                type: 'text',
                text: `${request.sessionId} says ${index}`,
              })),
            ),
          );
        }),
    );
    const view = render(
      <RecordedSessionReader
        featureId={FEATURE_ID}
        runNumber={RUN}
        session={summary({ id: 'session-old' })}
      />,
    );
    view.rerender(
      <RecordedSessionReader
        featureId={FEATURE_ID}
        runNumber={RUN}
        session={summary({ id: 'session-new' })}
      />,
    );
    await act(async () => pending.get('session-new')?.());
    expect(await screen.findByText('session-new says 2')).toBeVisible();
    await act(async () => pending.get('session-old')?.());
    expect(screen.queryByText(/session-old says/)).not.toBeInTheDocument();
    expect(screen.getByText('session-new says 2')).toBeVisible();
  });

  it('restores an initial anchor instead of opening at the end', async () => {
    const mock = serveSession(1200);
    render(
      <RecordedSessionReader
        featureId={FEATURE_ID}
        runNumber={RUN}
        session={summary()}
        initialAnchor={900}
      />,
    );
    expect(await screen.findByText('Records 651–1,150 of 1,200')).toBeVisible();
    expect(ranges(mock)).toEqual([
      { offset: 0, limit: 500 },
      { offset: 650, limit: 500 },
    ]);
    await waitFor(() =>
      expect(scrolled.map((element) => element.getAttribute('data-anchor-key'))).toContain(
        'record-900:0',
      ),
    );
  });

  it('keeps the passage when switching views', async () => {
    serveSession(1200);
    const onPositionChange = vi.fn();
    render(
      <RecordedSessionReader
        featureId={FEATURE_ID}
        runNumber={RUN}
        session={summary()}
        initialAnchor={900}
        onPositionChange={onPositionChange}
      />,
    );
    await screen.findByText('Records 651–1,150 of 1,200');
    scrolled = [];
    await userEvent.click(screen.getByRole('tab', { name: 'Conversation' }));
    expect(screen.getByRole('tab', { name: 'Conversation' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() =>
      expect(scrolled.map((element) => element.getAttribute('data-record-index'))).toContain('900'),
    );
    expect(onPositionChange).toHaveBeenLastCalledWith({ view: 'conversation', anchorIndex: 900 });
    expect(screen.getByText('Passage 900')).toBeVisible();
    // Routine tool rows are not prose.
    expect(screen.queryByText('Read')).not.toBeInTheDocument();

    screen.getByRole('tab', { name: 'Conversation' }).focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveFocus());
    expect(onPositionChange).toHaveBeenLastCalledWith({ view: 'timeline', anchorIndex: 900 });
  });

  it('renders hostile markup and terminal escapes inert', async () => {
    const mock = installAgenticoMock();
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>\u001b[31mred\u001b[0m';
    mock.api.getSessionTranscript.mockImplementation((request: SessionTranscriptRequest) =>
      Promise.resolve(
        page(request, 1, (index) => ({ index, role: 'assistant', type: 'text', text: hostile })),
      ),
    );
    const view = render(
      <RecordedSessionReader
        featureId={FEATURE_ID}
        runNumber={RUN}
        session={summary({ label: '\u001b[31mReviewer\u001b[0m' })}
        ownerLabel={'\u001b]0;title\u0007Run 4'}
      />,
    );
    await screen.findByText('End of session');
    const check = () => {
      expect(view.container.querySelector('img, script')).toBeNull();
      expect(view.container.textContent).not.toContain('\u001b');
      expect(view.container.textContent).not.toContain('\u0007');
      expect(view.container.textContent).toContain('red');
    };
    check();
    expect(screen.getByText('Reviewer')).toBeVisible();
    expect(screen.getByText('Recorded session · Run 4')).toBeVisible();
    await userEvent.click(screen.getByRole('tab', { name: 'Conversation' }));
    check();
  });

  it('reports an empty session', async () => {
    serveSession(0);
    render(<RecordedSessionReader featureId={FEATURE_ID} runNumber={RUN} session={summary()} />);
    expect(await screen.findByText('No records were saved for this session.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show earlier' })).not.toBeInTheDocument();
  });
});
