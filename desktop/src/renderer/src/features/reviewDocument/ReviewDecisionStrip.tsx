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

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { ReviewValidation } from '../../../../shared/ipc';
import { firstBlocker, type ReviewGate, type ValidationState } from './reviewGate';

export type SaveStateTone = 'saved' | 'unsaved' | 'recovered' | 'saving';

/** The strip's status element: where an unclaimed Escape lands. */
export const REVIEW_STATUS_ID = 'review-doc-status';

/**
 * The fixed strip under the document. Save state, Save draft, Iterate and
 * Approve stay in one row however long the document is; secondary notices
 * are bounded to a line or two, and the full findings, remedies and retry
 * controls open above the strip on demand, never moving the document.
 */
export function ReviewDecisionStrip({
  saveState,
  saveTone,
  copies,
  gate,
  validation,
  problems,
  notice,
  tools,
  onSave,
  onIterate,
  onApprove,
}: {
  saveState: string;
  saveTone: SaveStateTone;
  /** Which copies exist: the server draft and, when held, the local recovery copy. */
  copies: string;
  gate: ReviewGate;
  validation: ValidationState;
  /** A failed check and local recovery problems, each with its own Retry. */
  problems: ReactNode[];
  /** The latest progress or failure; one at a time. */
  notice: ReactNode;
  /** Recovery tools that belong with the save state (Compare, Discard). */
  tools?: ReactNode;
  onSave(): void;
  onIterate(): void;
  onApprove(): void;
}) {
  const reasonId = useId();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const blocker = firstBlocker(gate);
  const findings: ReviewValidation['findings'] =
    validation.kind === 'done' && validation.result.applicable ? validation.result.findings : [];
  const hasDetails =
    findings.length > 0 ||
    validation.kind === 'failed' ||
    gate.iterate.reason !== null ||
    gate.approve.reason !== null;

  const closeDetails = (): void => {
    setDetailsOpen(false);
    detailsButtonRef.current?.focus();
  };

  useEffect(() => {
    if (detailsOpen) panelRef.current?.focus();
  }, [detailsOpen]);
  useEffect(() => {
    if (!hasDetails) setDetailsOpen(false);
  }, [hasDetails]);

  const summary =
    validation.kind === 'failed'
      ? 'The check failed.'
      : gate.issueCount > 0
        ? gate.issueCount === 1
          ? '1 issue'
          : `${gate.issueCount} issues`
        : null;

  return (
    <footer className="review-doc__strip" role="region" aria-label="Review decision">
      {detailsOpen ? (
        <div
          ref={panelRef}
          id={detailsId}
          className="review-doc__details"
          role="region"
          aria-label="Review details"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            closeDetails();
          }}
        >
          <div className="review-doc__details-head">
            <h4>Before you decide</h4>
            <button className="review-doc__button" type="button" onClick={closeDetails}>
              Close details
            </button>
          </div>
          <dl className="review-doc__reasons">
            <div>
              <dt>Save draft</dt>
              <dd>{gate.save.reason ?? 'Available.'}</dd>
            </div>
            <div>
              <dt>Iterate</dt>
              <dd>{gate.iterate.reason ?? 'Available.'}</dd>
            </div>
            <div>
              <dt>Approve</dt>
              <dd>{gate.approve.reason ?? 'Available.'}</dd>
            </div>
          </dl>
          {findings.length > 0 ? (
            <ul aria-label="Validation findings" className="review-doc__findings">
              {findings.map((finding) => (
                <li key={finding.code} id={`review-finding-${finding.code}`}>
                  {finding.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <div className="review-doc__state">
        <p
          id={REVIEW_STATUS_ID}
          className="review-doc__save-state"
          data-tone={saveTone}
          tabIndex={-1}
          aria-describedby={`${reasonId}-copies`}
        >
          {saveState}
        </p>
        <p id={`${reasonId}-copies`} className="review-doc__copies">
          {copies}
        </p>
        {tools !== undefined ? <div className="review-doc__tools">{tools}</div> : null}
      </div>
      <div className="review-doc__gate">
        {blocker !== null || summary !== null ? (
          <p className="review-doc__blocker">
            {summary !== null ? (
              <span className="review-doc__count">
                {summary}
                {blocker !== null ? '.' : null}
              </span>
            ) : null}
            {summary !== null && blocker !== null ? ' ' : null}
            {blocker !== null ? <span>{blocker}</span> : null}
          </p>
        ) : (
          <p className="review-doc__blocker review-doc__blocker--clear">Ready to decide.</p>
        )}
        <div className="review-doc__gate-tools">
          {hasDetails ? (
            <button
              className="review-doc__button"
              ref={detailsButtonRef}
              type="button"
              aria-expanded={detailsOpen}
              aria-controls={detailsOpen ? detailsId : undefined}
              onClick={() => (detailsOpen ? closeDetails() : setDetailsOpen(true))}
            >
              Details
            </button>
          ) : null}
        </div>
      </div>
      <div className="review-doc__actions">
        <button
          className="review-doc__button"
          type="button"
          onClick={onSave}
          disabled={!gate.save.enabled}
          aria-describedby={`${reasonId}-save`}
        >
          Save draft
        </button>
        <button
          className="review-doc__button"
          type="button"
          onClick={onIterate}
          disabled={!gate.iterate.enabled}
          aria-describedby={`${reasonId}-iterate`}
        >
          Iterate
        </button>
        <button
          type="button"
          className="review-doc__button review-doc__primary"
          onClick={onApprove}
          disabled={!gate.approve.enabled}
          aria-describedby={`${reasonId}-approve`}
        >
          Approve
        </button>
        <span id={`${reasonId}-save`} className="visually-hidden">
          {gate.save.reason ?? ''}
        </span>
        <span id={`${reasonId}-iterate`} className="visually-hidden">
          {gate.iterate.reason ?? ''}
        </span>
        <span id={`${reasonId}-approve`} className="visually-hidden">
          {gate.approve.reason ?? ''}
        </span>
      </div>
      <div className="review-doc__notice">{notice}</div>
      {problems.length > 0 ? (
        // Quiet, bounded and local: each copy problem keeps its own Retry.
        <div className="review-doc__problems">{problems}</div>
      ) : null}
    </footer>
  );
}
