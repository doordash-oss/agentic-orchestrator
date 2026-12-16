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
 * A plan review in the real cockpit, inside the app's shell frame: the
 * feature header, phase rail, stage tabs and the review document with its
 * decision strip. A draft containing "invalid" fails validation with two
 * findings, so specs can check the strip's reason, count and actions.
 */
import React from 'react';
import { FeatureCockpit } from '../../../src/renderer/src/features/FeatureCockpit';
import { emptyAttentionDrafts } from '../../../src/renderer/src/features/AttentionInbox';
import { currentResult } from '../../../src/renderer/src/features/attention/attentionRead';
import type { FeatureSnapshot, ReviewSession, ReviewValidation } from '../../../src/shared/ipc';

const FEATURE_ID = 'abcd1234ef567890';

const PLAN = [
  '# Release plan',
  '',
  '## Overview',
  '',
  'Ship the conflict-safe planning review with recoverable drafts.',
  '',
  '## Tasks',
  '',
  ...Array.from({ length: 8 }, (_, index) => [
    `### Task ${String(index + 1)}: Preserve explicit review decisions, part ${String(index + 1)}`,
    '',
    '**Repo:** review-lab',
    '',
    '#### What to build',
    '',
    'Keep locally edited planning drafts recoverable and revision checked so a reviewer never loses text.',
    '',
    '#### Acceptance criteria',
    '',
    '- [ ] A reviewer can save an explicit draft revision.',
    '',
  ]).flat(),
].join('\n');

const SNAPSHOT = {
  id: FEATURE_ID,
  name: 'Release plan',
  slug: 'release-plan',
  status: 'PlanNeedsReview',
  currentPhase: 'Implement',
  pipeline: 'large',
  repos: ['review-lab'],
  createdAt: '2026-07-14T10:00:00Z',
  activeRun: 1,
  warnings: [],
  errors: [],
  setup: {
    status: 'done',
    attempt: 1,
    tasks: [
      {
        key: 'worktree:review-lab',
        kind: 'worktree',
        label: 'Worktree',
        repo: 'review-lab',
        status: 'done',
        branch: 'feature/release-plan-a3af90438afa8316',
        attempt: 1,
      },
    ],
  },
  actions: [{ id: 'cleanup', enabled: true, disabledReasons: [] }],
} as unknown as FeatureSnapshot;

function session(text: string, revision: string): ReviewSession {
  return {
    featureId: FEATURE_ID,
    reviewId: 'review-plan-1',
    reviewMode: 'plan',
    targetPhase: 'implement',
    runNumber: 1,
    artifactId: 'plan',
    text,
    draftRevision: revision,
    sourceRevision: 'rev-1',
    canIterate: true,
  };
}

/** Rebinds the feature and review preload calls for the plan review. */
export function installReviewDocumentFixture(): void {
  const api = window.agentico as unknown as Record<string, unknown>;
  const current = session(PLAN, 'rev-1');
  api['getFeature'] = () => Promise.resolve(SNAPSHOT);
  api['openReview'] = () => Promise.resolve(current);
  api['readReview'] = () => Promise.resolve(current);
  // `?variant=recovered` reopens with a local copy left from a previous session.
  const recovered = new URLSearchParams(window.location.search).get('variant') === 'recovered';
  api['loadLocalReviewDraft'] = () =>
    Promise.resolve(
      recovered
        ? {
            runtimeId: 'capture',
            featureId: FEATURE_ID,
            reviewId: current.reviewId,
            baseDraftRevision: current.draftRevision,
            text: `${PLAN}\nRecovered after relaunch.\n`,
            savedAt: '2026-07-14T10:05:00Z',
          }
        : null,
    );
  api['saveLocalReviewDraft'] = (request: { text: string }) =>
    Promise.resolve({
      runtimeId: 'capture',
      featureId: FEATURE_ID,
      reviewId: current.reviewId,
      baseDraftRevision: current.draftRevision,
      text: request.text,
      savedAt: '2026-07-14T10:05:00Z',
    });
  api['discardLocalReviewDraft'] = () => Promise.resolve(true);
  api['validateReview'] = (request: { text: string }): Promise<ReviewValidation> => {
    const invalid = request.text.includes('invalid');
    return Promise.resolve({
      applicable: true,
      valid: !invalid,
      revision: current.draftRevision,
      findings: invalid
        ? [
            {
              code: 'missing-tasks',
              message:
                'The plan has no task sections. Add at least one "### Task" heading with a repository and acceptance criteria.',
            },
            {
              code: 'missing-overview',
              message: 'The plan has no Overview section.',
            },
          ]
        : [],
    });
  };
}

export function ReviewDocumentScene(): React.ReactElement {
  const [drafts, setDrafts] = React.useState(emptyAttentionDrafts);
  return (
    <div className="app-frame">
      <div className="workspace" data-sidebar-collapsed="true">
        <div className="content-column">
          {/* The real toolbar wraps to two rows below 600 px. */}
          <header
            className="toolbar"
            aria-hidden="true"
            style={{ minHeight: window.innerWidth < 600 ? 76 : 52 }}
          />
          <div className="content-pane content-pane--flush">
            <FeatureCockpit
              featureId={FEATURE_ID}
              titleHint="Release plan"
              onClose={() => undefined}
              onLoadedName={() => undefined}
              onSelectRun={() => undefined}
              attentionItems={[]}
              refreshAttention={() => Promise.resolve(currentResult([]))}
              attentionDrafts={drafts}
              setAttentionDrafts={setDrafts}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
