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

import {
  useRef,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from 'react';
import {
  isSubagentAttentionItem,
  type AskUserAnswerRequest,
  type AttentionItem,
} from '../../../shared/ipc';
import {
  displayQuestionOptionLabel,
  questionAnswer,
  setQuestionDraft,
  SubagentTag,
  type AttentionDrafts,
} from './AttentionInbox';
import { defined } from '../../../shared/defined';
import {
  ConfidenceValue,
  isDeliberateKey,
  isTextEntryTarget,
  recommendedOptionIndex,
} from './attention/questionKeys';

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
  /** Set by the reader's own edits in this turn; Enter never sends a restored draft. */
  const edited = useRef(false);
  const questionDraft = drafts.questions[detailKey] ?? {};
  const complete = questionsComplete(item, drafts);
  const single = item.questions.length === 1;
  const subagent = isSubagentAttentionItem(item);

  return (
    <>
      <div className="question-turn" role="group" aria-label="Agent question">
        {item.questions.map((question, questionIndex) => {
          const draft = questionDraft[question.index] ?? { selected: [], freeText: '' };
          const recommendedIndex = recommendedOptionIndex(question);
          const chooseOption = (index: number, checked: boolean) => {
            edited.current = true;
            setQuestionDraft(setDrafts, detailKey, question.index, {
              selected: question.multiSelect
                ? checked
                  ? [...new Set([...draft.selected, index])]
                  : draft.selected.filter((value) => value !== index)
                : [index],
              freeText: '',
            });
          };
          const handleKeys = (event: ReactKeyboardEvent<HTMLFieldSetElement>) => {
            if (!isDeliberateKey(event)) return;
            const typing = isTextEntryTarget(event.target);
            if (event.key === 'Enter') {
              // Only a form the reader edited here sends on Enter; a restored
              // draft, a heading or a recommendation needs Send.
              if (!complete || busy || !edited.current) return;
              if (!(event.target instanceof HTMLInputElement)) return;
              event.preventDefault();
              edited.current = false;
              onSubmit();
              return;
            }
            if (typing) return;
            const digit = Number.parseInt(event.key, 10);
            if (digit === question.options.length + 1) {
              event.preventDefault();
              event.currentTarget
                .querySelector<HTMLInputElement>('.attention-free-text__input')
                ?.focus();
              return;
            }
            if (!Number.isInteger(digit) || digit < 1 || digit > question.options.length) return;
            event.preventDefault();
            chooseOption(digit, !draft.selected.includes(digit));
          };
          return (
            <fieldset key={question.index} className="attention-question" onKeyDown={handleKeys}>
              <legend>
                <span className="question-turn__head">
                  {subagent && questionIndex === 0 ? (
                    <span className="question-turn__lead">
                      <span className="question-turn__topic">{question.header}</span>
                      <SubagentTag />
                    </span>
                  ) : (
                    <span className="question-turn__topic">{question.header}</span>
                  )}
                  {questionIndex === 0 ? (
                    <span className="question-turn__meta">
                      {item.phase !== undefined ? `${item.phase} · ` : ''}
                      {single ? 'waiting on you' : `question 1 of ${item.questions.length}`}
                    </span>
                  ) : null}
                </span>
                <span className="question-turn__prompt" role="heading" aria-level={3}>
                  {question.question}
                </span>
              </legend>
              {question.multiSelect ? (
                <p className="question-turn__cue">Choose every option that applies.</p>
              ) : null}
              {question.options.map((option, optionIndex) => {
                const selected =
                  draft.freeText.trim() === '' && draft.selected.includes(optionIndex + 1);
                return (
                  <label
                    key={optionIndex}
                    className="attention-option"
                    data-recommended={optionIndex === recommendedIndex ? true : undefined}
                    data-selected={selected ? true : undefined}
                  >
                    <input
                      className="sr-only"
                      type={question.multiSelect ? 'checkbox' : 'radio'}
                      name={`${detailKey}:${question.index}`}
                      value={optionIndex + 1}
                      checked={selected}
                      onChange={(event) =>
                        chooseOption(optionIndex + 1, event.currentTarget.checked)
                      }
                    />
                    <span className="attention-option__number" aria-hidden="true">
                      {optionIndex + 1}
                    </span>
                    <span className="attention-option__copy">
                      <span className="attention-option__heading">
                        <span className="attention-option__label">
                          {displayQuestionOptionLabel(option.label)}
                        </span>
                        {optionIndex === recommendedIndex ? (
                          <span className="attention-option__recommended">Recommended</span>
                        ) : null}
                        <ConfidenceValue confidence={option.confidence} />
                      </span>
                      {option.description === undefined ? null : (
                        <span className="attention-option__description">{option.description}</span>
                      )}
                    </span>
                  </label>
                );
              })}
              <label
                className="attention-option attention-option--other"
                data-selected={draft.freeText.trim() === '' ? undefined : true}
              >
                <span className="attention-option__number" aria-hidden="true">
                  {question.options.length + 1}
                </span>
                <span className="attention-option__copy">
                  <span className="attention-option__label">Your answer</span>
                  <input
                    className="attention-free-text__input"
                    aria-label={`${question.header} free text`}
                    placeholder={
                      draft.selected.length > 0
                        ? 'Type your own answer to replace the selected options'
                        : 'Type your own answer here'
                    }
                    value={draft.freeText}
                    onChange={(event) => {
                      edited.current = true;
                      setQuestionDraft(setDrafts, detailKey, question.index, {
                        freeText: event.target.value,
                      });
                    }}
                  />
                </span>
              </label>
            </fieldset>
          );
        })}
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
  const complete = questionsComplete(item, drafts);

  return (
    <div className="question-composer">
      <span className="question-composer__hint">
        {item.questions.length === 1
          ? 'Choose an option or write your answer in the question card.'
          : 'Answer each question above, then send.'}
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
