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

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  SessionSummary,
  SessionTranscriptRequest,
  TranscriptMessage,
} from '../../../shared/ipc';
import { installAgenticoMock } from '../test/agenticoMock';
import { useCohortTranscripts } from './useCohortTranscripts';

const FEATURE = 'abcd1234ef567890';

function session(overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id'>): SessionSummary {
  return {
    featureId: FEATURE,
    runNumber: 2,
    phase: 'Implement',
    kind: 'repo-impl',
    status: 'running',
    startedAt: '2026-12-15T00:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {},
    ...overrides,
  };
}

function rows(total: number, prefix: string): TranscriptMessage[] {
  return Array.from({ length: total }, (_, index) => ({
    index,
    role: 'assistant',
    type: 'text',
    text: `${prefix} ${index}`,
  }));
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => setHidden(false));

describe('useCohortTranscripts', () => {
  it('backfills a long live session to its newest records, then streams from the end', async () => {
    const mock = installAgenticoMock();
    const live = rows(1200, 'live');
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 2,
      sessions: [session({ id: 'impl-1' })],
    });
    mock.api.getSessionTranscript.mockImplementation((request: SessionTranscriptRequest) => {
      const offset = request.offset ?? 0;
      const end = Math.min(offset + (request.limit ?? 100), live.length);
      return Promise.resolve({
        sessionId: request.sessionId,
        cursor: { total: live.length, start: offset, end },
        messages: live.slice(offset, end),
      });
    });
    const { result } = renderHook(() => useCohortTranscripts(FEATURE, 2, 'Implement', true));
    await waitFor(() =>
      expect(mock.api.openSessionOutput).toHaveBeenCalledWith({ sessionId: 'impl-1', from: 1200 }),
    );
    const transcript = result.current.transcripts['impl-1']!;
    expect(transcript).toHaveLength(200);
    expect(transcript.at(-1)!.text).toBe('live 1199');
    for (const [request] of mock.api.getSessionTranscript.mock.calls) {
      expect((request as SessionTranscriptRequest).limit).toBeLessThanOrEqual(500);
    }
  });

  it('labels a finished session incomplete until its saved record is verified', async () => {
    const mock = installAgenticoMock();
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 2,
      sessions: [session({ id: 'impl-1', status: 'completed' })],
    });
    mock.api.getSessionTranscript.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useCohortTranscripts(FEATURE, 2, 'Implement', true));
    await waitFor(() => expect(result.current.recordStates['impl-1']).toBe('incomplete'));
    expect(mock.api.openSessionOutput).not.toHaveBeenCalled();

    mock.api.getSessionTranscript.mockImplementation((request: SessionTranscriptRequest) =>
      Promise.resolve({
        sessionId: request.sessionId,
        cursor: { total: 2, start: 0, end: 2 },
        messages: rows(2, 'saved'),
      }),
    );
    act(() => result.current.retrySaved('impl-1'));
    await waitFor(() => expect(result.current.recordStates['impl-1']).toBe('saved'));
    expect(result.current.transcripts['impl-1']!.map((row) => row.text)).toEqual([
      'saved 0',
      'saved 1',
    ]);
    const savedRead = mock.api.getSessionTranscript.mock.calls.at(
      -1,
    )![0] as SessionTranscriptRequest;
    expect(savedRead).toMatchObject({ featureId: FEATURE, runNumber: 2, sessionId: 'impl-1' });
  });

  it('pauses discovery and streaming while hidden and catches up on return', async () => {
    const mock = installAgenticoMock();
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 2,
      sessions: [session({ id: 'impl-1' })],
    });
    renderHook(() => useCohortTranscripts(FEATURE, 2, 'Implement', true));
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(1));

    act(() => setHidden(true));
    await waitFor(() =>
      expect(mock.api.cancelSessionOutput).toHaveBeenCalledWith('subscription-1'),
    );
    const discoveries = mock.api.listRunSessions.mock.calls.length;
    const reads = mock.api.getSessionTranscript.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.api.listRunSessions.mock.calls.length).toBe(discoveries);
    expect(mock.api.getSessionTranscript.mock.calls.length).toBe(reads);

    act(() => setHidden(false));
    await waitFor(() => expect(mock.api.openSessionOutput).toHaveBeenCalledTimes(2));
    expect(mock.api.listRunSessions.mock.calls.length).toBeGreaterThan(discoveries);
  });

  it('keeps a deliberately chosen agent readable after it leaves the group', async () => {
    const mock = installAgenticoMock();
    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 2,
      sessions: [
        session({ id: 'plan-1', phase: 'Plan', kind: 'phase' }),
        session({ id: 'plan-2', phase: 'Plan', kind: 'phase' }),
      ],
    });
    const { result, rerender } = renderHook(
      ({ phase }: { phase: string }) => useCohortTranscripts(FEATURE, 2, phase, true),
      { initialProps: { phase: 'Plan' } },
    );
    await waitFor(() => expect(result.current.cohort).toHaveLength(2));
    act(() => result.current.selectSession('plan-2'));

    mock.api.listRunSessions.mockResolvedValue({
      runNumber: 2,
      sessions: [
        session({ id: 'plan-1', phase: 'Plan', kind: 'phase', status: 'completed' }),
        session({ id: 'plan-2', phase: 'Plan', kind: 'phase', status: 'completed' }),
        session({ id: 'impl-1', phase: 'Implement' }),
      ],
    });
    rerender({ phase: 'Implement' });
    act(() => result.current.refresh());
    await waitFor(() =>
      expect(result.current.cohort.map((member) => member.id)).toEqual(['impl-1']),
    );
    await waitFor(() => expect(result.current.departed?.id).toBe('plan-2'));
    expect(result.current.selectedId).toBe('plan-2');
    // Its saved record is read for this run, not attached live.
    await waitFor(() =>
      expect(mock.api.getSessionTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'plan-2', featureId: FEATURE, runNumber: 2 }),
      ),
    );

    act(() => result.current.followLiveGroup());
    expect(result.current.departed).toBeNull();
    expect(result.current.selectedId).toBe('impl-1');
  });
});
