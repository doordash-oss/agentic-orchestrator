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

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConnectionState,
  ModelCatalogue,
  SupervisorEvent,
  SupervisorPendingRequest,
  SupervisorRecord,
  SupervisorState,
  SupervisorTranscriptPage,
} from '../../../../shared/ipc';
import {
  installAgenticoMock,
  ipcError,
  supervisorLaunchFailure,
  supervisorCompactedMarkerRecord,
  supervisorMarkerRecord,
  supervisorPendingPermission,
  supervisorPendingQuestion,
  supervisorRecord,
  supervisorState,
  supervisorTranscriptPage,
} from '../../test/agenticoMock';
import { installTranscriptLayout, viewportOffset } from '../../test/transcriptLayout';
import { emptyAttentionDrafts, type AttentionDrafts } from '../AttentionInbox';
import {
  SupervisorPage,
  type SupervisorComposeRequest,
  type SupervisorNewConversationRequest,
} from './SupervisorPage';
import { SupervisorDraftsContext, SupervisorDraftsStore } from './supervisorDrafts';
import { resetSupervisorEntriesForTest } from './supervisorEntry';
import { currentResult as current, type RefreshAttention } from '../attention/attentionRead';

afterEach(() => {
  cleanup();
  resetSupervisorEntriesForTest();
});

const CATALOGUE: ModelCatalogue = {
  providerOrder: ['claude', 'codex'],
  providerModels: {
    claude: [
      { id: 'claude-opus', displayName: 'Opus', effortCapabilities: ['low', 'medium', 'high'] },
      { id: 'claude-sonnet', displayName: 'Sonnet' },
      // Not chat-eligible: never offered.
      { id: 'claude-reviewer', displayName: 'Reviewer' },
    ],
    codex: [{ id: 'gpt-a', displayName: 'GPT A', effortCapabilities: ['medium'] }],
  },
  phaseDefaults: {},
  phaseProviderModels: {
    chat: { claude: ['claude-opus', 'claude-sonnet'], codex: [] },
  },
};

const CHOSEN = { harness: 'claude', model: 'claude-opus', effort: 'high' };
const SESSION_ID = '__supervisor__.supervisor-conversation-1.1';

const permissionRequest: SupervisorPendingRequest = {
  kind: 'permission',
  id: 'perm-supervisor-1',
  sessionId: SESSION_ID,
  target: 'supervisor',
  toolName: 'Bash',
  summary: 'make test',
  input: { command: 'make test' },
  // The placeholder phase the supervisor's session carries; never shown.
  phase: 'research',
  waitingSince: '2026-10-06T10:00:00.000Z',
};

const questionRequest: SupervisorPendingRequest = {
  kind: 'questions',
  id: 'question-supervisor-1',
  sessionId: SESSION_ID,
  target: 'supervisor',
  waitingSince: '2026-10-06T10:00:00.000Z',
  questions: [
    {
      index: 1,
      question: 'Which database should the service use?',
      header: 'Database',
      multiSelect: false,
      options: [{ label: 'Postgres' }, { label: 'SQLite' }],
    },
  ],
};

function envelope(state: SupervisorState = supervisorState()) {
  return {
    conversationId: state.conversationId,
    generation: 1,
    streamEpoch: state.streamEpoch,
  };
}

function requestRecord(
  seq: number,
  kind: 'permission' | 'question',
  requestId: string,
  stage: 'requested' | 'resolved',
  outcome: 'pending' | 'allowed' | 'denied' | 'answered' | 'interrupted',
  toolName = kind === 'question' ? 'AskUserQuestion' : 'Bash',
): SupervisorRecord {
  return supervisorRecord({
    seq,
    kind,
    visibility: 'display_only',
    messages: [
      {
        index: seq,
        role: 'system',
        type: 'control_request',
        tool: toolName,
        status: outcome,
        redacted: true,
      },
    ],
    request: {
      requestId,
      toolName,
      stage,
      outcome,
      ...(stage === 'requested' ? { summary: kind === 'question' ? 'Database' : 'make test' } : {}),
    },
  });
}

function Harness({
  refreshAttention,
  composeRequest = null,
  onComposeRequestHandled,
  serverKey,
  store,
  newConversationRequest = null,
  entryFocus = false,
}: {
  entryFocus?: boolean;
  refreshAttention?: RefreshAttention;
  composeRequest?: SupervisorComposeRequest | null;
  onComposeRequestHandled?: () => void;
  serverKey?: string;
  store?: SupervisorDraftsStore;
  newConversationRequest?: SupervisorNewConversationRequest | null;
}) {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  const page = (
    <SupervisorPage
      serverKey={serverKey}
      attentionDrafts={drafts}
      setAttentionDrafts={setDrafts}
      refreshAttention={refreshAttention ?? (async () => current([]))}
      composeRequest={composeRequest}
      onComposeRequestHandled={onComposeRequestHandled}
      newConversationRequest={newConversationRequest}
      entryFocus={entryFocus}
    />
  );
  return store === undefined ? (
    page
  ) : (
    <SupervisorDraftsContext.Provider value={store}>{page}</SupervisorDraftsContext.Provider>
  );
}

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message the supervisor' });
}

function transcript(): HTMLElement {
  return screen.getByRole('region', { name: 'Supervisor conversation' });
}

function status(): HTMLElement {
  return screen.getByTestId('supervisor-status');
}

async function renderPage(
  overrides: Parameters<typeof installAgenticoMock>[0] = {},
  modelCatalogue: ModelCatalogue = CATALOGUE,
): Promise<
  ReturnType<typeof installAgenticoMock> & {
    compose(request: SupervisorComposeRequest): void;
    handled: ReturnType<typeof vi.fn>;
  }
> {
  const mock = installAgenticoMock(overrides);
  mock.api.getModelCatalogue.mockResolvedValue(modelCatalogue);
  const handled = vi.fn();
  const { rerender } = render(<Harness onComposeRequestHandled={handled} />);
  await screen.findByTestId('supervisor-model-chip');
  await waitFor(() => expect(screen.queryByText('Loading the supervisor…')).toBeNull());
  const compose = (request: SupervisorComposeRequest): void =>
    rerender(<Harness composeRequest={request} onComposeRequestHandled={handled} />);
  return Object.assign(mock, { compose, handled });
}

function emit(mock: ReturnType<typeof installAgenticoMock>, event: SupervisorEvent): void {
  act(() => mock.emitSupervisorEvent(event));
}

describe('SupervisorPage settings', () => {
  it('shows a pending target while retaining the committed chip and cancels by id', async () => {
    const pending = {
      requestId: 'req-next',
      kind: 'model' as const,
      target: { ...CHOSEN, model: 'claude-sonnet' },
      requestedAt: '2026-10-06T10:00:00Z',
    };
    const mock = await renderPage({
      supervisorState: supervisorState({
        lifecycle: 'running',
        settings: CHOSEN,
        pendingChange: pending,
      }),
    });
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName('Claude Opus · High');
    expect(screen.getByText(/Model change pending/)).toHaveTextContent(
      'applies when this turn ends',
    );
    expect(screen.getByText('claude-sonnet')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mock.api.cancelSupervisorPendingChange).toHaveBeenCalledWith({ requestId: 'req-next' });
  });

  it('Stop turn & apply interrupts once and holds the queue instead of delivering', async () => {
    const pending = {
      requestId: 'req-next',
      kind: 'model' as const,
      target: { ...CHOSEN, model: 'claude-sonnet' },
      requestedAt: '2026-10-06T10:00:00Z',
    };
    const running = supervisorState({
      lifecycle: 'running',
      settings: CHOSEN,
      sessionId: SESSION_ID,
      pendingChange: pending,
    });
    const mock = await renderPage({ supervisorState: running });
    const user = userEvent.setup();
    await user.type(composer(), 'Wait for me{Enter}');
    await user.click(screen.getByRole('button', { name: 'Stop turn & apply' }));
    expect(mock.api.interruptSupervisor).toHaveBeenCalledTimes(1);
    emit(mock, {
      type: 'state',
      conversationId: running.conversationId,
      generation: running.generation,
      streamEpoch: 'supervisor-epoch-1',
      state: {
        ...running,
        lifecycle: 'idle',
        lastTurnOutcome: 'interrupted',
        settings: { ...CHOSEN, model: 'claude-sonnet' },
        pendingChange: undefined,
      },
    } as SupervisorEvent);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(within(queueStrip()).getByText('Wait for me')).toBeVisible();
  });

  it('handles model and effort slash commands without sending messages', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();
    await user.type(composer(), '/effort high{Enter}');
    await waitFor(() =>
      expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
        expect.objectContaining({ effort: 'high' }),
      ),
    );
    await user.type(composer(), '/model Sonnet{Enter}');
    await waitFor(() =>
      expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'claude-sonnet', effort: '' }),
      ),
    );
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });
  it('drafts a starter without submitting or replacing unfinished text', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Plan a feature' }));
    expect(composer()).toHaveFocus();
    expect((composer() as HTMLTextAreaElement).value).toContain('feature plan');
    await user.keyboard('offline sync');
    expect(screen.getByRole('button', { name: 'Review progress' })).toBeDisabled();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    await user.clear(composer());
    expect(screen.getByRole('button', { name: 'Review progress' })).toBeEnabled();
  });

  it('disables Send with the choose placeholder while no harness and model are set', async () => {
    await renderPage();
    const user = userEvent.setup();

    expect(composer()).toHaveAttribute('placeholder', 'Choose a harness and model to start');
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName(
      'Choose harness and model',
    );
    await user.type(composer(), 'Hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(status()).toHaveTextContent('Ready');
    // The shared attachment flow is always offered, with conversation copy.
    expect(screen.getByRole('button', { name: 'Attach files or photos' })).toBeInTheDocument();
    expect(
      screen.getByText('Paste or drop images and documents anywhere in the message.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/anywhere in the description/)).toBeNull();
  });

  it('commits a harness and model through the chip, shows the committed values, and enables Send', async () => {
    const mock = await renderPage();
    const user = userEvent.setup();

    await user.click(screen.getByTestId('supervisor-model-chip'));
    const popover = screen.getByRole('region', { name: 'Harness and model' });
    const claude = within(popover).getByRole('group', { name: 'Claude' });
    // Only chat-eligible models, in the server's order.
    expect(
      within(claude)
        .getAllByRole('radio')
        .map((radio) => radio.parentElement?.textContent),
    ).toEqual(['Opus ★', 'Sonnet']);

    await user.click(within(claude).getByRole('radio', { name: 'Opus' }));
    expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        harness: 'claude',
        model: 'claude-opus',
        effort: '',
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName(
        'Claude Opus · Default',
      ),
    );
    expect(within(claude).getByRole('radio', { name: 'Opus' })).toBeChecked();

    const effort = within(popover).getByRole('group', { name: 'Effort' });
    expect(
      within(effort)
        .getAllByRole('radio')
        .map((radio) => radio.parentElement?.textContent),
    ).toEqual(['Default', 'Low', 'Medium', 'High']);
    await user.click(within(effort).getByRole('radio', { name: 'High' }));
    expect(mock.api.updateSupervisorSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        harness: 'claude',
        model: 'claude-opus',
        effort: 'high',
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName(
        'Claude Opus · High',
      ),
    );

    await user.keyboard('{Escape}');
    expect(composer()).toHaveAttribute('placeholder', 'Message the supervisor');
    await user.type(composer(), 'Hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('says so when a harness has no usable models', async () => {
    await renderPage();
    const user = userEvent.setup();

    await user.click(screen.getByTestId('supervisor-model-chip'));
    const codex = screen.getByRole('group', { name: 'Codex' });
    expect(
      within(codex).getByText('No usable models are available for this harness.'),
    ).toBeVisible();
    expect(within(codex).queryByRole('radio')).toBeNull();
  });
});

describe('SupervisorPage conversation', () => {
  it('renders multiple completed file diffs during a running turn without duplicating replay', async () => {
    const state = supervisorState({
      settings: CHOSEN,
      lifecycle: 'running',
      sessionId: SESSION_ID,
    });
    const mock = await renderPage({ supervisorState: state });
    const record = supervisorRecord({
      seq: 2,
      kind: 'tool_result',
      messages: [
        { index: 2, blockIndex: 0, role: 'user', type: 'tool_result', redacted: true },
        {
          index: 2,
          blockIndex: 1,
          role: 'system',
          type: 'tool_progress',
          fileChange: {
            path: 'a.ts',
            operation: 'update',
            detail: '-old\n+new',
            hasDiffPatch: true,
          },
        },
        {
          index: 2,
          blockIndex: 2,
          role: 'system',
          type: 'tool_progress',
          fileChange: { path: 'b.ts', operation: 'write', detail: '+created', hasDiffPatch: true },
        },
      ],
    });
    emit(mock, { type: 'record', ...envelope(state), record });
    emit(mock, { type: 'record', ...envelope(state), record });
    expect(within(transcript()).getAllByRole('region', { name: 'Diff for a.ts' })).toHaveLength(1);
    expect(within(transcript()).getByRole('region', { name: 'Diff for b.ts' })).toHaveTextContent(
      'created',
    );
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  });

  it('sends with an optimistic row, clears the draft, and keeps the committed record', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    let release: () => void = () => undefined;
    const original = mock.api.sendSupervisorMessage.getMockImplementation() as (request: {
      text: string;
    }) => Promise<unknown>;
    mock.api.sendSupervisorMessage.mockImplementation(
      (request: { text: string }) =>
        new Promise((resolve) => {
          release = () => resolve(original(request));
        }),
    );
    const user = userEvent.setup();

    await user.type(composer(), 'Plan the release{Enter}');
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Plan the release',
    });
    expect(composer()).toHaveValue('');
    expect(within(transcript()).getByText('Plan the release')).toBeVisible();
    expect(status()).toHaveTextContent('Starting supervisor…');

    await act(async () => release());
    await waitFor(() => expect(status()).toHaveTextContent('Working…'));
    expect(within(transcript()).getAllByText('Plan the release')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  });

  it('restores the draft and shows the error inline when a send fails', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    mock.api.sendSupervisorMessage.mockRejectedValue(
      ipcError('supervisor_launch_failed', 'The supervisor process could not start.', {
        title: 'Supervisor launch failed',
      }),
    );
    const user = userEvent.setup();

    await user.type(composer(), 'Hello there');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Supervisor launch failed')).toBeVisible();
    expect(composer()).toHaveValue('Hello there');
    expect(within(transcript()).queryByText('Hello there')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('shows streamed text as a provisional reply until the committed record replaces it', async () => {
    const state = supervisorState({
      settings: CHOSEN,
      lifecycle: 'running',
      sessionId: SESSION_ID,
    });
    const mock = await renderPage({ supervisorState: state });
    const delta = (chunkIndex: number, text: string): SupervisorEvent => ({
      type: 'delta',
      ...envelope(state),
      delta: { turnId: 'turn-1', streamMessageId: 'stream-1', chunkIndex, text },
    });

    // Out-of-order chunks still read in chunk order.
    emit(mock, delta(1, 'lo, '));
    emit(mock, delta(0, 'Hel'));
    expect(within(transcript()).getByText('Hello,')).toBeVisible();

    const committed = supervisorRecord({
      seq: 2,
      kind: 'assistant',
      streamMessageId: 'stream-1',
      messages: [{ index: 2, role: 'assistant', type: 'text', text: 'Hello, I am ready.' }],
    });
    emit(mock, { type: 'record', ...envelope(state), record: committed });
    // A replayed record (same seq) never duplicates.
    emit(mock, { type: 'record', ...envelope(state), record: committed });

    expect(within(transcript()).getAllByText('Hello, I am ready.')).toHaveLength(1);
    expect(within(transcript()).queryByText('Hello,')).toBeNull();
    expect(within(transcript()).getByRole('article', { name: 'Supervisor' })).toBeVisible();
  });

  it('shows the activity logo while a turn works and after it completes, never after other outcomes', async () => {
    const state = supervisorState({ settings: CHOSEN, lifecycle: 'running' });
    const mock = await renderPage({ supervisorState: state });
    // The logo is decorative (aria-hidden) and exposes no role or name.
    const mark = () => transcript().querySelector('.agentico-activity-mark');
    const pushState = (overrides: Partial<SupervisorState>) =>
      emit(mock, { type: 'state', ...envelope(state), state: { ...state, ...overrides } });

    expect(mark()).toBeVisible();
    pushState({ lifecycle: 'waiting_permission' });
    expect(mark()).not.toBeVisible();
    pushState({ lifecycle: 'failed' });
    expect(mark()).not.toBeVisible();
    pushState({ lifecycle: 'idle', lastTurnOutcome: 'interrupted' });
    expect(mark()).not.toBeVisible();
    pushState({ lifecycle: 'running' });
    expect(mark()).toBeVisible();
    pushState({ lifecycle: 'idle', lastTurnOutcome: 'completed' });
    expect(mark()).toBeVisible();
    // Only the finished pose tells completion from work in progress.
    expect(mark()).toHaveAttribute('data-state', 'complete');
  });

  it('keeps a streamed idle state over a refresh that was fetched before it', async () => {
    const idle = supervisorState({ settings: CHOSEN, lifecycle: 'idle', sessionId: SESSION_ID });
    const mock = await renderPage({ supervisorState: idle });
    let answerRefresh: ((state: SupervisorState) => void) | undefined;
    mock.api.getSupervisorState.mockImplementation(
      () =>
        new Promise<SupervisorState>((resolve) => {
          answerRefresh = resolve;
        }),
    );
    const user = userEvent.setup();

    await user.type(composer(), 'Quick question{Enter}');
    await waitFor(() => expect(answerRefresh).toBeDefined());
    // The turn finishes on the stream while the post-send refresh is in flight…
    emit(mock, { type: 'state', ...envelope(idle), state: { ...idle, lifecycle: 'running' } });
    emit(mock, { type: 'state', ...envelope(idle), state: idle });
    // …and the refresh, read before the result, must not resurrect "running".
    await act(async () => answerRefresh?.({ ...idle, lifecycle: 'running' }));

    expect(screen.getByText('Ready')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });
});

describe('SupervisorPage Send and Stop', () => {
  it('morphs Send into Stop during a turn and interrupts through Stop', async () => {
    const state = supervisorState({
      settings: CHOSEN,
      lifecycle: 'running',
      sessionId: SESSION_ID,
    });
    const mock = await renderPage({ supervisorState: state });
    const user = userEvent.setup();

    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(mock.api.interruptSupervisor).toHaveBeenCalledTimes(1);

    emit(mock, { type: 'state', ...envelope(state), state: { ...state, lifecycle: 'idle' } });
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('hides Working but keeps Stop live while a request is pending', async () => {
    const mock = await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'waiting_permission',
        sessionId: SESSION_ID,
        pendingRequests: [permissionRequest],
      }),
    });
    const user = userEvent.setup();

    expect(status()).toHaveTextContent('Waiting for your response…');
    expect(status()).not.toHaveTextContent('Working…');
    expect(composer()).toHaveAttribute(
      'placeholder',
      'Respond to the pending request above to continue',
    );
    const stop = screen.getByRole('button', { name: 'Stop' });
    expect(stop).toBeEnabled();
    await user.click(stop);
    expect(mock.api.interruptSupervisor).toHaveBeenCalledTimes(1);
  });
});

describe('SupervisorPage pending requests', () => {
  it('blocks Send with the pending placeholder while still allowing typing', async () => {
    const state = supervisorState({ settings: CHOSEN, lifecycle: 'idle', sessionId: SESSION_ID });
    const mock = await renderPage({ supervisorState: state });
    const user = userEvent.setup();

    // The request event lands before its state change.
    emit(mock, { type: 'request', ...envelope(state), request: permissionRequest });
    expect(composer()).toHaveAttribute(
      'placeholder',
      'Respond to the pending request above to continue',
    );
    await user.type(composer(), 'Queued thought{Enter}');
    expect(composer()).toHaveValue('Queued thought');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('renders a pending permission inline and collapses it to a verdict once allowed', async () => {
    const state = supervisorState({
      settings: CHOSEN,
      lifecycle: 'waiting_permission',
      sessionId: SESSION_ID,
      pendingRequests: [permissionRequest],
    });
    const refreshAttention = vi.fn(async () => current([]));
    const mock = installAgenticoMock({
      supervisorState: state,
      supervisorTranscript: supervisorTranscriptPage({
        items: [requestRecord(1, 'permission', permissionRequest.id, 'requested', 'pending')],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(<Harness refreshAttention={refreshAttention} />);
    const user = userEvent.setup();

    const allow = await within(transcript()).findByRole('button', { name: 'Allow once' });
    expect(within(transcript()).getByRole('button', { name: 'Deny' })).toBeVisible();
    expect(within(transcript()).getByLabelText('Attention context')).not.toHaveTextContent(
      /research/i,
    );
    expect(within(transcript()).getByText('Permission request')).toBeVisible();
    // The requested-stage record never duplicates the live card.
    expect(within(transcript()).queryByText(/Allowed Bash|Denied Bash/)).toBeNull();

    await user.click(allow);
    expect(mock.api.answerPermission).toHaveBeenCalledWith({
      requestId: permissionRequest.id,
      sessionId: SESSION_ID,
      decision: 'allow_once',
    });
    expect(refreshAttention).toHaveBeenCalled();
    await waitFor(() =>
      expect(within(transcript()).queryByRole('button', { name: 'Allow once' })).toBeNull(),
    );

    emit(mock, {
      type: 'record',
      ...envelope(state),
      record: requestRecord(2, 'permission', permissionRequest.id, 'resolved', 'allowed'),
    });
    expect(within(transcript()).getByText('Allowed Bash · make test')).toBeVisible();
  });

  it('renders answered requests from the transcript as one-line verdicts after a reload', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN, lifecycle: 'idle' }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [
          requestRecord(1, 'permission', 'perm-a', 'requested', 'pending'),
          requestRecord(2, 'permission', 'perm-a', 'resolved', 'denied'),
          requestRecord(3, 'question', 'question-a', 'requested', 'pending'),
          requestRecord(4, 'question', 'question-a', 'resolved', 'answered'),
        ],
        firstSeq: 1,
        lastSeq: 4,
        headSeq: 4,
      }),
    });

    expect(within(transcript()).getByText('Denied Bash · make test')).toBeVisible();
    expect(within(transcript()).getByText('Answered · Database')).toBeVisible();
    expect(within(transcript()).queryByRole('button', { name: 'Allow once' })).toBeNull();
    // Control-request rows never leak into the activity labels.
    expect(within(transcript()).queryByText(/Using bash/)).toBeNull();
  });

  it('renders a pending question as the question turn and collapses it once answered', async () => {
    const state = supervisorState({
      settings: CHOSEN,
      lifecycle: 'waiting_question',
      sessionId: SESSION_ID,
      pendingRequests: [questionRequest],
    });
    const mock = await renderPage({ supervisorState: state });
    const user = userEvent.setup();

    const turn = within(transcript()).getByRole('group', { name: 'Agent question' });
    expect(within(turn).getByText('Which database should the service use?')).toBeVisible();
    await user.click(within(turn).getByRole('radio', { name: /Postgres/ }));
    await user.click(within(transcript()).getByRole('button', { name: 'Send' }));

    expect(mock.api.answerQuestions).toHaveBeenCalledWith({
      requestId: questionRequest.id,
      sessionId: SESSION_ID,
      answers: { '1': [1] },
    });
    await waitFor(() =>
      expect(within(transcript()).queryByRole('group', { name: 'Agent question' })).toBeNull(),
    );

    emit(mock, {
      type: 'record',
      ...envelope(state),
      record: requestRecord(5, 'question', questionRequest.id, 'resolved', 'answered'),
    });
    expect(within(transcript()).getByText('Answered the question')).toBeVisible();
  });
});

const EXPLAIN_DRAFT =
  'Explain the "Run failed" error (run_failed) on Search revamp and what I should do next.';
const RUN_REFERENCE = { scope: 'run', code: 'run_failed', featureId: 'abcd1234' } as const;
const SETUP_REFERENCE = {
  scope: 'setup',
  code: 'worktree_setup_failed',
  featureId: 'abcd1234',
  taskKey: 'web',
} as const;

describe('SupervisorPage explain drafts', () => {
  it('sets an empty composer to the routed draft, focuses it, and sends nothing', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT, errorReference: RUN_REFERENCE });

    await waitFor(() => expect(composer()).toHaveValue(EXPLAIN_DRAFT));
    expect(composer()).toHaveFocus();
    expect(mock.handled).toHaveBeenCalledTimes(1);
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('appends the routed draft after a blank line, keeping what the person typed', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();
    await user.type(composer(), 'My own note');

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT, errorReference: RUN_REFERENCE });

    await waitFor(() => expect(composer()).toHaveValue(`My own note\n\n${EXPLAIN_DRAFT}`));
    expect(composer()).toHaveFocus();
  });

  it('handles each request once and focuses without touching the text when no draft rides it', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT });
    await waitFor(() => expect(composer()).toHaveValue(EXPLAIN_DRAFT));
    // A re-render carrying the same request never replays its draft.
    mock.compose({ id: 1, draft: EXPLAIN_DRAFT });
    expect(composer()).toHaveValue(EXPLAIN_DRAFT);

    await user.click(screen.getByTestId('supervisor-status'));
    expect(composer()).not.toHaveFocus();
    mock.compose({ id: 2 });
    await waitFor(() => expect(composer()).toHaveFocus());
    expect(composer()).toHaveValue(EXPLAIN_DRAFT);
    expect(mock.handled).toHaveBeenCalledTimes(2);
  });

  it('sends the attached reference with the drafted text, then clears it after the send', async () => {
    const state = supervisorState({ settings: CHOSEN });
    const mock = await renderPage({ supervisorState: state });
    const user = userEvent.setup();

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT, errorReference: RUN_REFERENCE });
    await waitFor(() => expect(composer()).toHaveValue(EXPLAIN_DRAFT));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: EXPLAIN_DRAFT,
      errorReference: RUN_REFERENCE,
    });

    // Once the turn settles, the next message carries no reference.
    await screen.findByRole('button', { name: 'Stop' });
    emit(mock, { type: 'state', ...envelope(state), state: { ...state, lifecycle: 'idle' } });
    await user.type(composer(), 'And then?{Enter}');
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: 'And then?',
    });
  });

  it('replaces the attached reference with a later explain', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();

    mock.compose({ id: 1, draft: 'First explain', errorReference: RUN_REFERENCE });
    await waitFor(() => expect(composer()).toHaveValue('First explain'));
    mock.compose({ id: 2, draft: 'Second explain', errorReference: SETUP_REFERENCE });
    await waitFor(() => expect(composer()).toHaveValue('First explain\n\nSecond explain'));

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'First explain\n\nSecond explain',
      errorReference: SETUP_REFERENCE,
    });
  });

  it('drops an explain routed from a server this page no longer shows', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });

    mock.compose({
      id: 1,
      draft: 'From another server',
      errorReference: RUN_REFERENCE,
      serverKey: 'superseded-server',
    });
    await waitFor(() => expect(mock.handled).toHaveBeenCalled());
    expect(composer()).toHaveValue('');
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('drops the attached reference when the person empties the composer', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT, errorReference: RUN_REFERENCE });
    await waitFor(() => expect(composer()).toHaveValue(EXPLAIN_DRAFT));
    await user.clear(composer());
    await user.type(composer(), 'Something else{Enter}');

    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Something else',
    });
  });

  it('keeps the reference attached when a send fails and the draft is restored', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(
      ipcError('supervisor_launch_failed', 'The supervisor process could not start.', {
        title: 'Supervisor launch failed',
      }),
    );
    const user = userEvent.setup();

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT, errorReference: RUN_REFERENCE });
    await waitFor(() => expect(composer()).toHaveValue(EXPLAIN_DRAFT));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Supervisor launch failed')).toBeVisible();
    expect(composer()).toHaveValue(EXPLAIN_DRAFT);

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: EXPLAIN_DRAFT,
      errorReference: RUN_REFERENCE,
    });
  });

  it('retains the draft with Send disabled until a harness and model are chosen', async () => {
    const mock = await renderPage();
    const user = userEvent.setup();

    mock.compose({ id: 1, draft: EXPLAIN_DRAFT, errorReference: RUN_REFERENCE });
    await waitFor(() => expect(composer()).toHaveValue(EXPLAIN_DRAFT));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('supervisor-model-chip'));
    const popover = screen.getByRole('region', { name: 'Harness and model' });
    await user.click(
      within(within(popover).getByRole('group', { name: 'Claude' })).getByRole('radio', {
        name: 'Opus',
      }),
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(composer()).toHaveValue(EXPLAIN_DRAFT);

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: EXPLAIN_DRAFT,
      errorReference: RUN_REFERENCE,
    });
  });
});

describe('SupervisorPage restart and launch failure', () => {
  const pausedState = supervisorState({
    settings: CHOSEN,
    generation: 1,
    lifecycle: 'stopped',
    lastTurnOutcome: 'interrupted',
    interruptedBy: 'shutdown',
    headSeq: 4,
  });
  const cutTurn = supervisorTranscriptPage({
    items: [
      supervisorRecord({
        seq: 1,
        turnId: 'turn-1',
        messages: [{ index: 1, role: 'user', type: 'text', text: 'Audit the open features' }],
      }),
      supervisorRecord({
        seq: 2,
        turnId: 'turn-1',
        kind: 'assistant',
        messages: [{ index: 2, role: 'assistant', type: 'text', text: 'Starting with the first' }],
      }),
      // The restart resolved the cut request with the interrupted outcome.
      {
        ...requestRecord(3, 'permission', 'perm-cut', 'resolved', 'interrupted'),
        turnId: 'turn-1',
      },
      supervisorMarkerRecord(undefined, { seq: 4, turnId: 'turn-1' }),
    ],
    firstSeq: 1,
    lastSeq: 4,
    headSeq: 4,
  });

  it('shows a restart-cut conversation paused with the marker row, the footer, and the interrupted verdict', async () => {
    await renderPage({ supervisorState: pausedState, supervisorTranscript: cutTurn });

    expect(
      screen.getByText('Paused — interrupted before restart. Send a message to continue.'),
    ).toBeVisible();
    const conversation = within(transcript());
    expect(conversation.getByText('Interrupted before restart')).toBeVisible();
    expect(conversation.getByText('Interrupted · Bash')).toBeVisible();
    const reply = conversation.getByRole('article', { name: 'Supervisor' });
    expect(within(reply).getByText('Starting with the first')).toBeVisible();
    expect(within(reply).getByText('Interrupted')).toBeVisible();
    // The person's own prompt carries no footer: the reply's is the only one.
    expect(conversation.getAllByText('Interrupted')).toHaveLength(1);
    // Paused is not a lock: the next message sends as usual.
    const user = userEvent.setup();
    await user.type(composer(), 'Continue');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('reads Rebuilding history for the chosen harness ahead of Starting supervisor', async () => {
    const mock = await renderPage({ supervisorState: pausedState });
    const pushState = (overrides: Partial<SupervisorState>) =>
      emit(mock, {
        type: 'state',
        ...envelope(pausedState),
        state: { ...pausedState, ...overrides },
      });

    pushState({ lifecycle: 'starting', startingStep: 'rebuilding' });
    expect(status()).toHaveTextContent('Rebuilding history for Claude…');
    pushState({ lifecycle: 'starting', startingStep: 'launching' });
    expect(status()).toHaveTextContent('Starting supervisor…');
  });

  it('shows a sanitized compaction summary only when opened', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [
          supervisorCompactedMarkerRecord('**A fact** <img src=x onerror=alert(1)>', {
            seq: 1,
            marker: {
              marker: 'compacted',
              text: 'Conversation compacted',
              summary: '**A fact** <img src=x onerror=alert(1)>',
              truncated: true,
            },
          }),
          supervisorCompactedMarkerRecord(undefined, { seq: 2 }),
          supervisorCompactedMarkerRecord(undefined, {
            seq: 3,
            marker: {
              marker: 'compacted',
              text: 'Conversation compacted',
              code: 'checkpoint_unavailable',
            },
          }),
        ],
        firstSeq: 1,
        lastSeq: 3,
        headSeq: 3,
      }),
    });
    expect(screen.getAllByText('Conversation compacted')).toHaveLength(2);
    expect(
      screen.getByText('Conversation compacted · history checkpoint unavailable'),
    ).toBeVisible();
    const toggle = screen.getByRole('button', { name: 'Show summary' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('A fact')).toBeNull();
    await userEvent.setup().click(toggle);
    expect(screen.getByRole('button', { name: 'Hide summary' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByText('A fact')).toBeVisible();
    expect(screen.getByText('Summary truncated')).toBeVisible();
    expect(transcript().querySelector('img')).toBeNull();
  });

  it('shows live context fill and switches to warning at 80 percent', async () => {
    const initial = supervisorState({ settings: CHOSEN, contextUsage: null });
    const mock = await renderPage({ supervisorState: initial });
    expect(screen.getByRole('img', { name: 'Context usage unknown' })).toBeVisible();
    expect(screen.getByRole('img', { name: 'Context usage unknown' })).toHaveAccessibleDescription(
      'Usage is reported after the next turn.',
    );
    const update = (percent: number) =>
      emit(mock, {
        type: 'state',
        ...envelope(initial),
        state: supervisorState({
          ...initial,
          contextUsage: { percent, usedTokens: percent * 2_000, windowTokens: 200_000 },
        }),
      });
    update(0);
    // A measured zero is not unknown.
    expect(screen.getByRole('img', { name: 'Context usage 0%' })).toBeVisible();
    update(79);
    const ring = screen.getByRole('img', { name: 'Context usage 79%' });
    // The counts are reachable by keyboard, not only on hover.
    expect(ring).toHaveAttribute('tabindex', '0');
    expect(ring).toHaveAccessibleDescription(
      '158,000 of 200,000 context tokens used, 42,000 available',
    );
    update(80);
    expect(screen.getByRole('img', { name: 'Context usage 80%, near the limit' })).toBeVisible();
    // A drop after compaction clears the warning.
    update(12);
    expect(screen.getByRole('img', { name: 'Context usage 12%' })).toBeVisible();
    // The chip keeps its own label beside the ring.
    expect(screen.getByRole('button', { name: 'Claude Opus · High' })).toBeVisible();
  });

  const failedState = supervisorState({
    settings: CHOSEN,
    generation: 1,
    lifecycle: 'failed',
    failure: supervisorLaunchFailure(),
    headSeq: 1,
  });
  const failedTranscript = supervisorTranscriptPage({
    items: [
      supervisorMarkerRecord(
        {
          marker: 'error',
          text: 'The harness exited before it answered the handshake.',
          code: 'supervisor_launch_failed',
        },
        { seq: 1, turnId: '' },
      ),
    ],
    firstSeq: 1,
    lastSeq: 1,
    headSeq: 1,
  });

  it('shows a failed launch as the status line, the error card, and the marker row', async () => {
    await renderPage({ supervisorState: failedState, supervisorTranscript: failedTranscript });

    expect(screen.getByText('Supervisor failed — Retry')).toBeVisible();
    const card = screen.getByRole('alert');
    expect(within(card).getByText('Supervisor failed to start')).toBeVisible();
    expect(within(card).getByText('supervisor_launch_failed')).toBeVisible();
    expect(
      within(transcript()).getByText(
        'Supervisor failed to start · The harness exited before it answered the handshake.',
      ),
    ).toBeVisible();
  });

  it('disables Retry with a reason while the composer is empty', async () => {
    await renderPage({ supervisorState: failedState, supervisorTranscript: failedTranscript });

    const card = screen.getByRole('alert');
    expect(within(card).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(within(card).getByText('Type a message to retry.')).toBeVisible();

    const user = userEvent.setup();
    await user.type(composer(), 'Try again');
    expect(within(card).getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(within(card).queryByText('Type a message to retry.')).toBeNull();
  });

  it('re-sends the composer text through the ordinary send path on Retry and drops the card once the launch moves on', async () => {
    const mock = await renderPage({
      supervisorState: failedState,
      supervisorTranscript: failedTranscript,
    });
    const user = userEvent.setup();
    await user.type(composer(), 'Summarize the open features');

    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));

    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1);
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Summarize the open features',
    });
    expect(composer()).toHaveValue('');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(status()).not.toHaveTextContent('Supervisor failed — Retry');
  });

  it('keeps one card when the failed send returns the same launch failure, and restores the draft', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    mock.api.sendSupervisorMessage.mockImplementation(() => {
      mock.api.getSupervisorState.mockResolvedValue(failedState);
      return Promise.reject(
        ipcError('supervisor_launch_failed', 'The harness exited before it answered.', {
          title: 'Supervisor failed to start',
        }),
      );
    });
    const user = userEvent.setup();

    await user.type(composer(), 'Hello there');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(status()).toHaveTextContent('Supervisor failed — Retry'));
    expect(composer()).toHaveValue('Hello there');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' })).toBeEnabled();
  });
});

describe('SupervisorPage history write failure', () => {
  it('shows the persistence failure on an idle conversation until dismissed', async () => {
    const mock = await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        generation: 1,
        lifecycle: 'idle',
        lastTurnOutcome: 'completed',
        persistFailure: {
          code: 'supervisor_history_incomplete',
          class: 'blocking',
          title: 'Conversation history not fully saved',
          summary: 'Part of the supervisor conversation could not be saved.',
        },
      }),
    });

    expect(status()).toHaveTextContent('Ready');
    const card = screen.getByRole('alert');
    expect(within(card).getByText('Conversation history not fully saved')).toBeVisible();
    await userEvent.setup().click(within(card).getByRole('button', { name: 'Dismiss' }));
    expect(mock.api.dismissSupervisorPersistFailure).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('SupervisorPage sub-agent requests', () => {
  const CHILD = { origin: 'child' as const, childSessionId: 'agent_sub_1' };

  function childRecord(
    seq: number,
    kind: 'permission' | 'question',
    requestId: string,
    stage: 'requested' | 'resolved',
    outcome: 'pending' | 'allowed' | 'denied' | 'answered' | 'interrupted',
  ): SupervisorRecord {
    const record = requestRecord(seq, kind, requestId, stage, outcome);
    return { ...record, request: { ...record.request!, ...CHILD } };
  }

  it('tags a sub-agent permission card and leaves a root card untagged', async () => {
    await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'waiting_permission',
        sessionId: SESSION_ID,
        pendingRequests: [
          supervisorPendingPermission({ id: 'perm-child', sessionId: SESSION_ID, ...CHILD }),
          supervisorPendingPermission({ id: 'perm-root', sessionId: SESSION_ID }),
        ],
      }),
    });

    // One form at a time; the picker attributes each request.
    const cards = await within(transcript()).findAllByText(/^Permission request/);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveTextContent('Permission requestSub-agent');
    expect(within(cards[0]!).getByText('Sub-agent')).toBeVisible();
    const picker = within(transcript()).getByRole('navigation', { name: 'Waiting requests' });
    expect(within(picker).getByRole('button', { name: /^1\. .*Sub-agent/ })).toBeVisible();
    await userEvent.click(within(picker).getByRole('button', { name: /^2\. Permission/ }));
    const root = await within(transcript()).findByText(/^Permission request/);
    expect(within(root).queryByText('Sub-agent')).toBeNull();
    expect(root).toHaveTextContent(/^Permission request$/);
  });

  it('tags a sub-agent question turn', async () => {
    await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'waiting_question',
        sessionId: SESSION_ID,
        pendingRequests: [supervisorPendingQuestion({ sessionId: SESSION_ID, ...CHILD })],
      }),
    });

    const turn = within(transcript()).getByRole('group', { name: 'Agent question' });
    expect(within(turn).getByText('Branch')).toBeVisible();
    expect(within(turn).getByText('Sub-agent')).toBeVisible();
  });

  it('leaves a root question turn untagged', async () => {
    await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'waiting_question',
        sessionId: SESSION_ID,
        pendingRequests: [supervisorPendingQuestion({ sessionId: SESSION_ID })],
      }),
    });

    const turn = within(transcript()).getByRole('group', { name: 'Agent question' });
    expect(within(turn).getByText('Branch')).toBeVisible();
    expect(within(turn).queryByText('Sub-agent')).toBeNull();
  });

  it('renders answered sub-agent records as tagged verdicts beside untagged root ones', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN, lifecycle: 'idle' }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [
          childRecord(1, 'permission', 'perm-a', 'requested', 'pending'),
          childRecord(2, 'permission', 'perm-a', 'resolved', 'allowed'),
          childRecord(3, 'permission', 'perm-b', 'resolved', 'denied'),
          childRecord(4, 'question', 'question-a', 'requested', 'pending'),
          childRecord(5, 'question', 'question-a', 'resolved', 'answered'),
          childRecord(6, 'permission', 'perm-c', 'resolved', 'interrupted'),
          requestRecord(7, 'permission', 'perm-root', 'requested', 'pending'),
          requestRecord(8, 'permission', 'perm-root', 'resolved', 'allowed'),
        ],
        firstSeq: 1,
        lastSeq: 8,
        headSeq: 8,
      }),
    });

    expect(within(transcript()).getByText('Allowed · Bash · Sub-agent · make test')).toBeVisible();
    expect(within(transcript()).getByText('Denied · Bash · Sub-agent')).toBeVisible();
    expect(
      within(transcript()).getByText('Answered · Question · Sub-agent · Database'),
    ).toBeVisible();
    expect(within(transcript()).getByText('Interrupted · Bash · Sub-agent')).toBeVisible();
    expect(within(transcript()).getByText('Allowed Bash · make test')).toBeVisible();
  });
});

describe('SupervisorPage harness switch', () => {
  const switchCatalogue: ModelCatalogue = {
    ...CATALOGUE,
    phaseProviderModels: { chat: { claude: ['claude-opus', 'claude-sonnet'], codex: ['gpt-a'] } },
    chatDefaultEffort: { codex: 'medium' },
  };

  it('filters models by provider, shows empty results and resets search on dismissal', async () => {
    const mock = await renderPage({}, switchCatalogue);
    const user = userEvent.setup();
    const trigger = screen.getByTestId('supervisor-model-chip');
    await user.click(trigger);
    const search = screen.getByRole('textbox', { name: 'Filter models' });
    expect(search).toHaveFocus();
    await user.type(search, 'codex');
    expect(screen.queryByRole('group', { name: 'Claude' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'GPT A' })).toBeVisible();
    await user.type(search, 'zzz');
    expect(screen.getByText('No matching models.')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    expect(screen.getByRole('textbox', { name: 'Filter models' })).toHaveValue('');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: 'Opus' })).toHaveFocus();
    expect(mock.api.updateSupervisorSettings).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
      expect.objectContaining({ harness: 'claude', model: 'claude-opus' }),
    );
  });

  it('opens confirmation from the group action and sends only touched fields', async () => {
    const mock = await renderPage(
      { supervisorState: supervisorState({ settings: CHOSEN, headSeq: 2, lifecycle: 'idle' }) },
      switchCatalogue,
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('button', { name: 'Switch to Codex…' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch to Codex' });
    expect(within(dialog).getByText(/Sub-agents and background shells/)).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Model' })).toHaveTextContent('GPT A');
    await user.click(within(dialog).getByRole('button', { name: 'Switch' }));
    await waitFor(() =>
      expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
        expect.objectContaining({ harness: 'codex' }),
      ),
    );
    const request = mock.api.updateSupervisorSettings.mock.lastCall?.[0];
    expect(request).not.toHaveProperty('model');
    expect(request).not.toHaveProperty('effort');
  });

  it('preselects a foreign model, supports Escape, and commits touched pickers', async () => {
    const mock = await renderPage(
      { supervisorState: supervisorState({ settings: CHOSEN, headSeq: 2, lifecycle: 'stopped' }) },
      switchCatalogue,
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('radio', { name: 'GPT A' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch to Codex' });
    expect(within(dialog).queryByText(/Sub-agents and background shells/)).toBeNull();
    await user.keyboard('{Escape}');
    expect(mock.api.updateSupervisorSettings).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('radio', { name: 'GPT A' }));
    await user.selectOptions(
      within(screen.getByRole('dialog', { name: 'Switch to Codex' })).getByRole('combobox', {
        name: 'Effort',
      }),
      'medium',
    );
    await user.click(
      within(screen.getByRole('dialog', { name: 'Switch to Codex' })).getByRole('button', {
        name: 'Switch',
      }),
    );
    await waitFor(() =>
      expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
        expect.objectContaining({ harness: 'codex', model: 'gpt-a', effort: 'medium' }),
      ),
    );
  });

  it('closes only the open model picker on Escape inside the switch dialog', async () => {
    await renderPage(
      { supervisorState: supervisorState({ settings: CHOSEN, headSeq: 2, lifecycle: 'idle' }) },
      switchCatalogue,
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('button', { name: 'Switch to Codex…' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch to Codex' });

    await user.click(within(dialog).getByRole('button', { name: 'Model' }));
    expect(within(dialog).getByRole('listbox', { name: 'Model' })).toBeVisible();
    expect(within(dialog).getByRole('combobox', { name: 'Filter Model' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(within(dialog).queryByRole('listbox', { name: 'Model' })).toBeNull();
    expect(dialog).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Switch to Codex' })).toBeNull();
  });

  it('routes a unique foreign /model match to confirmation', async () => {
    const mock = await renderPage(
      { supervisorState: supervisorState({ settings: CHOSEN, headSeq: 2 }) },
      switchCatalogue,
    );
    const user = userEvent.setup();
    await user.type(composer(), '/model GPT A{Enter}');
    expect(screen.getByRole('dialog', { name: 'Switch to Codex' })).toBeVisible();
    expect(mock.api.updateSupervisorSettings).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByRole('dialog', { name: 'Switch to Codex' })).getByRole('button', {
        name: 'Cancel',
      }),
    );
    expect(screen.queryByRole('dialog', { name: 'Switch to Codex' })).toBeNull();
    expect(mock.api.updateSupervisorSettings).not.toHaveBeenCalled();
  });

  it('commits directly for an empty transcript and disables an empty destination', async () => {
    const mock = await renderPage(
      { supervisorState: supervisorState({ settings: CHOSEN, headSeq: 0 }) },
      switchCatalogue,
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('button', { name: 'Switch to Codex…' }));
    expect(screen.queryByRole('dialog', { name: 'Switch to Codex' })).toBeNull();
    expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
      expect.objectContaining({ harness: 'codex' }),
    );
  });

  it('renders a pending switch with the committed chip and a neutral switch marker', async () => {
    await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'running',
        pendingChange: {
          requestId: 'switch-1',
          kind: 'harness',
          target: { harness: 'codex', model: 'gpt-a', effort: '' },
          requestedAt: '2026-10-06T10:00:00Z',
        },
      }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [
          supervisorMarkerRecord(
            { marker: 'harness_change', text: 'Switched to Codex · gpt-a' },
            { seq: 1, turnId: '' },
          ),
        ],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    });
    expect(screen.getByText(/Switch to Codex pending/)).toBeVisible();
    expect(screen.getByText('Codex · gpt-a')).toBeVisible();
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName('Claude Opus · High');
    expect(within(transcript()).getByText('Switched to Codex · gpt-a')).toBeVisible();
  });

  it('cancels a pending switch by its id before a newer choice replaces it', async () => {
    const pendingSwitch = supervisorState({
      settings: CHOSEN,
      lifecycle: 'running',
      headSeq: 2,
      pendingChange: {
        requestId: 'switch-1',
        kind: 'harness',
        target: { harness: 'codex', model: 'gpt-a', effort: '' },
        requestedAt: '2026-10-06T10:00:00Z',
      },
    });
    const mock = await renderPage({ supervisorState: pendingSwitch }, switchCatalogue);
    mock.api.cancelSupervisorPendingChange.mockResolvedValue({
      ...pendingSwitch,
      pendingChange: undefined,
    });
    const user = userEvent.setup();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('radio', { name: 'Sonnet' }));
    await waitFor(() => expect(mock.api.updateSupervisorSettings).toHaveBeenCalledTimes(1));
    expect(mock.api.cancelSupervisorPendingChange).toHaveBeenCalledWith({ requestId: 'switch-1' });
    expect(mock.api.cancelSupervisorPendingChange.mock.invocationCallOrder[0]!).toBeLessThan(
      mock.api.updateSupervisorSettings.mock.invocationCallOrder[0]!,
    );
    expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
      expect.objectContaining({ harness: 'claude', model: 'claude-sonnet', expectedGeneration: 0 }),
    );
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('refreshes a stale switch answer instead of claiming the change', async () => {
    const mock = await renderPage(
      { supervisorState: supervisorState({ settings: CHOSEN, headSeq: 2, lifecycle: 'idle' }) },
      switchCatalogue,
    );
    mock.api.updateSupervisorSettings.mockRejectedValueOnce(
      ipcError('stale_generation', 'The supervisor changed before this request arrived.'),
    );
    const refreshes = mock.api.getSupervisorState.mock.calls.length;
    const user = userEvent.setup();
    await user.click(screen.getByTestId('supervisor-model-chip'));
    await user.click(screen.getByRole('button', { name: 'Switch to Codex…' }));
    const dialog = screen.getByRole('dialog', { name: 'Switch to Codex' });
    await user.click(within(dialog).getByRole('button', { name: 'Switch' }));
    expect(
      await screen.findByText('The supervisor changed before this request arrived.'),
    ).toBeVisible();
    expect(mock.api.getSupervisorState.mock.calls.length).toBeGreaterThan(refreshes);
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName('Claude Opus · High');
  });
});

describe('SupervisorPage switch recovery', () => {
  it('reapplies attempted settings before retrying the composer message', async () => {
    const attemptedSettings = { harness: 'codex', model: 'gpt-a', effort: '' };
    const mock = await renderPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'failed',
        failure: supervisorLaunchFailure({ attemptedSettings }),
      }),
    });
    const user = userEvent.setup();
    expect(
      within(screen.getByRole('alert')).getByText("Couldn't switch to Codex — still using Claude"),
    ).toBeVisible();
    await user.type(composer(), 'Continue my work');
    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
        clientMessageId: expect.any(String),
        text: 'Continue my work',
      }),
    );
    expect(mock.api.updateSupervisorSettings).toHaveBeenCalledWith(
      expect.objectContaining(attemptedSettings),
    );
    expect(mock.api.updateSupervisorSettings.mock.invocationCallOrder[0]).toBeLessThan(
      mock.api.sendSupervisorMessage.mock.invocationCallOrder[0]!,
    );
  });
});

// --- Earlier pages and exactly-once reconciliation ---------------------------

function userRecords(from: number, to: number, generation = 1): SupervisorRecord[] {
  return Array.from({ length: to - from + 1 }, (_, offset) => {
    const seq = from + offset;
    return supervisorRecord({
      seq,
      generation,
      messages: [{ index: seq, role: 'user', type: 'text', text: `Message ${String(seq)}` }],
    });
  });
}

function page(
  records: SupervisorRecord[],
  overrides: Partial<SupervisorTranscriptPage> = {},
): SupervisorTranscriptPage {
  return supervisorTranscriptPage({
    items: records,
    firstSeq: records[0]?.seq ?? 0,
    lastSeq: records.at(-1)?.seq ?? 0,
    headSeq: records.at(-1)?.seq ?? 0,
    ...overrides,
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function readyConnection(serverKey: string): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Runtime ready.',
    ownership: 'external',
    kind: 'local',
    serverKey,
    serverName: serverKey,
  };
}

const isSupervisorTranscript = (element: Element): boolean =>
  element.getAttribute('aria-label') === 'Supervisor conversation';

function scrollTranscriptTo(top: number): void {
  const region = transcript();
  region.scrollTop = top;
  fireEvent.scroll(region);
}

function messageRow(text: string): HTMLElement {
  const row = within(transcript())
    .getAllByRole('article')
    .find((article) => within(article).queryByText(text) !== null);
  if (row === undefined) throw new Error(`No conversation row shows ${text}`);
  return row;
}

function shownMessages(): string[] {
  return within(transcript())
    .queryAllByText(/^Message \d+$/)
    .map((node) => node.textContent ?? '');
}

const NEWEST = page(userRecords(101, 200), { hasMoreBefore: true });

describe('SupervisorPage earlier pages', () => {
  it('loads the page before the oldest seq near the top, prepends it in order, and holds the first visible row', async () => {
    const restore = installTranscriptLayout(isSupervisorTranscript);
    try {
      const mock = await renderPage({
        supervisorState: supervisorState({ settings: CHOSEN }),
        supervisorTranscript: NEWEST,
      });
      await within(transcript()).findByText('Message 200');
      const earlier = deferred<SupervisorTranscriptPage>();
      // Only the cursor before the oldest loaded seq answers with the earlier page.
      mock.api.getSupervisorTranscript.mockImplementation((request: { before?: number }) =>
        request.before === 101 ? earlier.promise : Promise.resolve(page([])),
      );

      scrollTranscriptTo(120);
      await within(transcript()).findByText('Loading earlier messages…');
      // A second scroll while the page is in flight never doubles the request.
      scrollTranscriptTo(60);
      expect(mock.api.getSupervisorTranscript).toHaveBeenCalledTimes(2);

      const anchorText = 'Message 103';
      const before = viewportOffset(messageRow(anchorText));
      await act(async () => earlier.resolve(page(userRecords(1, 100), { headSeq: 200 })));

      expect(within(transcript()).queryByText('Loading earlier messages…')).toBeNull();
      const expected = Array.from({ length: 200 }, (_, index) => `Message ${String(index + 1)}`);
      expect(shownMessages()).toEqual(expected);
      expect(viewportOffset(messageRow(anchorText))).toBe(before);

      // has_more_before = false ends paging: the top asks for nothing more.
      scrollTranscriptTo(0);
      expect(mock.api.getSupervisorTranscript).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it('shows a Retry row for a rejected page, with no alert, and Retry re-requests the same cursor', async () => {
    const restore = installTranscriptLayout(isSupervisorTranscript);
    try {
      const mock = await renderPage({
        supervisorState: supervisorState({ settings: CHOSEN }),
        supervisorTranscript: NEWEST,
      });
      await within(transcript()).findByText('Message 200');
      // Only the cursor before the oldest loaded seq answers with the earlier page.
      mock.api.getSupervisorTranscript.mockImplementation((request: { before?: number }) =>
        Promise.resolve(request.before === 101 ? page(userRecords(1, 100)) : page([])),
      );
      mock.api.getSupervisorTranscript.mockRejectedValueOnce(
        ipcError('transcript_unavailable', 'The transcript could not be read.'),
      );

      scrollTranscriptTo(40);
      await within(transcript()).findByText("Couldn't load earlier messages");
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('The transcript could not be read.')).toBeNull();
      // A failed page waits for Retry; scrolling does not hammer the server.
      scrollTranscriptTo(10);
      expect(mock.api.getSupervisorTranscript).toHaveBeenCalledTimes(2);

      await userEvent.setup().click(within(transcript()).getByRole('button', { name: 'Retry' }));

      await within(transcript()).findByText('Message 1');
      expect(within(transcript()).queryByText("Couldn't load earlier messages")).toBeNull();
    } finally {
      restore();
    }
  });

  it('reloads state and the newest page silently when the cursor is out of range', async () => {
    const restore = installTranscriptLayout(isSupervisorTranscript);
    try {
      const mock = await renderPage({
        supervisorState: supervisorState({ settings: CHOSEN }),
        supervisorTranscript: NEWEST,
      });
      await within(transcript()).findByText('Message 200');
      // The transcript moved under the cursor: the earlier page is out of
      // range, while the newest page and the state have moved on.
      mock.api.getSupervisorTranscript.mockImplementation((request: { before?: number }) =>
        request.before === undefined
          ? Promise.resolve(page(userRecords(1, 3)))
          : Promise.reject(
              ipcError('cursor_out_of_range', 'The cursor is beyond the transcript head.'),
            ),
      );
      mock.api.getSupervisorState.mockResolvedValue(
        supervisorState({ settings: CHOSEN, lifecycle: 'running' }),
      );

      scrollTranscriptTo(40);

      await within(transcript()).findByText('Message 3');
      expect(shownMessages()).toEqual(['Message 1', 'Message 2', 'Message 3']);
      expect(await screen.findByRole('button', { name: 'Stop' })).toBeVisible();
      expect(within(transcript()).queryByText("Couldn't load earlier messages")).toBeNull();
      expect(screen.queryByText('The cursor is beyond the transcript head.')).toBeNull();
    } finally {
      restore();
    }
  });

  it('discards a page that resolves after a reset and keeps only the newest page', async () => {
    const restore = installTranscriptLayout(isSupervisorTranscript);
    try {
      const mock = await renderPage({
        supervisorState: supervisorState({ settings: CHOSEN }),
        supervisorTranscript: NEWEST,
      });
      await within(transcript()).findByText('Message 200');
      const earlier = deferred<SupervisorTranscriptPage>();
      mock.api.getSupervisorTranscript.mockReturnValueOnce(earlier.promise);
      scrollTranscriptTo(40);
      await within(transcript()).findByText('Loading earlier messages…');

      mock.api.getSupervisorTranscript.mockResolvedValueOnce(page(userRecords(196, 205)));
      emit(mock, { type: 'reset' });
      await within(transcript()).findByText('Message 205');
      await act(async () => earlier.resolve(page(userRecords(1, 100))));

      expect(shownMessages()).toEqual(
        Array.from({ length: 10 }, (_, index) => `Message ${String(196 + index)}`),
      );
      expect(within(transcript()).queryByText('Loading earlier messages…')).toBeNull();
    } finally {
      restore();
    }
  });

  it('discards a page that resolves after a server switch', async () => {
    const restore = installTranscriptLayout(isSupervisorTranscript);
    try {
      const mock = await renderPage({
        connection: readyConnection('server-a'),
        supervisorState: supervisorState({ settings: CHOSEN }),
        supervisorTranscript: NEWEST,
      });
      await within(transcript()).findByText('Message 200');
      const earlier = deferred<SupervisorTranscriptPage>();
      mock.api.getSupervisorTranscript.mockReturnValueOnce(earlier.promise);
      scrollTranscriptTo(40);
      await within(transcript()).findByText('Loading earlier messages…');

      act(() => mock.emitConnection(readyConnection('server-b')));
      await act(async () => earlier.resolve(page(userRecords(1, 100))));

      expect(within(transcript()).queryByText('Message 1')).toBeNull();
      expect(shownMessages()).toHaveLength(100);
      expect(within(transcript()).queryByText('Loading earlier messages…')).toBeNull();
    } finally {
      restore();
    }
  });
});

describe('SupervisorPage exactly-once reconciliation', () => {
  it('keeps records streamed during a snapshot reload above the page head and replaces the rest', async () => {
    const state = supervisorState({ settings: CHOSEN, lifecycle: 'running', generation: 1 });
    const mock = await renderPage({
      supervisorState: state,
      supervisorTranscript: page(userRecords(1, 3)),
    });
    await within(transcript()).findByText('Message 3');
    const reload = deferred<SupervisorTranscriptPage>();
    mock.api.getSupervisorTranscript.mockReturnValueOnce(reload.promise);

    emit(mock, { type: 'reset' });
    const streamed = (seq: number, text: string): SupervisorEvent => ({
      type: 'record',
      ...envelope(state),
      record: supervisorRecord({
        seq,
        messages: [{ index: seq, role: 'user', type: 'text', text }],
      }),
    });
    emit(mock, streamed(5, 'Streamed five'));
    emit(mock, streamed(6, 'Streamed six'));
    const fetched = [
      ...userRecords(4, 4),
      supervisorRecord({
        seq: 5,
        messages: [{ index: 5, role: 'user', type: 'text', text: 'Fetched five' }],
      }),
    ];
    await act(async () => reload.resolve(page(fetched, { headSeq: 5 })));

    const shown = within(transcript())
      .queryAllByText(/^(Message \d+|Fetched five|Streamed (five|six))$/)
      .map((node) => node.textContent);
    expect(shown).toEqual(['Message 4', 'Fetched five', 'Streamed six']);
  });

  it('drops deltas and requests from a generation below the current state', async () => {
    const state = supervisorState({
      settings: CHOSEN,
      lifecycle: 'running',
      generation: 3,
      sessionId: SESSION_ID,
    });
    const mock = await renderPage({ supervisorState: state });

    emit(mock, {
      type: 'delta',
      ...envelope(state),
      generation: 2,
      delta: { turnId: 't', streamMessageId: 'old-stream', chunkIndex: 0, text: 'Retired text' },
    });
    emit(mock, {
      type: 'request',
      ...envelope(state),
      generation: 2,
      request: permissionRequest,
    });

    expect(within(transcript()).queryByText('Retired text')).toBeNull();
    expect(screen.queryByRole('button', { name: /allow/i })).toBeNull();
    expect(composer()).not.toHaveAttribute(
      'placeholder',
      'Respond to the pending request above to continue',
    );
  });

  it("renders a new generation's delta that reuses a committed stream id", async () => {
    const state = supervisorState({ settings: CHOSEN, lifecycle: 'running', generation: 1 });
    const mock = await renderPage({ supervisorState: state });
    emit(mock, {
      type: 'record',
      ...envelope(state),
      record: supervisorRecord({
        seq: 2,
        kind: 'assistant',
        streamMessageId: 'stream-1',
        messages: [{ index: 2, role: 'assistant', type: 'text', text: 'First generation' }],
      }),
    });
    const next = { ...state, generation: 2 };
    emit(mock, { type: 'state', ...envelope(next), generation: 2, state: next });
    emit(mock, {
      type: 'delta',
      ...envelope(next),
      generation: 2,
      delta: {
        turnId: 't2',
        streamMessageId: 'stream-1',
        chunkIndex: 0,
        text: 'Second generation',
      },
    });

    expect(within(transcript()).getByText('Second generation')).toBeVisible();
    expect(within(transcript()).getByText('First generation')).toBeVisible();
  });
});

const LOCAL_READY: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'app-owned',
  kind: 'local',
  serverKey: 'server-key-1',
};

const REMOTE_READY: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'external',
  kind: 'remote',
  serverKey: 'server-key-1',
};

const RUNNING = supervisorState({ settings: CHOSEN, lifecycle: 'running', sessionId: SESSION_ID });

/** Renders the page with props the shell owns; `update` rerenders with new ones. */
async function renderShellPage(
  overrides: Parameters<typeof installAgenticoMock>[0] = {},
  props: Parameters<typeof Harness>[0] = {},
) {
  const mock = installAgenticoMock(overrides);
  mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
  const view = render(<Harness {...props} />);
  await screen.findByTestId('supervisor-model-chip');
  await waitFor(() => expect(screen.queryByText('Loading the supervisor…')).toBeNull());
  const update = (next: Parameters<typeof Harness>[0]): void =>
    view.rerender(<Harness {...props} {...next} />);
  return Object.assign(mock, { update, view });
}

async function attach(kind: 'Add photos' | 'Add files', paths: string[], mock: AgenticoMockLike) {
  mock.api.pickCreationFiles.mockResolvedValueOnce({ paths });
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Attach files or photos' }));
  await user.click(screen.getByRole('menuitem', { name: kind }));
}

type AgenticoMockLike = ReturnType<typeof installAgenticoMock>;

function queueStrip(): HTMLElement {
  return screen.getByRole('region', { name: 'Queued messages' });
}

function idleState(state: SupervisorState, outcome: SupervisorState['lastTurnOutcome']) {
  return { ...state, lifecycle: 'idle' as const, lastTurnOutcome: outcome };
}

describe('SupervisorPage composer attachments', () => {
  it('sends picked images and files as local paths and renders the committed chips', async () => {
    const mock = await renderShellPage({
      connection: LOCAL_READY,
      supervisorState: supervisorState({ settings: CHOSEN }),
    });
    await attach('Add photos', ['/shots/one.png'], mock);
    await attach('Add files', ['/notes/plan.txt'], mock);
    expect(await screen.findByText('Image 1')).toHaveAttribute('title', 'one.png');
    expect(screen.getByText('File 1')).toHaveAttribute('title', 'plan.txt');

    const user = userEvent.setup();
    await user.type(composer(), 'Read these{Enter}');
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Read these',
      images: ['/shots/one.png'],
      attachments: ['/notes/plan.txt'],
    });
    const chips = await within(transcript()).findByRole('list', { name: 'Attachments' });
    expect(within(chips).getByText(/one\.png/)).toBeVisible();
    expect(within(chips).getByText(/plan\.txt/)).toBeVisible();
    expect(within(transcript()).queryByText(/Attached Images:/)).toBeNull();
    expect(within(transcript()).queryByText(/Attached Files:/)).toBeNull();
  });

  it('sends staged references on a remote connection', async () => {
    const mock = await renderShellPage({
      connection: REMOTE_READY,
      supervisorState: supervisorState({ settings: CHOSEN }),
    });
    await attach('Add photos', ['/shots/one.png'], mock);
    await attach('Add files', ['/notes/plan.txt'], mock);
    await waitFor(() => expect(mock.api.uploadCreationFiles).toHaveBeenCalledTimes(2));

    const user = userEvent.setup();
    await user.type(composer(), 'Remote files{Enter}');
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Remote files',
      imageUploads: ['ref-onepng'],
      attachmentUploads: ['ref-plantxt'],
    });
  });

  it('blocks Send while a staged item failed or belongs to another server', async () => {
    const mock = await renderShellPage({
      connection: REMOTE_READY,
      supervisorState: supervisorState({ settings: CHOSEN }),
    });
    mock.api.uploadCreationFiles.mockResolvedValueOnce({
      results: [
        {
          ok: false,
          error: { code: 'too_big', class: 'blocking', title: 'x', summary: 'File exceeds limit.' },
        },
      ],
    });
    await attach('Add photos', ['/shots/big.png'], mock);
    expect(await screen.findByText(/File exceeds limit\./)).toBeVisible();
    const user = userEvent.setup();
    await user.type(composer(), 'With a failed chip');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Remove big.png' }));
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

    await attach('Add photos', ['/shots/one.png'], mock);
    expect(await screen.findByText('Image 1')).toHaveAttribute('title', 'one.png');
    act(() => mock.emitConnection({ ...REMOTE_READY, serverKey: 'server-key-2' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled());
    await user.type(composer(), '{Enter}');
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });
});

describe('SupervisorPage drafts store', () => {
  it('keeps text, the error reference and staged items across a remount, per server key', async () => {
    const store = new SupervisorDraftsStore();
    const mock = await renderShellPage(
      { connection: LOCAL_READY, supervisorState: supervisorState({ settings: CHOSEN }) },
      { store, serverKey: 'server-a' },
    );
    mock.update({
      composeRequest: {
        id: 1,
        draft: 'Explain this',
        errorReference: RUN_REFERENCE,
      },
    });
    await attach('Add photos', ['/shots/one.png'], mock);
    expect(await screen.findByText('Image 1')).toHaveAttribute('title', 'one.png');
    mock.view.unmount();

    render(<Harness store={store} serverKey="server-b" />);
    await screen.findByRole('button', { name: 'Claude Opus · High' });
    expect(composer()).toHaveValue('');
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
    cleanup();

    render(<Harness store={store} serverKey="server-a" />);
    await screen.findByRole('button', { name: 'Claude Opus · High' });
    expect(composer()).toHaveValue('Explain this');
    expect(screen.getByText('Image 1')).toHaveAttribute('title', 'one.png');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Send' }));
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Explain this',
      errorReference: RUN_REFERENCE,
      images: ['/shots/one.png'],
    });
  });

  it('carries text and attachments into a different conversation and drops the queue', async () => {
    const store = new SupervisorDraftsStore();
    store.update('server-a', (entry) => ({
      ...entry,
      conversationId: 'supervisor-conversation-old',
      text: 'Keep me',
      items: { ...entry.items, images: ['/shots/one.png'] },
      queue: [{ id: 'q1', text: 'Queued before', items: entry.items, errorReference: null }],
    }));
    await renderShellPage(
      { connection: LOCAL_READY, supervisorState: supervisorState({ settings: CHOSEN }) },
      { store, serverKey: 'server-a' },
    );
    expect(composer()).toHaveValue('Keep me');
    expect(screen.getByText('Image 1')).toHaveAttribute('title', 'one.png');
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
  });
});

describe('SupervisorPage Escape', () => {
  it.each(['running', 'starting'] as const)('stops a %s turn once', async (lifecycle) => {
    const mock = await renderShellPage({
      supervisorState: supervisorState({ settings: CHOSEN, lifecycle, sessionId: SESSION_ID }),
    });
    await userEvent.setup().type(composer(), '{Escape}');
    await waitFor(() => expect(mock.api.interruptSupervisor).toHaveBeenCalledTimes(1));
  });

  // Stop stays live while a request waits, but Escape leaves it to the request.
  it.each(['idle', 'waiting_permission'] as const)('does nothing while %s', async (lifecycle) => {
    const mock = await renderShellPage({
      supervisorState: supervisorState({ settings: CHOSEN, lifecycle, sessionId: SESSION_ID }),
    });
    await userEvent.setup().type(composer(), '{Escape}');
    expect(mock.api.interruptSupervisor).not.toHaveBeenCalled();
  });

  it('leaves the turn running when Escape closes the slash list or the chip popover', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), '/');
    expect(screen.getByRole('listbox')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(mock.api.interruptSupervisor).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('supervisor-model-chip'));
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAttribute('aria-expanded', 'false');
    expect(mock.api.interruptSupervisor).not.toHaveBeenCalled();
  });
});

describe('SupervisorPage message queue', () => {
  it('queues during a turn and sends one message per completed turn, in order', async () => {
    const mock = await renderShellPage({ connection: LOCAL_READY, supervisorState: RUNNING });
    const user = userEvent.setup();
    await attach('Add photos', ['/shots/one.png'], mock);
    await user.type(composer(), 'First queued{Enter}');
    await user.type(composer(), 'Second queued{Enter}');

    expect(within(queueStrip()).getAllByRole('listitem')).toHaveLength(2);
    expect(within(queueStrip()).getByText('First queued')).toBeVisible();
    expect(within(queueStrip()).getByText('1 attachment')).toBeVisible();
    expect(composer()).toHaveValue('');
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();

    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: 'First queued',
      images: ['/shots/one.png'],
    });
    await waitFor(() => expect(within(queueStrip()).getAllByRole('listitem')).toHaveLength(1));

    emit(mock, { type: 'state', ...envelope(RUNNING), state: RUNNING });
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(2));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: 'Second queued',
    });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull(),
    );
  });

  it('holds after an interrupted turn, lets a manual send go first, then resumes', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Held one{Enter}');
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'interrupted') });
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(within(queueStrip()).getByText('Held one')).toBeVisible();

    await user.type(composer(), 'Manual first{Enter}');
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: 'Manual first',
    });
    expect(within(queueStrip()).getByText('Held one')).toBeVisible();

    emit(mock, { type: 'state', ...envelope(RUNNING), state: RUNNING });
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(2));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: 'Held one',
    });
  });

  it('sends a "Send now" item at the next idle whatever the outcome, leaving the rest', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Stays queued{Enter}');
    await user.type(composer(), 'Jump the line{Enter}');
    const rows = within(queueStrip()).getAllByRole('listitem');
    await user.click(within(rows[1]!).getByRole('button', { name: 'Send now' }));
    expect(mock.api.interruptSupervisor).toHaveBeenCalledTimes(1);
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();

    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'interrupted') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      clientMessageId: expect.any(String),
      text: 'Jump the line',
    });
    await waitFor(() => expect(within(queueStrip()).getAllByRole('listitem')).toHaveLength(1));
    expect(within(queueStrip()).getByText('Stays queued')).toBeVisible();
  });

  it('edits an item back into the composer and removes another', async () => {
    const mock = await renderShellPage({ connection: LOCAL_READY, supervisorState: RUNNING });
    const user = userEvent.setup();
    await attach('Add files', ['/notes/plan.txt'], mock);
    await user.type(composer(), 'Edit me{Enter}');
    await user.type(composer(), 'Remove me{Enter}');
    await user.type(composer(), 'Already typed');

    const rows = within(queueStrip()).getAllByRole('listitem');
    await user.click(within(rows[0]!).getByRole('button', { name: 'Edit' }));
    expect(composer()).toHaveValue('Already typed\n\nEdit me');
    expect(screen.getByText('File 1')).toHaveAttribute('title', 'plan.txt');
    await user.click(within(queueStrip()).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('keeps an item refused as turn_active at the head without an error', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Try later{Enter}');
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(
      ipcError('turn_active', 'A turn is running.'),
    );
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(queueStrip()).getByText('Try later')).toBeVisible());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('A turn is running.')).toBeNull();
  });

  it('marks a failed delivery in the strip with its error', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Will fail{Enter}');
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(
      ipcError('supervisor_launch_failed', 'The supervisor could not start.'),
    );
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    expect(await within(queueStrip()).findByText('The supervisor could not start.')).toBeVisible();
    await user.click(within(queueStrip()).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
  });

  it('marks a held failure that survives leaving and returning to the page', async () => {
    const store = new SupervisorDraftsStore();
    const mock = await renderShellPage({ supervisorState: RUNNING }, { store });
    await userEvent.setup().type(composer(), 'Will fail{Enter}');
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(
      ipcError('supervisor_launch_failed', 'The supervisor could not start.'),
    );
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    expect(await screen.findByText('The supervisor could not start.')).toBeVisible();
    mock.view.unmount();

    render(<Harness store={store} />);
    expect(await within(queueStrip()).findByText('The supervisor could not start.')).toBeVisible();
  });

  it('blocks Send and queues nothing while a request is pending', async () => {
    const waiting = supervisorState({
      settings: CHOSEN,
      lifecycle: 'waiting_permission',
      sessionId: SESSION_ID,
      pendingRequests: [permissionRequest],
    });
    const mock = await renderShellPage({ supervisorState: waiting });
    const user = userEvent.setup();
    await user.type(composer(), 'Not now{Enter}');
    expect(composer()).toHaveValue('Not now');
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });
});

describe('SupervisorPage queued send interrupted in flight', () => {
  const UNCONFIRMED_COPY =
    "Delivery of this message wasn't confirmed. Sending it again may duplicate it.";
  const TIMEOUT = () => ipcError('E_REQUEST_TIMEOUT', 'The request timed out.');

  function deferSend(mock: AgenticoMockLike) {
    let settle: { resolve(value: unknown): void; reject(reason: unknown): void } = {
      resolve: () => undefined,
      reject: () => undefined,
    };
    mock.api.sendSupervisorMessage.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = { resolve, reject };
        }),
    );
    return {
      resolve: (value: unknown) => act(async () => settle.resolve(value)),
      reject: (reason: unknown) => act(async () => settle.reject(reason)),
    };
  }

  function sentKey(mock: AgenticoMockLike, call: number): string {
    const request = mock.api.sendSupervisorMessage.mock.calls[call]?.[0] as {
      clientMessageId?: string;
    };
    return request.clientMessageId ?? '';
  }

  function completeTurn(mock: AgenticoMockLike): void {
    emit(mock, { type: 'state', ...envelope(RUNNING), state: RUNNING });
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
  }

  function userRecord(seq: number, text: string, clientMessageId: string) {
    return supervisorRecord({
      seq,
      clientMessageId,
      messages: [{ index: seq, role: 'user', type: 'text', text }],
    });
  }

  it('shows an uncertain delivery intact, holds later sends and retries under the same key', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Maybe landed{Enter}');
    await user.type(composer(), 'Waits behind it{Enter}');
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(TIMEOUT());
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));

    const rows = await within(queueStrip()).findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('Maybe landed')).toBeVisible();
    expect(within(rows[0]!).getByText(UNCONFIRMED_COPY)).toBeVisible();
    expect(within(rows[0]!).queryByRole('button', { name: 'Send now' })).toBeNull();
    const key = sentKey(mock, 0);
    expect(key).not.toBe('');

    // Later sends hold, through more completed turns and a manual Send.
    completeTurn(mock);
    await user.type(composer(), 'Typed meanwhile{Enter}');
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1);
    expect(within(queueStrip()).getAllByRole('listitem')).toHaveLength(3);

    await user.click(within(rows[0]!).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(2));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith({
      text: 'Maybe landed',
      clientMessageId: key,
    });
  });

  it('confirms by its own committed record, never by an identical message, then resumes', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Same words{Enter}');
    await user.type(composer(), 'Next in line{Enter}');
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(TIMEOUT());
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    expect(await screen.findByText(UNCONFIRMED_COPY)).toBeVisible();
    const key = sentKey(mock, 0);

    emit(mock, {
      type: 'record',
      ...envelope(RUNNING),
      record: userRecord(20, 'Same words', 'someone-else'),
    });
    expect(within(queueStrip()).getByText(UNCONFIRMED_COPY)).toBeVisible();

    emit(mock, { type: 'record', ...envelope(RUNNING), record: userRecord(21, 'Same words', key) });
    await waitFor(() => expect(screen.queryByText(UNCONFIRMED_COPY)).toBeNull());
    expect(within(queueStrip()).getAllByRole('listitem')).toHaveLength(1);

    completeTurn(mock);
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(2));
    expect(mock.api.sendSupervisorMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'Next in line' }),
    );
  });

  it('removes an unconfirmed delivery on request without sending it', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Drop me{Enter}');
    mock.api.sendSupervisorMessage.mockRejectedValueOnce(TIMEOUT());
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await screen.findByText(UNCONFIRMED_COPY);
    await user.click(within(queueStrip()).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1);
  });

  it('accounts for a delivery still in flight across leaving and returning, with a delayed reply', async () => {
    const store = new SupervisorDraftsStore();
    const mock = await renderShellPage({ supervisorState: RUNNING }, { store });
    const user = userEvent.setup();
    await user.type(composer(), 'In flight{Enter}');
    await user.type(composer(), 'After it{Enter}');
    const reply = deferSend(mock);
    emit(mock, { type: 'state', ...envelope(RUNNING), state: idleState(RUNNING, 'completed') });
    await waitFor(() => expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1));
    mock.view.unmount();

    render(<Harness store={store} />);
    await screen.findByTestId('supervisor-model-chip');
    await user.type(composer(), 'New typing');
    completeTurn(mock);
    // The returning page cannot send past the unresolved delivery.
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1);

    await reply.reject(TIMEOUT());
    expect(await within(queueStrip()).findByText(UNCONFIRMED_COPY)).toBeVisible();
    expect(within(queueStrip()).getByText('In flight')).toBeVisible();
    // A stale reply never clears newer typing.
    expect(composer()).toHaveValue('New typing');
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1);
  });

  it('never sends on a remount alone', async () => {
    const store = new SupervisorDraftsStore();
    store.adoptConversation('default-runtime', RUNNING.conversationId);
    store.enqueue('default-runtime', {
      id: 'q1',
      text: 'Waiting',
      items: { images: [], attachments: [], imageUploads: [], attachmentUploads: [] },
      errorReference: null,
    });
    const mock = await renderShellPage(
      { supervisorState: idleState(RUNNING, 'completed') },
      { store, serverKey: 'default-runtime' },
    );
    expect(within(queueStrip()).getByText('Waiting')).toBeVisible();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('reconciles a delivery restored after a reload against the original conversation', async () => {
    const store = new SupervisorDraftsStore();
    store.importHandoff([
      {
        serverKey: 'default-runtime',
        conversationId: RUNNING.conversationId,
        text: '',
        errorReference: null,
        items: { images: [], attachments: [], imageUploads: [], attachmentUploads: [] },
        queue: [],
        orphaned: [],
        inFlight: {
          message: {
            id: 'q1',
            text: 'Sent before the reload',
            items: { images: [], attachments: [], imageUploads: [], attachmentUploads: [] },
            errorReference: null,
            clientMessageId: 'key-before-reload',
          },
          conversationId: RUNNING.conversationId,
          origin: 'queue',
        },
        failure: null,
        alternate: null,
        handoffConversation: null,
      },
    ]);
    expect(store.entry('default-runtime').inFlight?.status).toBe('unconfirmed');
    const mock = await renderShellPage(
      {
        supervisorState: idleState(RUNNING, 'completed'),
        supervisorTranscript: supervisorTranscriptPage({
          items: [userRecord(1, 'Sent before the reload', 'key-before-reload')],
          firstSeq: 1,
          lastSeq: 1,
          headSeq: 1,
        }),
      },
      { store, serverKey: 'default-runtime' },
    );
    await waitFor(() => expect(store.entry('default-runtime').inFlight).toBeNull());
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('keeps a queue whose conversation another client replaced apart, for Copy or Remove only', async () => {
    const store = new SupervisorDraftsStore();
    store.update('server-a', (entry) => ({
      ...entry,
      conversationId: 'supervisor-conversation-old',
      text: 'Keep me',
      queue: [
        { id: 'q1', text: 'Queued before', items: entry.items, errorReference: null },
        { id: 'q2', text: 'Also queued', items: entry.items, errorReference: null },
      ],
    }));
    const mock = await renderShellPage(
      { supervisorState: idleState(RUNNING, 'completed') },
      { store, serverKey: 'server-a' },
    );
    expect(composer()).toHaveValue('Keep me');
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    const old = screen.getByRole('region', { name: 'Messages from a replaced conversation' });
    expect(
      within(old).getByText(
        "This conversation was replaced from another window or device. These messages weren't sent and won't be.",
      ),
    ).toBeVisible();
    const rows = within(old).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).queryByRole('button', { name: 'Send now' })).toBeNull();
    expect(within(rows[0]!).queryByRole('button', { name: 'Retry' })).toBeNull();
    const user = userEvent.setup();
    await user.click(within(rows[0]!).getByRole('button', { name: 'Copy' }));
    expect(mock.api.writeClipboardText).toHaveBeenCalledWith('Queued before');
    await user.click(within(rows[1]!).getByRole('button', { name: 'Remove' }));
    expect(within(old).getAllByRole('listitem')).toHaveLength(1);
    completeTurn(mock);
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });
});

describe('SupervisorPage new conversation', () => {
  const IDLE_WITH_HISTORY = supervisorState({
    settings: CHOSEN,
    lifecycle: 'idle',
    lastTurnOutcome: 'completed',
    sessionId: SESSION_ID,
    headSeq: 1,
  });
  const HISTORY = supervisorTranscriptPage({
    items: [
      supervisorRecord({
        seq: 1,
        messages: [{ index: 1, role: 'user', type: 'text', text: 'Old question' }],
      }),
    ],
    firstSeq: 1,
    lastSeq: 1,
    headSeq: 1,
  });

  it('resets an idle conversation at once, keeping the chip and the composer text', async () => {
    const mock = await renderShellPage({
      supervisorState: IDLE_WITH_HISTORY,
      supervisorTranscript: HISTORY,
    });
    expect(within(transcript()).getByText('Old question')).toBeVisible();
    const user = userEvent.setup();
    await user.type(composer(), 'Draft stays');
    mock.api.getSupervisorTranscript.mockResolvedValue(supervisorTranscriptPage());

    mock.update({ newConversationRequest: { id: 1 } });
    await waitFor(() => expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(within(transcript()).queryByText('Old question')).toBeNull());
    expect(screen.getByTestId('supervisor-model-chip')).toHaveAccessibleName('Claude Opus · High');
    expect(composer()).toHaveValue('Draft stays');
  });

  it('confirms while a turn runs or messages are queued; Cancel changes nothing', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), 'Queued{Enter}');

    mock.update({ newConversationRequest: { id: 1 } });
    const dialog = await screen.findByRole('dialog', { name: 'Start a new conversation' });
    expect(dialog).toHaveTextContent('The current turn will be stopped.');
    expect(dialog).toHaveTextContent('The queued message will be discarded.');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.api.resetSupervisor).not.toHaveBeenCalled();
    expect(within(queueStrip()).getByText('Queued')).toBeVisible();

    mock.update({ newConversationRequest: { id: 2 } });
    const again = await screen.findByRole('dialog', { name: 'Start a new conversation' });
    await user.click(within(again).getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull(),
    );
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('runs /new the same way and leaves /new text as the unsent draft', async () => {
    const mock = await renderShellPage({
      supervisorState: IDLE_WITH_HISTORY,
      supervisorTranscript: HISTORY,
    });
    const user = userEvent.setup();
    await user.type(composer(), '/new hello{Enter}');
    await waitFor(() => expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(composer()).toHaveValue('hello'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('settles an uncertain reset that took effect instead of offering another attempt', async () => {
    const mock = await renderShellPage({
      supervisorState: IDLE_WITH_HISTORY,
      supervisorTranscript: HISTORY,
    });
    const user = userEvent.setup();
    const replaced = {
      ...IDLE_WITH_HISTORY,
      conversationId: 'supervisor-conversation-next',
      lifecycle: 'stopped' as const,
      lastTurnOutcome: 'none' as const,
      headSeq: 0,
    };
    mock.api.resetSupervisor.mockRejectedValueOnce(
      ipcError('E_REQUEST_TIMEOUT', 'The request timed out.'),
    );
    mock.api.getSupervisorState.mockResolvedValue(replaced);
    mock.api.getSupervisorTranscript.mockResolvedValue(
      supervisorTranscriptPage({ conversationId: replaced.conversationId }),
    );
    await user.type(composer(), '/new after the timeout{Enter}');
    await waitFor(() => expect(within(transcript()).queryByText('Old question')).toBeNull());
    expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(composer()).toHaveValue('after the timeout'));
    expect(screen.queryByText(/timed out/)).toBeNull();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('explains an uncertain reset that did not take effect and gives /new back', async () => {
    const mock = await renderShellPage({
      supervisorState: IDLE_WITH_HISTORY,
      supervisorTranscript: HISTORY,
    });
    const user = userEvent.setup();
    mock.api.resetSupervisor.mockRejectedValueOnce(
      ipcError('E_REQUEST_TIMEOUT', 'The request timed out.'),
    );
    await user.type(composer(), '/new again{Enter}');
    expect(
      await screen.findByText(
        'The new conversation did not start. Nothing was discarded; try again.',
      ),
    ).toBeVisible();
    expect(mock.api.getSupervisorState).toHaveBeenCalled();
    expect(within(transcript()).getByText('Old question')).toBeVisible();
    expect(composer()).toHaveValue('/new again');
  });

  it('discards only the queue the confirmation counted, keeping later messages apart', async () => {
    const store = new SupervisorDraftsStore();
    const mock = await renderShellPage({ supervisorState: RUNNING }, { store, serverKey: 'srv' });
    const user = userEvent.setup();
    await user.type(composer(), 'Counted{Enter}');
    let finish: (() => void) | undefined;
    const original = mock.api.resetSupervisor.getMockImplementation() as () => Promise<unknown>;
    mock.api.resetSupervisor.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(original());
        }),
    );
    mock.update({ newConversationRequest: { id: 1 } });
    const dialog = await screen.findByRole('dialog', { name: 'Start a new conversation' });
    expect(dialog).toHaveTextContent('The queued message will be discarded.');
    await user.click(within(dialog).getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(finish).toBeDefined());
    // Another window queues for the old conversation while the reset is on its way.
    store.enqueue('srv', {
      id: 'late',
      text: 'Queued after the confirmation',
      items: store.entry('srv').items,
      errorReference: null,
    });
    finish!();
    const kept = await screen.findByRole('region', {
      name: 'Messages from a replaced conversation',
    });
    expect(within(kept).getByText('Queued after the confirmation')).toBeVisible();
    expect(within(kept).queryByText('Counted')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('swaps to the newest page of a conversation another client started, ignoring late old records', async () => {
    const mock = await renderShellPage({
      supervisorState: IDLE_WITH_HISTORY,
      supervisorTranscript: HISTORY,
    });
    expect(within(transcript()).getByText('Old question')).toBeVisible();
    const next = { ...IDLE_WITH_HISTORY, conversationId: 'supervisor-conversation-2', headSeq: 1 };
    mock.api.getSupervisorState.mockResolvedValue(next);
    mock.api.getSupervisorTranscript.mockResolvedValue(
      supervisorTranscriptPage({
        conversationId: 'supervisor-conversation-2',
        items: [
          supervisorRecord({
            seq: 1,
            conversationId: 'supervisor-conversation-2',
            messages: [{ index: 1, role: 'user', type: 'text', text: 'Fresh start' }],
          }),
        ],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    );
    emit(mock, { type: 'reset' });
    expect(await within(transcript()).findByText('Fresh start')).toBeVisible();
    expect(within(transcript()).queryByText('Old question')).toBeNull();

    emit(mock, {
      type: 'record',
      ...envelope(IDLE_WITH_HISTORY),
      record: supervisorRecord({
        seq: 2,
        messages: [{ index: 2, role: 'user', type: 'text', text: 'Late old record' }],
      }),
    });
    expect(within(transcript()).queryByText('Late old record')).toBeNull();
  });
});

it('asks to stop a confirmed monitor without discarding the composer draft', async () => {
  const task = {
    id: '1:cron:watch',
    providerId: 'watch',
    generation: 1,
    kind: 'scheduled' as const,
    title: 'Watch tests',
    state: 'watching' as const,
    schedule: 'every minute',
    detail: 'Schedule armed',
    startedAt: '2026-10-08T12:00:00Z',
    updatedAt: '2026-10-08T12:00:00Z',
    expiresAt: '',
  };
  const mock = await renderPage({
    supervisorState: supervisorState({
      settings: CHOSEN,
      lifecycle: 'idle',
      lastTurnOutcome: 'completed',
      sessionId: SESSION_ID,
      backgroundTasks: [task],
    }),
  });
  const user = userEvent.setup();
  const composer = screen.getByRole('textbox', { name: 'Message the supervisor' });
  await user.type(composer, 'Keep my draft');
  expect(screen.getByTestId('supervisor-status')).toHaveTextContent('· 1 monitor watching');
  await user.click(screen.getByRole('button', { name: 'Background work: 1 watching' }));
  const panel = screen.getByRole('region', { name: 'Background work' });
  await user.click(within(panel).getByText('Watch tests'));
  await user.click(within(panel).getByRole('button', { name: 'Ask to stop Watch tests' }));
  await waitFor(() =>
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledWith({
      clientMessageId: expect.any(String),
      text: 'Stop "Watch tests" (background schedule watch). Confirm when it has stopped.',
    }),
  );
  expect(composer).toHaveValue('Keep my draft');
});

describe('SupervisorPage welcome', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function greeting(): HTMLElement | null {
    return screen.queryByRole('heading', { name: /^Good (morning|afternoon|evening)\.$/ });
  }

  it('welcomes a confirmed empty conversation with the question once a model is chosen', async () => {
    await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    expect(greeting()).toBeVisible();
    expect(document.querySelector('.horizon')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('What would you like to work on?')).toBeVisible();
  });

  it('names the missing setup instead of asking while no model is chosen', async () => {
    await renderPage();
    expect(greeting()).toBeVisible();
    expect(
      within(transcript()).getByText(
        'Choose the harness and model the supervisor runs on to start.',
      ),
    ).toBeVisible();
    expect(screen.queryByText('What would you like to work on?')).toBeNull();
  });

  it('goes straight to a returning conversation without a welcome', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [supervisorRecord({ seq: 1 })],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    });
    expect(within(transcript()).getByText('Hello supervisor')).toBeVisible();
    expect(greeting()).toBeNull();
  });

  it('withholds the welcome over earlier history the page has not loaded', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: supervisorTranscriptPage({ hasMoreBefore: true }),
    });
    expect(greeting()).toBeNull();
  });

  it('shows loading in place while history is unresolved, then welcomes', async () => {
    const mock = installAgenticoMock({ supervisorState: supervisorState({ settings: CHOSEN }) });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    const page = deferred<SupervisorTranscriptPage>();
    mock.api.getSupervisorTranscript.mockReturnValueOnce(page.promise);
    render(<Harness />);
    expect(await screen.findByText('Loading the conversation…')).toBeVisible();
    expect(screen.getByTestId('supervisor-model-chip')).toBeVisible();
    await userEvent.setup().type(composer(), 'While loading');
    expect(screen.getByRole('button', { name: /^Send/ })).toBeDisabled();
    expect(greeting()).toBeNull();
    await act(async () => page.resolve(supervisorTranscriptPage()));
    expect(greeting()).toBeVisible();
    expect(screen.queryByText(/^Loading the (supervisor|conversation)…$/)).toBeNull();
  });

  it('keeps drafting during an initial history failure and sends only after Retry succeeds', async () => {
    const mock = installAgenticoMock({ supervisorState: supervisorState({ settings: CHOSEN }) });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    mock.api.getSupervisorTranscript.mockRejectedValueOnce(
      ipcError('E_INTERNAL', 'Transcript unavailable'),
    );
    render(<Harness />);
    const user = userEvent.setup();
    await screen.findByText(/history loads/);
    expect(greeting()).toBeNull();

    await user.type(composer(), 'Draft while offline');
    expect(composer()).toHaveValue('Draft while offline');
    expect(screen.getByRole('button', { name: /^Send/ })).toBeDisabled();

    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled());
    expect(screen.queryByText(/history loads/)).toBeNull();
    // The draft survived; with text in the composer the conversation is not
    // outgoing yet, so the confirmed-empty history welcomes again.
    expect(composer()).toHaveValue('Draft while offline');
    expect(greeting()).toBeVisible();
  });

  it('keeps loaded messages with a stale note when a refresh fails', async () => {
    const mock = await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [supervisorRecord({ seq: 1 })],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    });
    mock.api.getSupervisorTranscript.mockRejectedValueOnce(
      ipcError('E_INTERNAL', 'Transcript unavailable'),
    );
    emit(mock, { type: 'reset' });
    expect(
      await screen.findByText('Showing the last loaded messages. Newer ones could not be loaded.'),
    ).toBeVisible();
    expect(within(transcript()).getByText('Hello supervisor')).toBeVisible();
    expect(greeting()).toBeNull();
  });

  it('never lets a late empty snapshot erase a streamed record or flash the welcome', async () => {
    const mock = installAgenticoMock({ supervisorState: supervisorState({ settings: CHOSEN }) });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    const page = deferred<SupervisorTranscriptPage>();
    mock.api.getSupervisorTranscript.mockReturnValueOnce(page.promise);
    render(<Harness />);
    await screen.findByText(/^Loading the (supervisor|conversation)…$/);
    emit(mock, {
      type: 'record',
      ...envelope(),
      record: supervisorRecord({ seq: 1 }),
    } as SupervisorEvent);
    await act(async () => page.resolve(supervisorTranscriptPage()));
    expect(within(transcript()).getByText('Hello supervisor')).toBeVisible();
    expect(greeting()).toBeNull();
  });
});

describe('SupervisorPage first ordinary entry', () => {
  async function renderEntry(
    overrides: Parameters<typeof installAgenticoMock>[0],
    serverKey = 'server-a',
  ) {
    const mock = installAgenticoMock(overrides);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    const view = render(<Harness entryFocus serverKey={serverKey} />);
    await screen.findByTestId('supervisor-model-chip');
    await waitFor(() => expect(screen.queryByText('Loading the supervisor…')).toBeNull());
    return Object.assign(mock, { view });
  }

  const RETURNING = supervisorTranscriptPage({
    items: [supervisorRecord({ seq: 1 })],
    firstSeq: 1,
    lastSeq: 1,
    headSeq: 1,
  });

  it('puts the first keystroke in the composer of a ready empty chat', async () => {
    await renderEntry({ supervisorState: supervisorState({ settings: CHOSEN }) });
    await waitFor(() => expect(composer()).toHaveFocus());
  });

  it('focuses the conversation for returning history, not the composer', async () => {
    await renderEntry({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: RETURNING,
    });
    await waitFor(() => expect(transcript()).toHaveFocus());
  });

  it('focuses the model chip when no harness and model are chosen, keeping the composer editable', async () => {
    await renderEntry({ supervisorState: supervisorState() });
    await waitFor(() => expect(screen.getByTestId('supervisor-model-chip')).toHaveFocus());
    const user = userEvent.setup();
    await user.click(composer());
    await user.keyboard('Draft before setup');
    expect(composer()).toHaveValue('Draft before setup');
    expect(screen.getByRole('button', { name: /^Send/ })).toBeDisabled();
  });

  it('reveals a pending request heading without choosing an answer', async () => {
    const mock = await renderEntry({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'waiting_permission',
        sessionId: SESSION_ID,
        pendingRequests: [permissionRequest],
      }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [requestRecord(1, 'permission', permissionRequest.id, 'requested', 'pending')],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    });
    const heading = await screen.findByRole('heading', { name: 'Waiting for your permission' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading.querySelector('.handoff-mark[data-kind="waiting"]')).not.toBeNull();
    expect(mock.api.answerPermission).not.toHaveBeenCalled();
  });

  it('places focus once per server: a second mount leaves focus alone', async () => {
    const { view } = await renderEntry({ supervisorState: supervisorState({ settings: CHOSEN }) });
    await waitFor(() => expect(composer()).toHaveFocus());
    view.unmount();
    render(<Harness entryFocus serverKey="server-a" />);
    await screen.findByTestId('supervisor-model-chip');
    await waitFor(() => expect(screen.queryByText('Loading the supervisor…')).toBeNull());
    expect(composer()).not.toHaveFocus();
  });

  it('leaves focus alone when the person moves it before history settles, even back to where it started', async () => {
    // A shell control (the narrow-dock server switcher) holds focus as the
    // page mounts; a palette then routes focus away and back to it.
    const outside = document.createElement('button');
    outside.textContent = 'beta — switch server';
    const elsewhere = document.createElement('button');
    elsewhere.textContent = 'Palette search';
    document.body.append(outside, elsewhere);
    try {
      outside.focus();
      const mock = installAgenticoMock({ supervisorState: supervisorState({ settings: CHOSEN }) });
      mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
      let releaseHistory: () => void = () => undefined;
      const emptyPage = supervisorTranscriptPage();
      mock.api.getSupervisorTranscript.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseHistory = () => resolve(emptyPage);
          }),
      );
      render(<Harness entryFocus serverKey="server-a" />);
      await screen.findByTestId('supervisor-model-chip');
      elsewhere.focus();
      outside.focus();
      await act(async () => releaseHistory());
      await waitFor(() => expect(screen.queryByText('Loading the supervisor…')).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(outside).toHaveFocus();
      expect(composer()).not.toHaveFocus();
    } finally {
      outside.remove();
      elsewhere.remove();
    }
  });

  it('never moves focus for a later stream update', async () => {
    const mock = await renderEntry({ supervisorState: supervisorState({ settings: CHOSEN }) });
    await waitFor(() => expect(composer()).toHaveFocus());
    const chip = screen.getByTestId('supervisor-model-chip');
    chip.focus();
    emit(mock, {
      type: 'record',
      ...envelope(),
      record: supervisorRecord({ seq: 1 }),
    } as SupervisorEvent);
    await screen.findByText('Hello supervisor');
    expect(chip).toHaveFocus();
  });
});

describe('SupervisorPage first-send handoff', () => {
  function handoffArt(): Element | null {
    return document.querySelector('.supervisor-handoff');
  }

  it('shows the outgoing message at once, hands the landscape over once and keeps typing focus', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    let release: () => void = () => undefined;
    mock.api.sendSupervisorMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    const user = userEvent.setup();
    await user.type(composer(), 'Plan the release{Enter}');
    expect(within(transcript()).getByText('Plan the release')).toBeVisible();
    expect(screen.queryByRole('heading', { name: /^Good / })).toBeNull();
    expect(handoffArt()).not.toBeNull();
    expect(composer()).toHaveFocus();
    const you = messageRow('Plan the release').querySelector('.handoff-mark');
    expect(you).toHaveAttribute('data-kind', 'you');
    await act(async () => release());
  });

  it('keeps focus in the composer when Send is activated by button', async () => {
    await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();
    await user.type(composer(), 'By button');
    await user.click(screen.getByRole('button', { name: /^Send/ }));
    expect(composer()).toHaveFocus();
  });

  it('inserts a line on Shift+Enter instead of sending', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const user = userEvent.setup();
    await user.type(composer(), 'One{Shift>}{Enter}{/Shift}Two');
    expect(composer()).toHaveValue('One\nTwo');
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(handoffArt()).toBeNull();
  });

  it('plays no handoff for a slash action or a returning conversation', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [supervisorRecord({ seq: 1 })],
        firstSeq: 1,
        lastSeq: 1,
        headSeq: 1,
      }),
    });
    const user = userEvent.setup();
    await user.type(composer(), 'Follow-up{Enter}');
    expect(handoffArt()).toBeNull();
  });

  it('marks the reply that takes the turn with the meeting strokes', async () => {
    await renderPage({
      supervisorState: supervisorState({ settings: CHOSEN }),
      supervisorTranscript: supervisorTranscriptPage({
        items: [
          supervisorRecord({ seq: 1 }),
          supervisorRecord({
            seq: 2,
            kind: 'assistant',
            messages: [{ index: 2, role: 'assistant', type: 'text', text: 'Hello, I am ready.' }],
          }),
        ],
        firstSeq: 1,
        lastSeq: 2,
        headSeq: 2,
      }),
    });
    expect(transcript()).toHaveClass('conversation--margin');
    expect(messageRow('Hello supervisor').querySelector('.handoff-mark')).toHaveAttribute(
      'data-kind',
      'you',
    );
    expect(messageRow('Hello, I am ready.').querySelector('.handoff-mark')).toHaveAttribute(
      'data-kind',
      'meet',
    );
  });
});

describe('SupervisorPage rejected first message', () => {
  function rejectNext(mock: ReturnType<typeof installAgenticoMock>) {
    let reject: (reason: unknown) => void = () => undefined;
    mock.api.sendSupervisorMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, rej) => {
          reject = rej;
        }),
    );
    return (error = ipcError('E_INTERNAL', 'The supervisor could not take the message.')) =>
      act(async () => reject(error));
  }

  it('stays in chat and restores the failed draft into an empty composer', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const reject = rejectNext(mock);
    const user = userEvent.setup();
    await user.type(composer(), 'First message{Enter}');
    await reject();
    expect(composer()).toHaveValue('First message');
    expect(within(transcript()).queryByText('First message')).toBeNull();
    expect(screen.queryByRole('heading', { name: /^Good / })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Unsent message' })).toBeNull();
  });

  it('keeps new typing and holds the failed draft beside the error, swapping both ways without sending', async () => {
    const mock = await renderPage({ supervisorState: supervisorState({ settings: CHOSEN }) });
    const reject = rejectNext(mock);
    const user = userEvent.setup();
    await user.type(composer(), 'First message{Enter}');
    await user.type(composer(), 'Second thought');
    await reject();

    expect(composer()).toHaveValue('Second thought');
    expect(composer()).toHaveFocus();
    const held = screen.getByRole('region', { name: 'Unsent message' });
    expect(within(held).getByText('Not sent')).toBeVisible();
    expect(within(held).getByText('First message')).toBeVisible();

    await user.click(within(held).getByRole('button', { name: 'Swap drafts' }));
    expect(composer()).toHaveValue('First message');
    const swapped = screen.getByRole('region', { name: 'Unsent message' });
    expect(within(swapped).getByText('Second thought')).toBeVisible();

    await user.click(within(swapped).getByRole('button', { name: 'Swap drafts' }));
    expect(composer()).toHaveValue('Second thought');
    expect(mock.api.sendSupervisorMessage).toHaveBeenCalledTimes(1);
  });
});

describe('SupervisorPage directing an active turn', () => {
  it('shows Queue beside a separate Stop and never interrupts when queueing', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    const stopButton = screen.getByRole('button', { name: 'Stop' });
    expect(stopButton).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    await user.type(composer(), 'Follow up');
    await user.click(screen.getByRole('button', { name: 'Queue' }));
    expect(within(queueStrip()).getByText('Follow up')).toBeVisible();
    expect(composer()).toHaveValue('');
    expect(composer()).toHaveFocus();
    // Shift+Enter is a newline, not a second queue.
    await user.type(composer(), 'Line one{Shift>}{Enter}{/Shift}Line two');
    expect(composer()).toHaveValue('Line one\nLine two');
    expect(within(queueStrip()).getAllByRole('listitem')).toHaveLength(1);
    expect(mock.api.interruptSupervisor).not.toHaveBeenCalled();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    // Stop stays its own control even with an empty draft.
    await user.clear(composer());
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  });

  it('keeps a draft and offers a jump to the decision; Stop stays explicit', async () => {
    const waiting = supervisorState({
      settings: CHOSEN,
      lifecycle: 'waiting_permission',
      sessionId: SESSION_ID,
      pendingRequests: [permissionRequest],
    });
    const mock = await renderShellPage({ supervisorState: waiting });
    const user = userEvent.setup();
    await user.type(composer(), 'Draft hides the placeholder{Enter}');
    expect(composer()).toHaveValue('Draft hides the placeholder');
    expect(screen.getByRole('button', { name: 'Queue' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Queue' })).toHaveAccessibleDescription(
      'Answer the pending request first. Your draft is kept.',
    );
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    await user.keyboard('{Escape}');
    expect(mock.api.interruptSupervisor).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Go to request' }));
    expect(screen.getByRole('heading', { name: 'Waiting for your permission' })).toHaveFocus();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(composer()).toHaveValue('Draft hides the placeholder');
  });

  it('gives a cancelled /new its command back', async () => {
    const mock = await renderShellPage({ supervisorState: RUNNING });
    const user = userEvent.setup();
    await user.type(composer(), '/new fresh start{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Start a new conversation' });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(composer()).toHaveValue('/new fresh start');
    expect(mock.api.resetSupervisor).not.toHaveBeenCalled();
  });

  it('confirms New conversation for running background work while idle', async () => {
    const mock = await renderShellPage({
      supervisorState: supervisorState({
        settings: CHOSEN,
        lifecycle: 'idle',
        sessionId: SESSION_ID,
        backgroundTasks: [
          {
            id: 'task-1',
            providerId: 'shell-1',
            generation: 0,
            title: 'Watch CI',
            kind: 'monitor',
            state: 'running',
          } as never,
        ],
      }),
    });
    mock.update({ newConversationRequest: { id: 1 } });
    const dialog = await screen.findByRole('dialog', { name: 'Start a new conversation' });
    expect(dialog).toHaveTextContent('Background work will end: Watch CI.');
    expect(mock.api.resetSupervisor).not.toHaveBeenCalled();
  });

  it('leaves the draft intact when the queue is full', async () => {
    const store = new SupervisorDraftsStore();
    store.update('server-full', (entry) => ({
      ...entry,
      conversationId: RUNNING.conversationId,
      queue: Array.from({ length: 50 }, (_, index) => ({
        id: `q${String(index)}`,
        text: `Queued ${String(index)}`,
        items: entry.items,
        errorReference: null,
      })),
    }));
    const mock = await renderShellPage(
      { supervisorState: RUNNING },
      { store, serverKey: 'server-full' },
    );
    const user = userEvent.setup();
    await user.type(composer(), 'One too many{Enter}');
    expect(composer()).toHaveValue('One too many');
    expect(screen.getByRole('button', { name: 'Queue' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Queue' })).toHaveAccessibleDescription(
      /The queue is full \(50 messages\)/,
    );
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });
});
