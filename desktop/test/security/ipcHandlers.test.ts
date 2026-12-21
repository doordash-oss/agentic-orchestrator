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

import { describe, expect, it, vi } from 'vitest';
import { registerIpcHandlers, type IpcServices } from '../../src/main/ipcHandlers';
import type { TrustedSender } from '../../src/main/security';
import { IPC_CHANNELS, IPC_EVENTS } from '../../src/shared/ipcChannels';
import {
  defaultSettings,
  type DiagnosticsSnapshot,
  type SessionOutputEvent,
  type ServerUpdateState,
  type SupervisorRecord,
  type SupervisorState,
  type UpdateState,
} from '../../src/shared/ipc';

const trusted: TrustedSender = {
  webContentsIds: new Set([1]),
  allowedOrigins: new Set(['file://']),
};

const goodEvent = {
  sender: { id: 1 },
  senderFrame: { url: 'file:///app/out/renderer/index.html' },
};
const foreignEvent = {
  sender: { id: 99 },
  senderFrame: { url: 'https://evil.example.com/' },
};

function emptyReadinessSnapshot() {
  return {
    ready: false,
    providers: [],
    models: { available: false },
    configuration: { valid: true },
    workspaceRoots: [],
    repositories: [],
    issues: [],
  };
}

function updateState(): UpdateState {
  return {
    status: 'ready' as const,
    currentVersion: '0.1.0',
    targetVersion: '0.2.0',
    packageFormat: 'macos' as const,
    signatureStatus: 'verified' as const,
    checkedAt: '2026-07-20T10:00:00.000Z',
    nextCheckAt: '2026-07-20T16:00:00.000Z',
    releaseNotesUrl: 'https://github.com/doordash-oss/agentic-orchestrator/releases/tag/v0.2.0',
    message: 'A verified update is downloaded and ready to install.',
  };
}

function serverUpdateState(): ServerUpdateState {
  return {
    status: 'up_to_date' as const,
    policy: 'notify' as const,
    currentVersion: '0.1.0',
    installation: 'tarball',
    signature: 'unverified' as const,
  };
}

function diagnosticsSnapshot(): DiagnosticsSnapshot {
  return {
    retention: {
      maxBytes: 25 * 1024 * 1024,
      maxAgeDays: 7,
      maxCrashRecords: 10,
      currentBytes: 1024,
      entryCount: 1,
      crashCount: 0,
    },
    entries: [
      {
        id: 'evt-1',
        time: '2026-07-20T10:00:00.000Z',
        source: 'electron' as const,
        level: 'info' as const,
        message: 'Agentico desktop process started.',
      },
    ],
    crashes: [],
  };
}

function supervisorState(overrides: Partial<SupervisorState> = {}): SupervisorState {
  return {
    conversationId: 'conv-1',
    generation: 0,
    sessionId: '',
    lifecycle: 'stopped',
    lastTurnOutcome: 'none',
    interruptedBy: 'none',
    settings: { harness: '', model: '', effort: '' },
    effectiveModel: '',
    permissionMode: { requested: 'default', effective: '', restrictedByPolicy: false },
    pendingRequests: [],
    contextUsage: null,
    headSeq: 0,
    streamEpoch: 'epoch-1',
    ...overrides,
  };
}

function supervisorRecord(text: string): SupervisorRecord {
  return {
    seq: 1,
    id: 'rec-1',
    conversationId: 'conv-1',
    generation: 1,
    turnId: 'turn-1',
    kind: 'user',
    visibility: 'content',
    createdAt: '2026-10-06T10:00:00Z',
    clientMessageId: 'client-1',
    messages: [{ index: 1, role: 'user', type: 'text', text }],
  };
}

function makeServices(): IpcServices {
  return {
    getConnectionStatus: vi.fn(() => ({
      status: 'discovering' as const,
      stage: 'discover' as const,
      detail: 'Looking for a running Agentico runtime.',
      ownership: 'none' as const,
    })),
    retryConnection: vi.fn(() => ({
      status: 'resolving-runtime' as const,
      stage: 'resolve-runtime' as const,
      detail: 'Resolving the selected runtime.',
      ownership: 'none' as const,
    })),
    restartConnection: vi.fn(() => ({
      status: 'resolving-runtime' as const,
      stage: 'resolve-runtime' as const,
      detail: 'Restarting to apply the pending runtime change.',
      ownership: 'none' as const,
    })),
    chooseConnectionServer: vi.fn(() => ({
      status: 'resolving-runtime' as const,
      stage: 'resolve-runtime' as const,
      detail: 'Resolving the selected runtime.',
      ownership: 'none' as const,
    })),
    switchConnectionServer: vi.fn(() => ({
      status: 'resolving-runtime' as const,
      stage: 'resolve-runtime' as const,
      detail: 'Resolving the selected runtime.',
      ownership: 'none' as const,
    })),
    startLocalRuntime: vi.fn(() => ({
      status: 'resolving-runtime' as const,
      stage: 'resolve-runtime' as const,
      detail: 'Resolving the selected runtime.',
      ownership: 'none' as const,
    })),
    listServers: vi.fn(() => ({ rows: [] })),
    probeServers: vi.fn(() => ({ rows: [] })),
    addRemoteServer: vi.fn(() => Promise.reject(new Error('unused'))),
    removeServer: vi.fn(() => ({
      status: 'idle' as const,
      stage: 'resolve-runtime' as const,
      detail: 'Reconnecting after the server was removed.',
      ownership: 'none' as const,
    })),
    getServerTokenStatus: vi.fn(() => ({ status: 'local' as const })),
    renewRemoteServer: vi.fn(() => Promise.reject(new Error('unused'))),
    getRuntimeFolderStatus: vi.fn(() => Promise.reject(new Error('unused'))),
    setRuntimeFolder: vi.fn(() => Promise.reject(new Error('unused'))),
    checkRuntimeRestart: vi.fn(() => Promise.reject(new Error('unused'))),
    applyRuntimeRestart: vi.fn(() => Promise.reject(new Error('unused'))),
    getSettings: vi.fn(() => defaultSettings()),
    updateSettings: vi.fn((patch) => ({ ...defaultSettings(), ...patch })),
    openSettingsWindow: vi.fn(() => ({ opened: true })),
    getThemePreference: vi.fn(() => ({ preference: 'system' as const, resolved: 'dark' as const })),
    setThemePreference: vi.fn((preference) => ({ preference, resolved: 'light' as const })),
    getRuntimeReadiness: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    refreshRuntimeReadiness: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    getReadiness: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    refreshReadiness: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    pickWorkspaceDirectory: vi.fn(() => Promise.resolve({ path: null })),
    addWorkspaceRoot: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    removeWorkspaceRoot: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    reorderWorkspaceRoots: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    initRepository: vi.fn(() => Promise.resolve(emptyReadinessSnapshot())),
    startClone: vi.fn(() => Promise.reject(new Error('unused'))),
    getCloneOperation: vi.fn(() => Promise.reject(new Error('unused'))),
    listCloneOperations: vi.fn(() => Promise.reject(new Error('unused'))),
    cancelCloneOperation: vi.fn(() => Promise.reject(new Error('unused'))),
    retryCloneCleanup: vi.fn(() => Promise.reject(new Error('unused'))),
    retryCloneOperation: vi.fn(() => Promise.reject(new Error('unused'))),
    createRepository: vi.fn(() => Promise.reject(new Error('unused'))),
    initializeRepository: vi.fn(() => Promise.reject(new Error('unused'))),
    listRepositories: vi.fn(() => Promise.resolve([])),
    listFeatures: vi.fn(() => Promise.resolve({ features: [], warnings: [] })),
    getFeature: vi.fn(() =>
      Promise.resolve({
        id: 'abcd1234ef567890',
        name: 'Feature',
        slug: 'feature',
        status: 'Created',
        currentPhase: 'Plan',
        repos: [],
        createdAt: '2026-07-14T10:00:00Z',
        activeRun: 1,
        warnings: [],
        errors: [],
        automaticReview: {
          mode: 'default' as const,
          enabled: true,
          source: 'global' as const,
        },
        reviewGate: {
          reviewingGate: false,
          reviewFixing: false,
          validatingPlan: false,
          validatorStatuses: {},
        },
        actions: [],
      }),
    ),
    createFeature: vi.fn(() => Promise.resolve({ featureId: 'abcd1234ef567890' })),
    dispatchFeatureSetup: vi.fn(() => Promise.resolve({ result: 'setup_started' })),
    dispatchFeatureAction: vi.fn(() => Promise.reject(new Error('unused'))),
    getAttention: vi.fn(() => Promise.resolve({ items: [] })),
    answerPermission: vi.fn(() => Promise.resolve({ result: 'submitted' })),
    answerQuestions: vi.fn(() => Promise.resolve({ result: 'submitted' })),
    sendHelp: vi.fn(() => Promise.resolve({ result: 'submitted' })),
    listSessions: vi.fn(() => Promise.resolve([])),
    getSession: vi.fn(() => Promise.reject(new Error('unused'))),
    getSessionTranscript: vi.fn(() => Promise.reject(new Error('unused'))),
    openSessionOutput: vi.fn(() => 'sub-unused'),
    cancelSessionOutput: vi.fn(() => false),
    getSupervisorState: vi.fn(() => Promise.resolve(supervisorState())),
    updateSupervisorSettings: vi.fn((request) =>
      Promise.resolve(
        supervisorState({
          settings: {
            harness: request.harness,
            model: request.model ?? 'claude-sonnet-4-5',
            effort: request.effort ?? '',
          },
        }),
      ),
    ),
    cancelSupervisorPendingChange: vi.fn(() => Promise.resolve(supervisorState())),
    dismissSupervisorPersistFailure: vi.fn(() => Promise.resolve(supervisorState())),
    getSupervisorTranscript: vi.fn(() =>
      Promise.resolve({
        conversationId: 'conv-1',
        items: [],
        firstSeq: 0,
        lastSeq: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        headSeq: 0,
      }),
    ),
    sendSupervisorMessage: vi.fn((request) =>
      Promise.resolve({
        record: supervisorRecord(request.text),
        launched: true,
        deduplicated: false,
      }),
    ),
    interruptSupervisor: vi.fn(() =>
      Promise.resolve({ result: 'accepted' as const, state: supervisorState() }),
    ),
    endSupervisor: vi.fn(() =>
      Promise.resolve({ result: 'not_active' as const, state: supervisorState() }),
    ),
    resetSupervisor: vi.fn(() =>
      Promise.resolve({
        result: 'reset' as const,
        previousConversationId: 'conv-0',
        state: supervisorState(),
      }),
    ),
    getCreationDefaults: vi.fn(() =>
      Promise.resolve({
        repositories: [],
        workspaceRoots: [],
        defaults: { models: [], effort: [], useCurrentBranch: false },
      }),
    ),
    inspectRepositorySources: vi.fn(
      async (request: Parameters<IpcServices['inspectRepositorySources']>[0]) => ({
        repositories: request.repositories.map((repository) => ({
          ...repository,
          mode: request.mode,
          kind: 'branch' as const,
          branch: 'main',
          observedSha: 'a'.repeat(40),
        })),
      }),
    ),
    checkRepositoryOriginStatus: vi.fn(
      async (request: Parameters<IpcServices['checkRepositoryOriginStatus']>[0]) => ({
        repositories: request.repositories.map((repository) => ({
          ...repository,
          mode: request.mode,
          kind: 'branch' as const,
          branch: 'main',
          localSha: 'a'.repeat(40),
          status: 'no_origin' as const,
        })),
      }),
    ),
    updateRepositorySource: vi.fn(
      async (request: Parameters<IpcServices['updateRepositorySource']>[0]) => ({
        result: 'already_up_to_date' as const,
        repoKey: request.repoKey,
        identity: request.identity,
        mode: request.mode,
        branch: request.branch,
        originBranch: request.originBranch,
        localSha: request.expectedLocalSha,
      }),
    ),
    reconcileSourceUpdate: vi.fn(
      async (request: Parameters<IpcServices['reconcileSourceUpdate']>[0]) => ({
        outcome: 'original_tip_remains' as const,
        repoKey: request.repoKey,
        identity: request.identity,
        mode: request.mode,
        branch: request.branch,
        originBranch: request.originBranch,
        localSha: request.expectedLocalSha,
      }),
    ),
    pickCreationFiles: vi.fn(() => Promise.resolve({ paths: [] })),
    uploadCreationFiles: vi.fn(() => Promise.resolve({ results: [] })),
    readClipboardImage: vi.fn(() => Promise.resolve({ paths: [] })),
    searchCreationFiles: vi.fn((request) =>
      Promise.resolve({
        requestId: request.requestId,
        files: [],
        truncated: false,
        cancelled: false,
      }),
    ),
    cancelCreationFileSearch: vi.fn(() => false),
    loadLocalReviewDraft: vi.fn(() => null),
    saveLocalReviewDraft: vi.fn((request) => ({ ...request, savedAt: '2026-07-16T00:00:00.000Z' })),
    discardLocalReviewDraft: vi.fn(() => false),
    listOperationChecks: vi.fn(() => []),
    recordOperationCheck: vi.fn(),
    updateOperationCheck: vi.fn(() => null),
    clearOperationCheck: vi.fn(() => false),
    listPublishLocks: vi.fn(() => []),
    lockPublish: vi.fn(() => true),
    readReview: vi.fn(() => Promise.reject(new Error('unused'))),
    openReview: vi.fn(() => Promise.reject(new Error('unused'))),
    saveReview: vi.fn(() => Promise.reject(new Error('unused'))),
    validateReview: vi.fn(() => Promise.reject(new Error('unused'))),
    decideReview: vi.fn(() => Promise.reject(new Error('unused'))),
    readLook: vi.fn(() => Promise.reject(new Error('unused'))),
    readLookImage: vi.fn(() => Promise.reject(new Error('unused'))),
    decideLook: vi.fn(() => Promise.reject(new Error('unused'))),
    getFeatureConfig: vi.fn(() => Promise.reject(new Error('unused'))),
    updateFeatureConfig: vi.fn(() => Promise.reject(new Error('unused'))),
    getWorkspaceDefaults: vi.fn(() => Promise.reject(new Error('unused'))),
    updateWorkspaceDefaults: vi.fn(() => Promise.reject(new Error('unused'))),
    getModelCatalogue: vi.fn(() => Promise.reject(new Error('unused'))),
    readFeatureConfigTarget: vi.fn(() => Promise.reject(new Error('unused'))),
    saveFeatureConfigTarget: vi.fn(() => Promise.reject(new Error('unused'))),
    readWorkspaceDefaultsTarget: vi.fn(() => Promise.reject(new Error('unused'))),
    saveWorkspaceDefaultsTarget: vi.fn(() => Promise.reject(new Error('unused'))),
    refreshProviderModels: vi.fn(() => Promise.reject(new Error('unused'))),
    listRuns: vi.fn(() => Promise.reject(new Error('unused'))),
    getRun: vi.fn(() => Promise.reject(new Error('unused'))),
    listRunSessions: vi.fn(() => Promise.reject(new Error('unused'))),
    getLivePreview: vi.fn(() => Promise.reject(new Error('unused'))),
    listRunArtifacts: vi.fn(() => Promise.reject(new Error('unused'))),
    listRunLogs: vi.fn(() => Promise.reject(new Error('unused'))),
    getRunArtifactContent: vi.fn(() => Promise.reject(new Error('unused'))),
    getRunLogContent: vi.fn(() => Promise.reject(new Error('unused'))),
    getRewindPreview: vi.fn(() => Promise.reject(new Error('unused'))),
    executeRewind: vi.fn(() => Promise.reject(new Error('unused'))),
    launchRebaseChild: vi.fn(() => Promise.reject(new Error('unused'))),
    launchRefactorChild: vi.fn(() => Promise.reject(new Error('unused'))),
    discardRefactorChild: vi.fn(() => Promise.reject(new Error('unused'))),
    deleteFeatureCascade: vi.fn(() => Promise.reject(new Error('unused'))),
    fetchReviewFeedback: vi.fn(() => Promise.reject(new Error('unused'))),
    updateReviewFeedbackSelection: vi.fn(() => Promise.reject(new Error('unused'))),
    launchReviewFeedbackChild: vi.fn(() => Promise.reject(new Error('unused'))),
    scanRecovery: vi.fn(() => Promise.reject(new Error('unused'))),
    executeRecovery: vi.fn(() => Promise.reject(new Error('unused'))),
    readRecoveryLog: vi.fn(() => Promise.reject(new Error('unused'))),
    bulkPreview: vi.fn(() => Promise.reject(new Error('unused'))),
    getUpdates: vi.fn(() => updateState()),
    checkForUpdates: vi.fn(() => Promise.resolve(updateState())),
    installUpdateWhenIdle: vi.fn(() =>
      Promise.resolve({ ...updateState(), status: 'scheduled' as const }),
    ),
    installUpdateNow: vi.fn(() =>
      Promise.resolve({ ...updateState(), status: 'installing' as const }),
    ),
    restartToUpdate: vi.fn(() => ({ ...updateState(), status: 'installing' as const })),
    cancelScheduledUpdate: vi.fn(() => updateState()),
    reportDraftHolds: vi.fn(() => ({ accepted: true })),
    resolveUpdateDraftHold: vi.fn(() => ({ outcome: 'gone' as const, state: updateState() })),
    completeDraftCapture: vi.fn(() => ({ accepted: true })),
    getServerUpdate: vi.fn(() => Promise.resolve(serverUpdateState())),
    checkServerUpdate: vi.fn(() => Promise.resolve(serverUpdateState())),
    installServerUpdate: vi.fn(() => Promise.resolve(serverUpdateState())),
    cancelServerUpdate: vi.fn(() => Promise.resolve(serverUpdateState())),
    getDiagnostics: vi.fn(() => diagnosticsSnapshot()),
    revealDiagnostics: vi.fn(() => Promise.resolve({ ok: true })),
    clearDiagnostics: vi.fn(() => diagnosticsSnapshot()),
    preflightCompletion: vi.fn(() => Promise.reject(new Error('unused'))),
    getRepositoryDiff: vi.fn(() => Promise.reject(new Error('unused'))),
    generatePublishDescription: vi.fn(() => Promise.reject(new Error('unused'))),
    openExternal: vi.fn(() => Promise.reject(new Error('unused'))),
    revealPath: vi.fn(() => Promise.reject(new Error('unused'))),
    writeClipboardText: vi.fn(() => Promise.reject(new Error('unused'))),
    publishUiState: vi.fn(() => ({ accepted: true })),
    getSessionHandoff: vi.fn(() => ({ handoff: null })),
    replaceSessionHandoff: vi.fn(() => ({ accepted: true })),
    setAttentionClickReadiness: vi.fn(() => ({ accepted: true })),
    acknowledgeAttentionClick: vi.fn(() => ({ accepted: true })),
    checkAttentionClick: vi.fn(() => ({ status: 'live' as const })),
    publishSettingsBlocking: vi.fn(() => ({ accepted: true })),
    takeSettingsWindowRequest: vi.fn(() => ({ request: null })),
  };
}

function register(services = makeServices()) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const ipcMain = {
    handle: vi.fn(
      (channel: string, listener: typeof handlers extends Map<string, infer H> ? H : never) => {
        handlers.set(channel, listener);
      },
    ),
  };
  registerIpcHandlers(ipcMain, trusted, services);
  return { handlers, services };
}

describe('registerIpcHandlers', () => {
  it('registers exactly the channels in the registry — no generic passthrough', () => {
    const { handlers } = register();
    expect([...handlers.keys()].sort()).toEqual(Object.values(IPC_CHANNELS).sort());
  });

  it('rejects untrusted senders without invoking the service', async () => {
    const { handlers, services } = register();
    const result = (await handlers.get(IPC_CHANNELS.getSettings)!(foreignEvent)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_UNTRUSTED_SENDER');
    expect(services.getSettings).not.toHaveBeenCalled();
  });

  it('returns a validated ok envelope for a trusted, valid request', async () => {
    const { handlers } = register();
    const result = (await handlers.get(IPC_CHANNELS.getConnectionStatus)!(goodEvent)) as {
      ok: boolean;
      value: { status: string };
    };
    expect(result.ok).toBe(true);
    expect(result.value.status).toBe('discovering');
  });

  it('returns the bare session-output cancellation boolean', async () => {
    const services = makeServices();
    vi.mocked(services.cancelSessionOutput).mockReturnValue(true);
    const { handlers } = register(services);
    expect(
      await handlers.get(IPC_CHANNELS.cancelSessionOutput)!(goodEvent, 'subscription-1'),
    ).toEqual({
      ok: true,
      value: true,
    });
    expect(services.cancelSessionOutput).toHaveBeenCalledWith('subscription-1');
  });

  it('returns the bare file-search cancellation boolean', async () => {
    const services = makeServices();
    vi.mocked(services.cancelCreationFileSearch).mockReturnValue(true);
    const { handlers } = register(services);
    const requestId = 'd60d032b-edb4-4ea8-86ca-a49373f63d9f';
    expect(
      await handlers.get(IPC_CHANNELS.cancelCreationFileSearch)!(goodEvent, requestId),
    ).toEqual({
      ok: true,
      value: true,
    });
    expect(services.cancelCreationFileSearch).toHaveBeenCalledWith(requestId);
  });

  it('returns the bare local-draft discard boolean', async () => {
    const services = makeServices();
    vi.mocked(services.discardLocalReviewDraft).mockReturnValue(true);
    const { handlers } = register(services);
    const request = {
      runtimeId: 'runtime-1',
      featureId: 'feature-1',
      reviewId: 'review-1',
      baseDraftRevision: 'revision-1',
    };
    expect(await handlers.get(IPC_CHANNELS.discardLocalReviewDraft)!(goodEvent, request)).toEqual({
      ok: true,
      value: true,
    });
    expect(services.discardLocalReviewDraft).toHaveBeenCalledWith(request);
  });

  it('guards the UI-state push: schema-validated, no domain data', async () => {
    const { handlers, services } = register();
    const valid = {
      activeFeatureId: 'abcd1234ef567890',
      runtimeReady: true,
      sidebarCollapsed: false,
      inspectorOpen: true,
      inspectorAvailable: true,
      setupIncomplete: true,
      canGoBack: true,
      canGoForward: false,
      featureCommands: { 'feature.start': true, 'feature.delete': false },
    };

    const accepted = (await handlers.get(IPC_CHANNELS.publishUiState)!(goodEvent, valid)) as {
      ok: boolean;
      value: { accepted: boolean };
    };
    expect(accepted.ok).toBe(true);
    expect(accepted.value.accepted).toBe(true);
    expect(services.publishUiState).toHaveBeenCalledWith(valid);

    // Anything beyond the identity-and-presentation summary is rejected — the
    // menu never becomes a side channel for server-domain state.
    const acceptedCalls = vi.mocked(services.publishUiState).mock.calls.length;
    const extra = (await handlers.get(IPC_CHANNELS.publishUiState)!(goodEvent, {
      ...valid,
      featureName: 'Search revamp',
    })) as { ok: boolean; error?: { code: string } };
    expect(extra.ok).toBe(false);
    expect(extra.error?.code).toBe('E_SCHEMA_MISMATCH');

    const malformed = (await handlers.get(IPC_CHANNELS.publishUiState)!(goodEvent, {
      ...valid,
      featureCommands: { 'feature.start': 'yes' },
    })) as { ok: boolean; error?: { code: string } };
    expect(malformed.ok).toBe(false);
    expect(malformed.error?.code).toBe('E_SCHEMA_MISMATCH');
    // Neither rejected payload reached the service.
    expect(vi.mocked(services.publishUiState).mock.calls.length).toBe(acceptedCalls);
  });

  it('native pickers: pass the sender id so the dialog belongs to the invoking window', async () => {
    const { handlers, services } = register();
    const directory = (await handlers.get(IPC_CHANNELS.pickWorkspaceDirectory)!(goodEvent)) as {
      ok: boolean;
    };
    expect(directory.ok).toBe(true);
    expect(services.pickWorkspaceDirectory).toHaveBeenCalledWith(goodEvent.sender.id);

    const files = (await handlers.get(IPC_CHANNELS.pickCreationFiles)!(
      goodEvent,
      'attachment',
    )) as { ok: boolean };
    expect(files.ok).toBe(true);
    expect(services.pickCreationFiles).toHaveBeenCalledWith(goodEvent.sender.id, 'attachment');

    // A foreign sender never reaches either picker.
    await handlers.get(IPC_CHANNELS.pickWorkspaceDirectory)!(foreignEvent);
    await handlers.get(IPC_CHANNELS.pickCreationFiles)!(foreignEvent, 'image');
    expect(services.pickWorkspaceDirectory).toHaveBeenCalledTimes(1);
    expect(services.pickCreationFiles).toHaveBeenCalledTimes(1);
  });

  it('session handoff: passes the sender id, validates the shape and bounds, never reaches the service otherwise', async () => {
    const { handlers, services } = register();
    const handoff = {
      generation: 2,
      servers: [
        {
          serverKey: 'default-runtime',
          entries: [{ kind: 'supervisor' }, { kind: 'feature', featureId: 'abcd1234ef567890' }],
          index: 1,
          views: [
            {
              destination: { kind: 'supervisor' },
              paneFocus: {
                key: 'supervisor-composer',
                selection: { start: 3, end: 15, direction: 'backward' },
                scrollTop: 40,
              },
            },
          ],
        },
      ],
    };
    const read = (await handlers.get(IPC_CHANNELS.getSessionHandoff)!(goodEvent)) as {
      ok: boolean;
    };
    expect(read.ok).toBe(true);
    expect(services.getSessionHandoff).toHaveBeenCalledWith(goodEvent.sender.id);

    const replaced = (await handlers.get(IPC_CHANNELS.replaceSessionHandoff)!(
      goodEvent,
      handoff,
    )) as { ok: boolean };
    expect(replaced.ok).toBe(true);
    expect(services.replaceSessionHandoff).toHaveBeenCalledWith(goodEvent.sender.id, handoff);

    const calls = vi.mocked(services.replaceSessionHandoff).mock.calls.length;
    const rejected = [
      // Text never rides along with a position.
      { ...handoff, servers: [{ ...handoff.servers[0], draft: 'secret text' }] },
      // The position must point at an entry.
      { ...handoff, servers: [{ ...handoff.servers[0], index: 2 }] },
      // Bounded history.
      {
        ...handoff,
        servers: [
          { ...handoff.servers[0], entries: Array(51).fill({ kind: 'supervisor' }), index: 0 },
        ],
      },
      { ...handoff, generation: -1 },
    ];
    for (const payload of rejected) {
      const result = (await handlers.get(IPC_CHANNELS.replaceSessionHandoff)!(
        goodEvent,
        payload,
      )) as { ok: boolean; error?: { code: string } };
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    }
    const untrusted = (await handlers.get(IPC_CHANNELS.getSessionHandoff)!(foreignEvent)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(untrusted.error?.code).toBe('E_UNTRUSTED_SENDER');
    expect(vi.mocked(services.replaceSessionHandoff).mock.calls.length).toBe(calls);
  });

  it('notification clicks: hands the sender id to main and rejects malformed or foreign calls', async () => {
    const { handlers, services } = register();
    const clickId = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
    for (const [channel, payload, service] of [
      [
        IPC_CHANNELS.setAttentionClickReadiness,
        { ready: true },
        services.setAttentionClickReadiness,
      ],
      [IPC_CHANNELS.acknowledgeAttentionClick, { clickId }, services.acknowledgeAttentionClick],
      [IPC_CHANNELS.checkAttentionClick, { clickId }, services.checkAttentionClick],
      [IPC_CHANNELS.publishSettingsBlocking, { blocking: true }, services.publishSettingsBlocking],
    ] as const) {
      const result = (await handlers.get(channel)!(goodEvent, payload)) as { ok: boolean };
      expect(result.ok).toBe(true);
      expect(service).toHaveBeenCalledWith(goodEvent.sender.id, payload);
    }
    const rejected: Array<[string, unknown]> = [
      [IPC_CHANNELS.setAttentionClickReadiness, { ready: true, route: 'settings' }],
      [IPC_CHANNELS.acknowledgeAttentionClick, { clickId: 'x'.repeat(65) }],
      [IPC_CHANNELS.acknowledgeAttentionClick, { clickId, draft: 'secret' }],
      [IPC_CHANNELS.checkAttentionClick, { clickId: '../etc' }],
      [IPC_CHANNELS.publishSettingsBlocking, { blocking: true, requestId: 'ask-2' }],
    ];
    for (const [channel, payload] of rejected) {
      const result = (await handlers.get(channel)!(goodEvent, payload)) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    }
    const untrusted = (await handlers.get(IPC_CHANNELS.checkAttentionClick)!(foreignEvent, {
      clickId,
    })) as { ok: boolean; error?: { code: string } };
    expect(untrusted.error?.code).toBe('E_UNTRUSTED_SENDER');
    expect(services.checkAttentionClick).toHaveBeenCalledTimes(1);
  });

  it('session handoff drafts: accepts bounded references and text, rejects anything else before the service', async () => {
    const { handlers, services } = register();
    const items = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };
    const supervisor = {
      serverKey: 'default-runtime',
      conversationId: 'supervisor-conversation-1',
      text: 'unsent words',
      errorReference: null,
      items: {
        ...items,
        attachmentUploads: [
          {
            id: 'chip-1',
            kind: 'attachment',
            name: 'plan.md',
            sourcePath: '/tmp/plan.md',
            state: 'failed',
            message: 'Upload was interrupted when the window reloaded. Retry.',
          },
        ],
      },
      queue: [{ id: 'q1', text: 'queued', items, errorReference: null, clientMessageId: 'k-1' }],
      inFlight: {
        message: {
          id: 'q0',
          text: 'maybe sent',
          items,
          errorReference: null,
          clientMessageId: 'k-0',
        },
        conversationId: 'supervisor-conversation-1',
        origin: 'queue',
      },
      orphaned: [],
      failure: null,
      alternate: null,
      handoffConversation: null,
    };
    const handoff = {
      generation: 3,
      servers: [],
      drafts: {
        supervisor: [supervisor],
        attention: [
          {
            serverKey: 'default-runtime',
            questions: [
              { requestKey: 'question:q-1', answers: [{ index: 1, selected: [2], freeText: '' }] },
            ],
            help: [{ requestKey: 'help:h-1', text: 'half an answer' }],
          },
        ],
        creation: [],
      },
    };
    const accepted = (await handlers.get(IPC_CHANNELS.replaceSessionHandoff)!(
      goodEvent,
      handoff,
    )) as { ok: boolean };
    expect(accepted.ok).toBe(true);
    expect(services.replaceSessionHandoff).toHaveBeenCalledWith(goodEvent.sender.id, handoff);

    const calls = vi.mocked(services.replaceSessionHandoff).mock.calls.length;
    const withSupervisor = (patch: Record<string, unknown>) => ({
      ...handoff,
      drafts: { ...handoff.drafts, supervisor: [{ ...supervisor, ...patch }] },
    });
    const rejected = [
      // File bytes never travel, only references.
      withSupervisor({
        items: {
          ...items,
          imageUploads: [{ ...supervisor.items.attachmentUploads[0], bytes: 'AAAA' }],
        },
      }),
      // A delivery can only be handed off as one the next window must confirm.
      withSupervisor({ inFlight: { ...supervisor.inFlight, status: 'sending' } }),
      // Idempotency keys keep the server's syntax.
      withSupervisor({ queue: [{ ...supervisor.queue[0], clientMessageId: 'a b' }] }),
      // Bounded text, queue and per-entry size.
      withSupervisor({ text: 'x'.repeat(200_001) }),
      withSupervisor({ queue: Array(51).fill(supervisor.queue[0]) }),
      // One entry per server.
      { ...handoff, drafts: { ...handoff.drafts, supervisor: [supervisor, supervisor] } },
      // A transcript page is not a draft.
      withSupervisor({ records: [] }),
      // An in-flight creation is never handed off.
      {
        ...handoff,
        drafts: {
          ...handoff.drafts,
          creation: [
            { serverKey: 'default-runtime', state: { creationKey: 'k', submitting: true } },
          ],
        },
      },
    ];
    for (const payload of rejected) {
      const result = (await handlers.get(IPC_CHANNELS.replaceSessionHandoff)!(
        goodEvent,
        payload,
      )) as { ok: boolean; error?: { code: string } };
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    }
    const untrusted = (await handlers.get(IPC_CHANNELS.replaceSessionHandoff)!(
      foreignEvent,
      handoff,
    )) as { ok: boolean; error?: { code: string } };
    expect(untrusted.error?.code).toBe('E_UNTRUSTED_SENDER');
    expect(vi.mocked(services.replaceSessionHandoff).mock.calls.length).toBe(calls);
  });

  it('remoteServerAdd: rejects extra request fields and token-shaped response fields', async () => {
    const services = makeServices();
    const { handlers } = register(services);

    const extra = (await handlers.get(IPC_CHANNELS.addRemoteServer)!(goodEvent, {
      connectionString: 'agentico://tok@127.0.0.1:8080',
      token: 'smuggled',
    })) as { ok: boolean; error?: { code: string } };
    expect(extra.ok).toBe(false);
    expect(extra.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.addRemoteServer).not.toHaveBeenCalled();

    const missing = (await handlers.get(IPC_CHANNELS.addRemoteServer)!(goodEvent, {})) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('E_SCHEMA_MISMATCH');

    services.addRemoteServer = vi.fn(() =>
      Promise.resolve({
        status: 'added',
        serverKey: 'a'.repeat(32),
        token: 'tok-leak-456',
      } as never),
    );
    const leaky = (await handlers.get(IPC_CHANNELS.addRemoteServer)!(goodEvent, {
      connectionString: 'agentico://tok@127.0.0.1:8080',
    })) as { ok: boolean; error?: { code: string } };
    expect(leaky.ok).toBe(false);
    expect(leaky.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(JSON.stringify(leaky)).not.toContain('tok-leak-456');
  });

  it('serverRemove: rejects extra fields and empty keys; passes the result state through', async () => {
    const services = makeServices();
    const { handlers } = register(services);

    const extra = (await handlers.get(IPC_CHANNELS.removeServer)!(goodEvent, {
      serverKey: 'a'.repeat(32),
      token: 'smuggled',
    })) as { ok: boolean; error?: { code: string } };
    expect(extra.ok).toBe(false);
    expect(extra.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.removeServer).not.toHaveBeenCalled();

    const empty = (await handlers.get(IPC_CHANNELS.removeServer)!(goodEvent, {
      serverKey: '',
    })) as { ok: boolean; error?: { code: string } };
    expect(empty.ok).toBe(false);
    expect(empty.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.removeServer).not.toHaveBeenCalled();

    const accepted = (await handlers.get(IPC_CHANNELS.removeServer)!(goodEvent, {
      serverKey: 'a'.repeat(32),
    })) as { ok: boolean; value?: { status: string } };
    expect(accepted.ok).toBe(true);
    expect(accepted.value?.status).toBe('idle');
    expect(services.removeServer).toHaveBeenCalledWith({ serverKey: 'a'.repeat(32) });
  });

  it('serverTokenStatus: rejects unknown statuses and smuggled token fields', async () => {
    const services = makeServices();
    const { handlers } = register(services);

    const accepted = (await handlers.get(IPC_CHANNELS.getServerTokenStatus)!(goodEvent, {
      serverKey: 'b'.repeat(32),
    })) as { ok: boolean; value?: { status: string } };
    expect(accepted.ok).toBe(true);
    expect(accepted.value).toEqual({ status: 'local' });

    services.getServerTokenStatus = vi.fn(() => ({ status: 'ok', token: 'tok' }) as never);
    const rogue = (await handlers.get(IPC_CHANNELS.getServerTokenStatus)!(goodEvent, {
      serverKey: 'b'.repeat(32),
    })) as { ok: boolean; error?: { code: string } };
    expect(rogue.ok).toBe(false);
    expect(rogue.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(JSON.stringify(rogue)).not.toContain('tok');
  });

  it('rejects a connection state carrying token-shaped fields fail-closed', async () => {
    const services = makeServices();
    services.getConnectionStatus = vi.fn(
      () =>
        ({
          status: 'ready',
          stage: 'ready',
          detail: 'ok',
          ownership: 'app-owned',
          authToken: 'tok-leak-123',
        }) as never,
    );
    const { handlers } = register(services);
    const result = (await handlers.get(IPC_CHANNELS.getConnectionStatus)!(goodEvent)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(JSON.stringify(result)).not.toContain('tok-leak-123');
  });

  it('fails closed on schema-invalid payloads without invoking the service', async () => {
    const { handlers, services } = register();
    const result = (await handlers.get(IPC_CHANNELS.updateSettings)!(goodEvent, {
      theme: 'neon',
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.updateSettings).not.toHaveBeenCalled();
  });

  it('rejects unsafe provider names before invoking model refresh', async () => {
    const { handlers, services } = register();
    const result = (await handlers.get(IPC_CHANNELS.refreshProviderModels)!(
      goodEvent,
      '../claude',
    )) as { ok: boolean; error?: { code: string } };

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.refreshProviderModels).not.toHaveBeenCalled();
  });

  it('accepts a model catalogue with hundreds of models for one provider', async () => {
    const ids = Array.from({ length: 300 }, (_, i) => `gateway/model-${i}`);
    const services = makeServices();
    services.getModelCatalogue = vi.fn(() =>
      Promise.resolve({
        providerOrder: ['opencode'],
        providerModels: { opencode: ids.map((id) => ({ id })) },
        phaseDefaults: {},
        phaseProviderModels: { chat: { opencode: ids } },
      }),
    );
    const { handlers } = register(services);
    const result = (await handlers.get(IPC_CHANNELS.getModelCatalogue)!(goodEvent)) as {
      ok: boolean;
      value?: { providerModels: Record<string, unknown[]> };
    };

    expect(result.ok).toBe(true);
    expect(result.value?.providerModels.opencode).toHaveLength(300);
  });

  it('validates local draft requests before calling the owner-only store', async () => {
    const { handlers, services } = register();
    const result = (await handlers.get(IPC_CHANNELS.saveLocalReviewDraft)!(goodEvent, {
      runtimeId: 'runtime-a',
      featureId: 'feature-a',
      reviewId: 'review-a',
      baseDraftRevision: 'base-a',
      text: 'draft',
      extra: 'rejected',
    })) as { ok: boolean; error?: { code: string } };

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.saveLocalReviewDraft).not.toHaveBeenCalled();
  });

  it('fails closed on prototype-polluting payloads', async () => {
    const { handlers, services } = register();
    const payload = JSON.parse('{"theme": "dark", "__proto__": {"polluted": true}}');
    const result = (await handlers.get(IPC_CHANNELS.updateSettings)!(goodEvent, payload)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_UNSAFE_PAYLOAD');
    expect(services.updateSettings).not.toHaveBeenCalled();
  });

  it('fails closed on oversized payloads', async () => {
    const { handlers, services } = register();
    const result = (await handlers.get(IPC_CHANNELS.updateSettings)!(goodEvent, {
      runtime: { selection: 'x'.repeat(6 * 1024 * 1024) },
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_PAYLOAD_TOO_LARGE');
    expect(services.updateSettings).not.toHaveBeenCalled();
  });

  it('fails closed when the service returns a response violating its schema', async () => {
    const services = makeServices();
    // @ts-expect-error A service returning an invalid response must fail to compile.
    services.getThemePreference = vi.fn(() => ({ preference: 'system', resolved: 'sepia' }));
    const { handlers } = register(services);
    const result = (await handlers.get(IPC_CHANNELS.getThemePreference)!(goodEvent)) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
  });

  it('validates update install consent before invoking the service', async () => {
    const { handlers, services } = register();
    const result = (await handlers.get(IPC_CHANNELS.installUpdateNow)!(goodEvent, {
      consent: false,
      stopActiveWork: true,
    })) as { ok: boolean; error?: { code: string } };

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
    expect(services.installUpdateNow).not.toHaveBeenCalled();
  });

  it('rejects diagnostics responses that try to expose local paths', async () => {
    const services = makeServices();
    services.getDiagnostics = vi.fn(
      () =>
        ({
          ...diagnosticsSnapshot(),
          diagnosticsRoot: '/Users/somebody/Library/Application Support/Agentico',
        }) as never,
    );
    const { handlers } = register(services);
    const result = (await handlers.get(IPC_CHANNELS.getDiagnostics)!(goodEvent)) as {
      ok: boolean;
      error?: { code: string };
    };

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SCHEMA_MISMATCH');
  });

  it('converts service exceptions into redacted canonical internal errors', async () => {
    const services = makeServices();
    services.getSettings = vi.fn(() => {
      throw new Error('exploded at /Users/somebody/secret with Bearer tok123');
    });
    const { handlers } = register(services);
    const result = (await handlers.get(IPC_CHANNELS.getSettings)!(goodEvent)) as {
      ok: boolean;
      error?: { code: string; summary: string; diagnostics?: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_INTERNAL');
    // The catalog-authored summary never echoes the raw message; the
    // diagnostics carry it only through the shared redaction.
    expect(result.error?.summary).not.toContain('/Users/somebody');
    expect(result.error?.summary).not.toContain('tok123');
    expect(result.error?.diagnostics).not.toContain('/Users/somebody');
    expect(result.error?.diagnostics).not.toContain('tok123');
    expect(result.error?.diagnostics).toContain('[path]');
    expect(result.error?.diagnostics).toContain('[redacted]');
  });

  it('does not send session output after the renderer is destroyed', async () => {
    let emit!: (event: SessionOutputEvent) => void;
    const services = makeServices();
    services.openSessionOutput = vi.fn((_request, listener) => {
      emit = listener;
      return 'sub-fixed';
    });
    const send = vi.fn();
    const sender = {
      id: 1,
      send,
      isDestroyed: vi.fn(() => false),
    };
    const event = {
      sender,
      senderFrame: { url: 'file:///app/out/renderer/index.html' },
    };
    const { handlers } = register(services);

    await expect(
      handlers.get(IPC_CHANNELS.openSessionOutput)!(event, {
        sessionId: 'session-1',
      }),
    ).resolves.toMatchObject({ ok: true, value: { subscriptionId: 'sub-fixed' } });
    sender.isDestroyed.mockReturnValue(true);
    emit({
      subscriptionId: 'sub-fixed',
      type: 'done',
      sessionId: 'session-1',
      nextIndex: 1,
    });

    expect(send).not.toHaveBeenCalledWith(IPC_EVENTS.sessionOutput, expect.anything());
  });
  it('supervisor handlers validate requests, mint nothing renderer-side, and pass results through', async () => {
    const { handlers, services } = register();

    const state = (await handlers.get(IPC_CHANNELS.getSupervisorState)!(goodEvent)) as {
      ok: boolean;
      value: SupervisorState;
    };
    expect(state).toMatchObject({ ok: true, value: { lifecycle: 'stopped', headSeq: 0 } });

    await expect(
      handlers.get(IPC_CHANNELS.updateSupervisorSettings)!(goodEvent, {
        harness: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'high',
        requestId: 'req-1',
        expectedGeneration: 1,
      }),
    ).resolves.toMatchObject({ ok: true, value: { settings: { harness: 'claude' } } });

    await expect(
      handlers.get(IPC_CHANNELS.updateSupervisorSettings)!(goodEvent, {
        harness: 'codex',
        requestId: 'req-harness-only',
        expectedGeneration: 1,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(services.updateSupervisorSettings).toHaveBeenCalledWith({
      harness: 'codex',
      requestId: 'req-harness-only',
      expectedGeneration: 1,
    });

    await expect(
      handlers.get(IPC_CHANNELS.getSupervisorTranscript)!(goodEvent, { before: 10, limit: 50 }),
    ).resolves.toMatchObject({ ok: true, value: { items: [], headSeq: 0 } });

    const sent = (await handlers.get(IPC_CHANNELS.sendSupervisorMessage)!(goodEvent, {
      text: 'Summarize the open features.',
    })) as { ok: boolean; value: { launched: boolean } };
    expect(sent).toMatchObject({ ok: true, value: { launched: true } });
    expect(services.sendSupervisorMessage).toHaveBeenCalledWith({
      text: 'Summarize the open features.',
    });

    await expect(handlers.get(IPC_CHANNELS.interruptSupervisor)!(goodEvent)).resolves.toMatchObject(
      { ok: true, value: { result: 'accepted' } },
    );
    await expect(handlers.get(IPC_CHANNELS.endSupervisor)!(goodEvent)).resolves.toMatchObject({
      ok: true,
      value: { result: 'not_active' },
    });
    await expect(handlers.get(IPC_CHANNELS.resetSupervisor)!(goodEvent)).resolves.toMatchObject({
      ok: true,
      value: { result: 'reset', previousConversationId: 'conv-0' },
    });
  });

  it('supervisor reset takes no arguments and never leaks extra response fields', async () => {
    const { handlers, services } = register();
    const withArgs = (await handlers.get(IPC_CHANNELS.resetSupervisor)!(goodEvent, {
      conversationId: 'conv-9',
    })) as { ok: boolean };
    expect(withArgs.ok).toBe(false);
    expect(services.resetSupervisor).not.toHaveBeenCalled();

    const smuggling = makeServices();
    smuggling.resetSupervisor = vi.fn(() =>
      Promise.resolve({
        result: 'noop' as const,
        previousConversationId: 'conv-1',
        state: supervisorState(),
        authToken: 'tok-leak',
      } as Awaited<ReturnType<IpcServices['resetSupervisor']>>),
    );
    const leaked = (await register(smuggling).handlers.get(IPC_CHANNELS.resetSupervisor)!(
      goodEvent,
    )) as { ok: boolean };
    expect(leaked.ok).toBe(false);
    expect(JSON.stringify(leaked)).not.toContain('tok-leak');
  });

  it('supervisor message send carries absolute attachment paths and staged refs only', async () => {
    const { handlers, services } = register();
    const accepted = (await handlers.get(IPC_CHANNELS.sendSupervisorMessage)!(goodEvent, {
      text: '',
      images: ['/Users/me/shot.png'],
      attachments: ['/Users/me/notes.txt'],
    })) as { ok: boolean };
    expect(accepted.ok).toBe(true);
    expect(services.sendSupervisorMessage).toHaveBeenLastCalledWith({
      text: '',
      images: ['/Users/me/shot.png'],
      attachments: ['/Users/me/notes.txt'],
    });
    const staged = (await handlers.get(IPC_CHANNELS.sendSupervisorMessage)!(goodEvent, {
      text: 'look',
      imageUploads: ['0123456789abcdef0123456789abcdef'],
      attachmentUploads: ['fedcba9876543210fedcba9876543210'],
    })) as { ok: boolean };
    expect(staged.ok).toBe(true);
    expect(services.sendSupervisorMessage).toHaveBeenCalledTimes(2);

    const rejected = [
      // Blank text needs at least one attachment.
      { text: '', images: [] },
      // Relative, NUL-carrying or newline-carrying paths never cross.
      { text: 'hi', images: ['shots/one.png'] },
      { text: 'hi', attachments: ['./notes.txt'] },
      // Caps hold for paths and refs combined.
      {
        text: 'hi',
        images: Array.from({ length: 6 }, (_, i) => `/shots/${String(i)}.png`),
        imageUploads: Array.from({ length: 7 }, (_, i) => `ref-${String(i)}`),
      },
      { text: 'hi', attachments: Array.from({ length: 25 }, (_, i) => `/f/${String(i)}`) },
    ];
    for (const payload of rejected) {
      const result = (await handlers.get(IPC_CHANNELS.sendSupervisorMessage)!(
        goodEvent,
        payload,
      )) as { ok: boolean };
      expect(result.ok, JSON.stringify(payload)).toBe(false);
    }
    expect(services.sendSupervisorMessage).toHaveBeenCalledTimes(2);
  });

  it('supervisor records carry attachments without leaking bearer material', async () => {
    const attachment = {
      path: '/state/conversations/conv-1/attachments/a1.png',
      kind: 'image' as const,
      name: 'shot.png',
      size: 12,
    };
    const services = makeServices();
    services.sendSupervisorMessage = vi
      .fn()
      .mockResolvedValueOnce({
        record: { ...supervisorRecord('look'), attachments: [attachment] },
        launched: false,
        deduplicated: false,
      })
      .mockResolvedValueOnce({
        record: {
          ...supervisorRecord('look'),
          attachments: [{ ...attachment, authorization: 'Bearer tok-leak' }],
        },
        launched: false,
        deduplicated: false,
      });
    const { handlers } = register(services);

    await expect(
      handlers.get(IPC_CHANNELS.sendSupervisorMessage)!(goodEvent, { text: 'look' }),
    ).resolves.toMatchObject({ ok: true, value: { record: { attachments: [attachment] } } });
    const leaked = (await handlers.get(IPC_CHANNELS.sendSupervisorMessage)!(goodEvent, {
      text: 'look',
    })) as { ok: boolean };
    expect(leaked.ok).toBe(false);
    expect(JSON.stringify(leaked)).not.toContain('tok-leak');
  });

  it('supervisor handlers fail closed on malformed requests', async () => {
    const { handlers, services } = register();
    const rejected = [
      // The renderer may never supply the idempotency key.
      [IPC_CHANNELS.sendSupervisorMessage, { text: 'hi', client_message_id: 'forged' }],
      [IPC_CHANNELS.sendSupervisorMessage, { text: '   ' }],
      [IPC_CHANNELS.sendSupervisorMessage, { text: 'x'.repeat(100_001) }],
      [IPC_CHANNELS.getSupervisorTranscript, { before: 5, after: 2 }],
      [IPC_CHANNELS.updateSupervisorSettings, { harness: '', model: 'm' }],
      [
        IPC_CHANNELS.updateSupervisorSettings,
        { harness: 'claude', requestId: 'req-extra', expectedGeneration: 1, token: 'x' },
      ],
    ] as const;
    for (const [channel, payload] of rejected) {
      const result = (await handlers.get(channel)!(goodEvent, payload)) as { ok: boolean };
      expect(result.ok, channel).toBe(false);
    }
    expect(services.sendSupervisorMessage).not.toHaveBeenCalled();
    expect(services.getSupervisorTranscript).not.toHaveBeenCalled();
    expect(services.updateSupervisorSettings).not.toHaveBeenCalled();
  });

  it('rejects supervisor state responses that smuggle extra fields', async () => {
    const services = makeServices();
    services.getSupervisorState = vi.fn(() =>
      Promise.resolve({ ...supervisorState(), authToken: 'tok-leak' } as SupervisorState),
    );
    const { handlers } = register(services);
    const result = (await handlers.get(IPC_CHANNELS.getSupervisorState)!(goodEvent)) as {
      ok: boolean;
    };
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('tok-leak');
  });

  it('passes a failed supervisor state with its canonical failure and rejects a smuggling failure', async () => {
    const failure = {
      code: 'supervisor_launch_failed',
      class: 'blocking' as const,
      title: 'Supervisor failed to start',
      summary: 'The harness exited before the handshake.',
    };
    const services = makeServices();
    services.getSupervisorState = vi
      .fn()
      .mockResolvedValueOnce(
        supervisorState({ lifecycle: 'failed', interruptedBy: 'none', failure }),
      )
      .mockResolvedValueOnce({
        ...supervisorState({ lifecycle: 'failed' }),
        failure: { ...failure, authToken: 'tok-leak' },
      } as SupervisorState);
    const { handlers } = register(services);

    await expect(handlers.get(IPC_CHANNELS.getSupervisorState)!(goodEvent)).resolves.toMatchObject({
      ok: true,
      value: { lifecycle: 'failed', failure },
    });
    const smuggled = (await handlers.get(IPC_CHANNELS.getSupervisorState)!(goodEvent)) as {
      ok: boolean;
    };
    expect(smuggled.ok).toBe(false);
    expect(JSON.stringify(smuggled)).not.toContain('tok-leak');
  });

  it('passes marker records through the transcript and rejects unknown marker kinds', async () => {
    const marker = (kind: string) => ({
      ...supervisorRecord(''),
      kind: 'marker' as const,
      visibility: 'display_only' as const,
      messages: [],
      marker: { marker: kind, text: 'Interrupted before restart' },
    });
    const page = (kind: string) => ({
      conversationId: 'conv-1',
      items: [marker(kind)],
      firstSeq: 1,
      lastSeq: 1,
      hasMoreBefore: false,
      hasMoreAfter: false,
      headSeq: 1,
    });
    const services = makeServices();
    services.getSupervisorTranscript = vi
      .fn()
      .mockResolvedValueOnce(page('interrupted'))
      .mockResolvedValueOnce(page('reboot'));
    const { handlers } = register(services);

    await expect(
      handlers.get(IPC_CHANNELS.getSupervisorTranscript)!(goodEvent, {}),
    ).resolves.toMatchObject({
      ok: true,
      value: { items: [{ kind: 'marker', marker: { marker: 'interrupted' } }] },
    });
    const unknown = (await handlers.get(IPC_CHANNELS.getSupervisorTranscript)!(goodEvent, {})) as {
      ok: boolean;
    };
    expect(unknown.ok).toBe(false);
  });

  it('validates context usage and checkpoint records without widening the IPC surface', async () => {
    const services = makeServices();
    services.getSupervisorState = vi
      .fn()
      .mockResolvedValueOnce(
        supervisorState({
          contextUsage: { percent: 80, usedTokens: 160000, windowTokens: 200000 },
        }),
      )
      .mockResolvedValueOnce(
        supervisorState({
          contextUsage: {
            percent: 80,
            usedTokens: 160000,
            windowTokens: 200000,
            bearer: 'secret',
          } as SupervisorState['contextUsage'],
        }),
      );
    const checkpoint = {
      ...supervisorRecord(''),
      kind: 'checkpoint',
      visibility: 'model_only',
      messages: [],
      checkpoint: {
        coversThroughSeq: 1,
        reason: 'native_auto',
        model: 'claude-opus',
        summary: 'Fact',
        truncated: false,
        hasNativeBaseline: true,
      },
    };
    const compacted = {
      ...supervisorRecord(''),
      seq: 2,
      kind: 'marker',
      visibility: 'display_only',
      messages: [],
      marker: {
        marker: 'compacted',
        text: 'Conversation compacted',
        summary: 'Fact',
        truncated: false,
      },
    };
    const page = (items: unknown[]) => ({
      conversationId: 'conv-1',
      items,
      firstSeq: 1,
      lastSeq: 2,
      hasMoreBefore: false,
      hasMoreAfter: false,
      headSeq: 2,
    });
    services.getSupervisorTranscript = vi
      .fn()
      .mockResolvedValueOnce(page([checkpoint, compacted]))
      .mockResolvedValueOnce(
        page([{ ...checkpoint, checkpoint: { ...checkpoint.checkpoint, bearer: 'secret' } }]),
      );
    const { handlers } = register(services);
    await expect(handlers.get(IPC_CHANNELS.getSupervisorState)!(goodEvent)).resolves.toMatchObject({
      ok: true,
      value: { contextUsage: { percent: 80 } },
    });
    await expect(handlers.get(IPC_CHANNELS.getSupervisorState)!(goodEvent)).resolves.toMatchObject({
      ok: false,
    });
    await expect(
      handlers.get(IPC_CHANNELS.getSupervisorTranscript)!(goodEvent, {}),
    ).resolves.toMatchObject({
      ok: true,
      value: { items: [{ kind: 'checkpoint' }, { marker: { marker: 'compacted' } }] },
    });
    await expect(
      handlers.get(IPC_CHANNELS.getSupervisorTranscript)!(goodEvent, {}),
    ).resolves.toMatchObject({ ok: false });
  });
});
