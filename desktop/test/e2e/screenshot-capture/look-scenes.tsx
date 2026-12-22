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
 * Pick a look in the real cockpit, inside the app's shell frame. The mockups
 * are drawn here so the scene needs no files; a spec that wants its own
 * pictures puts data URLs in `window.lookPictures`, keyed `A/screen`.
 *
 * Query parameters: `screens` (1–4), `shape` (phone or desktop), `round`,
 * `earlier` (the option picked before a rewind) and `state`: `ready`,
 * `loading`, `unavailable` (the round can't be read), `broken` (one picture
 * fails), `conflict` or `rejected` (what a decision answers).
 */
import React from 'react';
import { FeatureCockpit } from '../../../src/renderer/src/features/FeatureCockpit';
import { emptyAttentionDrafts } from '../../../src/renderer/src/features/AttentionInbox';
import { currentResult } from '../../../src/renderer/src/features/attention/attentionRead';
import type { FeatureSnapshot, Look, LookImage, LookOptionId } from '../../../src/shared/ipc';

const FEATURE_ID = 'abcd1234ef567890';

const SNAPSHOT = {
  id: FEATURE_ID,
  name: 'Trip planner',
  slug: 'trip-planner',
  status: 'LookNeedsReview',
  currentPhase: 'Design',
  pipeline: 'large',
  repos: ['harbour-app'],
  createdAt: '2026-07-14T10:00:00Z',
  activeRun: 1,
  warnings: [],
  errors: [],
  setup: {
    status: 'done',
    attempt: 1,
    tasks: [
      {
        key: 'worktree:harbour-app',
        kind: 'worktree',
        label: 'Worktree',
        repo: 'harbour-app',
        status: 'done',
        branch: 'feature/trip-planner-a3af90438afa8316',
        attempt: 1,
      },
    ],
  },
  actions: [{ id: 'cleanup', enabled: true, disabledReasons: [] }],
} as unknown as FeatureSnapshot;

const SCREENS = [
  { id: 'plan', name: 'Plan' },
  { id: 'helm', name: 'At the helm' },
  { id: 'log', name: 'Trip log' },
  { id: 'settings', name: 'Boat settings' },
];

const OPTIONS: Look['options'] = [
  { id: 'A', summary: 'Map first: the chart fills the screen and the plan slides over it.' },
  { id: 'B', summary: 'One clear answer at the top, with the reasons underneath.' },
  { id: 'C', summary: 'A timeline of the day, with weather and fuel along it.' },
];

const PALETTES: Readonly<Record<LookOptionId, readonly [string, string, string]>> = {
  A: ['#e9f1f4', '#0e4a5c', '#f08a4b'],
  B: ['#fbf7ef', '#2d2a26', '#3f7d58'],
  C: ['#101722', '#e8edf5', '#7db4ff'],
};

/** A plain drawing with enough structure to judge size and cropping. */
function drawMockup(option: LookOptionId, name: string, phone: boolean): LookImage {
  const canvas = document.createElement('canvas');
  canvas.width = phone ? 786 : 1440;
  canvas.height = phone ? 1704 : 900;
  const pen = canvas.getContext('2d');
  if (pen === null) throw new Error('no 2d context');
  const [paper, ink, accent] = PALETTES[option];
  pen.fillStyle = paper;
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.fillStyle = ink;
  pen.font = '600 64px system-ui, sans-serif';
  pen.fillText(name, 56, 150);
  pen.fillStyle = accent;
  pen.fillRect(56, 210, canvas.width - 112, canvas.height * 0.28);
  pen.fillStyle = ink;
  pen.globalAlpha = 0.55;
  for (let y = canvas.height * 0.28 + 270; y < canvas.height - 180; y += 90) {
    pen.fillRect(56, y, (canvas.width - 112) * (y % 180 < 90 ? 0.9 : 0.6), 28);
  }
  pen.globalAlpha = 1;
  pen.fillRect(56, canvas.height - 130, canvas.width - 112, 80);
  return { url: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
}

/** Rebinds the feature and look preload calls. */
export function installLookFixture(): void {
  const params = new URLSearchParams(window.location.search);
  const state = params.get('state') ?? 'ready';
  const round = Number(params.get('round') ?? '1');
  const earlier = params.get('earlier') as LookOptionId | null;
  const phone = params.get('shape') !== 'desktop';
  const look: Look = {
    featureId: FEATURE_ID,
    runNumber: 1,
    state: 'ready',
    round,
    screens: SCREENS.slice(0, Number(params.get('screens') ?? '2')),
    options: OPTIONS,
    ...(earlier === null
      ? round > 1
        ? { notes: 'Warmer colours, and make the departure time easier to read.' }
        : {}
      : { option: earlier, notes: 'Keep the big departure time.' }),
  };
  const api = window.agentico as unknown as Record<string, unknown>;
  const failure = () => Promise.reject(new Error('The runtime could not be reached.'));
  let current = look;
  let brokenOnce = false;
  api['getFeature'] = () => Promise.resolve(SNAPSHOT);
  api['readLook'] = () =>
    state === 'loading'
      ? new Promise(() => undefined)
      : state === 'unavailable'
        ? failure()
        : Promise.resolve(current);
  api['readLookImage'] = (request: { option: LookOptionId; screen: string }) => {
    if (state === 'broken' && request.option === 'B' && !brokenOnce) {
      brokenOnce = true;
      return failure();
    }
    const key = `${request.option}/${request.screen}`;
    const provided = (window as unknown as { lookPictures?: Record<string, LookImage> })
      .lookPictures?.[key];
    const name = look.screens.find((screen) => screen.id === request.screen)?.name ?? '';
    return Promise.resolve(provided ?? drawMockup(request.option, name, phone));
  };
  api['decideLook'] = () => {
    if (state === 'rejected') return failure();
    if (state !== 'conflict') return Promise.resolve({ type: 'saved' });
    current = { ...look, round: round + 1 };
    return Promise.resolve({ type: 'conflict' });
  };
}

export function LookScene(): React.ReactElement {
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
              titleHint="Trip planner"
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
