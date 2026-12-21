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
 * Main-process adapter for structured configuration: per-feature config
 * (models per phase, inquireness, gates), workspace defaults, and the model
 * catalogue that powers the pickers. Everything talks to the authoritative
 * server through the gateway transport; the renderer never composes REST
 * paths or sees snake_case server shapes.
 */
import type { z } from 'zod';
import {
  ActionResponseSchema,
  FeatureConfigResponseSchema,
  FeatureDetailResponseSchema,
  ModelCatalogResponseSchema,
  ProviderModelRefreshResponseSchema,
  RuntimeConfigResponseSchema,
  type ServerEffortDefaultsSchema,
  type ServerModelDefaultsSchema,
  type ServerCheckpointsSchema,
  type ServerFeatureConfigSchema,
} from '../shared/api/parse';
import { assertCompatibleApiVersion } from '../shared/apiVersion';
import {
  buildCanonicalError,
  CanonicalErrorException,
  toCanonicalError,
  type CanonicalError,
} from '../shared/errors';
import {
  FeatureConfigSaveRequestSchema,
  FeatureConfigTargetRequestSchema,
  FeatureConfigUpdateRequestSchema,
  FeatureIdSchema,
  WorkspaceDefaultsSaveRequestSchema,
  type Checkpoints,
  type ConfigBinding,
  type FeatureConfigSaveOutcome,
  type FeatureConfigSaveRequest,
  type FeatureConfigTarget,
  type FeatureConfigTargetRequest,
  type WorkspaceDefaultsSaveOutcome,
  type WorkspaceDefaultsSaveRequest,
  type WorkspaceDefaultsTarget,
  type EffortLevel,
  type FeatureConfig,
  type FeatureConfigSnapshot,
  type FeatureConfigUpdateRequest,
  type ModelCatalogue,
  type PhaseEffort,
  type PhaseModels,
  type ProviderModelRefreshResult,
  type WorkspaceDefaults,
} from '../shared/ipc';
import { mapServerError, serverRequest, type ServerTransport } from './serverClient';
import { captureServerIdentity, type ServerIdentitySource } from './serverFence';
import { toReadinessSnapshot } from './setup';
import { defined, definedNonEmpty } from '../shared/defined';

function toPhaseModels(models: z.output<typeof ServerModelDefaultsSchema>): PhaseModels {
  const entry = (value: string | undefined): string | undefined =>
    value === undefined || value === '' ? undefined : value;
  return {
    ...defined('inquiry', entry(models.inquiry) === undefined ? undefined : models.inquiry),
    ...defined('research', entry(models.research) === undefined ? undefined : models.research),
    ...defined('planning', entry(models.planning) === undefined ? undefined : models.planning),
    ...defined(
      'implementation',
      entry(models.implementation) === undefined ? undefined : models.implementation,
    ),
    ...defined('review', entry(models.review) === undefined ? undefined : models.review),
    ...defined('utilities', entry(models.utilities) === undefined ? undefined : models.utilities),
    ...defined(
      'automaticReview',
      entry(models.automatic_review) === undefined ? undefined : models.automatic_review,
    ),
  };
}

function toServerModels(models: PhaseModels): Record<string, string> {
  return {
    inquiry: models.inquiry ?? '',
    research: models.research ?? '',
    planning: models.planning ?? '',
    implementation: models.implementation ?? '',
    review: models.review ?? '',
    utilities: models.utilities ?? '',
    automatic_review: models.automaticReview ?? '',
  };
}

const EFFORT_LEVELS = new Set<EffortLevel>([
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function effortEntry(value: string | undefined): EffortLevel | undefined {
  return value !== undefined && EFFORT_LEVELS.has(value as EffortLevel)
    ? (value as EffortLevel)
    : undefined;
}

function toPhaseEffort(
  effort: z.output<typeof ServerEffortDefaultsSchema> | undefined,
): PhaseEffort {
  if (effort === undefined) return {};
  const inquiry = effortEntry(effort.inquiry);
  const research = effortEntry(effort.research);
  const planning = effortEntry(effort.planning);
  const implementation = effortEntry(effort.implementation);
  const review = effortEntry(effort.review);
  const utilities = effortEntry(effort.utilities);
  return {
    ...defined('inquiry', inquiry),
    ...defined('research', research),
    ...defined('planning', planning),
    ...defined('implementation', implementation),
    ...defined('review', review),
    ...defined('utilities', utilities),
  };
}

function toServerEffort(effort: PhaseEffort): Record<string, string> {
  return {
    inquiry: effort.inquiry ?? '',
    research: effort.research ?? '',
    planning: effort.planning ?? '',
    implementation: effort.implementation ?? '',
    review: effort.review ?? '',
    utilities: effort.utilities ?? '',
  };
}

function toCheckpoints(cp: z.output<typeof ServerCheckpointsSchema>): Checkpoints {
  return {
    inquiryReview: cp.inquiry_review ?? false,
    researchReview: cp.research_review ?? false,
    ...defined('pickLook', cp.pick_look),
    designReview: cp.design_review ?? false,
    roadmapReview: cp.roadmap_review ?? false,
    phasePlanReview: cp.phase_plan_review ?? false,
    manualPublish: cp.manual_publish ?? false,
    draftPublish: cp.draft_publish ?? false,
  };
}

function toServerCheckpoints(cp: Checkpoints): Record<string, boolean> {
  return {
    inquiry_review: cp.inquiryReview,
    research_review: cp.researchReview,
    ...defined('pick_look', cp.pickLook),
    design_review: cp.designReview,
    roadmap_review: cp.roadmapReview,
    phase_plan_review: cp.phasePlanReview,
    manual_publish: cp.manualPublish,
    draft_publish: cp.draftPublish,
  };
}

function normalizeInquireness(value: string | undefined): 'none' | 'medium' | 'high' {
  return value === 'none' || value === 'high' ? value : 'medium';
}

function normalizeInputNotifications(value: string | undefined): 'default' | 'enabled' | 'muted' {
  return value === 'enabled' || value === 'muted' ? value : 'default';
}

function normalizeAutomaticReviewMode(
  value: string | undefined,
): 'default' | 'enabled' | 'disabled' | 'dangerously_skip_permissions' {
  return value === 'enabled' || value === 'disabled' || value === 'dangerously_skip_permissions'
    ? value
    : 'default';
}

function toFeatureConfig(cfg: z.output<typeof ServerFeatureConfigSchema>): FeatureConfig {
  return {
    models: toPhaseModels(cfg.models),
    effort: toPhaseEffort(cfg.effort),
    inquireness: normalizeInquireness(cfg.inquireness),
    checkpoints: toCheckpoints(cfg.checkpoints),
    pipeline: cfg.pipeline ?? '',
    inputNotifications: normalizeInputNotifications(cfg.input_notifications),
    automaticReviewMode: normalizeAutomaticReviewMode(cfg.automatic_review_mode),
    ...(cfg.allow_remote_verification === undefined
      ? {}
      : { allowRemoteVerification: cfg.allow_remote_verification }),
  };
}

export interface ConfigServiceDeps {
  /** The connected server and connection generation; verified saves are bound to it. */
  identity?: ServerIdentitySource;
  now?: () => number;
}

export class ConfigService {
  private readonly identity: ServerIdentitySource | undefined;
  private readonly now: () => number;

  constructor(
    private readonly transport: ServerTransport,
    deps: ConfigServiceDeps = {},
  ) {
    this.identity = deps.identity;
    this.now = deps.now ?? Date.now;
  }

  async getFeatureConfig(featureId: string): Promise<FeatureConfigSnapshot> {
    const id = FeatureIdSchema.parse(featureId);
    const body = await serverRequest(
      this.transport,
      `/api/v1/features/${encodeURIComponent(id)}/config`,
      undefined,
    );
    const parsed = FeatureConfigResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_FEATURE_CONFIG: invalid server response');
    assertCompatibleApiVersion(parsed.data.api_version);
    return {
      featureId: parsed.data.feature_id,
      current: toFeatureConfig(parsed.data.current),
      defaults: toFeatureConfig(parsed.data.defaults),
      ...publishability(parsed.data.publishability),
    };
  }

  async updateFeatureConfig(request: FeatureConfigUpdateRequest): Promise<FeatureConfigSnapshot> {
    const req = FeatureConfigUpdateRequestSchema.parse(request);
    const body = await serverRequest(
      this.transport,
      `/api/v1/features/${encodeURIComponent(req.featureId)}/config`,
      {
        method: 'POST',
        body: {
          models: toServerModels(req.config.models),
          effort: toServerEffort(req.config.effort),
          inquireness: req.config.inquireness,
          checkpoints: toServerCheckpoints(req.config.checkpoints),
          ...definedNonEmpty('pipeline', req.config.pipeline),
          input_notifications: req.config.inputNotifications,
          automatic_review_mode: req.config.automaticReviewMode,
          ...(req.config.allowRemoteVerification === undefined
            ? {}
            : { allow_remote_verification: req.config.allowRemoteVerification }),
        },
      },
    );
    const parsed = ActionResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_FEATURE_CONFIG_SAVE: invalid server response');
    assertCompatibleApiVersion(parsed.data.api_version);
    return this.getFeatureConfig(req.featureId);
  }

  async getWorkspaceDefaults(): Promise<WorkspaceDefaults> {
    const body = await serverRequest(this.transport, '/api/v1/config/runtime', undefined);
    const parsed = RuntimeConfigResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_WORKSPACE_DEFAULTS: invalid server response');
    assertCompatibleApiVersion(parsed.data.api_version);
    const defaults = parsed.data.feature_defaults;
    return {
      models: toPhaseModels(defaults.models),
      effort: toPhaseEffort(defaults.effort),
      inquireness: normalizeInquireness(defaults.inquireness),
      checkpoints: toCheckpoints(defaults.checkpoints ?? {}),
      pipeline: defaults.pipeline ?? '',
      muteFeatureInput: parsed.data.notifications?.mute_feature_input ?? false,
      automaticReviewEnabled: defaults.automatic_review_enabled ?? false,
      dangerouslySkipPermissions: defaults.dangerously_skip_permissions ?? false,
    };
  }

  async updateWorkspaceDefaults(defaults: WorkspaceDefaults): Promise<WorkspaceDefaults> {
    const body = await serverRequest(this.transport, '/api/v1/config/runtime', {
      method: 'PATCH',
      body: workspaceDefaultsBody(defaults),
    });
    const parsed = ActionResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_WORKSPACE_DEFAULTS_SAVE: invalid server response');
    assertCompatibleApiVersion(parsed.data.api_version);
    return this.getWorkspaceDefaults();
  }

  // --- Verified, bound reads and saves ---------------------------------------

  private binding(): ConfigBinding {
    const identity = captureServerIdentity(this.identity);
    return { serverKey: identity.serverKey, generation: identity.generation };
  }

  private isBound(binding: ConfigBinding): boolean {
    const now = this.binding();
    return now.serverKey === binding.serverKey && now.generation === binding.generation;
  }

  private async featureDetail(featureId: string) {
    const body = await serverRequest(
      this.transport,
      `/api/v1/features/${encodeURIComponent(featureId)}`,
      undefined,
    );
    const parsed = FeatureDetailResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_FEATURE_CONFIG: invalid feature response');
    return parsed.data.feature;
  }

  /**
   * One verified read of a feature's configuration: its record, the current
   * workspace values it inherits and, for a parent with an active child (or
   * that child), the other record of the pair. Throws E_SERVER_SWITCHED when
   * the connection changed while reading.
   */
  async readFeatureConfigTarget(request: FeatureConfigTargetRequest): Promise<FeatureConfigTarget> {
    const { featureId } = FeatureConfigTargetRequestSchema.parse(request);
    const binding = this.binding();
    const [detail, snapshot, workspace] = await Promise.all([
      this.featureDetail(featureId),
      this.getFeatureConfig(featureId),
      this.getWorkspaceDefaults(),
    ]);
    // A pass inherits its parent's look, so it has no Pick a look stop to edit.
    if (detail.parent_id !== undefined && detail.parent_id !== '') {
      delete snapshot.current.checkpoints.pickLook;
    }
    let pair: FeatureConfigTarget['pair'];
    let pairBlocked: FeatureConfigTarget['pairBlocked'];
    let parentId: string | undefined;
    let parentName = '';
    let child: { id: string; name: string; relationship_state?: string | undefined } | undefined;
    if (detail.active_child !== undefined && detail.active_child.outcome === undefined) {
      parentId = detail.id;
      parentName = detail.name;
      child = detail.active_child;
    } else if (detail.parent_id !== undefined && detail.parent_id !== '') {
      const parent = await this.featureDetail(detail.parent_id);
      if (parent.active_child?.id === detail.id && parent.active_child.outcome === undefined) {
        parentId = parent.id;
        parentName = parent.name;
        child = parent.active_child;
      }
    }
    if (parentId !== undefined && child !== undefined) {
      if ((child.relationship_state ?? '').includes('discard')) {
        pairBlocked = 'discard-pending';
      } else {
        const otherId = featureId === parentId ? child.id : parentId;
        pair = {
          parentId,
          parentName,
          childId: child.id,
          childName: child.name,
          other: await this.getFeatureConfig(otherId),
        };
      }
    }
    if (!this.isBound(binding)) {
      throw new CanonicalErrorException(buildCanonicalError('E_SERVER_SWITCHED'));
    }
    return {
      binding,
      featureId,
      featureName: detail.name,
      activeRun: detail.active_run,
      snapshot,
      workspace,
      ...(pair === undefined ? {} : { pair }),
      ...(pairBlocked === undefined ? {} : { pairBlocked }),
      readAt: this.now(),
    };
  }

  /**
   * Recheck → write → read back, bound to the binding the editor read from.
   * The server cannot compare-and-set, so the recheck narrows (but cannot
   * close) the window for another writer; the readback catches what slips
   * through. Nothing is sent unless the target, the pair and the values the
   * draft was edited against all still match.
   */
  async saveFeatureConfigTarget(
    request: FeatureConfigSaveRequest,
  ): Promise<FeatureConfigSaveOutcome> {
    const req = FeatureConfigSaveRequestSchema.parse(request);
    if (!this.isBound(req.binding)) return { outcome: 'target-changed' };
    let fresh: FeatureConfigTarget;
    try {
      fresh = await this.readFeatureConfigTarget({ featureId: req.featureId });
    } catch (err) {
      if (!this.isBound(req.binding)) return { outcome: 'target-changed' };
      return { outcome: 'rejected', error: toCanonicalError(err, 'E_INTERNAL') };
    }
    if (fresh.activeRun !== req.activeRun || !sameBinding(fresh.binding, req.binding))
      return { outcome: 'target-changed' };
    const pairNow = fresh.pair;
    if (
      fresh.pairBlocked !== undefined ||
      (req.pair === undefined) !== (pairNow === undefined) ||
      (req.pair !== undefined &&
        (pairNow?.parentId !== req.pair.parentId || pairNow.childId !== req.pair.childId))
    ) {
      return { outcome: 'pair-changed', target: fresh };
    }
    const omit = req.omit ?? { checkpoints: false, automaticReviewMode: false };
    if (req.pair !== undefined && !omit.checkpoints && !omit.automaticReviewMode) {
      // The server can fail a paired update that carries both groups.
      return {
        outcome: 'rejected',
        error: buildCanonicalError('E_INTERNAL', {
          diagnostics: 'a paired save must leave out checkpoints or Auto mode',
        }),
      };
    }
    const fullCompare = { checkpoints: true, automaticReviewMode: true };
    if (
      (!omit.automaticReviewMode &&
        req.expected.automaticReviewMode !== req.config.automaticReviewMode &&
        req.expectedWorkspaceSkip !== (fresh.workspace.dangerouslySkipPermissions === true)) ||
      !sameFeatureConfig(fresh.snapshot, req.expected, fullCompare) ||
      (req.pair !== undefined &&
        pairNow !== undefined &&
        !sameFeatureConfig(pairNow.other, req.pair.otherExpected, fullCompare))
    ) {
      return { outcome: 'changed', target: fresh };
    }
    if (!this.isBound(req.binding)) return { outcome: 'target-changed' };

    const body = {
      models: toServerModels(req.config.models),
      effort: toServerEffort(req.config.effort),
      inquireness: req.config.inquireness,
      ...(omit.checkpoints ? {} : { checkpoints: toServerCheckpoints(req.config.checkpoints) }),
      ...definedNonEmpty('pipeline', req.config.pipeline),
      input_notifications: req.config.inputNotifications,
      ...(omit.automaticReviewMode
        ? {}
        : { automatic_review_mode: req.config.automaticReviewMode }),
      ...(req.pair === undefined &&
      req.config.allowRemoteVerification !== undefined &&
      req.config.allowRemoteVerification !== req.expected.allowRemoteVerification
        ? { allow_remote_verification: req.config.allowRemoteVerification }
        : {}),
    };
    const written = await this.dispatchWrite(
      `/api/v1/features/${encodeURIComponent(req.featureId)}/config`,
      { method: 'POST', body },
      req.binding,
    );
    if (written !== null) return written;

    let readback: FeatureConfigTarget;
    try {
      readback = await this.readFeatureConfigTarget({ featureId: req.featureId });
    } catch (err) {
      return {
        outcome: 'uncertain',
        stage: 'readback',
        error: toCanonicalError(err, 'E_INTERNAL'),
      };
    }
    if (readback.activeRun !== req.activeRun || !sameBinding(readback.binding, req.binding)) {
      return {
        outcome: 'uncertain',
        stage: 'readback',
        error: buildCanonicalError('E_SERVER_SWITCHED'),
      };
    }
    const compare = {
      checkpoints: !omit.checkpoints,
      automaticReviewMode: !omit.automaticReviewMode,
    };
    const matches =
      sameFeatureConfig(readback.snapshot, req.config, compare) &&
      (req.pair === undefined ||
        (readback.pair !== undefined &&
          readback.pair.parentId === req.pair.parentId &&
          readback.pair.childId === req.pair.childId &&
          sameFeatureConfig(
            readback.pair.other,
            {
              ...req.config,
              pipeline: req.pair.otherExpected.pipeline,
              allowRemoteVerification: req.pair.otherExpected.allowRemoteVerification,
            },
            compare,
          )));
    return { outcome: matches ? 'saved' : 'mismatch', target: readback };
  }

  async readWorkspaceDefaultsTarget(): Promise<WorkspaceDefaultsTarget> {
    const binding = this.binding();
    const defaults = await this.getWorkspaceDefaults();
    if (!this.isBound(binding)) {
      throw new CanonicalErrorException(buildCanonicalError('E_SERVER_SWITCHED'));
    }
    return { binding, defaults, readAt: this.now() };
  }

  async saveWorkspaceDefaultsTarget(
    request: WorkspaceDefaultsSaveRequest,
  ): Promise<WorkspaceDefaultsSaveOutcome> {
    const req = WorkspaceDefaultsSaveRequestSchema.parse(request);
    if (!this.isBound(req.binding)) return { outcome: 'target-changed' };
    let fresh: WorkspaceDefaultsTarget;
    try {
      fresh = await this.readWorkspaceDefaultsTarget();
    } catch (err) {
      if (!this.isBound(req.binding)) return { outcome: 'target-changed' };
      return { outcome: 'rejected', error: toCanonicalError(err, 'E_INTERNAL') };
    }
    if (!sameBinding(fresh.binding, req.binding)) return { outcome: 'target-changed' };
    if (!sameWorkspaceDefaults(fresh.defaults, req.expected)) {
      return { outcome: 'changed', target: fresh };
    }
    if (!this.isBound(req.binding)) return { outcome: 'target-changed' };
    const written = await this.dispatchWrite(
      '/api/v1/config/runtime',
      { method: 'PATCH', body: workspaceDefaultsBody(req.defaults) },
      req.binding,
    );
    if (written !== null) return written;
    let readback: WorkspaceDefaultsTarget;
    try {
      readback = await this.readWorkspaceDefaultsTarget();
    } catch (err) {
      return {
        outcome: 'uncertain',
        stage: 'readback',
        error: toCanonicalError(err, 'E_INTERNAL'),
      };
    }
    if (!sameBinding(readback.binding, req.binding)) {
      return {
        outcome: 'uncertain',
        stage: 'readback',
        error: buildCanonicalError('E_SERVER_SWITCHED'),
      };
    }
    return {
      outcome: sameWorkspaceDefaults(readback.defaults, req.defaults) ? 'saved' : 'mismatch',
      target: readback,
    };
  }

  /**
   * Sends one write. Returns null when the server accepted it; otherwise the
   * outcome: a 4xx is a definite rejection (nothing changed), while a thrown
   * transport, a 5xx, an unreadable acknowledgement or a connection change
   * leaves the write's effect unknown.
   */
  private async dispatchWrite(
    path: string,
    init: { method: 'POST' | 'PATCH'; body: unknown },
    binding: ConfigBinding,
  ): Promise<WriteFailure | null> {
    let status: number;
    let responseBody: unknown;
    try {
      const result = await this.transport.apiRequest(path, init);
      status = result.status;
      responseBody = result.body;
      if (status < 200 || status >= 300) {
        const error = mapServerError(result).canonical;
        return status >= 400 && status < 500
          ? { outcome: 'rejected', error }
          : { outcome: 'uncertain', stage: 'write', error };
      }
    } catch (err) {
      return { outcome: 'uncertain', stage: 'write', error: toCanonicalError(err, 'E_INTERNAL') };
    }
    if (!this.isBound(binding)) {
      return {
        outcome: 'uncertain',
        stage: 'write',
        error: buildCanonicalError('E_SERVER_SWITCHED'),
      };
    }
    if (!ActionResponseSchema.safeParse(responseBody).success) {
      return {
        outcome: 'uncertain',
        stage: 'write',
        error: buildCanonicalError('E_BAD_API_RESPONSE'),
      };
    }
    return null;
  }

  async getModelCatalogue(): Promise<ModelCatalogue> {
    const body = await serverRequest(this.transport, '/api/v1/catalog/models', undefined);
    const parsed = ModelCatalogResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_MODEL_CATALOGUE: invalid server response');
    return toModelCatalogue(parsed.data);
  }

  async refreshProviderModels(provider: string): Promise<ProviderModelRefreshResult> {
    const body = await serverRequest(this.transport, '/api/v1/catalog/models/refresh', {
      method: 'POST',
      body: { provider },
    });
    const parsed = ProviderModelRefreshResponseSchema.safeParse(body);
    if (!parsed.success) throw new Error('E_PROVIDER_MODEL_REFRESH: invalid server response');
    assertCompatibleApiVersion(parsed.data.api_version);
    return {
      readiness: toReadinessSnapshot(parsed.data.readiness),
      catalogue: toModelCatalogue(parsed.data.catalog),
    };
  }
}

function toModelCatalogue(data: z.output<typeof ModelCatalogResponseSchema>): ModelCatalogue {
  assertCompatibleApiVersion(data.api_version);
  const providerModels: ModelCatalogue['providerModels'] = {};
  for (const [provider, models] of Object.entries(data.provider_models ?? {})) {
    providerModels[provider] = models.map((m) => ({
      id: m.id,
      ...(m.display_name === undefined || m.display_name === ''
        ? {}
        : { displayName: m.display_name }),
      ...defined(
        'aliases',
        m.aliases === undefined ? undefined : m.aliases.filter((alias) => alias.trim() !== ''),
      ),
      ...definedNonEmpty('category', m.category),
      ...(m.context_window === undefined || m.context_window <= 0
        ? {}
        : { contextWindow: m.context_window }),
      ...defined(
        'effortCapabilities',
        m.effort_capabilities === undefined
          ? undefined
          : m.effort_capabilities.filter((value): value is EffortLevel =>
              EFFORT_LEVELS.has(value as EffortLevel),
            ),
      ),
    }));
  }
  return {
    providerOrder: data.provider_order ?? [],
    providerModels,
    phaseDefaults: toPhaseModels(data.phase_defaults ?? {}),
    phaseProviderModels: data.phase_provider_models ?? {},
    chatDefaultEffort: data.chat_default_effort ?? {},
  };
}

type WriteFailure =
  | { outcome: 'rejected'; error: CanonicalError }
  | { outcome: 'uncertain'; stage: 'write'; error: CanonicalError };

function workspaceDefaultsBody(defaults: WorkspaceDefaults) {
  return {
    defaults: {
      models: toServerModels(defaults.models),
      effort: toServerEffort(defaults.effort),
      inquireness: defaults.inquireness,
      checkpoints: toServerCheckpoints(defaults.checkpoints),
      ...definedNonEmpty('pipeline', defaults.pipeline),
      automatic_review_enabled: defaults.automaticReviewEnabled,
      dangerously_skip_permissions: defaults.dangerouslySkipPermissions ?? false,
    },
    notifications: { mute_feature_input: defaults.muteFeatureInput },
  };
}

/**
 * Manual publish is a real choice only when every repository can be
 * published; the gate's own checked value says nothing about that.
 */
function publishability(
  wire: { manual_publish: boolean; repos?: Record<string, boolean> | undefined } | undefined,
): { manualPublishAvailable: boolean; unpublishableRepos?: string[] } {
  const repos = wire?.repos;
  if (repos === undefined) return { manualPublishAvailable: true };
  const blocked = Object.entries(repos)
    .filter(([, publishable]) => !publishable)
    .map(([name]) => name)
    .sort();
  return blocked.length === 0
    ? { manualPublishAvailable: true }
    : { manualPublishAvailable: false, unpublishableRepos: blocked };
}

function sameBinding(a: ConfigBinding, b: ConfigBinding): boolean {
  return a.serverKey === b.serverKey && a.generation === b.generation;
}

function sameRecord(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    const x = left[key] ?? '';
    const y = right[key] ?? '';
    if (x !== y) return false;
  }
  return true;
}

const ALL_GATES: ReadonlyArray<keyof Checkpoints> = [
  'inquiryReview',
  'researchReview',
  'pickLook',
  'designReview',
  'roadmapReview',
  'phasePlanReview',
  'manualPublish',
  'draftPublish',
];

/** The gates the server keeps for a record; others are filtered on write. */
function comparableGates(pipeline: string, manualPublishAvailable: boolean) {
  const base: Array<keyof Checkpoints> =
    pipeline === 'medium'
      ? ['roadmapReview', 'phasePlanReview', 'draftPublish']
      : [
          'inquiryReview',
          'researchReview',
          'pickLook',
          'designReview',
          'roadmapReview',
          'phasePlanReview',
          'draftPublish',
        ];
  return manualPublishAvailable ? [...base, 'manualPublish' as const] : base;
}

/** Compares a record against submitted values on the axes the editor controls. */
function sameFeatureConfig(
  record: FeatureConfigSnapshot,
  config: FeatureConfig,
  compare: { checkpoints: boolean; automaticReviewMode: boolean },
): boolean {
  const current = record.current;
  if (current.pipeline !== config.pipeline) return false;
  if (!sameRecord(current.models, config.models)) return false;
  if (!sameRecord(current.effort, config.effort)) return false;
  if (current.inquireness !== config.inquireness) return false;
  if (current.inputNotifications !== config.inputNotifications) return false;
  if (current.allowRemoteVerification !== config.allowRemoteVerification) return false;
  if (compare.automaticReviewMode && current.automaticReviewMode !== config.automaticReviewMode) {
    return false;
  }
  if (compare.checkpoints) {
    for (const gate of comparableGates(current.pipeline, record.manualPublishAvailable)) {
      // Paired editors leave Pick a look out, so there is nothing to compare.
      if (gate === 'pickLook' && config.checkpoints.pickLook === undefined) continue;
      if (current.checkpoints[gate] !== config.checkpoints[gate]) return false;
    }
  }
  return true;
}

function sameWorkspaceDefaults(a: WorkspaceDefaults, b: WorkspaceDefaults): boolean {
  return (
    sameRecord(a.models, b.models) &&
    sameRecord(a.effort, b.effort) &&
    a.inquireness === b.inquireness &&
    a.pipeline === b.pipeline &&
    a.muteFeatureInput === b.muteFeatureInput &&
    a.automaticReviewEnabled === b.automaticReviewEnabled &&
    (a.dangerouslySkipPermissions ?? false) === (b.dangerouslySkipPermissions ?? false) &&
    ALL_GATES.every((gate) => a.checkpoints[gate] === b.checkpoints[gate])
  );
}
