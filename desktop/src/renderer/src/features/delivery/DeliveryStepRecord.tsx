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
 * The read-only record of one completed delivery step: its scope, the result
 * per repository and the evidence it left. It never offers an action, even
 * when the same repositories have new work since — later work belongs to
 * the summary's own "Publish updates" and "Merge updates".
 *
 * A record from this session shows when it was confirmed. A record rebuilt
 * after relaunch states only what the server still reports and names what it
 * cannot know.
 */
import type { MouseEvent } from 'react';
import type { CompletedStep } from './deliverySummaryModel';
import { pullRequestLabel } from './deliverySummaryModel';

export interface DeliveryStepRecordProps {
  step: CompletedStep;
  /** Opens a pull request through the app's safe external opener. */
  onOpenPullRequest(url: string): void;
}

const MARK: Readonly<Record<CompletedStep['repos'][number]['tone'], string>> = {
  ok: '✓',
  bad: '✕',
  attention: '●',
  muted: '–',
};

export function DeliveryStepRecord({
  step,
  onOpenPullRequest,
}: DeliveryStepRecordProps): React.ReactElement {
  const titleId = `${step.id}-title`;
  return (
    <section
      id={step.id}
      className="delivery-step-record"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-source={step.source}
    >
      <h4 className="delivery-step-record__title" id={titleId}>
        {step.title} — record
      </h4>
      <p className="delivery-step-record__summary">{step.summary}</p>
      <p className="delivery-step-record__meta">
        {step.confirmedAt === undefined ? (
          'Rebuilt from what the server reports now.'
        ) : (
          <>
            Confirmed <time dateTime={step.confirmedAt}>{formatTime(step.confirmedAt)}</time> in
            this session.
          </>
        )}
      </p>
      {step.repos.length === 0 ? null : (
        <ul className="delivery-step-record__repos" aria-label="Repositories in this step">
          {step.repos.map((repo) => (
            <li key={repo.repo} className="delivery-step-record__repo" data-tone={repo.tone}>
              <span className="delivery-step-record__glyph" aria-hidden="true">
                {MARK[repo.tone]}
              </span>
              <code className="delivery-step-record__name">{repo.repo}</code>
              <span>{repo.result}</span>
              {repo.prUrl === undefined ? null : (
                <a
                  className="delivery-summary__link"
                  href={repo.prUrl}
                  onClick={(event: MouseEvent<HTMLAnchorElement>) => {
                    event.preventDefault();
                    onOpenPullRequest(repo.prUrl!);
                  }}
                >
                  Pull request {pullRequestLabel(repo.prUrl)}
                  <span aria-hidden="true"> ↗</span>
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {step.gaps.length === 0 ? null : (
        <ul className="delivery-step-record__gaps" aria-label="Not recorded">
          {step.gaps.map((gap) => (
            <li key={gap}>{gap}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
