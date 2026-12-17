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

import { useEffect, useId, useRef } from 'react';
import { useModalDismiss } from '../../components/useModalDismiss';

/**
 * One explicit choice before text is lost: the document is named, the text
 * that goes is shown, and Cancel holds focus first. Escape, the backdrop
 * and Cancel all keep both versions. Cancel holds focus, so a held or
 * repeated key lands there; the confirm button ignores key repeats and the
 * second click of a double click, so the gesture that opened the dialog
 * can never also confirm it.
 */
export function ConfirmLossDialog({
  title,
  documentName,
  consequence,
  lostLabel,
  lostText,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  title: string;
  documentName: string;
  /** What happens, in plain words. */
  consequence: string;
  /** Names the text shown below, e.g. "Local text that will be removed". */
  lostLabel: string;
  lostText: string;
  confirmLabel: string;
  onConfirm(): void;
  onCancel(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  useModalDismiss(ref, onCancel, true);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  const lines = lostText === '' ? 0 : lostText.split('\n').length;
  return (
    <div className="review-doc__confirm-backdrop" onClick={onCancel}>
      <div
        ref={ref}
        className="review-doc__confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={titleId}>{title}</h2>
        <div id={bodyId}>
          <p>
            <span className="review-doc__confirm-doc">{documentName}</span>. {consequence}
          </p>
          <p className="review-doc__confirm-lost-label">
            {lostLabel} ({lines === 1 ? '1 line' : `${lines} lines`}):
          </p>
        </div>
        <pre className="review-doc__confirm-lost" tabIndex={0} aria-label={lostLabel}>
          {lostText}
        </pre>
        <div className="review-doc__confirm-actions">
          <button className="review-doc__button" ref={cancelRef} type="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="review-doc__button"
            data-tone="danger"
            onClick={(event) => {
              if (event.detail > 1) return;
              onConfirm();
            }}
            onKeyDown={(event) => {
              if (event.repeat && (event.key === 'Enter' || event.key === ' '))
                event.preventDefault();
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
