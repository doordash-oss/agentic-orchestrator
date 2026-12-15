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
 * The one confirmation shell Stop, Restart, Delete and Rewind share: a named
 * modal whose target strip and decision footer stay put around a body that
 * scrolls on its own, so the subject, its warnings and the choice are always
 * reachable however long the consequence ledger grows.
 *
 * Keyboard contract: safe initial focus (`data-initial-focus`), contained
 * Tab order, Escape for the innermost layer only and never while a request
 * is in flight, and no auto-repeated Enter or Space can cross from one step
 * to the next — a held key cannot confirm twice or confirm what it did not
 * see.
 */
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useModalDismiss } from '../../components/useModalDismiss';

export interface OperationTargetFact {
  label: string;
  value: string;
}

export function OperationSheet({
  name,
  eyebrow,
  title,
  target,
  tone = 'caution',
  busy = false,
  announcement,
  onDismiss,
  children,
  footer,
}: {
  /** Accessible dialog name. */
  name: string;
  eyebrow: string;
  title: string;
  /** Who the operation acts on, pinned above the scrolling body. */
  target: readonly OperationTargetFact[];
  tone?: 'caution' | 'destructive';
  /** While true Escape and backdrop dismissal are disabled. */
  busy?: boolean;
  /** Polite status for state changes worth announcing (never routine refreshes). */
  announcement?: string;
  onDismiss(): void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalDismiss(ref, () => {
    if (!busy) onDismiss();
  });

  const swallowRepeats = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
    }
    // An IME composition's Enter commits text; it never activates a control.
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      event.stopPropagation();
    }
  };

  return (
    <div className="operation-sheet__backdrop">
      <div
        ref={ref}
        className="operation-sheet"
        data-tone={tone}
        role="dialog"
        aria-modal="true"
        aria-label={name}
        aria-busy={busy}
        tabIndex={-1}
        onKeyDownCapture={swallowRepeats}
      >
        <header className="operation-sheet__header">
          <span className="operation-sheet__eyebrow">{eyebrow}</span>
          <h2 className="operation-sheet__title">{title}</h2>
          <dl className="operation-sheet__target" role="group" aria-label="Target">
            {target.map((fact) => (
              <div key={fact.label} className="operation-sheet__target-fact">
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </header>
        <div className="operation-sheet__body">{children}</div>
        <footer className="operation-sheet__footer">{footer}</footer>
        <p className="operation-sheet__live" role="status" aria-live="polite">
          {announcement ?? ''}
        </p>
      </div>
    </div>
  );
}

/** How an entry moved since the reader last saw this list. */
export type ConsequenceMark = 'added' | 'removed' | 'changed';

const MARK_GLYPH: Readonly<Record<ConsequenceMark, string>> = {
  added: '+',
  removed: '−',
  changed: '~',
};

const MARK_TEXT: Readonly<Record<ConsequenceMark, string>> = {
  added: 'New since you opened this',
  removed: 'No longer affected',
  changed: 'Changed since you opened this',
};

export interface ConsequenceEntry {
  key: string;
  primary: string;
  /** Phase, repository, kind or a distinguishing id. */
  secondary?: string;
  mark?: ConsequenceMark;
}

/**
 * One group of the consequence ledger. A change mark sits in the gutter with
 * its meaning as text, so movement never depends on colour alone.
 */
export function ConsequenceGroup({
  heading,
  rail = 'neutral',
  entries,
  empty,
  children,
}: {
  heading: string;
  rail?: 'removed' | 'kept' | 'neutral' | 'warning';
  entries?: readonly ConsequenceEntry[];
  /** Shown when `entries` is empty; an explicit empty group is still a group. */
  empty?: string;
  children?: ReactNode;
}) {
  return (
    <section className="operation-ledger__group" data-rail={rail} aria-label={heading}>
      <h3 className="operation-ledger__heading">{heading}</h3>
      {entries !== undefined ? (
        entries.length === 0 ? (
          <p className="operation-ledger__empty">{empty ?? 'None'}</p>
        ) : (
          <ul className="operation-ledger__list">
            {entries.map((entry) => (
              <li key={entry.key} className="operation-ledger__entry" data-mark={entry.mark}>
                <span className="operation-ledger__gutter" aria-hidden="true">
                  {entry.mark === undefined ? '' : MARK_GLYPH[entry.mark]}
                </span>
                <span className="operation-ledger__primary">{entry.primary}</span>
                {entry.secondary !== undefined ? (
                  <span className="operation-ledger__secondary">{entry.secondary}</span>
                ) : null}
                {entry.mark !== undefined ? (
                  <span className="operation-ledger__mark-text">{MARK_TEXT[entry.mark]}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )
      ) : null}
      {children}
    </section>
  );
}
