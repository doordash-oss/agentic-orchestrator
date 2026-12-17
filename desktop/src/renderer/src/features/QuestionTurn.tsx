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

import type { Dispatch, SetStateAction } from 'react';
import { type AskUserAnswerRequest, type AttentionItem } from '../../../shared/ipc';
import {
  displayQuestionOptionLabel,
  questionAnswer,
  QuestionFields,
  type AttentionDrafts,
} from './AttentionInbox';
import { defined } from '../../../shared/defined';

export type QuestionsAttentionItem = Extract<AttentionItem, { kind: 'questions' }>;

function questionsComplete(item: QuestionsAttentionItem, drafts: AttentionDrafts): boolean {
  const questionDraft = drafts.questions[`${item.kind}:${item.id}`] ?? {};
  return item.questions.every((question) => questionAnswer(questionDraft[question.index]) !== '');
}

export function questionAnswersRequest(
  item: QuestionsAttentionItem,
  drafts: AttentionDrafts,
): AskUserAnswerRequest {
  const questionDraft = drafts.questions[`${item.kind}:${item.id}`] ?? {};
  return {
    requestId: item.id,
    ...defined('sessionId', item.sessionId),
    answers: Object.fromEntries(
      item.questions.map((question) => [
        String(question.index),
        questionAnswer(questionDraft[question.index]),
      ]),
    ),
  };
}

interface QuestionTurnProps {
  item: QuestionsAttentionItem;
  busy: boolean;
  drafts: AttentionDrafts;
  setDrafts: Dispatch<SetStateAction<AttentionDrafts>>;
  onSubmit(): void;
}

/**
 * The pending question rendered as the agent's next conversation turn: the
 * prompt and options live inside a message bubble in the transcript, and the
 * chosen answer previews as your drafted reply. Digits choose, Enter sends.
 */
export function QuestionConversationTurn({
  item,
  busy,
  drafts,
  setDrafts,
  onSubmit,
}: QuestionTurnProps) {
  const detailKey = `${item.kind}:${item.id}`;
  const questionDraft = drafts.questions[detailKey] ?? {};
  const complete = questionsComplete(item, drafts);
  return (
    <>
      <div className="question-turn" role="group" aria-label="Agent question">
        <QuestionFields
          key={detailKey}
          turn
          item={item}
          busy={busy}
          drafts={drafts}
          setDrafts={setDrafts}
          complete={complete}
          submitAnswers={onSubmit}
        />
      </div>
      {complete ? (
        <div className="question-turn__reply" aria-label="Your reply, not sent yet">
          <span className="question-turn__reply-who">Your reply — not sent yet</span>
          {item.questions.map((question) => {
            const draft = questionDraft[question.index] ?? { selected: [], freeText: '' };
            const text =
              draft.freeText.trim() !== ''
                ? draft.freeText.trim()
                : draft.selected
                    .map(
                      (index) =>
                        `${index} · ${displayQuestionOptionLabel(question.options[index - 1]!.label)}`,
                    )
                    .join(', ');
            return <strong key={question.index}>{text}</strong>;
          })}
        </div>
      ) : null}
    </>
  );
}

/** The docked Send action submits the answers drafted inside the question cards. */
export function QuestionComposer({ item, busy, drafts, onSubmit }: QuestionTurnProps) {
  const answers = drafts.questions[`${item.kind}:${item.id}`];
  const progress = item.questions.map(
    (question) => questionAnswer(answers?.[question.index]) !== '',
  );
  const complete = progress.every(Boolean);
  return (
    <div className="question-composer">
      {progress.length > 1 && (
        <span className="question-composer__progress" role="status">
          <span aria-hidden="true">
            {progress.map((done, index) => (
              <i key={index} data-done={done} />
            ))}
          </span>
          {progress.filter(Boolean).length} of {progress.length} answered
        </span>
      )}
      <span className="question-composer__hint">
        {complete
          ? 'Ready to send. Press Enter to submit.'
          : progress.length === 1
            ? 'Choose an option or write your answer.'
            : 'Answer each question to continue.'}
      </span>
      <button
        type="button"
        className="attention-button attention-button--primary"
        disabled={busy || !complete}
        onClick={onSubmit}
      >
        Send <span aria-hidden="true">↵</span>
      </button>
    </div>
  );
}
