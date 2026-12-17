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

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyAttentionDrafts, type AttentionDrafts } from './AttentionInbox';
import {
  QuestionComposer,
  QuestionConversationTurn,
  questionAnswersRequest,
  type QuestionsAttentionItem,
} from './QuestionTurn';

afterEach(cleanup);

const item: QuestionsAttentionItem = {
  kind: 'questions',
  id: 'questions-1',
  featureId: 'feature-1',
  sessionId: 'session-1',
  phase: 'Inquire',
  waitingSince: '2026-08-01T10:00:00.000Z',
  questions: [
    {
      index: 1,
      question: 'Which overall direction should this project take?',
      header: 'Project direction',
      multiSelect: false,
      options: [
        {
          label: 'Harden the review pipeline (Recommended)',
          description: 'Invest in the existing review workflow.',
          confidence: 0.86,
        },
        { label: 'Build user-facing features', confidence: 0.62 },
      ],
    },
  ],
};

function Harness({
  onSubmit = vi.fn(),
  questionItem = item,
  busy = false,
}: {
  onSubmit?: () => void;
  questionItem?: QuestionsAttentionItem;
  busy?: boolean;
}) {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  return (
    <>
      <QuestionConversationTurn
        item={questionItem}
        busy={busy}
        drafts={drafts}
        setDrafts={setDrafts}
        onSubmit={onSubmit}
      />
      <QuestionComposer
        item={questionItem}
        busy={busy}
        drafts={drafts}
        setDrafts={setDrafts}
        onSubmit={onSubmit}
      />
      <DraftProbe drafts={drafts} />
    </>
  );
}

let latestDrafts: AttentionDrafts = emptyAttentionDrafts();
function DraftProbe({ drafts }: { drafts: AttentionDrafts }) {
  latestDrafts = drafts;
  return null;
}

describe('QuestionConversationTurn', () => {
  it('renders the question as a turn with keycap options and previews the reply', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const turn = screen.getByRole('group', { name: 'Agent question' });
    expect(
      within(turn).getByText('Which overall direction should this project take?'),
    ).toBeVisible();
    expect(within(turn).getByText('Recommended')).toBeVisible();
    // The topic label is the question header alone; the mono note beside it
    // carries the phase and what the agent is waiting for.
    expect(within(turn).getByText('Project direction')).toBeVisible();
    expect(within(turn).getByText('Inquire · waiting on you')).toBeVisible();
    expect(screen.queryByText(/needs your call/)).not.toBeInTheDocument();
    expect(screen.queryByText(/not sent yet/)).not.toBeInTheDocument();

    await user.click(within(turn).getByRole('radio', { name: /Harden the review pipeline/ }));
    expect(screen.getByText('Your reply — not sent yet')).toBeVisible();
    expect(screen.getByText('1 · Harden the review pipeline')).toBeVisible();
  });

  it('selects with number keys and submits with Enter once complete', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<Harness onSubmit={onSubmit} />);

    const first = screen.getByRole('radio', { name: /Harden the review pipeline/ });
    first.focus();
    await user.keyboard('{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    await user.keyboard('2');
    expect(screen.getByRole('radio', { name: /Build user-facing features/ })).toBeChecked();
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(questionAnswersRequest(item, latestDrafts)).toEqual({
      requestId: 'questions-1',
      sessionId: 'session-1',
      answers: {
        '1': [2],
      },
    });
  });
});

describe('Question answers', () => {
  it('submits option indexes independently of duplicate, truncated, and comma-bearing labels', async () => {
    const user = userEvent.setup();
    const questionItem: QuestionsAttentionItem = {
      ...item,
      questions: [
        {
          index: 1,
          question: 'Choose',
          header: 'Choices',
          multiSelect: true,
          options: [{ label: 'truncated...' }, { label: 'truncated...' }, { label: 'red, green' }],
        },
      ],
    };
    render(<Harness questionItem={questionItem} />);
    const choices = screen.getAllByRole('checkbox');
    await user.click(choices[1]!);
    await user.click(choices[2]!);
    expect(choices[0]).not.toBeChecked();
    expect(questionAnswersRequest(questionItem, latestDrafts).answers).toEqual({ '1': [2, 3] });
    expect(screen.getByLabelText('Your reply, not sent yet')).toHaveTextContent(
      '2 · truncated..., 3 · red, green',
    );
  });

  it('free text answers the question, replacing any selection', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<Harness onSubmit={onSubmit} />);

    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();

    const turn = screen.getByRole('group', { name: 'Agent question' });
    const input = within(turn).getByRole('textbox', { name: 'Project direction free text' });
    expect(within(turn).getByText('Your answer')).toBeVisible();
    const option = within(turn).getByRole('radio', { name: /Harden the review pipeline/ });
    await user.click(option);
    await user.keyboard('3');
    expect(input).toHaveFocus();
    await user.type(input, 'Focus on speed');
    expect(option).not.toBeChecked();
    expect(send).toBeEnabled();
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(questionAnswersRequest(item, latestDrafts)).toEqual({
      requestId: 'questions-1',
      sessionId: 'session-1',
      answers: { '1': 'Focus on speed' },
    });

    await user.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(2);

    await user.click(option);
    expect(input).toHaveValue('');
    expect(option).toBeChecked();
  });

  it('keeps digits as text and blocks Enter for incomplete or busy bundles', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    const questionItem: QuestionsAttentionItem = {
      ...item,
      questions: [
        ...item.questions,
        { index: 2, question: 'Any notes?', header: 'Notes', multiSelect: false, options: [] },
      ],
    };
    const { rerender } = render(<Harness questionItem={questionItem} onSubmit={onSubmit} />);
    const turn = screen.getByRole('group', { name: 'Agent question' });
    await user.type(within(turn).getByLabelText('Project direction free text'), 'Plan 2{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByText('1 of 2 answered')).toBeVisible();
    await user.type(within(turn).getByLabelText('Notes free text'), 'Ship 3 fixes');
    expect(screen.getByText('2 of 2 answered')).toBeVisible();
    expect(questionAnswersRequest(questionItem, latestDrafts).answers).toEqual({
      '1': 'Plan 2',
      '2': 'Ship 3 fixes',
    });
    rerender(<Harness questionItem={questionItem} onSubmit={onSubmit} busy />);
    await user.keyboard('{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    rerender(<Harness questionItem={questionItem} onSubmit={onSubmit} />);
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
