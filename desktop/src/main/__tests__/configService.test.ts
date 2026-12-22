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

import { describe, expect, it } from 'vitest';
import { ConfigService } from '../configService';
import type { FeatureConfig } from '../../shared/ipc';
import type { ApiRequestInit, HttpResult } from '../gateway/runtimeGateway';

interface Call {
  path: string;
  init?: ApiRequestInit;
}

function makeService(
  respond: (path: string, init?: ApiRequestInit) => HttpResult | Promise<HttpResult>,
) {
  const calls: Call[] = [];
  const service = new ConfigService({
    apiRequest: (path, init) => {
      calls.push(init === undefined ? { path } : { path, init });
      return Promise.resolve(respond(path, init));
    },
  });
  return { service, calls };
}

const checkpoints = {
  inquiry_review: false,
  research_review: false,
  design_review: false,
  roadmap_review: true,
  phase_plan_review: true,
  manual_publish: true,
  draft_publish: false,
};

describe('ConfigService effort routing', () => {
  it.each(['enabled', 'disabled', 'dangerously_skip_permissions'] as const)(
    'round-trips feature auto mode %s and reviewer model',
    async (mode) => {
      const featureConfig = {
        api_version: 'v1',
        feature_id: 'feat-1',
        current: {
          models: { automatic_review: 'claude:haiku' },
          inquireness: 'medium',
          checkpoints,
          automatic_review_mode: mode,
        },
        defaults: {
          models: { automatic_review: '' },
          inquireness: 'medium',
          checkpoints,
          automatic_review_mode: 'default',
        },
        publishability: { manual_publish: true },
      };
      const { service, calls } = makeService((_path, init) =>
        init?.method === 'POST'
          ? { status: 200, body: { api_version: 'v1' } }
          : { status: 200, body: featureConfig },
      );

      const snapshot = await service.getFeatureConfig('feat-1');
      expect(Reflect.get(snapshot.current, 'automaticReviewMode')).toBe(mode);
      expect(Reflect.get(snapshot.current.models, 'automaticReview')).toBe('claude:haiku');

      const config = Object.assign({}, snapshot.current, { automaticReviewMode: mode });
      await service.updateFeatureConfig({ featureId: 'feat-1', config });
      expect(calls[1]?.init?.body).toEqual(
        expect.objectContaining({
          automatic_review_mode: mode,
          models: expect.objectContaining({ automatic_review: 'claude:haiku' }),
        }),
      );
    },
  );

  it.each([true, false, undefined])(
    'round-trips Pick a look %s and never invents it for a server without it',
    async (pickLook) => {
      const gates = pickLook === undefined ? checkpoints : { ...checkpoints, pick_look: pickLook };
      const settings = { models: {}, inquireness: 'medium', checkpoints: gates };
      const { service, calls } = makeService((_path, init) =>
        init?.method === 'POST'
          ? { status: 200, body: { api_version: 'v1' } }
          : {
              status: 200,
              body: {
                api_version: 'v1',
                feature_id: 'feat-1',
                current: settings,
                defaults: settings,
                publishability: { manual_publish: true },
              },
            },
      );
      const { current } = await service.getFeatureConfig('feat-1');
      expect(current.checkpoints.pickLook).toBe(pickLook);
      await service.updateFeatureConfig({ featureId: 'feat-1', config: current });
      expect(calls[1]?.init?.body).toMatchObject({ checkpoints: gates });
      expect('pick_look' in (calls[1]?.init?.body as typeof settings).checkpoints).toBe(
        pickLook !== undefined,
      );
    },
  );

  it('round-trips workspace automatic-review enablement and reviewer selection', async () => {
    const runtimeConfig = {
      api_version: 'v1',
      feature_defaults: {
        models: { automatic_review: 'opencode:anthropic/claude-haiku' },
        inquireness: 'medium',
        checkpoints,
        pipeline: 'large',
        automatic_review_enabled: true,
        dangerously_skip_permissions: true,
      },
      notifications: { mute_feature_input: false },
    };
    const { service, calls } = makeService((_path, init) =>
      init?.method === 'PATCH'
        ? { status: 200, body: { api_version: 'v1' } }
        : { status: 200, body: runtimeConfig },
    );

    const defaults = await service.getWorkspaceDefaults();
    expect(Reflect.get(defaults, 'automaticReviewEnabled')).toBe(true);
    expect(defaults.dangerouslySkipPermissions).toBe(true);
    expect(Reflect.get(defaults.models, 'automaticReview')).toBe('opencode:anthropic/claude-haiku');

    await service.updateWorkspaceDefaults(
      Object.assign({}, defaults, {
        automaticReviewEnabled: false,
        dangerouslySkipPermissions: false,
      }),
    );
    expect(calls[1]?.init?.body).toEqual(
      expect.objectContaining({
        defaults: expect.objectContaining({
          automatic_review_enabled: false,
          dangerously_skip_permissions: false,
          models: expect.objectContaining({
            automatic_review: 'opencode:anthropic/claude-haiku',
          }),
        }),
      }),
    );
  });

  it('round-trips per-phase effort through feature config updates', async () => {
    const featureConfig = {
      api_version: 'v1',
      feature_id: 'feat-1',
      current: {
        models: { implementation: 'claude:opus', research: 'claude:sonnet' },
        effort: { implementation: 'high', research: 'medium' },
        inquireness: 'medium',
        checkpoints,
        pipeline: 'large',
        input_notifications: 'default',
      },
      defaults: {
        models: { implementation: 'claude:sonnet' },
        effort: { implementation: 'auto' },
        inquireness: 'medium',
        checkpoints,
        pipeline: 'large',
        input_notifications: 'default',
      },
      publishability: { manual_publish: true },
    };
    const { service, calls } = makeService((path, init) =>
      init?.method === 'POST'
        ? { status: 200, body: { api_version: 'v1' } }
        : { status: 200, body: featureConfig },
    );

    const snapshot = await service.getFeatureConfig('feat-1');
    expect(snapshot.current.effort).toEqual({ implementation: 'high', research: 'medium' });

    await service.updateFeatureConfig({
      featureId: 'feat-1',
      config: { ...snapshot.current, effort: { implementation: 'max', research: 'low' } },
    });
    expect(calls[1]?.init?.body).toEqual(
      expect.objectContaining({
        effort: expect.objectContaining({ implementation: 'max', research: 'low' }),
      }),
    );
  });

  it('preserves ordered effort capabilities in the model catalogue', async () => {
    const { service } = makeService(() => ({
      status: 200,
      body: {
        api_version: 'v1',
        provider_order: ['claude'],
        provider_models: {
          claude: [
            {
              id: 'opus',
              display_name: 'Opus',
              aliases: ['opus-latest'],
              effort_capabilities: ['low', 'medium', 'high', 'max'],
            },
          ],
        },
        phase_defaults: { implementation: 'opus' },
        phase_provider_models: { implementation: { claude: ['opus'] } },
        chat_default_effort: { claude: 'high' },
      },
    }));

    const catalogue = await service.getModelCatalogue();
    expect(catalogue.providerModels.claude?.[0]?.aliases).toEqual(['opus-latest']);
    expect(catalogue.providerModels.claude?.[0]?.effortCapabilities).toEqual([
      'low',
      'medium',
      'high',
      'max',
    ]);
    expect(catalogue.chatDefaultEffort?.claude).toBe('high');
  });

  it('rejects an unknown chat default effort from the server', async () => {
    const { service } = makeService(() => ({
      status: 200,
      body: {
        api_version: 'v1',
        provider_order: ['claude'],
        provider_models: { claude: [{ id: 'opus', display_name: 'Opus' }] },
        phase_defaults: { implementation: 'opus' },
        phase_provider_models: { implementation: { claude: ['opus'] } },
        chat_default_effort: { claude: 'impossible' },
      },
    }));
    await expect(service.getModelCatalogue()).rejects.toThrow('E_MODEL_CATALOGUE');
  });

  it('refreshes one provider and converts the combined readiness and catalogue response', async () => {
    const { service, calls } = makeService(() => ({
      status: 200,
      body: {
        api_version: 'v1',
        readiness: {
          api_version: 'v1',
          ready: true,
          providers: [
            {
              name: 'claude',
              installed: true,
              version: '2.1.220',
              ready: true,
            },
          ],
          models: { available: true, models: ['claude-new'] },
          configuration: { valid: true },
          workspace: { roots: [], repositories: [] },
          issues: [],
        },
        catalog: {
          api_version: 'v1',
          provider_order: ['claude'],
          provider_models: {
            claude: [{ id: 'claude-new', display_name: 'Claude New', category: 'capable' }],
          },
          phase_defaults: { implementation: 'claude-new' },
          phase_provider_models: { implementation: { claude: ['claude-new'] } },
        },
      },
    }));

    const result = await service.refreshProviderModels('claude');

    expect(calls).toEqual([
      {
        path: '/api/v1/catalog/models/refresh',
        init: { method: 'POST', body: { provider: 'claude' } },
      },
    ]);
    expect(result.readiness.providers[0]).toEqual({
      name: 'claude',
      installed: true,
      version: '2.1.220',
      ready: true,
    });
    expect(result.catalogue.providerModels.claude).toEqual([
      { id: 'claude-new', displayName: 'Claude New', category: 'capable' },
    ]);
  });
});

// --- Verified, bound saves ----------------------------------------------------

function featureDetail(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api_version: 'v1',
    feature: {
      id,
      name: id === 'parent' ? 'Parent work' : id === 'child' ? 'Child refactor' : 'Feature one',
      slug: id,
      status: 'running',
      current_phase: 'implement',
      repos: ['repo'],
      created_at: '2026-01-01T00:00:00Z',
      active_run: 2,
      run_count: 2,
      progress: {},
      actions: [],
      automatic_review: { mode: 'default', enabled: false, source: 'global' },
      review_gate: { reviewing_gate: false, review_fixing: false, validating_plan: false },
      ...extra,
    },
  };
}

function activeChild(extra: Record<string, unknown> = {}) {
  return {
    id: 'child',
    name: 'Child refactor',
    kind: 'refactor',
    display_token: 'R1',
    display_state: 'running',
    pipeline: 'medium',
    status: 'running',
    started_at: '2026-01-02T00:00:00Z',
    cost: { total_usd: 0, by_phase: {} },
    integration_state: 'none',
    warnings: [],
    ...extra,
  };
}

function wireConfig(overrides: Record<string, unknown> = {}) {
  return {
    models: { implementation: 'claude:opus' },
    effort: { implementation: 'high' },
    inquireness: 'medium',
    checkpoints,
    pipeline: 'large',
    input_notifications: 'default',
    automatic_review_mode: 'default',
    ...overrides,
  };
}

const RUNTIME = {
  api_version: 'v1',
  feature_defaults: {
    models: { implementation: 'claude:sonnet' },
    inquireness: 'medium',
    checkpoints,
    pipeline: 'large',
    automatic_review_enabled: false,
    dangerously_skip_permissions: false,
  },
  notifications: { mute_feature_input: false },
};

/**
 * A small fake server: config per feature id, runtime defaults, and an
 * optional hook to intercept writes. Identity is a mutable cell the test
 * flips to simulate switches and reconnects.
 */
function fakeServer(opts: {
  configs: Record<string, Record<string, unknown>>;
  details?: Record<string, Record<string, unknown>>;
  onWrite?: (path: string, body: Record<string, unknown>) => HttpResult | Promise<HttpResult>;
  repos?: Record<string, boolean>;
}) {
  const identity = { serverKey: 'srv-a' as string | null, generation: 4 };
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  let runtime: Record<string, unknown> = structuredClone(RUNTIME);
  const service = new ConfigService(
    {
      apiRequest: async (path, init) => {
        if (init?.method === 'POST' || init?.method === 'PATCH') {
          const body = init.body as Record<string, unknown>;
          writes.push({ path, body });
          if (opts.onWrite !== undefined) {
            const result = await opts.onWrite(path, body);
            if (result.status !== 200) return result;
          }
          if (path === '/api/v1/config/runtime') {
            const defaults = body.defaults as Record<string, unknown>;
            runtime = {
              ...runtime,
              feature_defaults: { ...defaults },
              notifications: body.notifications,
            };
          } else {
            const id = /features\/([^/]+)\/config/.exec(path)?.[1] ?? '';
            const ids = opts.details?.[id]?.pairedWith
              ? [id, String(opts.details[id].pairedWith)]
              : [id];
            for (const target of ids) {
              const prev = opts.configs[target] ?? {};
              opts.configs[target] = {
                ...prev,
                models: body.models,
                effort: body.effort,
                inquireness: body.inquireness,
                input_notifications: body.input_notifications,
                ...(body.allow_remote_verification === undefined
                  ? {}
                  : { allow_remote_verification: body.allow_remote_verification }),
                ...(body.checkpoints === undefined ? {} : { checkpoints: body.checkpoints }),
                ...(body.automatic_review_mode === undefined
                  ? {}
                  : { automatic_review_mode: body.automatic_review_mode }),
              };
            }
          }
          return { status: 200, body: { api_version: 'v1' } };
        }
        if (path === '/api/v1/config/runtime') return { status: 200, body: runtime };
        const configMatch = /features\/([^/]+)\/config$/.exec(path);
        if (configMatch !== null) {
          const id = configMatch[1] ?? '';
          return {
            status: 200,
            body: {
              api_version: 'v1',
              feature_id: id,
              current: opts.configs[id],
              defaults: wireConfig(),
              publishability: { manual_publish: true, repos: opts.repos ?? { repo: true } },
            },
          };
        }
        const detailMatch = /features\/([^/]+)$/.exec(path);
        const id = detailMatch?.[1] ?? '';
        const { pairedWith: _ignored, ...extra } = opts.details?.[id] ?? {};
        return { status: 200, body: featureDetail(id, extra) };
      },
    },
    { identity: () => ({ ...identity }), now: () => 1000 },
  );
  return { service, identity, writes, configs: opts.configs };
}

describe('ConfigService verified saves', () => {
  it('opts in explicitly, verifies readback and omits the flag on unrelated edits', async () => {
    const server = fakeServer({
      configs: { 'feat-1': wireConfig({ allow_remote_verification: false }) },
    });
    const save = async (change: Partial<FeatureConfig>) => {
      const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
      return server.service.saveFeatureConfigTarget({
        featureId: 'feat-1',
        binding: target.binding,
        activeRun: target.activeRun,
        expected: target.snapshot.current,
        config: { ...target.snapshot.current, ...change },
      });
    };
    expect((await save({ allowRemoteVerification: true })).outcome).toBe('saved');
    expect(server.writes[0]?.body.allow_remote_verification).toBe(true);
    expect((await save({ inquireness: 'high' })).outcome).toBe('saved');
    expect(server.writes[1]?.body).not.toHaveProperty('allow_remote_verification');
    expect((await save({ allowRemoteVerification: false })).outcome).toBe('saved');
    expect(server.writes[2]?.body.allow_remote_verification).toBe(false);
  });

  it('derives Manual publish eligibility from repository publishability, not its checked value', async () => {
    const off = { ...checkpoints, manual_publish: false };
    const { service } = fakeServer({
      configs: { 'feat-1': wireConfig({ checkpoints: off }) },
      repos: { api: true, docs: false },
    });
    const target = await service.readFeatureConfigTarget({ featureId: 'feat-1' });
    expect(target.snapshot.manualPublishAvailable).toBe(false);
    expect(target.snapshot.unpublishableRepos).toEqual(['docs']);

    const publishable = fakeServer({ configs: { 'feat-1': wireConfig({ checkpoints: off }) } });
    const read = await publishable.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    expect(read.snapshot.manualPublishAvailable).toBe(true);
    expect(read.binding).toEqual({ serverKey: 'srv-a', generation: 4 });
    expect(read.activeRun).toBe(2);
    expect(read.workspace.models.implementation).toBe('claude:sonnet');
  });

  it('never applies a draft to a newer run with identical values', async () => {
    const details = { 'feat-1': { active_run: 2 } };
    const server = fakeServer({ configs: { 'feat-1': wireConfig() }, details });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    details['feat-1'].active_run++;
    const result = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(result.outcome).toBe('target-changed');
    expect(server.writes).toHaveLength(0);
  });

  it('stops when the workspace skip setting has changed since consent was checked', async () => {
    const server = fakeServer({
      configs: { 'feat-1': wireConfig({ automatic_review_mode: 'enabled' }) },
    });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const result = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expectedWorkspaceSkip: true,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, automaticReviewMode: 'default' },
    });
    expect(result.outcome).toBe('changed');
    expect(server.writes).toHaveLength(0);
  });

  it('rejects a matching readback from a different run', async () => {
    const details = { 'feat-1': { active_run: 2 } };
    const server = fakeServer({
      configs: { 'feat-1': wireConfig() },
      details,
      onWrite: () => {
        details['feat-1'].active_run++;
        return { status: 200, body: {} };
      },
    });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const result = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(result.outcome).toBe('uncertain');
    expect(server.writes).toHaveLength(1);
  });

  it('rechecks, writes once and accepts only a matching readback', async () => {
    const server = fakeServer({ configs: { 'feat-1': wireConfig() } });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const config = { ...target.snapshot.current, inquireness: 'high' as const };
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config,
    });
    expect(outcome.outcome).toBe('saved');
    expect(server.writes).toHaveLength(1);
    expect(server.configs['feat-1']?.inquireness).toBe('high');
  });

  it('sends nothing when the values changed since the editor read them', async () => {
    const server = fakeServer({ configs: { 'feat-1': wireConfig() } });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    server.configs['feat-1'] = wireConfig({ inquireness: 'none' });
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(outcome.outcome).toBe('changed');
    if (outcome.outcome === 'changed') {
      expect(outcome.target.snapshot.current.inquireness).toBe('none');
    }
    expect(server.writes).toHaveLength(0);
  });

  it('binds to two servers with the same feature id by server and generation', async () => {
    const server = fakeServer({ configs: { 'feat-1': wireConfig() } });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    // Switch to another server that happens to have a feature with the same id.
    server.identity.serverKey = 'srv-b';
    server.identity.generation = 5;
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(outcome).toEqual({ outcome: 'target-changed' });
    // A reconnect to the first server is a new generation, so still stale.
    server.identity.serverKey = 'srv-a';
    server.identity.generation = 6;
    const again = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(again).toEqual({ outcome: 'target-changed' });
    expect(server.writes).toHaveLength(0);
  });

  it('reports a 4xx as rejected and a transport failure as uncertain', async () => {
    const rejected = fakeServer({
      configs: { 'feat-1': wireConfig() },
      onWrite: () => ({ status: 400, body: {} }),
    });
    const t1 = await rejected.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const r1 = await rejected.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: t1.binding,
      activeRun: t1.activeRun,
      expected: t1.snapshot.current,
      config: { ...t1.snapshot.current, inquireness: 'high' },
    });
    expect(r1.outcome).toBe('rejected');

    const lost = fakeServer({
      configs: { 'feat-1': wireConfig() },
      onWrite: () => Promise.reject(new Error('socket hang up')),
    });
    const t2 = await lost.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const r2 = await lost.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: t2.binding,
      activeRun: t2.activeRun,
      expected: t2.snapshot.current,
      config: { ...t2.snapshot.current, inquireness: 'high' },
    });
    expect(r2).toEqual(expect.objectContaining({ outcome: 'uncertain', stage: 'write' }));
  });

  it('reports a late readback across a reconnect as uncertain, never as saved', async () => {
    const server = fakeServer({
      configs: { 'feat-1': wireConfig() },
      onWrite: () => {
        // The connection drops and returns while the write is in flight.
        server.identity.generation += 1;
        return { status: 200, body: { api_version: 'v1' } };
      },
    });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(outcome.outcome).toBe('uncertain');
    expect(server.writes).toHaveLength(1);
  });

  it('reports a readback that differs from the submission as a mismatch', async () => {
    const server = fakeServer({
      configs: { 'feat-1': wireConfig() },
      onWrite: () => {
        // Another writer lands between our write and our readback.
        server.configs['feat-1'] = wireConfig({ inquireness: 'none' });
        return { status: 202, body: { api_version: 'v1' } };
      },
    });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'feat-1' });
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'feat-1',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: { ...target.snapshot.current, inquireness: 'high' },
    });
    expect(outcome.outcome).toBe('mismatch');
  });

  it('reads a pair from either record and omits the unchanged optional group', async () => {
    const server = fakeServer({
      configs: {
        parent: wireConfig(),
        child: wireConfig({ pipeline: 'medium' }),
      },
      details: {
        parent: { active_child: activeChild(), pairedWith: 'child' },
        child: { parent_id: 'parent', pairedWith: 'parent' },
      },
    });
    const fromChild = await server.service.readFeatureConfigTarget({ featureId: 'child' });
    expect(fromChild.pair).toEqual(
      expect.objectContaining({ parentId: 'parent', childId: 'child', parentName: 'Parent work' }),
    );
    expect(fromChild.pair?.other.current.pipeline).toBe('large');

    const config = {
      ...fromChild.snapshot.current,
      checkpoints: { ...fromChild.snapshot.current.checkpoints, phasePlanReview: false },
    };
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'child',
      binding: fromChild.binding,
      activeRun: fromChild.activeRun,
      expected: fromChild.snapshot.current,
      config,
      omit: { checkpoints: false, automaticReviewMode: true },
      pair: {
        parentId: 'parent',
        childId: 'child',
        otherExpected: fromChild.pair!.other.current,
      },
    });
    expect(outcome.outcome).toBe('saved');
    expect(server.writes).toHaveLength(1);
    expect(server.writes[0]?.body).not.toHaveProperty('automatic_review_mode');
    expect(server.writes[0]?.body).toHaveProperty('checkpoints');
  });

  it('refuses a paired save that carries both checkpoints and Auto mode without sending it', async () => {
    const server = fakeServer({
      configs: { parent: wireConfig(), child: wireConfig({ pipeline: 'medium' }) },
      details: { parent: { active_child: activeChild(), pairedWith: 'child' } },
    });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'parent' });
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'parent',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: target.snapshot.current,
      pair: { parentId: 'parent', childId: 'child', otherExpected: target.pair!.other.current },
    });
    expect(outcome.outcome).toBe('rejected');
    expect(server.writes).toHaveLength(0);
  });

  it('stops a paired save when the pair changed or a discard is pending', async () => {
    const details: Record<string, Record<string, unknown>> = {
      parent: { active_child: activeChild(), pairedWith: 'child' },
    };
    const server = fakeServer({
      configs: { parent: wireConfig(), child: wireConfig({ pipeline: 'medium' }) },
      details,
    });
    const target = await server.service.readFeatureConfigTarget({ featureId: 'parent' });
    details.parent = { active_child: activeChild({ relationship_state: 'discard_pending' }) };
    const outcome = await server.service.saveFeatureConfigTarget({
      featureId: 'parent',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: target.snapshot.current,
      omit: { checkpoints: true, automaticReviewMode: false },
      pair: { parentId: 'parent', childId: 'child', otherExpected: target.pair!.other.current },
    });
    expect(outcome.outcome).toBe('pair-changed');
    details.parent = {};
    const unpaired = await server.service.saveFeatureConfigTarget({
      featureId: 'parent',
      binding: target.binding,
      activeRun: target.activeRun,
      expected: target.snapshot.current,
      config: target.snapshot.current,
      omit: { checkpoints: true, automaticReviewMode: false },
      pair: { parentId: 'parent', childId: 'child', otherExpected: target.pair!.other.current },
    });
    expect(unpaired.outcome).toBe('pair-changed');
    expect(server.writes).toHaveLength(0);
  });

  it('verifies workspace defaults saves the same way', async () => {
    const server = fakeServer({ configs: {} });
    const target = await server.service.readWorkspaceDefaultsTarget();
    const saved = await server.service.saveWorkspaceDefaultsTarget({
      binding: target.binding,
      expected: target.defaults,
      defaults: { ...target.defaults, inquireness: 'high' },
    });
    expect(saved.outcome).toBe('saved');
    if (saved.outcome === 'saved') expect(saved.target.defaults.inquireness).toBe('high');
    const stale = await server.service.saveWorkspaceDefaultsTarget({
      binding: target.binding,
      expected: target.defaults,
      defaults: { ...target.defaults, inquireness: 'none' },
    });
    expect(stale.outcome).toBe('changed');
    expect(server.writes).toHaveLength(1);
  });
});
