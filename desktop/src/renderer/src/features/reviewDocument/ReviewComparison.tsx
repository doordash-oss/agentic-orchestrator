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

import { useId, useRef, type ReactNode } from 'react';
import { MonacoDiff, useResolvedTheme } from '../../components/monaco';
import { useElementWidth } from './useElementWidth';
import { SIDE_BY_SIDE_MIN_WIDTH } from './reviewLayout';

export interface ComparisonChoice {
  label: string;
  /** What changes when it is chosen, in plain words. */
  description: string;
  onChoose(): void;
  disabled?: boolean;
  tone?: 'primary' | 'danger';
}

/**
 * A read-only comparison of the server's draft (left, or − lines inline)
 * with another version (right, or + lines). Nothing here writes: every
 * outcome is one of the named choices below, each with its consequence.
 */
export function ReviewComparison({
  title,
  eyebrow,
  intro,
  serverLabel,
  otherLabel,
  serverText,
  otherText,
  base,
  status,
  choices,
  choicesLabel = 'Choose a version',
  ariaLabel,
}: {
  title: string;
  eyebrow: string;
  intro: string;
  serverLabel: string;
  otherLabel: string;
  serverText: string;
  otherText: string;
  /** The original base on demand, or why it cannot be shown; omitted when not relevant. */
  base?: { text: string } | { unavailable: string };
  /** Progress or a refresh failure with its Retry. */
  status?: ReactNode;
  choices: ComparisonChoice[];
  choicesLabel?: string;
  ariaLabel: string;
}) {
  const theme = useResolvedTheme();
  const { width, ref: frameRef } = useElementWidth();
  const sideBySide = width === null || width > SIDE_BY_SIDE_MIN_WIDTH;
  const actionsRef = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  return (
    <section
      ref={frameRef}
      className="review-doc__compare"
      aria-label={ariaLabel}
      onKeyDown={(event) => {
        // The keyboard way out of the comparison: to its choices.
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing)
          return;
        const actions = actionsRef.current;
        if (actions === null || actions.contains(event.target as Node)) return;
        event.preventDefault();
        actions.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
      }}
    >
      <header className="review-doc__compare-head">
        <p className="review-doc__kind">{eyebrow}</p>
        <h3>{title}</h3>
        <p className="review-doc__compare-intro">{intro}</p>
      </header>
      <div className="review-doc__compare-labels" data-layout={sideBySide ? 'split' : 'inline'}>
        {sideBySide ? (
          <>
            <p>
              <span aria-hidden="true">Left · </span>
              {serverLabel}
            </p>
            <p>
              <span aria-hidden="true">Right · </span>
              {otherLabel}
            </p>
          </>
        ) : (
          <p>
            Lines marked − are the {serverLabel.toLowerCase()}; lines marked + are{' '}
            {otherLabel.toLowerCase()}.
          </p>
        )}
      </div>
      <MonacoDiff
        currentText={serverText}
        localText={otherText}
        language="markdown"
        theme={theme}
        sideBySide={sideBySide}
        originalLabel={serverLabel}
        modifiedLabel={otherLabel}
        ariaLabel={`${otherLabel} compared with ${serverLabel.toLowerCase()}`}
        className="review-doc__diff"
      />
      {base === undefined ? null : 'text' in base ? (
        <details className="review-doc__base">
          <summary>Show the original base draft</summary>
          <pre tabIndex={0} aria-label="Original base draft">
            {base.text}
          </pre>
        </details>
      ) : (
        <p className="review-doc__base-note">{base.unavailable}</p>
      )}
      <footer className="review-doc__compare-foot">
        {status}
        <div
          ref={actionsRef}
          className="review-doc__compare-actions"
          role="group"
          aria-label={choicesLabel}
          aria-describedby={descriptionId}
        >
          {choices.map((choice, index) => (
            <div key={choice.label} className="review-doc__choice">
              <button
                type="button"
                className={
                  choice.tone === 'primary'
                    ? 'review-doc__button review-doc__primary'
                    : 'review-doc__button'
                }
                {...(choice.tone === 'danger' ? { 'data-tone': 'danger' } : {})}
                disabled={choice.disabled === true}
                aria-describedby={`${descriptionId}-${index}`}
                onClick={choice.onChoose}
              >
                {choice.label}
              </button>
              <span id={`${descriptionId}-${index}`} className="review-doc__choice-copy">
                {choice.description}
              </span>
            </div>
          ))}
        </div>
        <p id={descriptionId} hidden>
          Nothing is written until you choose.
        </p>
      </footer>
    </section>
  );
}
