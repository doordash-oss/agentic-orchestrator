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
 * Pure lane classification: every feature maps to exactly one of six lanes,
 * which the feature list's three status groups build on (sidebar/
 * sidebarGroups.ts) without re-deriving dashboard rules. Builds strictly on top of
 * featureView.ts's dashboard classification — it never duplicates the
 * intervention/active status logic that already lives there.
 */
import type { FeatureSnapshot } from '../../../shared/ipc';
import { ACTIVE_STATUSES, dashboardState } from './featureView';

export type Lane = 'failed' | 'waiting' | 'running' | 'at-rest' | 'published' | 'done';

/**
 * True when the active child pass is itself running work. Mirrors
 * dashboardState's child branch: a pass that owns an error arrives on the
 * snapshot's owned-error list and classifies through it, and a pass that
 * hasn't started yet (`Created`) is not "running" — only a pass mid-flight
 * is.
 */
function childIsRunning(snapshot: FeatureSnapshot): boolean {
  const child = snapshot.activeChild;
  if (child === undefined) return false;
  if (child.status === 'Created') return false;
  return true;
}

/**
 * Classifies a single feature into exactly one Bench lane. Precedence
 * (first match wins):
 *
 * 1. `failed` ("Failed") — the snapshot's owned-error projection carries a
 *    blocking-class entry: the feature or its active child pass owns an
 *    error that stopped work. Status strings never classify this lane.
 * 2. `waiting` ("Waiting on you") — dashboardState's intervention bucket (a
 *    needs_action owned error, or the status-driven pauses that are not
 *    errors: Interrupted, `*NeedsReview`).
 * 3. `running` — a top-level status in ACTIVE_STATUSES, durable setup
 *    still running, or an active child pass genuinely in flight. This is
 *    checked before the Published/Done checks below, so a Published
 *    parent with a running refactor/rebase pass classifies as Running, not
 *    Published.
 * 4. `published` — status is exactly `Published` (and nothing above matched).
 * 5. `done` — status is exactly `Done` (and nothing above matched).
 * 6. `at-rest` — everything else (CodeReady, Created, the `*Ready` statuses,
 *    and any other non-active, non-terminal status).
 */
export function classifyLane(snapshot: FeatureSnapshot): Lane {
  if (snapshot.errors.some((entry) => entry.error.class === 'blocking')) {
    return 'failed';
  }
  if (dashboardState(snapshot).bucket === 'intervention') {
    return 'waiting';
  }
  if (
    ACTIVE_STATUSES.has(snapshot.status) ||
    snapshot.setup?.status === 'running' ||
    childIsRunning(snapshot)
  ) {
    return 'running';
  }
  if (snapshot.status === 'Published') return 'published';
  if (snapshot.status === 'Done') return 'done';
  return 'at-rest';
}
