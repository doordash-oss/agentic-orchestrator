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

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ConnectionStateSchema,
  defaultSettings,
  type AttentionItem,
  type ConnectionState,
  type MainWindowUiState,
  type SessionHandoff,
  type SessionSupervisorDraft,
} from '../../shared/ipc';
import App from './App';
import {
  defaultUpdateState,
  featureSnapshot,
  installAgenticoMock,
  ipcError,
  readySnapshot,
  supervisorState,
} from './test/agenticoMock';
import { dispatchMediaChange, matchMediaState } from './test/setup';

/** Builds a state through the schema, so tests can only emit valid variants. */
function connection(overrides: Record<string, unknown>): ConnectionState {
  return ConnectionStateSchema.parse({
    status: 'discovering',
    stage: 'discover',
    detail: 'Looking for a running Agentico runtime.',
    ownership: 'none',
    // Ready states carry main-owned locality; default it so tests that do not
    // pin locality still emit a schema-valid ready state.
    ...(overrides.status === 'ready' ? { kind: 'local' } : {}),
    ...overrides,
  });
}

beforeEach(() => {
  matchMediaState.darkScheme = true;
  matchMediaState.reducedMotion = false;
  delete document.documentElement.dataset['theme'];
});

describe('App theming', () => {
  it('follows OS appearance changes while the preference is system', async () => {
    installAgenticoMock({ theme: { preference: 'system', resolved: 'dark' } });
    render(<App />);
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('dark'));

    dispatchMediaChange('(prefers-color-scheme: dark)', false);
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('light'));
  });

  it('ignores OS appearance changes when an explicit theme is chosen', async () => {
    // The OS starts dark, so seeing light proves the explicit preference loaded.
    installAgenticoMock({ theme: { preference: 'light', resolved: 'light' } });
    render(<App />);
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('light'));

    act(() => {
      dispatchMediaChange('(prefers-color-scheme: dark)', false);
      dispatchMediaChange('(prefers-color-scheme: dark)', true);
    });
    expect(document.documentElement.dataset['theme']).toBe('light');
  });
});

describe('App readiness gating', () => {
  it.each(['remote', 'bundled-stopped'] as const)(
    'recovers from startup failure through the server picker (%s) without offering chat',
    async (target) => {
      const user = userEvent.setup();
      const serverKey = 'a'.repeat(64);
      const startsLocal = target === 'bundled-stopped';
      const mock = installAgenticoMock({
        connection: connection({
          status: 'error',
          stage: 'connect',
          detail: 'Could not connect.',
          error: {
            code: 'E_GATEWAY',
            class: 'blocking',
            title: 'Connection failed',
            summary: 'The server is unavailable.',
          },
        }),
      });
      const snapshot = {
        rows: [
          {
            serverKey,
            kind: startsLocal ? ('local' as const) : ('remote' as const),
            name: 'Another server',
            ...(startsLocal ? { runtimeDir: '/runtime' } : {}),
            // A failed connection may still carry its previous identity.
            current: true,
            health: startsLocal ? ('unreachable' as const) : ('healthy' as const),
          },
        ],
        ...(startsLocal ? { bundled: { serverKey, runtimeDir: '/runtime', running: false } } : {}),
      };
      mock.api.listServers.mockResolvedValue(snapshot);
      mock.api.probeServers.mockResolvedValue(snapshot);
      render(<App />);

      await screen.findByText('Connection failed');
      expect(screen.queryByRole('button', { name: 'Explain in chat' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Choose another server' }));
      const option = await screen.findByRole('option', {
        name: startsLocal ? /This machine.*Not running/ : /Another server.*Available/,
      });
      expect(option).toHaveAttribute('aria-disabled', 'false');
      await user.click(option);
      if (startsLocal) {
        expect(mock.api.startLocalRuntime).toHaveBeenCalledTimes(1);
        expect(mock.api.switchConnectionServer).not.toHaveBeenCalled();
      } else {
        expect(mock.api.switchConnectionServer).toHaveBeenCalledWith({ serverKey });
        expect(mock.api.startLocalRuntime).not.toHaveBeenCalled();
      }
    },
  );

  it('does not call runtime-backed IPC until the connection is ready', async () => {
    const mock = installAgenticoMock({ readiness: readySnapshot() });
    render(<App />);

    await screen.findByLabelText(/agentico connection/i);
    expect(mock.api.getAttention).not.toHaveBeenCalled();
    expect(mock.api.scanRecovery).not.toHaveBeenCalled();
    expect(mock.api.listFeatures).not.toHaveBeenCalled();

    act(() => {
      mock.emitConnection(connection({ status: 'ready', stage: 'ready', ownership: 'app-owned' }));
    });

    await waitFor(() => expect(mock.api.getAttention).toHaveBeenCalledTimes(1));
    expect(mock.api.scanRecovery).toHaveBeenCalledTimes(1);
    // listFeatures is fetched by the sidebar inside the shell (App no longer
    // does its own feature-name lookup), which mounts once the
    // separate readiness fetch resolves — a second async hop after attention.
    await waitFor(() => expect(mock.api.listFeatures).toHaveBeenCalledTimes(1));
  });

  it('tells the native menu bar to go dark while the runtime is not ready', async () => {
    const mock = installAgenticoMock({ readiness: readySnapshot() });
    render(<App />);

    await screen.findByLabelText(/agentico connection/i);
    await waitFor(() =>
      expect(mock.api.publishUiState).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeReady: false,
          activeFeatureId: null,
          featureCommands: {},
        }),
      ),
    );
  });

  it('uses the authoritative feature name in the global inbox', async () => {
    const featureId = 'abcd1234ef567890';
    const attention: AttentionItem = {
      kind: 'permission',
      id: 'permission-1',
      featureId,
      sessionId: 'session-1',
      phase: 'Implement',
      toolName: 'Bash',
      summary: 'Inspect the build output',
      input: { command: 'npm test' },
      waitingSince: '2026-07-15T10:00:00.000Z',
    };
    installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'external' }),
      readiness: readySnapshot(),
      settings: {
        ...defaultSettings(),
        // This test starts on the feature it wants to jump from.
        shell: { featureByServer: { 'default-runtime': featureId }, sidebarCollapsed: false },
      },
      features: [
        {
          id: featureId,
          name: 'Search revamp',
          status: 'Created',
          currentPhase: 'Plan',
          repos: ['repo-a'],
          createdAt: '2026-07-14T10:00:00Z',
          activeRun: 1,
          runCount: 1,
          warnings: [],
          errors: [],
        },
      ],
      attention: { items: [attention] },
    });
    render(<App />);

    await screen.findByRole('option', { name: 'Supervisor' });
    await userEvent.click(
      await screen.findByRole('button', { name: /Attention inbox, 1 pending/ }),
    );
    const inbox = screen.getByRole('complementary', { name: 'Attention inbox' });
    expect(within(inbox).getByText('Search revamp')).toBeVisible();
    await userEvent.click(within(inbox).getByRole('button', { name: /Permission.*Search revamp/ }));
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();
  });

  it('does not replay a handled attention route after the popover is dismissed', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'external' }),
      readiness: readySnapshot(),
    });
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    act(() => mock.emitRouteRequest({ target: 'attention' }));
    await screen.findByRole('complementary', { name: 'Attention inbox' });
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();

    // A background refresh must not replay the already-consumed route request.
    const updatesBeforeRefresh = mock.api.getUpdates.mock.calls.length;
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'updates.changed' }));
    await waitFor(() =>
      expect(mock.api.getUpdates.mock.calls.length).toBeGreaterThan(updatesBeforeRefresh),
    );
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();

    act(() => mock.emitRouteRequest({ target: 'attention' }));
    expect(await screen.findByRole('complementary', { name: 'Attention inbox' })).toBeVisible();
  });

  it('refreshes review attention after a lifecycle invalidation', async () => {
    const mock = installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'external' }),
      readiness: readySnapshot(),
    });
    render(<App />);
    await screen.findByRole('button', { name: 'Attention inbox, 0 pending' });

    mock.api.getAttention.mockResolvedValue({
      items: [
        {
          kind: 'permission',
          id: 'permission-1',
          featureId: 'abcd1234ef567890',
          sessionId: 'session-1',
          phase: 'Implement',
          toolName: 'Bash',
          summary: 'Inspect the build output',
          input: { command: 'npm test' },
          waitingSince: '2026-07-15T10:00:00.000Z',
        },
      ],
    });
    act(() => {
      mock.emitAppEvent({ type: 'invalidated', kind: 'lifecycle.updated', featureId: 'feature-1' });
    });

    expect(await screen.findByRole('button', { name: 'Attention inbox, 1 pending' })).toBeVisible();
  });

  it('refreshes the passive update notice after an update invalidation', async () => {
    const mock = installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'external' }),
      readiness: readySnapshot(),
      updates: defaultUpdateState({ status: 'current' }),
    });
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });
    expect(screen.queryByLabelText('Update available')).not.toBeInTheDocument();

    mock.api.getUpdates.mockResolvedValueOnce(
      defaultUpdateState({
        status: 'ready',
        targetVersion: '0.2.0',
        packageFormat: 'macos',
        signatureStatus: 'verified',
        releaseNotesUrl: 'https://github.com/doordash-oss/agentic-orchestrator/releases/tag/v0.2.0',
        message: 'A verified update is downloaded and ready to install.',
      }),
    );

    act(() => {
      mock.emitAppEvent({ type: 'invalidated', kind: 'updates.changed' });
    });

    expect(await screen.findByLabelText('Update available')).toBeVisible();
  });

  it('shows the connection shell — never the wizard — before the gateway is ready', async () => {
    const mock = installAgenticoMock();
    render(<App />);
    // The global brand header is gone; only the connection shell's own
    // "Agentico" heading remains before the gateway is ready.
    await waitFor(() =>
      expect(screen.getAllByRole('heading', { name: /^agentico$/i })).toHaveLength(1),
    );
    expect(screen.queryByLabelText(/first-launch setup/i)).not.toBeInTheDocument();
    expect(mock.api.getRuntimeReadiness).not.toHaveBeenCalled();
  });

  it('falls back to the connection shell on disconnect and re-derives on recovery', async () => {
    const mock = installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'app-owned' }),
    });
    render(<App />);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: /set up agentico/i })).toBeInTheDocument(),
    );

    act(() => {
      mock.emitConnection(
        connection({
          status: 'crashed',
          stage: 'connect',
          detail: 'The app-managed runtime exited unexpectedly.',
          error: {
            code: 'E_SERVER_CRASHED',
            class: 'blocking',
            title: 'The app-managed runtime crashed',
            summary: 'The app-managed Agentico runtime exited unexpectedly.',
          },
        }),
      );
    });
    expect(screen.queryByLabelText(/first-launch setup/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/agentico connection/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Explain in chat' })).not.toBeInTheDocument();

    // Setup completed while the runtime was down. Recovery refetches the
    // authoritative snapshot instead of trusting anything remembered from
    // before the crash, so the main view replaces the wizard.
    mock.api.getRuntimeReadiness.mockResolvedValue(readySnapshot());
    act(() => {
      mock.emitConnection(connection({ status: 'ready', stage: 'ready', ownership: 'app-owned' }));
    });
    expect(await screen.findByRole('option', { name: 'Supervisor' })).toBeVisible();
    expect(screen.queryByLabelText(/first-launch setup/i)).not.toBeInTheDocument();
  });

  it('holds the chooser through a reconnection; Escape reveals the recovered workspace', async () => {
    const user = userEvent.setup();
    const serverKey = 'a'.repeat(64);
    const mock = installAgenticoMock({
      readiness: readySnapshot(),
      connection: connection({
        status: 'crashed',
        stage: 'connect',
        detail: 'The app-managed runtime exited unexpectedly.',
        error: { code: 'E_SERVER_CRASHED', class: 'blocking', title: 'Crashed', summary: 'x' },
        recovery: { owner: 'app-managed', state: 'scheduled', attempt: 1, limit: 3 },
      }),
    });
    const snapshot = {
      rows: [
        {
          serverKey,
          kind: 'local' as const,
          name: 'alpha',
          runtimeDir: '/rt/a',
          current: false,
          health: 'healthy' as const,
        },
        {
          serverKey: 'b'.repeat(64),
          kind: 'local' as const,
          name: 'beta',
          runtimeDir: '/rt/b',
          current: false,
          health: 'healthy' as const,
        },
      ],
    };
    mock.api.listServers.mockResolvedValue(snapshot);
    mock.api.probeServers.mockResolvedValue(snapshot);
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Choose another server' }));
    const beta = await screen.findByRole('option', { name: 'beta at /rt/b — Available' });
    act(() => beta.focus());

    act(() => {
      mock.emitConnection(
        connection({ status: 'ready', stage: 'ready', ownership: 'app-owned', serverKey }),
      );
    });
    // The view stays; nothing else mounts or takes focus.
    expect(screen.getByLabelText(/agentico connection/i)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'alpha at /rt/a — Connected' })).toBeVisible();
    expect(beta).toHaveFocus();
    expect(mock.api.getRuntimeReadiness).not.toHaveBeenCalled();
    expect(mock.api.switchConnectionServer).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(await screen.findByRole('option', { name: 'Supervisor' })).toBeVisible();
    expect(screen.queryByLabelText(/agentico connection/i)).not.toBeInTheDocument();
  });
});

describe('App settings-window routing', () => {
  /** Every settings entry point is a request to raise the separate window. */
  const readyMock = () =>
    installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'external' }),
      readiness: readySnapshot(),
    });

  it('asks the main process to open the Settings window instead of rendering a panel', async () => {
    const mock = readyMock();
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    act(() => mock.emitRouteRequest({ target: 'settings' }));

    await waitFor(() => expect(mock.api.openSettingsWindow).toHaveBeenCalledWith({}));
    // Nothing settings-shaped ever mounts in the main window.
    expect(
      screen.queryByRole('region', { name: 'Settings and readiness' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: /theme/i })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('keeps the surface untouched when the window fails to open', async () => {
    const mock = readyMock();
    mock.api.openSettingsWindow.mockRejectedValueOnce(ipcError('E_INTERNAL', 'refused'));
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    act(() => mock.emitRouteRequest({ target: 'settings' }));

    await waitFor(() => expect(mock.api.openSettingsWindow).toHaveBeenCalledWith({}));
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it("reaches the window from the update popover's Updates action", async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'external' }),
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'ready',
        targetVersion: '0.2.0',
        packageFormat: 'macos',
        signatureStatus: 'verified',
        message: 'A verified update is downloaded and ready to install.',
      }),
    });
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    await user.click(await screen.findByRole('button', { name: 'Show available update' }));
    const popover = screen.getByRole('region', { name: 'Available update' });
    await user.click(within(popover).getByRole('button', { name: 'Updates' }));

    await waitFor(() =>
      expect(mock.api.openSettingsWindow).toHaveBeenCalledWith({ section: 'updates' }),
    );
  });

  it("reaches the window from the command palette's Settings entry", async () => {
    const user = userEvent.setup();
    const mock = readyMock();
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    act(() => mock.emitRouteRequest({ target: 'palette' }));
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    await user.click(within(palette).getByRole('option', { name: /^Settings/ }));

    await waitFor(() => expect(mock.api.openSettingsWindow).toHaveBeenCalledWith({}));
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
  });
});

describe('App partial-readiness setup command', () => {
  const partialMock = () =>
    installAgenticoMock({
      connection: connection({ status: 'ready', stage: 'ready', ownership: 'app-owned' }),
      readiness: readySnapshot({
        ready: false,
        models: { available: false },
        issues: [
          {
            code: 'models_unavailable',
            class: 'blocking',
            title: 'Models unavailable',
            summary: 'No usable provider exposes any model.',
          },
        ],
      }),
    });

  it("opens the wizard sheet from the palette's Setup… entry", async () => {
    const user = userEvent.setup();
    const mock = partialMock();
    render(<App />);
    await screen.findByRole('button', { name: 'Open setup' });

    act(() => mock.emitRouteRequest({ target: 'palette' }));
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    await user.click(within(palette).getByRole('option', { name: /^Setup…/ }));

    const sheet = await screen.findByRole('dialog', { name: 'Set up Agentico' });
    expect(within(sheet).getByRole('heading', { name: /model availability/i })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
  });
});

describe('App per-server attention drafts', () => {
  const helpItem: AttentionItem = {
    kind: 'help',
    id: 'feature-1:rs1234567890abcdef',
    featureId: 'abcd1234ef567890',
    sessionId: 'rs1234567890abcdef',
    phase: 'Research',
    waitingSince: '2026-07-15T10:00:00.000Z',
    prompt: 'Where should the config live?',
    waitingKind: 'question',
  };

  function readyAt(serverKey: string, name: string): ConnectionState {
    return connection({
      status: 'ready',
      stage: 'ready',
      ownership: 'external',
      serverKey,
      serverName: name,
    });
  }

  it("restores each server's in-progress draft across A→B→A and never bleeds across", async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({
      connection: readyAt('key-alpha', 'alpha'),
      readiness: readySnapshot(),
      attention: { items: [helpItem] },
    });
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    const draftOnCurrentServer = async (text: string) => {
      await user.click(await screen.findByRole('button', { name: /Attention inbox, 1 pending/ }));
      await user.click(screen.getByRole('button', { name: /Help request/ }));
      const reply = await screen.findByLabelText('Help reply');
      if (text !== '') await user.type(reply, text);
      return reply;
    };

    const alphaDraft = await draftOnCurrentServer('alpha says hi');
    expect(alphaDraft).toHaveValue('alpha says hi');

    // Ride the real connection-shell transition to server B.
    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    act(() => mock.emitConnection(readyAt('key-beta', 'beta')));
    await screen.findByRole('option', { name: 'Supervisor' });

    const betaDraft = await draftOnCurrentServer('beta says hi');
    expect(betaDraft).toHaveValue('beta says hi');

    // Back to A: its draft is restored exactly; B's is nowhere visible.
    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    act(() => mock.emitConnection(readyAt('key-alpha', 'alpha')));
    await screen.findByRole('option', { name: 'Supervisor' });
    expect(await draftOnCurrentServer('')).toHaveValue('alpha says hi');

    // And B still has its own.
    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    act(() => mock.emitConnection(readyAt('key-beta', 'beta')));
    await screen.findByRole('option', { name: 'Supervisor' });
    expect(await draftOnCurrentServer('')).toHaveValue('beta says hi');
  });

  it('keeps an unsent answer through a window reload on its own server only', async () => {
    const user = userEvent.setup();
    const install = (serverKey: string) =>
      installAgenticoMock({
        connection: readyAt(serverKey, serverKey),
        readiness: readySnapshot(),
        attention: { items: [helpItem] },
      });
    const openReply = async () => {
      await user.click(await screen.findByRole('button', { name: /Attention inbox, 1 pending/ }));
      await user.click(screen.getByRole('button', { name: /Help request/ }));
      return screen.findByLabelText('Help reply');
    };
    const mock = install('key-alpha');
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });
    await user.type(await openReply(), 'half an answer');
    await waitFor(() => {
      const calls = mock.api.replaceSessionHandoff.mock.calls;
      const latest = calls[calls.length - 1]?.[0] as SessionHandoff | undefined;
      expect(latest?.drafts?.attention[0]?.help[0]?.text).toBe('half an answer');
    });
    const calls = mock.api.replaceSessionHandoff.mock.calls;
    const handoff = calls[calls.length - 1]![0] as SessionHandoff;
    cleanup();

    const reloaded = install('key-alpha');
    reloaded.api.getSessionHandoff.mockResolvedValue({ handoff });
    render(<App />);
    expect(await openReply()).toHaveValue('half an answer');
    // Restoring never answers anything by itself.
    expect(reloaded.api.sendHelp).not.toHaveBeenCalled();
    cleanup();

    const elsewhere = install('key-beta');
    elsewhere.api.getSessionHandoff.mockResolvedValue({ handoff });
    render(<App />);
    expect(await openReply()).toHaveValue('');
  });
});

describe('App session navigation above readiness', () => {
  const featureId = 'abcd1234ef567890';

  function readyAt(serverKey: string): ConnectionState {
    return connection({
      status: 'ready',
      stage: 'ready',
      ownership: 'external',
      serverKey,
      serverName: serverKey,
    });
  }

  function installWithFeature() {
    const feature = featureSnapshot({
      id: featureId,
      name: 'Search revamp',
      status: 'Created',
      actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
    });
    return installAgenticoMock({
      connection: readyAt('key-alpha'),
      readiness: readySnapshot(),
      // Main's session map: as a fresh process, empty.
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
      feature,
      features: [
        {
          id: featureId,
          name: 'Search revamp',
          status: 'Created',
          currentPhase: 'Plan',
          repos: ['repo-a'],
          createdAt: '2026-07-14T10:00:00Z',
          activeRun: 1,
          runCount: 1,
          warnings: [],
          errors: [],
        },
      ],
    });
  }

  function lastPush(mock: ReturnType<typeof installAgenticoMock>): MainWindowUiState {
    const calls = mock.api.publishUiState.mock.calls;
    return calls[calls.length - 1]![0] as MainWindowUiState;
  }

  it('resumes the handed-off history after a reload, and hands changes back under a newer generation', async () => {
    const user = userEvent.setup();
    const mock = installWithFeature();
    mock.api.getSessionHandoff.mockResolvedValue({
      handoff: {
        generation: 4,
        servers: [
          {
            serverKey: 'key-alpha',
            entries: [{ kind: 'supervisor' }, { kind: 'feature', featureId }],
            index: 1,
            views: [],
          },
          // A colliding id on another server stays with that server.
          {
            serverKey: 'key-beta',
            entries: [{ kind: 'supervisor' }],
            index: 0,
            views: [],
          },
        ],
      },
    });
    render(<App />);

    // Main's session map is empty (a write behind); the handoff wins.
    expect(await screen.findByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
    const back = screen.getByRole('button', { name: 'Back' });
    expect(back.getAttribute('title')).toBe('Back to Supervisor');

    await user.click(back);
    await waitFor(() => {
      const calls = mock.api.replaceSessionHandoff.mock.calls;
      const latest = calls[calls.length - 1]?.[0] as
        { generation: number; servers: { serverKey: string; index: number }[] } | undefined;
      expect(latest?.generation).toBe(5);
      expect(latest?.servers.find((server) => server.serverKey === 'key-alpha')?.index).toBe(0);
    });
  });

  it('starts fresh when the handoff cannot be read', async () => {
    const mock = installWithFeature();
    mock.api.getSessionHandoff.mockRejectedValue(new Error('gone'));
    render(<App />);
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps the destination through a failed connection and clears commands while down', async () => {
    const user = userEvent.setup();
    const mock = installWithFeature();
    render(<App />);
    await user.click(await screen.findByRole('option', { name: /Search revamp/ }));
    await screen.findByRole('region', { name: 'Feature Search revamp' });
    await waitFor(() => expect(lastPush(mock).featureCommands['feature.start']).toBe(true));

    act(() =>
      mock.emitConnection(
        connection({
          status: 'error',
          stage: 'connect',
          detail: 'Could not connect.',
          error: { code: 'E_GATEWAY', class: 'blocking', title: 'Connection failed', summary: 'x' },
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Feature Search revamp' })).toBeNull(),
    );
    await waitFor(() => expect(lastPush(mock).runtimeReady).toBe(false));
    expect(Object.values(lastPush(mock).featureCommands).some(Boolean)).toBe(false);

    act(() => mock.emitConnection(readyAt('key-alpha')));
    // The settings read is a write behind (still empty); the session wins.
    expect(await screen.findByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
    expect(screen.getByRole('option', { name: /Search revamp/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('consumes a routed new conversation once across a server switch and return', async () => {
    const mock = installWithFeature();
    render(<App />);
    await screen.findByRole('option', { name: 'Supervisor' });

    act(() => mock.emitRouteRequest({ target: 'new-conversation' }));
    await waitFor(() => expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1));

    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    act(() => mock.emitConnection(readyAt('key-beta')));
    await screen.findByRole('option', { name: 'Supervisor' });
    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    act(() => mock.emitConnection(readyAt('key-alpha')));
    await screen.findByRole('region', { name: 'Supervisor' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1);
  });
});

describe('App Supervisor drafts across a window reload', () => {
  const NO_ITEMS = { images: [], attachments: [], imageUploads: [], attachmentUploads: [] };

  function readyAt(serverKey: string): ConnectionState {
    return connection({
      status: 'ready',
      stage: 'ready',
      ownership: 'external',
      serverKey,
      serverName: serverKey,
    });
  }

  function install(serverKey: string) {
    const mock = installAgenticoMock({
      connection: readyAt(serverKey),
      readiness: readySnapshot(),
      supervisorState: supervisorState({
        settings: { harness: 'claude', model: 'claude-opus', effort: 'high' },
      }),
    });
    return mock;
  }

  /** A remounted ready tree re-reads the connection, so the initial reply follows too. */
  function switchTo(mock: ReturnType<typeof installAgenticoMock>, serverKey: string): void {
    mock.api.getConnectionStatus.mockResolvedValue(readyAt(serverKey));
    act(() => mock.emitConnection(readyAt(serverKey)));
  }

  function composer(): HTMLElement {
    return screen.getByRole('textbox', { name: 'Message the supervisor' });
  }

  function latestHandoff(mock: ReturnType<typeof installAgenticoMock>): SessionHandoff | undefined {
    const calls = mock.api.replaceSessionHandoff.mock.calls;
    return calls[calls.length - 1]?.[0] as SessionHandoff | undefined;
  }

  function draft(serverKey: string, text: string, queued: string): SessionSupervisorDraft {
    return {
      serverKey,
      conversationId: 'supervisor-conversation-1',
      text,
      errorReference: null,
      items: NO_ITEMS,
      // The same queue id on both servers: each keeps its own.
      queue: [{ id: 'q1', text: queued, items: NO_ITEMS, errorReference: null }],
      inFlight: null,
      orphaned: [],
      failure: null,
      alternate: null,
      handoffConversation: null,
    };
  }

  it('hands the composer and queue to main and restores them after a reload, sending nothing', async () => {
    const user = userEvent.setup();
    const mock = install('key-alpha');
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    await user.type(composer(), 'Unsent thought');
    await waitFor(() =>
      expect(latestHandoff(mock)?.drafts?.supervisor[0]).toMatchObject({
        serverKey: 'key-alpha',
        text: 'Unsent thought',
      }),
    );
    const handoff = latestHandoff(mock)!;
    cleanup();

    const reloaded = install('key-alpha');
    reloaded.api.getSessionHandoff.mockResolvedValue({ handoff });
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    expect(composer()).toHaveValue('Unsent thought');
    expect(reloaded.api.sendSupervisorMessage).not.toHaveBeenCalled();
    // The next write outranks the handoff it restored from.
    await user.type(composer(), '!');
    await waitFor(() => expect(latestHandoff(reloaded)?.generation).toBe(handoff.generation + 1));
  });

  it('keeps colliding drafts with their own servers through A–B–A after a reload', async () => {
    const mock = install('key-alpha');
    mock.api.getSessionHandoff.mockResolvedValue({
      handoff: {
        generation: 3,
        servers: [],
        drafts: {
          supervisor: [
            draft('key-alpha', 'Alpha draft', 'Alpha queued'),
            draft('key-beta', 'Beta draft', 'Beta queued'),
          ],
          attention: [],
          creation: [],
        },
      },
    });
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    expect(composer()).toHaveValue('Alpha draft');
    const strip = () => screen.getByRole('region', { name: 'Queued messages' });
    expect(within(strip()).getByText('Alpha queued')).toBeVisible();

    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    switchTo(mock, 'key-beta');
    await screen.findByRole('region', { name: 'Supervisor' });
    await waitFor(() => expect(composer()).toHaveValue('Beta draft'));
    expect(within(strip()).getByText('Beta queued')).toBeVisible();
    expect(screen.queryByText('Alpha queued')).toBeNull();

    act(() => mock.emitConnection(connection({ status: 'attaching', stage: 'connect' })));
    switchTo(mock, 'key-alpha');
    await screen.findByRole('region', { name: 'Supervisor' });
    await waitFor(() => expect(composer()).toHaveValue('Alpha draft'));
    expect(within(strip()).getByText('Alpha queued')).toBeVisible();
    expect(mock.api.sendSupervisorMessage).not.toHaveBeenCalled();
  });

  it('starts with empty drafts when the handoff read fails', async () => {
    const mock = install('key-alpha');
    mock.api.getSessionHandoff.mockRejectedValue(new Error('gone'));
    render(<App />);
    await screen.findByRole('region', { name: 'Supervisor' });
    expect(composer()).toHaveValue('');
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
  });
});
