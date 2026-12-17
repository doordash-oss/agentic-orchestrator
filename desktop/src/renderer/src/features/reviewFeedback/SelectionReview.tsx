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
 * Every comment selected when the review opened, grouped by repository in
 * the server's order, regardless of the feed's scope and filters. Rows are
 * fixed for the visit: unchecking a row keeps it here so it can be
 * reselected, and each row shows where its choice stands against the draft.
 * It replaces the feed in place rather than stacking another dialog.
 */
import { useEffect, useMemo, useRef } from 'react';
import { ReviewFeedbackCard, type SelectionSaveState } from './ReviewFeedbackCard';
import type {
  ReviewFeedbackDraftCommentView,
  ReviewFeedbackDraftRepoGroup,
} from './reviewFeedbackDraftApi';

interface SelectionReviewProps {
  repos: ReviewFeedbackDraftRepoGroup[];
  /** References captured when the review opened. */
  rows: ReadonlySet<string>;
  selectedCount: number;
  selectedOf(comment: ReviewFeedbackDraftCommentView): boolean;
  saveStateOf(comment: ReviewFeedbackDraftCommentView): SelectionSaveState;
  selectionDisabled: boolean;
  onToggle(comment: ReviewFeedbackDraftCommentView, checked: boolean): void;
  onOpen(comment: ReviewFeedbackDraftCommentView): void;
  onClose(): void;
}

export function SelectionReview({
  repos,
  rows,
  selectedCount,
  selectedOf,
  saveStateOf,
  selectionDisabled,
  onToggle,
  onOpen,
  onClose,
}: SelectionReviewProps): React.ReactElement {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);
  const groups = useMemo(
    () =>
      repos
        .map((group) => ({
          repo: group.repo,
          comments: group.comments.filter((comment) => rows.has(comment.stableRef)),
        }))
        .filter((group) => group.comments.length > 0),
    [repos, rows],
  );
  return (
    <section
      className="review-feedback-selection"
      aria-label="Selected comments"
      aria-describedby="review-feedback-selection-summary"
    >
      <header className="review-feedback-selection__header">
        <button type="button" className="review-feedback-selection__back" onClick={onClose}>
          Back to feedback
        </button>
        <h3 ref={headingRef} tabIndex={-1} className="review-feedback-selection__title">
          Selected comments
        </h3>
        <p id="review-feedback-selection-summary" className="review-feedback-selection__summary">
          {selectedCount} selected across all repositories. Unchecked rows stay here until you go
          back, so you can reselect them.
        </p>
      </header>
      {groups.length === 0 ? (
        <p className="review-feedback-selection__empty" role="status">
          No comments were selected.
        </p>
      ) : null}
      {groups.map((group) => (
        <section key={group.repo} className="review-feedback-section" aria-label={group.repo}>
          <header className="review-feedback-section__header">
            <h4 className="review-feedback-section__title">{group.repo}</h4>
            <span className="review-feedback-section__ledger">
              {group.comments.filter(selectedOf).length} of {group.comments.length} still selected
            </span>
          </header>
          {group.comments.map((comment) => (
            <ReviewFeedbackCard
              key={comment.stableRef}
              comment={comment}
              checked={selectedOf(comment)}
              saveState={saveStateOf(comment)}
              showSaved
              disabled={selectionDisabled}
              onToggle={onToggle}
              onOpen={onOpen}
            />
          ))}
        </section>
      ))}
    </section>
  );
}
