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
 * Reconciling a configuration draft with fresh server values, the consent
 * scope for skipping permissions, and the split a paired save needs.
 */
import { PICK_A_LOOK } from '../../../../shared/ipc';
import type {
  AutomaticReviewMode,
  Checkpoints,
  EffortLevel,
  FeatureConfig,
  PhaseEffort,
  PhaseModels,
  WorkspaceDefaults,
} from '../../../../shared/ipc';
import {
  PHASE_FIELDS,
  applicableGates,
  applicablePhaseFields,
  type PhaseField,
  type PhaseKey,
} from './configModel';

// --- Three-way reconciliation -------------------------------------------------

/**
 * A setting that reconciles as one value: a phase's model and effort travel
 * together, Roadmap review and Phase plan review travel together (one drives
 * the other), and every other setting stands alone.
 */
export interface MergeUnit<T> {
  id: string;
  label: string;
  get(value: T): unknown;
  set(value: T, part: unknown): T;
}

function normalize(value: unknown): unknown {
  if (value === undefined || value === '') return null;
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = normalize((value as Record<string, unknown>)[key]);
      if (entry !== null) out[key] = entry;
    }
    return out;
  }
  return value;
}

/** Structural equality that treats absent, undefined and empty strings alike. */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

export interface MergeConflict {
  id: string;
  label: string;
  /** The value when this draft started. */
  base: unknown;
  /** The value saved on the server now. */
  current: unknown;
  /** This draft's value. */
  proposed: unknown;
}

export interface MergeResult<T> {
  merged: T;
  conflicts: MergeConflict[];
}

/**
 * Keeps independent changes from both sides. Where both sides changed the
 * same unit to different values the draft keeps its own value for now and
 * the unit is reported as a conflict that needs an explicit choice.
 */
export function threeWayMerge<T>(
  units: ReadonlyArray<MergeUnit<T>>,
  base: T,
  mine: T,
  theirs: T,
): MergeResult<T> {
  let merged = theirs;
  const conflicts: MergeConflict[] = [];
  for (const unit of units) {
    const b = unit.get(base);
    const m = unit.get(mine);
    const t = unit.get(theirs);
    if (sameValue(m, b) || sameValue(m, t)) continue;
    merged = unit.set(merged, m);
    if (!sameValue(t, b)) {
      conflicts.push({ id: unit.id, label: unit.label, base: b, current: t, proposed: m });
    }
  }
  return { merged, conflicts };
}

/** Applies one explicit conflict choice to a draft. */
export function resolveConflict<T>(
  units: ReadonlyArray<MergeUnit<T>>,
  draft: T,
  conflict: MergeConflict,
  choice: 'current' | 'proposed',
): T {
  const unit = units.find((candidate) => candidate.id === conflict.id);
  if (unit === undefined) return draft;
  return unit.set(draft, choice === 'current' ? conflict.current : conflict.proposed);
}

/** Labels of the units that differ between two values. */
export function changedLabels<T>(units: ReadonlyArray<MergeUnit<T>>, a: T, b: T): string[] {
  return units.filter((unit) => !sameValue(unit.get(a), unit.get(b))).map((unit) => unit.label);
}

interface ModelEffortPart {
  model?: string;
  effort?: EffortLevel;
}

function phaseUnit<T extends { models: PhaseModels; effort: PhaseEffort }>(
  field: PhaseField,
): MergeUnit<T> {
  const withEffort = field.supportsEffort !== false;
  return {
    id: `phase.${field.key}`,
    label: withEffort ? `${field.label} model and effort` : `${field.label} model`,
    get: (value) => ({
      model: value.models[field.key],
      ...(withEffort ? { effort: value.effort[field.key as keyof PhaseEffort] } : {}),
    }),
    set: (value, part) => {
      const next = part as ModelEffortPart | null;
      const models = { ...value.models };
      if (next?.model === undefined || next.model === '') delete models[field.key];
      else models[field.key] = next.model;
      if (!withEffort) return { ...value, models };
      const effort = { ...value.effort };
      const key = field.key as keyof PhaseEffort;
      if (next?.effort === undefined) delete effort[key];
      else effort[key] = next.effort;
      return { ...value, models, effort };
    },
  };
}

function gateUnits<T extends { checkpoints: Checkpoints }>(): MergeUnit<T>[] {
  const single = (key: keyof Checkpoints, label: string): MergeUnit<T> => ({
    id: `gate.${key}`,
    label,
    get: (value) => value.checkpoints[key],
    set: (value, part) => ({
      ...value,
      checkpoints: { ...value.checkpoints, [key]: part === true },
    }),
  });
  return [
    single('inquiryReview', 'Inquiry review'),
    single('researchReview', 'Research review'),
    single('pickLook', PICK_A_LOOK),
    single('designReview', 'Design review'),
    {
      id: 'gate.roadmap',
      label: 'Roadmap and Phase plan review',
      get: (value) => ({
        roadmapReview: value.checkpoints.roadmapReview,
        phasePlanReview: value.checkpoints.phasePlanReview,
      }),
      set: (value, part) => {
        const next = part as { roadmapReview?: boolean; phasePlanReview?: boolean } | null;
        return {
          ...value,
          checkpoints: {
            ...value.checkpoints,
            roadmapReview: next?.roadmapReview === true,
            phasePlanReview: next?.phasePlanReview === true,
          },
        };
      },
    },
    single('manualPublish', 'Manual publish'),
    single('draftPublish', 'Draft publishing'),
  ];
}

function scalarUnit<T, K extends keyof T>(key: K, id: string, label: string): MergeUnit<T> {
  return {
    id,
    label,
    get: (value) => value[key],
    set: (value, part) => ({ ...value, [key]: part as T[K] }),
  };
}

export const FEATURE_MERGE_UNITS: ReadonlyArray<MergeUnit<FeatureConfig>> = [
  ...PHASE_FIELDS.map((field) => phaseUnit<FeatureConfig>(field)),
  scalarUnit<FeatureConfig, 'inquireness'>('inquireness', 'inquireness', 'Inquireness'),
  scalarUnit<FeatureConfig, 'inputNotifications'>('inputNotifications', 'alerts', 'Input alerts'),
  scalarUnit<FeatureConfig, 'automaticReviewMode'>('automaticReviewMode', 'autoMode', 'Auto mode'),
  scalarUnit<FeatureConfig, 'allowRemoteVerification'>(
    'allowRemoteVerification',
    'remoteVerification',
    'Allow remote verification',
  ),
  ...gateUnits<FeatureConfig>(),
];

export const WORKSPACE_MERGE_UNITS: ReadonlyArray<MergeUnit<WorkspaceDefaults>> = [
  ...PHASE_FIELDS.map((field) => phaseUnit<WorkspaceDefaults>(field)),
  scalarUnit<WorkspaceDefaults, 'inquireness'>('inquireness', 'inquireness', 'Inquireness'),
  scalarUnit<WorkspaceDefaults, 'pipeline'>('pipeline', 'pipeline', 'Pipeline'),
  scalarUnit<WorkspaceDefaults, 'muteFeatureInput'>('muteFeatureInput', 'alerts', 'Input alerts'),
  {
    id: 'autoMode',
    label: 'Auto mode',
    get: (value) => workspaceAutoMode(value),
    set: (value, part) => withWorkspaceAutoMode(value, String(part)),
  },
  ...gateUnits<WorkspaceDefaults>(),
];

// --- Auto mode and consent ----------------------------------------------------

export type WorkspaceAutoMode = 'disabled' | 'enabled' | 'dangerously_skip_permissions';

export function workspaceAutoMode(defaults: WorkspaceDefaults): WorkspaceAutoMode {
  if (defaults.dangerouslySkipPermissions === true) return 'dangerously_skip_permissions';
  return defaults.automaticReviewEnabled ? 'enabled' : 'disabled';
}

export function withWorkspaceAutoMode(
  defaults: WorkspaceDefaults,
  mode: string,
): WorkspaceDefaults {
  return {
    ...defaults,
    automaticReviewEnabled: mode === 'enabled',
    dangerouslySkipPermissions: mode === 'dangerously_skip_permissions',
  };
}

/** The mode a feature's sessions actually run with, given current workspace values. */
export function effectiveFeatureAutoMode(
  mode: AutomaticReviewMode,
  workspace: WorkspaceDefaults,
): WorkspaceAutoMode {
  return mode === 'default' ? workspaceAutoMode(workspace) : mode;
}

export const AUTO_MODE_LABELS: Record<WorkspaceAutoMode, string> = {
  disabled: 'Disabled',
  enabled: 'Enabled',
  dangerously_skip_permissions: 'Dangerously Skip Permissions',
};

export const AUTO_MODE_EFFECT: Record<WorkspaceAutoMode, string> = {
  disabled: 'You approve each permission request.',
  enabled: 'A reviewer model approves safe requests and asks you about the rest.',
  dangerously_skip_permissions: 'Every request is approved with no review.',
};

/**
 * The scope a skip-permissions consent covers: a feature save that newly
 * skips permissions — explicitly, or by choosing a workspace default that
 * skips them — needs consent for exactly this scope. When the scope changes
 * (the inherited workspace value, the pair) the consent must be renewed.
 * Null when the change does not newly skip permissions.
 */
export function featureConsentScope(
  draft: FeatureConfig,
  baseline: FeatureConfig,
  workspace: WorkspaceDefaults,
  featureId: string,
  pairIds: readonly string[],
): string | null {
  if (draft.automaticReviewMode === baseline.automaticReviewMode) return null;
  const effective = effectiveFeatureAutoMode(draft.automaticReviewMode, workspace);
  if (effective !== 'dangerously_skip_permissions') return null;
  return JSON.stringify([
    'feature',
    featureId,
    [...pairIds].sort(),
    draft.automaticReviewMode,
    workspace.dangerouslySkipPermissions === true,
  ]);
}

export function workspaceConsentScope(
  draft: WorkspaceDefaults,
  baseline: WorkspaceDefaults,
  serverKey: string | null,
): string | null {
  if (draft.dangerouslySkipPermissions !== true || baseline.dangerouslySkipPermissions === true) {
    return null;
  }
  return JSON.stringify(['workspace', serverKey]);
}

// --- Paired configuration -----------------------------------------------------

/**
 * The editable baseline of a pair: the addressed record's values, with the
 * values for stages only the other pipeline runs taken from the other record
 * so neither pipeline loses them.
 */
export function pairedBaseline(addressed: FeatureConfig, other: FeatureConfig): FeatureConfig {
  const mine = new Set(applicablePhaseFields(addressed.pipeline, false).map((f) => f.key));
  const models = { ...addressed.models };
  const effort = { ...addressed.effort };
  for (const field of applicablePhaseFields(other.pipeline, false)) {
    if (mine.has(field.key)) continue;
    const model = other.models[field.key];
    if (model === undefined) delete models[field.key];
    else models[field.key] = model;
    const key = field.key as keyof PhaseEffort;
    const level = other.effort[key];
    if (level === undefined) delete effort[key];
    else effort[key] = level;
  }
  const gates = applicableGates(addressed.pipeline);
  let checkpoints = { ...addressed.checkpoints };
  for (const gate of applicableGates(other.pipeline)) {
    if (!gates.has(gate)) checkpoints = { ...checkpoints, [gate]: other.checkpoints[gate] };
  }
  // A pass never picks a look, so a shared write leaves the parent's choice alone.
  delete checkpoints.pickLook;
  return { ...addressed, models, effort, checkpoints };
}

/** Which records of a pair a phase or review stop applies to. */
export type PairReach = 'both' | 'parent' | 'child';

export function phaseReach(
  key: PhaseKey,
  parentPipeline: string,
  childPipeline: string,
): PairReach {
  const inParent = applicablePhaseFields(parentPipeline, false).some((f) => f.key === key);
  const inChild = applicablePhaseFields(childPipeline, false).some((f) => f.key === key);
  if (inParent && inChild) return 'both';
  return inParent ? 'parent' : 'child';
}

export function gateReach(
  key: keyof Checkpoints,
  parentPipeline: string,
  childPipeline: string,
): PairReach {
  const inParent = applicableGates(parentPipeline).has(key);
  const inChild = applicableGates(childPipeline).has(key);
  if (inParent && inChild) return 'both';
  return inParent ? 'parent' : 'child';
}

export interface PairedSavePlan {
  /** Groups the write leaves out. A paired write never carries both. */
  omit: { checkpoints: boolean; automaticReviewMode: boolean };
  /** True when this save is the first of two: Auto mode stays unsaved. */
  split: boolean;
  /** The values to send: with a split, Auto mode is held back at the baseline. */
  config: FeatureConfig;
}

/**
 * Plans one paired write. When both review stops and Auto mode changed, the
 * first save carries review stops and every other edit without Auto mode;
 * Auto mode needs a second, deliberate save without review stops.
 */
export function planPairedSave(draft: FeatureConfig, baseline: FeatureConfig): PairedSavePlan {
  const checkpointsChanged = !sameValue(draft.checkpoints, baseline.checkpoints);
  const autoChanged = draft.automaticReviewMode !== baseline.automaticReviewMode;
  if (checkpointsChanged && autoChanged) {
    return {
      omit: { checkpoints: false, automaticReviewMode: true },
      split: true,
      config: { ...draft, automaticReviewMode: baseline.automaticReviewMode },
    };
  }
  if (checkpointsChanged) {
    return { omit: { checkpoints: false, automaticReviewMode: true }, split: false, config: draft };
  }
  return {
    omit: { checkpoints: true, automaticReviewMode: !autoChanged },
    split: false,
    config: draft,
  };
}
