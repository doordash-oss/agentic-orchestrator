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
 * The effective run contract a creation submits, derived from the workspace
 * values the runtime exposes plus the user's explicit changes. Inherited
 * values and overrides stay apart so the Confirm summary, the editable
 * controls and the submitted request always agree, and a depth change can
 * hide a choice without losing it.
 */
import type {
  CreationDefaults,
  EffortLevel,
  RepositoryOriginStatusSnapshot,
} from '../../../shared/ipc';
import { GATE_FIELDS, applicableGates, applicablePhaseFields, type PhaseKey } from './ConfigEditor';
import { checkpointsForPipeline, type CheckpointState, type Pipeline } from './runContract';

export type CheckpointKey = keyof CheckpointState;
/** Explicit checkpoint changes; an absent key inherits. */
export type CheckpointOverrides = Partial<Record<CheckpointKey, boolean>>;
type WorkspaceDefaults = CreationDefaults['defaults'];

/** CreationDefaults phase labels → catalogue phase keys. */
export const DEFAULT_PHASE_LABELS: ReadonlyArray<readonly [string, PhaseKey]> = [
  ['Inquiry', 'inquiry'],
  ['Research', 'research'],
  ['Planning', 'planning'],
  ['Implementation', 'implementation'],
  ['Review', 'review'],
  ['Utilities', 'utilities'],
];

export function defaultModelsByKey(defaults: WorkspaceDefaults): Partial<Record<PhaseKey, string>> {
  const byLabel = new Map(defaults.models.map(({ phase, model }) => [phase, model]));
  const result: Partial<Record<PhaseKey, string>> = {};
  for (const [label, key] of DEFAULT_PHASE_LABELS) {
    const model = byLabel.get(label);
    if (model !== undefined && model !== '') result[key] = model;
  }
  return result;
}

export function defaultEffortByKey(
  defaults: WorkspaceDefaults,
): Partial<Record<PhaseKey, EffortLevel>> {
  const byLabel = new Map(defaults.effort.map(({ phase, effort }) => [phase, effort]));
  const result: Partial<Record<PhaseKey, EffortLevel>> = {};
  for (const [label, key] of DEFAULT_PHASE_LABELS) {
    const effort = byLabel.get(label);
    if (effort !== undefined) result[key] = effort;
  }
  return result;
}

/**
 * The checkpoints a run inherits: the workspace values when the runtime
 * exposes them (the same values the server applies), else the depth preset.
 */
export function inheritedCheckpoints(
  defaults: WorkspaceDefaults | null,
  pipeline: Pipeline,
): { values: CheckpointState; source: 'workspace' | 'preset' } {
  const workspace = defaults?.checkpoints;
  return workspace === undefined
    ? { values: checkpointsForPipeline(pipeline), source: 'preset' }
    : { values: { ...workspace }, source: 'workspace' };
}

/**
 * Inherited values with explicit changes on top, filtered to the gates the
 * depth applies. A hidden gate keeps its override for when it applies again
 * but never reaches the summary or the request.
 */
export function effectiveCheckpoints(
  inherited: CheckpointState,
  overrides: CheckpointOverrides,
  pipeline: Pipeline,
): CheckpointState {
  const gates = applicableGates(pipeline);
  const merged: CheckpointState = { ...inherited, ...overrides };
  return {
    inquiryReview: gates.has('inquiryReview') && merged.inquiryReview,
    researchReview: gates.has('researchReview') && merged.researchReview,
    // Left out for a server that doesn't report it.
    ...(inherited.pickLook === undefined
      ? {}
      : { pickLook: gates.has('pickLook') && merged.pickLook === true }),
    designReview: gates.has('designReview') && merged.designReview,
    roadmapReview: gates.has('roadmapReview') && merged.roadmapReview,
    phasePlanReview: gates.has('phasePlanReview') && merged.phasePlanReview,
    manualPublish: gates.has('manualPublish') && merged.manualPublish,
    // Draft publishing is inherited only; there is no toggle for it here.
    draftPublish: inherited.draftPublish,
  };
}

/**
 * Records one checkpoint change. Roadmap review carries phase-plan review
 * with it; a value equal to the inherited one drops back to inheritance.
 */
export function withCheckpointChange(
  overrides: CheckpointOverrides,
  inherited: CheckpointState,
  key: CheckpointKey,
  value: boolean,
): CheckpointOverrides {
  // Draft publishing is inherited only.
  if (key === 'draftPublish') return overrides;
  const next: CheckpointOverrides = { ...overrides };
  const keys: CheckpointKey[] = key === 'roadmapReview' ? [key, 'phasePlanReview'] : [key];
  for (const changed of keys) {
    if (inherited[changed] === value) delete next[changed];
    else next[changed] = value;
  }
  return next;
}

/** Applicable gate labels that are on, or a plain statement that none are. */
export function reviewStopsText(checkpoints: CheckpointState, pipeline: Pipeline): string {
  const gates = applicableGates(pipeline);
  const on = GATE_FIELDS.filter(
    (gate) => gate.key !== 'manualPublish' && gates.has(gate.key) && checkpoints[gate.key],
  ).map((gate) => gate.label);
  return on.length === 0 ? 'No review stops' : on.join(', ');
}

export interface ModelEffortGroup {
  /** Model id, or '' when neither a choice nor a workspace default exists. */
  model: string;
  /** Effort level, or undefined for automatic effort. */
  effort: EffortLevel | undefined;
  /** Phase labels in display order. */
  phases: string[];
  /** True when any phase in the group carries an explicit change. */
  overridden: boolean;
}

/**
 * Applicable phases grouped by identical model and effort, so a run that
 * uses one model everywhere reads as one line.
 */
export function groupModelEffort(
  pipeline: Pipeline,
  modelChoices: Partial<Record<PhaseKey, string>>,
  effortChoices: Partial<Record<PhaseKey, EffortLevel>>,
  modelDefaults: Partial<Record<PhaseKey, string>>,
  effortDefaults: Partial<Record<PhaseKey, EffortLevel>>,
): ModelEffortGroup[] {
  const groups: ModelEffortGroup[] = [];
  for (const field of applicablePhaseFields(pipeline, false)) {
    const key = field.key as PhaseKey;
    const chosenModel = modelChoices[key] ?? '';
    const model = chosenModel === '' ? (modelDefaults[key] ?? '') : chosenModel;
    const chosenEffort = effortChoices[key];
    const effort = chosenEffort ?? effortDefaults[key];
    const overridden = chosenModel !== '' || chosenEffort !== undefined;
    const group = groups.find((entry) => entry.model === model && entry.effort === effort);
    if (group === undefined) {
      groups.push({ model, effort, phases: [field.label], overridden });
    } else {
      group.phases.push(field.label);
      group.overridden ||= overridden;
    }
  }
  return groups;
}

export type PublishingKind = 'manual' | 'automatic' | 'no_origin' | 'unverified';

export interface PublishingSummary {
  kind: PublishingKind;
  text: string;
  /** The inherited draft pull request statement, when it applies. */
  draftText: string | null;
}

const ORIGIN_CONFIRMED: ReadonlySet<RepositoryOriginStatusSnapshot['status']> = new Set([
  'up_to_date',
  'behind',
  'ahead',
  'diverged',
  'remote_branch_missing',
]);

/**
 * What publishing will do. Automatic publishing needs an origin on every
 * repository; anything short of confirming that is never stated as a
 * promise to publish.
 */
export function publishingSummary(
  checkpoints: CheckpointState,
  selectedKeys: readonly string[],
  originRows: readonly RepositoryOriginStatusSnapshot[] | null,
): PublishingSummary {
  const draftText = checkpoints.draftPublish
    ? 'Pull requests open as drafts (workspace setting).'
    : null;
  if (checkpoints.manualPublish) {
    return {
      kind: 'manual',
      text: 'Manual — the run stops before publishing so you can review the diff and pull request.',
      draftText,
    };
  }
  const rows = selectedKeys.map((key) => originRows?.find((row) => row.repoKey === key));
  const missing = selectedKeys.filter((_, index) => rows[index]?.status === 'no_origin');
  if (missing.length > 0) {
    return {
      kind: 'no_origin',
      text: `Not automatic — ${missing.join(', ')} ${
        missing.length === 1 ? 'has' : 'have'
      } no origin remote, so nothing is pushed or opened as a pull request automatically.`,
      draftText: null,
    };
  }
  const unverified = selectedKeys.filter((_, index) => {
    const row = rows[index];
    return row === undefined || !ORIGIN_CONFIRMED.has(row.status);
  });
  if (unverified.length > 0) {
    return {
      kind: 'unverified',
      text: `Automatic only if every repository has an origin — not yet confirmed for ${unverified.join(
        ', ',
      )}.`,
      draftText,
    };
  }
  return {
    kind: 'automatic',
    text: 'Automatic — after the final review the run pushes its branches and opens pull requests.',
    draftText,
  };
}

/** One inherited value that changed between review and submission. */
export interface InheritedChange {
  label: string;
  before: string;
  after: string;
}

export interface InheritedContext {
  pipeline: Pipeline;
  inquireness: string;
  checkpointOverrides: CheckpointOverrides;
  modelChoices: Partial<Record<PhaseKey, string>>;
  effortChoices: Partial<Record<PhaseKey, EffortLevel>>;
}

const onOff = (value: boolean): string => (value ? 'On' : 'Off');
const effortText = (value: EffortLevel | undefined): string => value ?? 'Auto';
const modelText = (value: string | undefined): string =>
  value === undefined || value === '' ? 'Not set' : value;

/**
 * Inherited values this run would use that differ between the reviewed and
 * the fresh workspace defaults. Explicit changes and values the current
 * depth does not use are never reported.
 */
export function inheritedChanges(
  before: WorkspaceDefaults,
  after: WorkspaceDefaults,
  context: InheritedContext,
): InheritedChange[] {
  const changes: InheritedChange[] = [];
  const beforePipeline = before.pipeline ?? '';
  const afterPipeline = after.pipeline ?? '';
  if (context.pipeline === beforePipeline && beforePipeline !== afterPipeline) {
    changes.push({ label: 'Depth', before: beforePipeline, after: afterPipeline || 'medium' });
  }
  const beforeInquireness = before.inquireness ?? 'medium';
  const afterInquireness = after.inquireness ?? 'medium';
  if (context.inquireness === beforeInquireness && beforeInquireness !== afterInquireness) {
    changes.push({
      label: 'Planning questions',
      before: beforeInquireness,
      after: afterInquireness,
    });
  }
  const beforeGates = inheritedCheckpoints(before, context.pipeline).values;
  const afterGates = inheritedCheckpoints(after, context.pipeline).values;
  const gates = applicableGates(context.pipeline);
  for (const gate of GATE_FIELDS) {
    if (!gates.has(gate.key) || context.checkpointOverrides[gate.key] !== undefined) continue;
    if (beforeGates[gate.key] !== afterGates[gate.key]) {
      changes.push({
        label: gate.label,
        before: onOff(beforeGates[gate.key] === true),
        after: onOff(afterGates[gate.key] === true),
      });
    }
  }
  if (beforeGates.draftPublish !== afterGates.draftPublish) {
    changes.push({
      label: 'Draft pull requests',
      before: onOff(beforeGates.draftPublish),
      after: onOff(afterGates.draftPublish),
    });
  }
  const beforeModels = defaultModelsByKey(before);
  const afterModels = defaultModelsByKey(after);
  const beforeEffort = defaultEffortByKey(before);
  const afterEffort = defaultEffortByKey(after);
  for (const field of applicablePhaseFields(context.pipeline, false)) {
    const key = field.key as PhaseKey;
    if ((context.modelChoices[key] ?? '') === '' && beforeModels[key] !== afterModels[key]) {
      changes.push({
        label: `${field.label} model`,
        before: modelText(beforeModels[key]),
        after: modelText(afterModels[key]),
      });
    }
    if (context.effortChoices[key] === undefined && beforeEffort[key] !== afterEffort[key]) {
      changes.push({
        label: `${field.label} effort`,
        before: effortText(beforeEffort[key]),
        after: effortText(afterEffort[key]),
      });
    }
  }
  return changes;
}
