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

/** Restore a refactor draft with changes that require parent consent. */
import React from 'react';
import type { FeatureConfigSnapshot, FeatureSnapshot } from '../../../src/shared/ipc';
import { RefactorLauncher } from '../../../src/renderer/src/features/refactor/RefactorLauncher';
import { saveRefactorDraft } from '../../../src/renderer/src/features/refactor/refactorDraft';
import { parentShared } from '../../../src/renderer/src/features/refactor/refactorShared';

const SERVER = 'local';
const FEATURE_ID = 'abcd1234ef567890';
const RUN = 3;

const CONFIG: FeatureConfigSnapshot = {
  featureId: FEATURE_ID,
  current: {
    pipeline: 'large',
    inquireness: 'medium',
    models: { planning: 'demo:planner' },
    effort: { planning: 'high' },
    checkpoints: {
      inquiryReview: true,
      researchReview: false,
      designReview: false,
      roadmapReview: true,
      phasePlanReview: true,
      manualPublish: true,
      draftPublish: false,
    },
  },
  defaults: {
    pipeline: 'large',
    inquireness: 'medium',
    models: { planning: 'demo:planner' },
    effort: { planning: 'high' },
    checkpoints: {
      inquiryReview: true,
      researchReview: false,
      designReview: false,
      roadmapReview: true,
      phasePlanReview: true,
      manualPublish: true,
      draftPublish: false,
    },
  },
  manualPublishAvailable: true,
} as unknown as FeatureConfigSnapshot;

function parent(): FeatureSnapshot {
  return {
    id: FEATURE_ID,
    name: 'Search revamp with a deliberately long name to test wrapping',
    slug: 'search-revamp',
    status: 'Published',
    currentPhase: 'Done',
    pipeline: 'large',
    description: 'Rank search results by recency and relevance.',
    repos: ['search-api', 'web-console', 'ranker'],
    createdAt: '2026-12-10T10:00:00Z',
    activeRun: RUN,
    riskLevel: 'medium',
    exitCriteria: 'Search results rank by recency and relevance.',
    actions: [{ id: 'refactor', enabled: true, disabledReasons: [] }],
  } as unknown as FeatureSnapshot;
}

export function installPassesFixture(): void {
  const api = window.agentico as unknown as Record<string, unknown>;
  const shown = parent();
  api['getFeature'] = () => Promise.resolve(shown);
  api['getFeatureConfig'] = () => Promise.resolve(CONFIG);
  const baseline = parentShared(CONFIG, shown);
  // A restored session draft opens on Review with three shared changes.
  saveRefactorDraft(SERVER, FEATURE_ID, RUN, {
    stepIndex: 2,
    name: 'Extract the ranking engine into its own module',
    description: 'Move ranking out of the request handler; keep behavior identical.',
    images: [],
    attachments: [],
    imageUploads: [],
    attachmentUploads: [],
    repositoryFiles: [],
    pipeline: 'large',
    values: { ...baseline, risk: 'high', inquireness: 'high', 'gate.manualPublish': 'off' },
    baseline,
    autoStart: true,
  });
}

export function PassesScene(): React.ReactElement {
  const shown = parent();
  return (
    <div className="app-frame" style={{ height: '100vh' }}>
      <div className="cockpit__modal-overlay">
        <div
          className="cockpit__modal"
          role="dialog"
          aria-modal="true"
          aria-label="Start refactor"
          tabIndex={-1}
        >
          <header className="cockpit__modal-header">
            <h3>Start refactor</h3>
            <button type="button" className="cockpit__modal-close">
              Close
            </button>
          </header>
          <div className="cockpit__modal-body">
            <RefactorLauncher
              featureId={FEATURE_ID}
              snapshot={shown}
              serverKey={SERVER}
              onCancel={() => undefined}
              onDispatched={() => undefined}
              onOpenPass={() => undefined}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
