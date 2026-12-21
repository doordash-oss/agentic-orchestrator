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
 * The feature list's three status groups — Needs you, Running, Ready & past —
 * built on the lane classifier, which keeps every owned-error, intervention,
 * review and interruption rule. This module adds only what the grouped list
 * needs on top: an explicit state per row, request promotion that ignores
 * recovery and synthetic coordination, and a deterministic order that does
 * not depend on the order rows arrived in.
 */
import type { AttentionItem, FeatureSnapshot } from '../../../../shared/ipc';
import {
  attentionOwnerFeatureId,
  isSyntheticHelpItem,
  LOOK_NEEDS_REVIEW_STATUS,
  PICK_A_LOOK,
} from '../../../../shared/ipc';
import { classifyLane, type Lane } from '../laneClassification';
import {
  displayPhaseLabel,
  displayStatusLabel,
  highestSeverityError,
  runningPhaseSubline,
} from '../featureView';

export const SIDEBAR_GROUPS = ['needs-you', 'running', 'ready'] as const;
export type SidebarGroup = (typeof SIDEBAR_GROUPS)[number];

const GROUP_LABELS: Readonly<Record<SidebarGroup, string>> = {
  'needs-you': 'Needs you',
  running: 'Running',
  ready: 'Ready & past',
};

export function groupLabel(group: SidebarGroup): string {
  return GROUP_LABELS[group];
}

/**
 * Every row's explicit state. `paused` is an interruption with no request
 * behind it; `waiting` always has something to answer, review or act on.
 * `coordinating` is running work parked on another agent — never a request.
 */
export type RowState =
  'failed' | 'waiting' | 'paused' | 'running' | 'coordinating' | 'at-rest' | 'published' | 'done';

/** The order final states take inside their group. */
const STATE_ORDER: Readonly<Record<RowState, number>> = {
  failed: 0,
  waiting: 1,
  paused: 1,
  running: 2,
  coordinating: 2,
  'at-rest': 3,
  published: 4,
  done: 5,
};

const STATE_GROUP: Readonly<Record<RowState, SidebarGroup>> = {
  failed: 'needs-you',
  waiting: 'needs-you',
  paused: 'needs-you',
  running: 'running',
  coordinating: 'running',
  'at-rest': 'ready',
  published: 'ready',
  done: 'ready',
};

const STATE_LABELS: Readonly<Record<RowState, string>> = {
  failed: 'Failed',
  waiting: 'Waiting',
  paused: 'Paused',
  running: 'Running',
  coordinating: 'Coordinating',
  'at-rest': 'At rest',
  published: 'Published',
  done: 'Done',
};

export function rowStateLabel(state: RowState): string {
  return STATE_LABELS[state];
}

/** Pending real requests per kind for one owner. */
export type RequestCounts = Readonly<Record<AttentionItem['kind'], number>>;

function emptyCounts(): Record<AttentionItem['kind'], number> {
  return { permission: 0, questions: 0, help: 0, review: 0, recovery: 0, error: 0 };
}

/**
 * Real requests per owning feature. Recovery is contextual priority and a
 * synthetic coordination item is a harness wait, so neither is a request;
 * the actionable inbox count excludes exactly the same two.
 */
export function requestsByOwner(
  items: readonly AttentionItem[],
): ReadonlyMap<string, RequestCounts> {
  const owners = new Map<string, Record<AttentionItem['kind'], number>>();
  for (const item of items) {
    if (item.kind === 'recovery' || isSyntheticHelpItem(item)) continue;
    const owner = attentionOwnerFeatureId(item);
    if (owner === undefined) continue;
    const counts = owners.get(owner) ?? emptyCounts();
    counts[item.kind] += 1;
    owners.set(owner, counts);
  }
  return owners;
}

/** Owners with a synthetic coordination item: an agent waiting on another agent. */
export function coordinatingOwners(items: readonly AttentionItem[]): ReadonlySet<string> {
  const owners = new Set<string>();
  for (const item of items) {
    if (!isSyntheticHelpItem(item)) continue;
    const owner = attentionOwnerFeatureId(item);
    if (owner !== undefined) owners.add(owner);
  }
  return owners;
}

function totalRequests(counts: RequestCounts | undefined): number {
  if (counts === undefined) return 0;
  let total = 0;
  for (const value of Object.values(counts)) total += value;
  return total;
}

export interface SidebarRow {
  feature: FeatureSnapshot;
  state: RowState;
  group: SidebarGroup;
  /** Pending real requests this feature owns, by kind (absent when none). */
  requests?: RequestCounts;
}

/** The state of one feature, from its snapshot and the requests it owns. */
export function rowState(
  feature: FeatureSnapshot,
  requests: RequestCounts | undefined,
  coordinating: boolean,
): RowState {
  const lane: Lane = classifyLane(feature);
  if (lane === 'failed') return 'failed';
  if (totalRequests(requests) > 0) return 'waiting';
  if (lane === 'waiting') {
    // An interruption with no request and no error to act on is a pause.
    return feature.status === 'Interrupted' && highestSeverityError(feature.errors) === undefined
      ? 'paused'
      : 'waiting';
  }
  if (lane === 'running') return coordinating ? 'coordinating' : 'running';
  return lane;
}

function createdTime(feature: FeatureSnapshot): number {
  const time = Date.parse(feature.createdAt);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/** Final state first, then newest creation, then identity — never arrival order. */
function compareRows(left: SidebarRow, right: SidebarRow): number {
  const stateDelta = STATE_ORDER[left.state] - STATE_ORDER[right.state];
  if (stateDelta !== 0) return stateDelta;
  const leftTime = createdTime(left.feature);
  const rightTime = createdTime(right.feature);
  if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
  if (left.feature.id === right.feature.id) return 0;
  return left.feature.id < right.feature.id ? -1 : 1;
}

export interface SidebarGroupView {
  group: SidebarGroup;
  rows: SidebarRow[];
}

export interface SidebarModel {
  /** Only groups that have rows, in display order. */
  groups: SidebarGroupView[];
  /** Every feature id in full display order, across closed groups too. */
  order: string[];
  /** Features per group (each parent once, whatever it owns). */
  counts: Readonly<Record<SidebarGroup, number>>;
  /** Each feature's row, by id. */
  rows: ReadonlyMap<string, SidebarRow>;
}

/** Builds the grouped list from the features and the app-wide attention list. */
export function buildSidebarModel(
  features: readonly FeatureSnapshot[],
  attentionItems: readonly AttentionItem[],
): SidebarModel {
  const requests = requestsByOwner(attentionItems);
  const coordinating = coordinatingOwners(attentionItems);
  const seen = new Set<string>();
  const rows: SidebarRow[] = [];
  for (const feature of features) {
    // A feature appears once even if a refresh repeated it.
    if (seen.has(feature.id)) continue;
    seen.add(feature.id);
    const owned = requests.get(feature.id);
    const state = rowState(feature, owned, coordinating.has(feature.id));
    rows.push({
      feature,
      state,
      group: STATE_GROUP[state],
      ...(owned !== undefined && totalRequests(owned) > 0 ? { requests: owned } : {}),
    });
  }
  rows.sort(compareRows);
  const byGroup: Record<SidebarGroup, SidebarRow[]> = { 'needs-you': [], running: [], ready: [] };
  for (const row of rows) byGroup[row.group].push(row);
  return {
    groups: SIDEBAR_GROUPS.filter((group) => byGroup[group].length > 0).map((group) => ({
      group,
      rows: byGroup[group],
    })),
    order: rows.map((row) => row.feature.id),
    counts: {
      'needs-you': byGroup['needs-you'].length,
      running: byGroup.running.length,
      ready: byGroup.ready.length,
    },
    rows: new Map(rows.map((row) => [row.feature.id, row])),
  };
}

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

/** What a feature's requests ask of a person, most urgent kind first. */
export function requestSummary(
  requests: RequestCounts | undefined,
  status?: string,
): string | undefined {
  if (requests === undefined) return undefined;
  if (requests.questions > 0)
    return `Answer ${plural(requests.questions, 'question', 'questions')}`;
  if (requests.permission > 0)
    return `Approve ${plural(requests.permission, 'request', 'requests')}`;
  if (requests.help > 0) return `Respond to ${plural(requests.help, 'prompt', 'prompts')}`;
  if (requests.review > 0 && status === LOOK_NEEDS_REVIEW_STATUS) return PICK_A_LOOK;
  if (requests.review > 0) return `Review ${plural(requests.review, 'item', 'items')}`;
  if (requests.error > 0) return `Resolve ${plural(requests.error, 'error', 'errors')}`;
  return undefined;
}

/** A row's compact trailing state or phase, and its optional second line. */
export interface RowPresentation {
  /** Short trailing text: the phase while running, otherwise the state. */
  compact: string;
  /** The explanation an action needs; its presence makes the row 44 px. */
  detail?: string;
}

function pauseReason(feature: FeatureSnapshot): string {
  const phase = feature.currentPhase === '' ? undefined : displayPhaseLabel(feature.currentPhase);
  return phase === undefined ? 'Interrupted' : `Interrupted in ${phase}`;
}

/**
 * The compact text and second line of one row, from data the row already
 * has. Missing data is omitted, never invented.
 */
export function rowPresentation(row: SidebarRow): RowPresentation {
  const { feature, state } = row;
  switch (state) {
    case 'failed': {
      const title = highestSeverityError(feature.errors)?.error.title;
      return { compact: 'Failed', ...(title === undefined ? {} : { detail: title }) };
    }
    case 'waiting': {
      const detail =
        requestSummary(row.requests, feature.status) ??
        highestSeverityError(feature.errors)?.error.title ??
        displayStatusLabel(feature.status);
      return { compact: 'Waiting', detail };
    }
    case 'paused':
      return { compact: 'Paused', detail: pauseReason(feature) };
    case 'running':
    case 'coordinating': {
      const phase =
        feature.currentPhase === '' ? undefined : displayPhaseLabel(feature.currentPhase);
      const compact = state === 'coordinating' ? 'Coordinating' : (phase ?? 'Running');
      // A pass in flight is the context a person needs to recognise the row.
      if (feature.activeChild !== undefined && feature.activeChild.status !== 'Created') {
        return { compact, detail: feature.activeChild.name };
      }
      return { compact };
    }
    case 'at-rest':
      // The resting status (Created, Plan ready, Code ready) is the useful word.
      return { compact: displayStatusLabel(feature.status) };
    default:
      return { compact: rowStateLabel(state) };
  }
}

/** The full running copy (phase, roadmap phase, iteration) for the row details. */
export function runningDetail(feature: FeatureSnapshot): string | undefined {
  return runningPhaseSubline(
    feature.currentPhase === '' ? undefined : displayPhaseLabel(feature.currentPhase),
    feature.currentRoadmapPhase,
    feature.totalRoadmapPhases,
    feature.currentIteration,
  );
}
