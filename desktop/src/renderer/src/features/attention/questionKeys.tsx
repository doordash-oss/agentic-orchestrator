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
 * Shared question-bundle rules for every place a bundle is answered: the
 * inbox detail, a feature's live turn and the Supervisor conversation.
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { AttentionItem } from '../../../../shared/ipc';

type Question = Extract<AttentionItem, { kind: 'questions' }>['questions'][number];

/**
 * The single-choice recommendation: the highest supplied confidence, the
 * first option on a tie. Multi-select questions carry no recommendation.
 */
export function recommendedOptionIndex(question: Question): number {
  if (question.multiSelect) return -1;
  let recommended = -1;
  let highest = Number.NEGATIVE_INFINITY;
  question.options.forEach((option, index) => {
    if (option.confidence !== undefined && option.confidence > highest) {
      highest = option.confidence;
      recommended = index;
    }
  });
  return recommended;
}

/** A supplied confidence as a whole percentage, zero included; null when missing. */
export function confidencePercent(confidence: number | undefined): number | null {
  if (confidence === undefined || !Number.isFinite(confidence)) return null;
  return Math.round(Math.min(1, Math.max(0, confidence)) * 100);
}

export function ConfidenceValue({ confidence }: { confidence: number | undefined }) {
  const percent = confidencePercent(confidence);
  if (percent === null) return null;
  return (
    <span className="attention-option__confidence">
      <span aria-hidden="true">{percent}%</span>
      <span className="sr-only">{`, ${percent} percent confidence`}</span>
    </span>
  );
}

/**
 * Whether a key event inside a question form is the reader's own,
 * deliberate key: never a held repeat, an IME composition or a chord, and
 * never one another handler already consumed.
 */
export function isDeliberateKey(event: ReactKeyboardEvent): boolean {
  return (
    !event.defaultPrevented &&
    !event.repeat &&
    !event.nativeEvent.isComposing &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey
  );
}

/** True while typing in a text field: digits are text there, never choices. */
export function isTextEntryTarget(target: EventTarget): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'search');
}
