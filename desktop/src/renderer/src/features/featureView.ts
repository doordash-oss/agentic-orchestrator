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
 * Pure presentation logic for the feature creation flow and cockpit. All
 * inputs are the strict renderer-facing views; nothing here talks to the
 * preload API or stores state.
 */
import type { FeatureSnapshot, OwnedError } from '../../../shared/ipc';
import { ERROR_CLASS_LABELS, LOOK_NEEDS_REVIEW_STATUS, PICK_A_LOOK } from '../../../shared/ipc';
import type { ErrorSurfaceAction } from '../components/ErrorSurface';
import { UNAVAILABLE_ACTION_REASON, catalogueReasonCopy } from '../../../shared/commands';

type DashboardBucket = 'intervention' | 'active' | 'startable' | 'inactive';
type DashboardTone = 'danger' | 'attention' | 'active' | 'ready' | 'quiet';

interface DashboardState {
  bucket: DashboardBucket;
  label: string;
  tone: DashboardTone;
}

const STATUS_LABELS: Readonly<Record<string, string>> = {
  CodeReady: 'Code ready',
  [LOOK_NEEDS_REVIEW_STATUS]: PICK_A_LOOK,
  SettingUpWorktrees: 'Setting up worktrees',
};

/** User-facing copy for the server's stable enum spelling. */
export function displayStatusLabel(status: string): string {
  const known = STATUS_LABELS[status];
  if (known !== undefined) return known;

  const words = status
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return words.length === 0 ? status : words[0] + words.slice(1).toLocaleLowerCase();
}

/** Replaces stable server status tokens when they appear inside explanatory copy. */
export function displayFeatureMessage(message: string): string {
  return Object.entries(STATUS_LABELS).reduce(
    (copy, [status, label]) => copy.replaceAll(status, label),
    message,
  );
}

/** Top-level statuses that represent actively executing phase work. */
export const ACTIVE_STATUSES = new Set([
  'SettingUpWorktrees',
  'Inquiring',
  'Researching',
  'Designing',
  'Planning',
  'Implementing',
  'Reviewing',
  'FinalReviewing',
]);

const BUCKET_ORDER: Record<DashboardBucket, number> = {
  intervention: 0,
  active: 1,
  startable: 2,
  inactive: 3,
};

/**
 * The highest-severity owned error on a snapshot: a blocking entry wins over
 * every needs_action entry regardless of list order. Warnings never ride the
 * owned-error list, so the return value is always a presence-class error or
 * undefined.
 */
export function highestSeverityError(errors: readonly OwnedError[]): OwnedError | undefined {
  let needsAction: OwnedError | undefined;
  for (const entry of errors) {
    if (entry.error.class === 'blocking') return entry;
    if (entry.error.class === 'needs_action' && needsAction === undefined) {
      needsAction = entry;
    }
  }
  return needsAction;
}

/** The intervention state derived from a snapshot's highest-severity owned error. */
function errorIntervention(entry: OwnedError): DashboardState {
  if (entry.error.class === 'blocking') {
    return { bucket: 'intervention', label: ERROR_CLASS_LABELS.blocking, tone: 'danger' };
  }
  return { bucket: 'intervention', label: ERROR_CLASS_LABELS.needs_action, tone: 'attention' };
}

/** Human state and priority derived from the owned-error projection and catalogue only. */
export function dashboardState(snapshot: FeatureSnapshot): DashboardState {
  const child = snapshot.activeChild;
  const entry = highestSeverityError(snapshot.errors);
  if (entry !== undefined) {
    // Presence comes from the owned-error projection, never from status
    // strings: a blocking error (the feature's or the active child's) reads
    // "Failed", a needs_action one reads "Needs your action".
    return errorIntervention(entry);
  }
  if (child !== undefined) {
    // A pass launched without auto-start hasn't run anything yet; a live
    // "Refactoring" badge would claim work that never began.
    if (child.status === 'Created') {
      return { bucket: 'startable', label: 'Pass ready to start', tone: 'ready' };
    }
    return { bucket: 'active', label: 'Refactoring', tone: 'active' };
  }
  if (snapshot.status === 'Interrupted') {
    return { bucket: 'intervention', label: 'Interrupted', tone: 'attention' };
  }
  if (snapshot.status === LOOK_NEEDS_REVIEW_STATUS) {
    return { bucket: 'intervention', label: PICK_A_LOOK, tone: 'attention' };
  }
  if (snapshot.status.endsWith('NeedsReview')) {
    return { bucket: 'intervention', label: 'Review needed', tone: 'attention' };
  }
  if (ACTIVE_STATUSES.has(snapshot.status) || snapshot.setup?.status === 'running') {
    return { bucket: 'active', label: 'Active', tone: 'active' };
  }
  if (actionById(snapshot, 'start')?.enabled === true) {
    return { bucket: 'startable', label: 'Ready to start', tone: 'ready' };
  }
  return { bucket: 'inactive', label: 'Inactive', tone: 'quiet' };
}

/** Stable deterministic sort; input order is never mutated. */
export function orderDashboardFeatures(features: readonly FeatureSnapshot[]): FeatureSnapshot[] {
  return features
    .map((feature, index) => ({ feature, index }))
    .sort((left, right) => {
      const bucketDelta =
        BUCKET_ORDER[dashboardState(left.feature).bucket] -
        BUCKET_ORDER[dashboardState(right.feature).bucket];
      if (bucketDelta !== 0) {
        return bucketDelta;
      }
      const createdDelta = Date.parse(right.feature.createdAt) - Date.parse(left.feature.createdAt);
      if (Number.isFinite(createdDelta) && createdDelta !== 0) {
        return createdDelta;
      }
      const idDelta = left.feature.id.localeCompare(right.feature.id);
      return idDelta === 0 ? left.index - right.index : idDelta;
    })
    .map(({ feature }) => feature);
}

export interface SpineStage {
  id: string;
  label: string;
}

/** Phase order per pipeline profile (internal/feature/pipeline.go). */
const MEDIUM_PHASES = ['Plan', 'Implement', 'Review', 'Publish'] as const;
const FULL_PHASES = [
  'Inquire',
  'Research',
  'Design',
  'Plan',
  'Implement',
  'Review',
  'Publish',
] as const;

/** The cockpit spine: durable setup first, then the profile's phases. */
export function spineStages(pipeline: string | undefined): SpineStage[] {
  const phases = pipeline === 'medium' ? MEDIUM_PHASES : FULL_PHASES;
  return [
    { id: 'setup', label: 'Setup' },
    ...phases.map((label) => ({ id: label.toLowerCase().replace(/\s+/g, '-'), label })),
  ];
}

/**
 * Renders known storage phase ids with the same vocabulary as the cockpit
 * spine. Unknown values are retained verbatim: this helper also receives
 * artifact metadata, where title-casing an identifier would corrupt it.
 */
export function displayPhaseLabel(phase: string): string {
  const normalized = phase
    .trim()
    .toLocaleLowerCase()
    .replace(/[_\s]+/g, '-');
  return (
    spineStages('large').find((stage) => stage.id === normalized)?.label ??
    OTHER_PHASE_LABELS[normalized] ??
    phase
  );
}

/**
 * Recorded phase tags that are not stops on the spine: Pick a look, a step of
 * Design, and phases no profile schedules any more that older runs still record.
 */
const OTHER_PHASE_LABELS: Readonly<Record<string, string>> = {
  look: PICK_A_LOOK,
  'knowledge-base': 'Knowledge Base',
  knowledgebase: 'Knowledge Base',
};

/**
 * Where the needle points: on Setup until durable setup completes, on the
 * next upcoming phase once the feature is Created and startable, and on the
 * server-reported current phase after later-phase work begins.
 */
export function spineActiveIndex(snapshot: FeatureSnapshot, stages: SpineStage[]): number {
  const setupIncomplete = snapshot.setup !== undefined && snapshot.setup.status !== 'done';
  if (setupIncomplete || snapshot.status === 'SettingUpWorktrees') {
    return 0;
  }
  if (snapshot.status === 'Created') {
    return Math.min(1, stages.length - 1);
  }
  return spineActiveIndexForPhase(snapshot.currentPhase, stages);
}

/** Maps a server phase label to the shared cockpit spine. */
export function spineActiveIndexForPhase(
  currentPhase: string,
  stages: readonly SpineStage[],
): number {
  const label =
    currentPhase === 'Final Review' ? 'Review' : currentPhase === 'Look' ? 'Design' : currentPhase;
  const normalizedLabel = label.trim().toLocaleLowerCase();
  const index = stages.findIndex(
    (stage) => stage.label.trim().toLocaleLowerCase() === normalizedLabel,
  );
  return index >= 0 ? index : 0;
}

/** Phase a working/reviewing status runs in, for spine placement. */
const STATUS_PHASE_LABELS: Readonly<Record<string, string>> = {
  Inquiring: 'Inquire',
  Inquiry: 'Inquire',
  Researching: 'Research',
  Research: 'Research',
  Designing: 'Design',
  Design: 'Design',
  Look: 'Design',
  Planning: 'Plan',
  Plan: 'Plan',
  PlanReady: 'Plan',
  Roadmap: 'Plan',
  PhasePlan: 'Plan',
  Implementing: 'Implement',
  Implementation: 'Implement',
  Reviewing: 'Review',
  FinalReviewing: 'Review',
  FinalReview: 'Review',
  ReviewPassed: 'Publish',
};

/**
 * Spine position for a relationship child known only by its status string
 * (the summary view carries no current phase). Returns -1 for a Created pass
 * that hasn't started — the rail renders with every stop upcoming and no
 * needle. Returns null when the status does not name a phase (paused, failed,
 * waiting on input) — an approximate needle there would lie.
 */
export function childStatusSpineIndex(
  status: string,
  stages: readonly SpineStage[],
): number | null {
  if (status === 'SettingUpWorktrees') return 0;
  if (status === 'Created') return -1;
  const key = status.endsWith('NeedsReview') ? status.slice(0, -'NeedsReview'.length) : status;
  const label = STATUS_PHASE_LABELS[key];
  if (label === undefined) return null;
  const index = stages.findIndex((stage) => stage.label === label);
  return index >= 0 ? index : null;
}

/**
 * The run finished and the feature is resting (awaiting publish/completion).
 * The server keeps current_phase at the last worked phase in these statuses,
 * so position alone would falsely read as "still working". Checkpoint pauses
 * (PlanReady, *NeedsReview, Interrupted) are NOT at rest —
 * those runs are genuinely parked at their phase.
 */
export function isRunAtRest(status: string): boolean {
  return status === 'CodeReady' || status === 'Published' || status === 'Done';
}

/**
 * Human run duration: seconds under a minute, "Mm SSs" under an hour, then
 * "Hh MMm". Negative or fractional inputs are floored to whole seconds.
 */
export function formatDuration(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}m ${seconds.toString().padStart(2, '0')}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${hours}h ${minutes.toString().padStart(2, '0')}m`;
}

/**
 * The running-lane phase/iteration copy of a sidebar row:
 * `<Phase> · phase N/M · iteration K`, with any part the snapshot
 * carries no data for omitted rather than rendered as a placeholder (no
 * "undefined", no "phase ?/?"). Returns undefined when there is no phase
 * name to show at all.
 */
export function runningPhaseSubline(
  phase: string | undefined,
  currentRoadmapPhase: number | undefined,
  totalRoadmapPhases: number | undefined,
  currentIteration: number | undefined,
): string | undefined {
  if (phase === undefined || phase === '') return undefined;
  const parts = [phase];
  if (currentRoadmapPhase !== undefined && totalRoadmapPhases !== undefined) {
    parts.push(`phase ${currentRoadmapPhase}/${totalRoadmapPhases}`);
  }
  if (currentIteration !== undefined) {
    parts.push(`iteration ${currentIteration}`);
  }
  return parts.join(' · ');
}

export function actionById(
  snapshot: { actions: readonly FeatureSnapshot['actions'][number][] },
  id: string,
): FeatureSnapshot['actions'][number] | undefined {
  return snapshot.actions.find((action) => action.id === id);
}

export function disabledReasonCopy(reason: { code: string; message: string }): string {
  return catalogueReasonCopy(reason);
}

/**
 * Adapts one server catalog action to the shared error-card action contract.
 * A disabled entry shows its first reason, the same one the palette and the
 * Feature menu give.
 */
export function catalogErrorAction(
  snapshot: { actions: readonly FeatureSnapshot['actions'][number][] },
  actionId: string,
  label: string,
): ErrorSurfaceAction | undefined {
  const action = actionById(snapshot, actionId);
  if (action === undefined) return undefined;
  const first = action.disabledReasons[0];
  return {
    enabled: action.enabled,
    label,
    disabledReason: action.enabled
      ? undefined
      : first === undefined
        ? UNAVAILABLE_ACTION_REASON
        : catalogueReasonCopy(first),
  };
}

/**
 * "Ready to start": durable setup succeeded and the authoritative catalogue
 * enables the (later-phase) start action. Purely derived — never stored.
 */
export function isReadyToStart(snapshot: FeatureSnapshot): boolean {
  return actionById(snapshot, 'start')?.enabled === true;
}

/** A timeline exists once the feature has moved beyond creation and setup. */
export function showsRun(snapshot: FeatureSnapshot): boolean {
  return !['Created', 'SettingUpWorktrees'].includes(snapshot.status);
}

/** The feature branch, surfaced from the server-owned setup task data. */
export function featureBranch(snapshot: FeatureSnapshot): string | null {
  for (const task of snapshot.setup?.tasks ?? []) {
    if (task.branch !== undefined && task.branch !== '') {
      return task.branch;
    }
  }
  return null;
}

/** Which repository the header names, its own branch, and the rest. */
export interface FeatureIdentity {
  repo: string | null;
  /** The named repository's own branch; null when it has none of its own. */
  branch: string | null;
  others: string[];
}

/**
 * The header's repository: the one the current blocker implicates (a
 * repository-scoped owned error, then a repository whose publish failed),
 * otherwise the first. Its branch comes only from its own setup task — a
 * repository-less task speaks for a single-repository feature only — so the
 * header never shows another repository's branch.
 */
export function featureIdentity(snapshot: FeatureSnapshot): FeatureIdentity {
  const repos = snapshot.repos;
  const blocker = highestSeverityError(snapshot.errors)?.ref;
  const implicated =
    (blocker?.scope === 'repository' ? blocker.repository : undefined) ??
    snapshot.repoStatus?.find((repo) => repo.error !== undefined)?.name;
  const repo =
    implicated !== undefined && repos.includes(implicated) ? implicated : (repos[0] ?? null);
  if (repo === null) return { repo: null, branch: null, others: [] };
  const tasks = snapshot.setup?.tasks ?? [];
  const own = tasks.find(
    (task) => task.repo === repo && task.branch !== undefined && task.branch !== '',
  );
  const shared =
    repos.length === 1
      ? tasks.find(
          (task) => task.repo === undefined && task.branch !== undefined && task.branch !== '',
        )
      : undefined;
  return {
    repo,
    branch: own?.branch ?? shared?.branch ?? null,
    others: repos.filter((name) => name !== repo),
  };
}

type CreationErrorField = 'name' | 'repos' | 'form';

/**
 * Routes a structured server rejection to the control that owns it. The
 * catalog's bad_request summary is fixed ("The request was not valid.");
 * the specifics — "name is required", an unknown repo — ride in
 * diagnostics, so both fields are searched.
 */
export function fieldForCreationError(error: {
  code: string;
  summary: string;
  diagnostics?: string;
}): CreationErrorField {
  if (error.code === 'not_ready' || error.code === 'E_REPOSITORY_FILE_UNRESOLVED') {
    return 'form';
  }
  const detail = `${error.summary}\n${error.diagnostics ?? ''}`;
  if (error.code === 'bad_request' && /\bname\b/i.test(detail)) {
    return 'name';
  }
  if (/\brepo(sitor(y|ies))?s?\b/i.test(detail)) {
    return 'repos';
  }
  return 'form';
}
