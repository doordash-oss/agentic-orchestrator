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
 * Quiet workspace-level recovery for review drafts that outlived their
 * surface: a disk problem (the latest text only in memory, or a retired copy
 * still on disk) with a local Retry, and a draft whose review closed
 * elsewhere or whose feature was deleted with a link to its read-only text.
 * Notices belong to one server and never take focus; a review that is
 * mounted shows its own problems instead. Nothing here saves to the server,
 * revives a feature, applies text elsewhere or navigates.
 */
import { useEffect, useRef, useState } from 'react';
import { DEFAULT_RUNTIME_ID } from '../../../../shared/ipc';
import { useConnectionState } from '../../hooks';
import { useMarkClosedReviews, useReviewEdits, useReviewEditsVersion } from './reviewEditSession';
import type { ReviewEdit, ReviewEditProblem } from './reviewEditStore';

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** The plain sentence naming the review and what happened to its draft. */
export function reviewProblemSentence(problem: Pick<ReviewEditProblem, 'kind' | 'label'>): string {
  return problem.kind === 'write'
    ? `Your draft for ${problem.label} is only in memory — saving it to disk failed.`
    : `An old copy of your draft for ${problem.label} is still on disk — removing it failed.`;
}

function orphanSentence(edit: ReviewEdit): string {
  return edit.orphan === 'deleted'
    ? `Your unsaved draft for ${edit.label} is kept — its feature was deleted.`
    : `Your unsaved draft for ${edit.label} is kept — the review closed elsewhere.`;
}

/** Read-only preserved text with its caret, and Copy. No other action applies. */
function PreservedDraftDialog({ edit, onClose }: { edit: ReviewEdit; onClose(): void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<string>('');
  const titleId = `preserved-draft-${edit.id.replace(/[^\w-]/g, '-')}`;

  useEffect(() => {
    const returnTarget =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const area = textRef.current;
    if (area !== null) {
      area.focus({ preventScroll: true });
      if (edit.selection !== null) {
        const start = Math.min(edit.selection.start, edit.selection.end);
        const end = Math.max(edit.selection.start, edit.selection.end);
        area.setSelectionRange(
          start,
          end,
          edit.selection.start > edit.selection.end ? 'backward' : 'forward',
        );
      }
    }
    const dialog = dialogRef.current;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || dialog === null) return;
      const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      returnTarget?.focus({ preventScroll: true });
    };
  }, [edit, onClose]);

  const copy = (): void => {
    void window.agentico
      .writeClipboardText(edit.text)
      .then((result) => setCopied(result.ok ? 'Copied.' : 'Could not copy the draft.'))
      .catch(() => setCopied('Could not copy the draft.'));
  };

  return (
    <div className="review-feedback-detail__backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        className="review-feedback-detail"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="review-feedback-detail__header">
          <div>
            <span className="review-feedback-detail__eyebrow">Read-only copy</span>
            <h3 id={titleId} className="review-feedback-detail__title">
              Unsaved draft for {edit.label}
            </h3>
          </div>
          <button type="button" className="review-feedback-detail__close" onClick={onClose}>
            Close
          </button>
        </header>
        <div className="review-feedback-detail__content">
          <textarea
            ref={textRef}
            className="review-surface__preserved-text"
            aria-label={`Unsaved draft for ${edit.label}`}
            readOnly
            value={edit.text}
          />
          <p role="status">{copied}</p>
          <button type="button" onClick={copy}>
            Copy
          </button>
        </div>
      </div>
    </div>
  );
}

export function ReviewDraftNotices({
  serverKey,
  activeFeatureId,
}: {
  serverKey: string;
  /** The feature shown on this server, or null on the Supervisor page. */
  activeFeatureId: string | null;
}) {
  const store = useReviewEdits();
  useReviewEditsVersion(store);
  const [viewing, setViewing] = useState<string | null>(null);

  const problems = store.problems(serverKey).filter((problem) => !store.isMounted(problem.key));
  const orphans = store
    .orphans(serverKey)
    .filter((edit) =>
      edit.orphan === 'deleted'
        ? activeFeatureId === null
        : activeFeatureId === edit.destinationFeatureId,
    );
  const viewed = viewing === null ? null : store.get(viewing);

  if (problems.length === 0 && orphans.length === 0 && viewed === null) return null;
  return (
    <>
      {problems.map((problem) => {
        const textId = `review-draft-problem-${problem.id.replace(/[^\w-]/g, '-')}`;
        return (
          <div key={`p:${problem.id}`} className="history-notice" role="status">
            <p id={textId} className="history-notice__text">
              {reviewProblemSentence(problem)}
            </p>
            <button
              type="button"
              className="history-notice__dismiss"
              aria-describedby={textId}
              onClick={() => void store.retry(problem.id)}
            >
              Retry
            </button>
          </div>
        );
      })}
      {orphans.map((edit) => {
        const textId = `review-draft-orphan-${edit.id.replace(/[^\w-]/g, '-')}`;
        return (
          <div key={`o:${edit.id}`} className="history-notice" role="status">
            <p id={textId} className="history-notice__text">
              {orphanSentence(edit)}
            </p>
            <button
              type="button"
              className="history-notice__dismiss"
              aria-describedby={textId}
              onClick={() => setViewing(edit.id)}
            >
              View draft
            </button>
            <button
              type="button"
              className="history-notice__dismiss"
              aria-describedby={textId}
              onClick={() => void store.dismiss(edit.id)}
            >
              Dismiss
            </button>
          </div>
        );
      })}
      {viewed !== null ? (
        <PreservedDraftDialog edit={viewed} onClose={() => setViewing(null)} />
      ) : null}
    </>
  );
}

/**
 * Rendered where a feature's (or child's) loaded state shows it no longer
 * waits for review: its unsaved review text becomes a preserved copy.
 */
export function ReviewClosedMarker({ featureId }: { featureId: string }): null {
  const connection = useConnectionState();
  useMarkClosedReviews(connection.serverKey ?? DEFAULT_RUNTIME_ID, featureId, false);
  return null;
}
