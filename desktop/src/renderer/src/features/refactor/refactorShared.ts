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
 * The review settings a refactor launch shares with its parent.
 *
 * The server commits the submitted models, effort, review gates, risk,
 * inquiry behavior and exit criteria to BOTH records at creation, and a
 * later discard keeps them. Only the pipeline stays the child's own. So the
 * launcher must (1) submit the parent's current values for every stage and
 * gate the child's shorter pipeline skips, or the parent would silently lose
 * them, and (2) show exactly which parent values change.
 *
 * Settings are compared as a flat map of string values so drafts, the
 * parent's latest values and the submission line up key by key.
 */
import type {
  Checkpoints,
  EffortLevel,
  FeatureConfigSnapshot,
  FeatureSnapshot,
  LaunchRefactorChildRequest,
} from '../../../../shared/ipc';
import { GATE_FIELDS, applicablePassGates, applicablePhaseFields } from '../ConfigEditor';

/** `model.<phase>`, `effort.<phase>`, `gate.<checkpoint>`, `risk`, `inquireness`, `exitCriteria`. */
export type SharedSettings = Readonly<Record<string, string>>;

const MODEL_PHASES = [
  'inquiry',
  'research',
  'planning',
  'implementation',
  'review',
  'utilities',
  'automaticReview',
] as const;
const EFFORT_PHASES = [
  'inquiry',
  'research',
  'planning',
  'implementation',
  'review',
  'utilities',
] as const;
const GATES: ReadonlyArray<keyof Checkpoints> = [
  'inquiryReview',
  'researchReview',
  'designReview',
  'roadmapReview',
  'phasePlanReview',
  'manualPublish',
  'draftPublish',
];

const PHASE_LABEL: Readonly<Record<string, string>> = {
  inquiry: 'Clarify',
  research: 'Research',
  planning: 'Planning',
  implementation: 'Implementation',
  review: 'Review',
  utilities: 'Utilities',
  automaticReview: 'Auto mode reviewer',
};

/** The parent's current shared values, flattened. Blank model or effort means "inherit". */
export function parentShared(
  config: FeatureConfigSnapshot,
  snapshot: Pick<FeatureSnapshot, 'riskLevel' | 'exitCriteria'>,
): SharedSettings {
  const values: Record<string, string> = {};
  for (const phase of MODEL_PHASES) values[`model.${phase}`] = config.current.models[phase] ?? '';
  for (const phase of EFFORT_PHASES) values[`effort.${phase}`] = config.current.effort[phase] ?? '';
  for (const gate of GATES)
    values[`gate.${gate}`] = config.current.checkpoints[gate] ? 'on' : 'off';
  values.risk = snapshot.riskLevel ?? '';
  values.inquireness = config.current.inquireness;
  values.exitCriteria = snapshot.exitCriteria ?? '';
  return values;
}

/** The keys the child's pipeline lets the reader edit. */
export function editableKeys(pipeline: string): ReadonlySet<string> {
  const keys = new Set<string>(['risk', 'inquireness', 'exitCriteria']);
  for (const field of applicablePhaseFields(pipeline, false)) {
    keys.add(`model.${field.key}`);
    if (field.key !== 'automaticReview') keys.add(`effort.${field.key}`);
  }
  for (const gate of applicablePassGates(pipeline)) keys.add(`gate.${gate}`);
  return keys;
}

/**
 * What the server will store on both records: the reader's values for the
 * stages and gates the child runs, the parent's current values for the rest.
 * Blank exit criteria inherit the parent's (the server's rule), so they
 * never change the parent.
 */
export function effectiveShared(
  pipeline: string,
  draft: SharedSettings,
  parent: SharedSettings,
): SharedSettings {
  const editable = editableKeys(pipeline);
  const result: Record<string, string> = { ...parent };
  for (const key of editable) {
    const value = draft[key];
    if (value !== undefined) result[key] = value;
  }
  if ((draft.exitCriteria ?? '').trim() === '') result.exitCriteria = parent.exitCriteria ?? '';
  return result;
}

export interface SharedChange {
  key: string;
  label: string;
  before: string;
  after: string;
}

function labelOf(key: string): string {
  const [kind, name] = key.split('.', 2) as [string, string | undefined];
  if (kind === 'model') return `Model · ${PHASE_LABEL[name ?? ''] ?? name}`;
  if (kind === 'effort') return `Effort · ${PHASE_LABEL[name ?? ''] ?? name}`;
  if (kind === 'gate') {
    return GATE_FIELDS.find((gate) => gate.key === name)?.label ?? 'Draft publishing';
  }
  if (key === 'risk') return 'Risk';
  if (key === 'inquireness') return 'Planning questions';
  return 'Exit criteria';
}

function shown(key: string, value: string): string {
  if (key.startsWith('gate.')) return value === 'on' ? 'On' : 'Off';
  if (value === '') return key === 'exitCriteria' ? 'None' : 'Workspace default';
  if (key === 'exitCriteria') return value.length > 80 ? `${value.slice(0, 79)}…` : value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Every parent value the launch would change, with its effective before and after. */
export function sharedChanges(parent: SharedSettings, effective: SharedSettings): SharedChange[] {
  const keys = Object.keys(effective).filter((key) => (parent[key] ?? '') !== effective[key]);
  return keys.map((key) => ({
    key,
    label: labelOf(key),
    before: shown(key, parent[key] ?? ''),
    after: shown(key, effective[key] ?? ''),
  }));
}

export interface Overlap {
  key: string;
  label: string;
  mine: string;
  latest: string;
}

export interface Reconciliation {
  /** The draft with untouched values refreshed from the latest parent. */
  draft: SharedSettings;
  /** Untouched values that were refreshed. */
  refreshed: string[];
  /** Values both the reader and someone else changed differently. */
  overlaps: Overlap[];
}

/**
 * Lines the draft up with the parent's latest values: anything the reader
 * left alone follows the parent, independent edits are kept, and a value
 * both changed differently is an overlap the reader resolves.
 */
export function reconcile(
  draft: SharedSettings,
  baseline: SharedSettings,
  latest: SharedSettings,
): Reconciliation {
  const next: Record<string, string> = { ...draft };
  const refreshed: string[] = [];
  const overlaps: Overlap[] = [];
  for (const key of Object.keys(latest)) {
    const was = baseline[key] ?? '';
    const now = latest[key] ?? '';
    if (was === now) continue;
    const mine = draft[key] ?? was;
    if (mine === was) {
      next[key] = now;
      refreshed.push(labelOf(key));
    } else if (mine !== now) {
      overlaps.push({ key, label: labelOf(key), mine: shown(key, mine), latest: shown(key, now) });
    }
  }
  return { draft: next, refreshed, overlaps };
}

/** The launch request's shared fields, from the effective values. */
export function sharedRequest(
  effective: SharedSettings,
): Pick<
  LaunchRefactorChildRequest,
  'models' | 'effort' | 'checkpoints' | 'riskLevel' | 'inquireness' | 'exitCriteria'
> {
  const models: Record<string, string> = {};
  for (const phase of MODEL_PHASES) {
    const value = effective[`model.${phase}`] ?? '';
    if (value !== '') models[phase] = value;
  }
  const effort: Record<string, EffortLevel> = {};
  for (const phase of EFFORT_PHASES) {
    const value = effective[`effort.${phase}`] ?? '';
    if (value !== '') effort[phase] = value as EffortLevel;
  }
  const gate = (name: keyof Checkpoints) => effective[`gate.${name}`] === 'on';
  const risk = effective.risk;
  const exitCriteria = (effective.exitCriteria ?? '').trim();
  return {
    models,
    effort,
    checkpoints: {
      inquiryReview: gate('inquiryReview'),
      researchReview: gate('researchReview'),
      designReview: gate('designReview'),
      roadmapReview: gate('roadmapReview'),
      phasePlanReview: gate('phasePlanReview'),
      manualPublish: gate('manualPublish'),
      draftPublish: gate('draftPublish'),
    },
    ...(risk === 'low' || risk === 'medium' || risk === 'high' ? { riskLevel: risk } : {}),
    inquireness: (effective.inquireness ?? 'medium') as 'none' | 'medium' | 'high',
    ...(exitCriteria === '' ? {} : { exitCriteria }),
  };
}

/** Values the created child reports that differ from what was reviewed. */
export function settingDiscrepancies(
  pipeline: string,
  reviewed: SharedSettings,
  created: SharedSettings,
): SharedChange[] {
  const keys = [...editableKeys(pipeline)].filter((key) => key !== 'exitCriteria');
  return keys
    .filter((key) => (reviewed[key] ?? '') !== (created[key] ?? ''))
    .map((key) => ({
      key,
      label: labelOf(key),
      before: shown(key, reviewed[key] ?? ''),
      after: shown(key, created[key] ?? ''),
    }));
}
