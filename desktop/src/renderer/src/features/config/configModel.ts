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
 * Which phases and review stops a pipeline uses, and how a stored model
 * resolves against the server's catalogue. Shared by Workspace defaults, the
 * live feature editor, creation and the refactor launcher.
 */
import { PICK_A_LOOK } from '../../../../shared/ipc';
import type {
  Checkpoints,
  EffortLevel,
  Inquireness,
  ModelCatalogue,
  PhaseEffort,
  PhaseModels,
} from '../../../../shared/ipc';

export type PhaseKey = keyof PhaseModels;

export type PhaseField =
  | {
      key: keyof PhaseEffort;
      label: string;
      role: string;
      hint: string;
      workspaceOnly?: boolean;
      supportsEffort?: true;
    }
  | {
      key: 'automaticReview';
      label: string;
      role: string;
      hint: string;
      workspaceOnly: true;
      supportsEffort: false;
    };

/** Display order and catalogue-role mapping for the per-phase model rows. */
export const PHASE_FIELDS: ReadonlyArray<PhaseField> = [
  { key: 'inquiry', label: 'Clarify', role: 'inquiry', hint: 'Planning questions and intake' },
  { key: 'research', label: 'Research', role: 'research', hint: 'Codebase and context research' },
  { key: 'planning', label: 'Planning', role: 'planning', hint: 'Roadmaps and phase plans' },
  {
    key: 'implementation',
    label: 'Implementation',
    role: 'implementation',
    hint: 'Writing and revising code',
  },
  { key: 'review', label: 'Review', role: 'review', hint: 'Reviewing implementation output' },
  { key: 'utilities', label: 'Utilities', role: 'chat', hint: 'Chat and workspace utilities' },
  {
    key: 'automaticReview',
    label: 'Auto mode reviewer',
    role: 'automatic_review',
    hint: 'Reviews permission requests while Auto mode is Enabled',
    workspaceOnly: true,
    supportsEffort: false,
  },
];

export const INQUIRENESS_OPTIONS: ReadonlyArray<{
  value: Inquireness;
  label: string;
  hint: string;
}> = [
  { value: 'none', label: 'None', hint: 'Answers planning questions itself when it can' },
  { value: 'medium', label: 'Medium', hint: 'Answers what it is sure of, asks you the rest' },
  { value: 'high', label: 'High', hint: 'Asks you every planning question' },
];

export interface GateField {
  key: keyof Checkpoints;
  label: string;
  hint: string;
}

export const GATE_FIELDS: ReadonlyArray<GateField> = [
  { key: 'inquiryReview', label: 'Inquiry review', hint: 'Pause after inquiry, before research' },
  { key: 'researchReview', label: 'Research review', hint: 'Pause after research, before design' },
  {
    key: 'pickLook',
    label: PICK_A_LOOK,
    hint: 'Choose from mockups before the design is written',
  },
  { key: 'designReview', label: 'Design review', hint: 'Pause after design, before planning' },
  {
    key: 'roadmapReview',
    label: 'Roadmap review',
    hint: 'Pause after the roadmap, before phase planning',
  },
  {
    key: 'phasePlanReview',
    label: 'Phase plan review',
    hint: 'Pause after each phase plan, before implementation',
  },
  {
    key: 'manualPublish',
    label: 'Manual publish',
    hint: 'Review the diff and PR before publishing',
  },
];

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  auto: 'Auto',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

/**
 * Phase rows that apply to a pipeline. Workspace scope adds Utilities and the
 * workspace-only rows; feature scope (config editor, creation wizard) shows
 * only the phases the chosen pipeline runs.
 */
export function applicablePhaseFields(
  pipeline: string,
  workspaceScope: boolean,
): ReadonlyArray<PhaseField> {
  return PHASE_FIELDS.filter((field) => {
    if (field.workspaceOnly === true) return workspaceScope;
    if (pipeline === 'medium') {
      return field.key === 'planning' || field.key === 'implementation' || field.key === 'review';
    }
    return workspaceScope || field.key !== 'utilities';
  });
}

/** Gates that apply per pipeline profile (mirrors the server's rules). */
export function applicableGates(pipeline: string): ReadonlySet<keyof Checkpoints> {
  if (pipeline === 'medium') {
    return new Set(['roadmapReview', 'phasePlanReview', 'manualPublish']);
  }
  return new Set([
    'inquiryReview',
    'researchReview',
    'pickLook',
    'designReview',
    'roadmapReview',
    'phasePlanReview',
    'manualPublish',
  ]);
}

/** Gates a refactor pass can stop at: it inherits its parent's look, so it never picks one. */
export function applicablePassGates(pipeline: string): ReadonlySet<keyof Checkpoints> {
  return new Set([...applicableGates(pipeline)].filter((key) => key !== 'pickLook'));
}

/** The gates to offer: Pick a look only when the connected server reports it. */
export function offeredGates(
  gates: ReadonlySet<keyof Checkpoints>,
  checkpoints: Checkpoints,
): ReadonlyArray<GateField> {
  return GATE_FIELDS.filter(
    (gate) =>
      gates.has(gate.key) && (gate.key !== 'pickLook' || checkpoints.pickLook !== undefined),
  );
}

export function pipelineLabel(pipeline: string): string {
  if (pipeline === 'medium') return 'Medium';
  if (pipeline === 'moonshot') return 'Moonshot';
  return 'Large';
}

export function modelDisplayName(
  catalogue: ModelCatalogue | null,
  provider: string,
  id: string,
): string {
  const info = catalogue?.providerModels[provider]?.find((m) => m.id === id);
  return info?.displayName !== undefined && info.displayName !== '' ? info.displayName : id;
}

/**
 * The stored selection is `provider:model` when more than one provider is
 * detected (matching dispatch resolution), else the bare model id.
 */
export function selectionValue(
  catalogue: ModelCatalogue | null,
  provider: string,
  id: string,
): string {
  if (catalogue !== null && catalogue.providerOrder.length > 1) return `${provider}:${id}`;
  return id;
}

export function catalogueModelForSelection(catalogue: ModelCatalogue | null, value: string) {
  if (catalogue === null || value === '') return undefined;
  for (const provider of catalogue.providerOrder) {
    const model = (catalogue.providerModels[provider] ?? []).find((candidate) =>
      [candidate.id, ...(candidate.aliases ?? [])].some(
        (candidateValue) =>
          value === candidateValue || value === selectionValue(catalogue, provider, candidateValue),
      ),
    );
    if (model !== undefined) return { provider, model };
  }
  return undefined;
}

/** A stored model's readable name, or the raw value when the catalogue lacks it. */
export function modelLabel(catalogue: ModelCatalogue | null, value: string): string {
  const found = catalogueModelForSelection(catalogue, value);
  return found === undefined ? value : modelDisplayName(catalogue, found.provider, found.model.id);
}

export function automaticEffort(field: PhaseField, pipeline: string): EffortLevel {
  if (field.key === 'utilities') return 'low';
  return pipeline === 'medium' ? 'medium' : 'high';
}

export function modelEffortCapabilities(
  catalogue: ModelCatalogue | null,
  modelValue: string,
): readonly EffortLevel[] {
  return catalogueModelForSelection(catalogue, modelValue)?.model.effortCapabilities ?? [];
}
