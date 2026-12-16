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
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ConnectionState,
  ModelCatalogue,
  ProviderModelRefreshResult,
  WorkspaceDefaults,
} from '../../../../shared/ipc';
import {
  defaultServerUpdateState,
  defaultUpdateState,
  installAgenticoMock as installBaseAgenticoMock,
  ipcError,
  readySnapshot,
} from '../../test/agenticoMock';
import { openModelPicker } from '../../test/modelPicker';
import { SettingsPaneHost } from './SettingsPaneHost';

function installAgenticoMock(overrides: Parameters<typeof installBaseAgenticoMock>[0] = {}) {
  return installBaseAgenticoMock({
    connection: {
      status: 'ready',
      stage: 'ready',
      detail: 'Connected.',
      ownership: 'external',
      kind: 'local',
      serverKey: 'a'.repeat(32),
    },
    ...overrides,
  });
}

afterEach(cleanup);

const WORKSPACE_DEFAULTS: WorkspaceDefaults = {
  models: { implementation: 'claude:old' },
  effort: {},
  inquireness: 'medium',
  checkpoints: {
    inquiryReview: false,
    researchReview: false,
    designReview: false,
    roadmapReview: true,
    phasePlanReview: true,
    manualPublish: true,
    draftPublish: false,
  },
  pipeline: 'large',
  muteFeatureInput: false,
  automaticReviewEnabled: false,
};

const OLD_CATALOGUE: ModelCatalogue = {
  providerOrder: ['claude', 'codex'],
  providerModels: {
    claude: [{ id: 'old', displayName: 'Old Claude' }],
    codex: [{ id: 'gpt', displayName: 'GPT' }],
  },
  phaseDefaults: { implementation: 'claude:old' },
  phaseProviderModels: {
    implementation: { claude: ['old'], codex: ['gpt'] },
  },
};

describe('Settings provider refresh', () => {
  it('always shows row actions and applies the selected provider refresh to model pickers', async () => {
    const initialReadiness = readySnapshot({
      providers: [
        { name: 'claude', installed: true, version: '2.1.220', ready: true },
        { name: 'codex', installed: true, version: '0.145.0', ready: true },
      ],
    });
    const refreshed: ProviderModelRefreshResult = {
      readiness: {
        ...initialReadiness,
        models: { available: true, models: ['new', 'gpt'] },
      },
      catalogue: {
        ...OLD_CATALOGUE,
        providerModels: {
          ...OLD_CATALOGUE.providerModels,
          claude: [{ id: 'new', displayName: 'New Claude' }],
        },
        phaseDefaults: { implementation: 'claude:new' },
        phaseProviderModels: {
          implementation: { claude: ['new'], codex: ['gpt'] },
        },
      },
    };
    let resolveRefresh: ((value: ProviderModelRefreshResult) => void) | undefined;
    const refreshPromise = new Promise<ProviderModelRefreshResult>((resolve) => {
      resolveRefresh = resolve;
    });
    const mock = installAgenticoMock({ readiness: initialReadiness });
    mock.api.getWorkspaceDefaults.mockResolvedValue(WORKSPACE_DEFAULTS);
    mock.api.getModelCatalogue.mockResolvedValue(OLD_CATALOGUE);
    mock.api.refreshProviderModels.mockReturnValue(refreshPromise);

    const { rerender } = render(<SettingsPaneHost pane="providers" />);

    const providers = await screen.findByRole('region', { name: 'Provider readiness' });
    await within(providers).findByText('claude');
    const row = (name: string): HTMLElement =>
      within(providers)
        .getAllByRole('listitem')
        .find((item) => within(item).queryByText(name) !== null)!;
    const claudeRow = row('claude');
    const codexRow = row('codex');
    expect(within(claudeRow).getByRole('button', { name: 'Recheck' })).toBeVisible();
    expect(within(codexRow).getByRole('button', { name: 'Recheck' })).toBeVisible();

    await userEvent.click(within(claudeRow).getByRole('button', { name: 'Recheck' }));

    expect(mock.api.refreshProviderModels).toHaveBeenCalledWith('claude');
    // aria-disabled rather than disabled, so focus stays on the button.
    expect(within(claudeRow).getByRole('button', { name: 'Rechecking…' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(codexRow).getByRole('button', { name: 'Recheck' })).toBeEnabled();

    await act(async () => {
      resolveRefresh!(refreshed);
      await refreshPromise;
    });

    // The next catalogue read can supersede the response to Recheck.
    mock.api.getModelCatalogue.mockResolvedValue(OLD_CATALOGUE);
    rerender(<SettingsPaneHost pane="workspace-defaults" />);
    await screen.findByRole('button', { name: 'Implementation model' });
    const trigger = screen.getByRole('button', { name: 'Implementation model' });
    await waitFor(() => expect(trigger).toHaveTextContent('Old Claude'));
    trigger.focus();
    mock.api.getModelCatalogue.mockResolvedValue(refreshed.catalogue);
    act(() => mock.emitAppEvent({ type: 'invalidated', kind: 'config.providers.rechecked' }));
    await waitFor(() => expect(trigger).toHaveTextContent('unavailable'));
    expect(trigger).toHaveFocus();
    const panel = await openModelPicker(userEvent.setup(), 'Implementation model');
    await waitFor(() =>
      expect(within(panel).getByRole('option', { name: /New Claude/ })).toHaveAttribute(
        'data-value',
        'claude:new',
      ),
    );
  });

  it('shows a safe error and preserves the row after refresh fails', async () => {
    const readiness = readySnapshot();
    const mock = installAgenticoMock({ readiness });
    mock.api.getWorkspaceDefaults.mockResolvedValue(WORKSPACE_DEFAULTS);
    mock.api.getModelCatalogue.mockResolvedValue(OLD_CATALOGUE);
    mock.api.refreshProviderModels.mockRejectedValue(
      ipcError('E_INTERNAL', 'Model refresh failed. Retry the provider.'),
    );

    render(<SettingsPaneHost pane="providers" />);
    const recheck = await screen.findByRole('button', { name: 'Recheck' });
    await userEvent.click(recheck);

    // The failure lands on the panel-level compact ErrorSurface.
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('E_INTERNAL')).toBeVisible();
    expect(alert).toHaveTextContent('Model refresh failed');
    expect(screen.getByRole('button', { name: 'Recheck' })).toBeEnabled();
    expect(screen.getByText('claude')).toBeVisible();
  });

  it('renders a degraded provider as a compact ErrorSurface beside a Recheck that posts the readiness refresh', async () => {
    const degraded = readySnapshot({
      providers: [
        {
          name: 'claude',
          installed: true,
          version: '2.1.0',
          ready: false,
          issue: {
            code: 'unauthenticated',
            class: 'blocking',
            title: 'Unauthenticated',
            summary:
              'A provider CLI is installed but its authentication flow has not been completed.',
            remediation: { hint: 'claude login' },
          },
        },
      ],
    });
    const mock = installAgenticoMock({ readiness: degraded });
    render(<SettingsPaneHost pane="providers" />);

    const row = (await screen.findByText('claude')).closest('li')!;
    const surface = within(row).getByRole('alert');
    expect(within(surface).getByText('unauthenticated')).toBeVisible();
    // Every row carries its Recheck beside the provider, degraded or not.
    await userEvent.click(within(row).getByRole('button', { name: 'Recheck' }));
    expect(mock.api.refreshProviderModels).toHaveBeenCalledWith('claude');
  });

  it('shows an unreachable endpoint as a warning on a provider that stays ready', async () => {
    installAgenticoMock({
      readiness: readySnapshot({
        providers: [
          {
            name: 'opencode',
            installed: true,
            version: '1.18.25',
            ready: true,
            endpointReachable: false,
            warning: {
              code: 'provider_endpoint_unreachable',
              class: 'warning',
              title: 'Provider endpoint unreachable',
              summary:
                'Provider endpoint gw.example.team (opencode) is unreachable; opencode sessions will fail until it can be reached.',
              remediation: {
                hint: 'Check your VPN or network connection, then check readiness again.',
              },
            },
          },
        ],
      }),
    });
    render(<SettingsPaneHost pane="providers" />);

    const row = (await screen.findByText('opencode')).closest('li')!;
    expect(within(row).getByText('Ready')).toBeVisible();
    const surface = within(row).getByRole('status');
    expect(within(surface).getByText('provider_endpoint_unreachable')).toBeVisible();
    expect(surface).toHaveTextContent('gw.example.team');
    expect(within(row).getByRole('button', { name: 'Recheck' })).toBeEnabled();
  });
});

// These update and diagnostics behaviours were asserted through App while
// Settings lived in the main window's content pane. Settings is its own window
// now, so they belong to the panel that actually owns the controls.
describe('Settings updates pane', () => {
  it('renders DEB update guidance as a copyable package-manager command without install controls', async () => {
    const user = userEvent.setup();
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'available',
        targetVersion: '0.2.0',
        packageFormat: 'deb',
        signatureStatus: 'verified',
        releaseNotesUrl: 'https://github.com/doordash-oss/agentic-orchestrator/releases/tag/v0.2.0',
        message: 'A verified DEB update is available.',
        guidance: [
          'DEB installs are updated by the package manager, not by in-app replacement.',
          'Download the signed DEB and checksum from the GitHub release.',
          'Install with: sudo apt install ./agentico_0.2.0_amd64.deb',
        ],
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const updates = await screen.findByRole('region', { name: 'Updates' });
    // The section renders before its update state arrives, so the first
    // state-dependent assertion has to wait for it — a synchronous get here
    // races the fetch and only holds on a fast machine.
    expect(
      await within(updates).findByText('sudo apt install ./agentico_0.2.0_amd64.deb'),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Restart to Update' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Stop Work and Install Now' }),
    ).not.toBeInTheDocument();

    await user.click(
      within(updates).getByRole('button', { name: 'Copy the package-manager command' }),
    );
    await waitFor(() =>
      expect(within(updates).getByRole('status')).toHaveTextContent(
        'Copied the package-manager command.',
      ),
    );
    await expect(window.navigator.clipboard.readText()).resolves.toBe(
      'sudo apt install ./agentico_0.2.0_amd64.deb',
    );
  });

  it('preserves direct restart when a verified update is idle', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'ready',
        targetVersion: '0.2.0',
        packageFormat: 'macos',
        signatureStatus: 'verified',
        message: 'A verified update is downloaded and ready to install.',
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const updates = await screen.findByRole('region', { name: 'Updates' });
    expect(await within(updates).findByRole('button', { name: 'Restart to Update' })).toBeVisible();
    expect(within(updates).queryByRole('button', { name: 'Install When Idle' })).toBeNull();
    expect(within(updates).queryByRole('button', { name: 'Stop Work and Install Now' })).toBeNull();
    // A non-failed update state never renders an error surface.
    expect(within(updates).queryByRole('alert')).toBeNull();
  });

  it('renders a failed update state as one compact ErrorSurface whose action checks for updates', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'failed',
        message: 'GitHub Releases returned HTTP 503.',
        error: {
          code: 'E_UPDATE_CHECK_FAILED',
          class: 'blocking',
          title: 'Update check failed',
          summary: 'GitHub Releases returned HTTP 503.',
          remediation: { hint: 'Open the release notes to choose a signed artifact manually.' },
        },
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const updates = await screen.findByRole('region', { name: 'Updates' });
    const surface = await within(updates).findByRole('alert');
    expect(within(surface).getByText('E_UPDATE_CHECK_FAILED')).toBeVisible();
    expect(within(surface).getByText('Update check failed')).toBeVisible();
    // The failed status replaces the message with the canonical surface.
    expect(within(updates).queryByText('Agentico is up to date.')).toBeNull();

    await user.click(within(surface).getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mock.api.checkForUpdates).toHaveBeenCalled());
  });

  it('shows non-interrupting and explicit stop-work update controls only when work is active', async () => {
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'ready',
        targetVersion: '0.2.0',
        packageFormat: 'macos',
        signatureStatus: 'verified',
        message: 'A verified update is downloaded and ready to install.',
        activeWorkSummary: '1 workflow and the supervisor',
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const updates = await screen.findByRole('region', { name: 'Updates' });
    expect(await within(updates).findByText('1 workflow and the supervisor')).toBeVisible();
    expect(within(updates).getByRole('button', { name: 'Install When Idle' })).toBeVisible();
    expect(
      within(updates).getByRole('button', { name: 'Stop Work and Install Now' }),
    ).toBeVisible();
    expect(within(updates).queryByRole('button', { name: 'Restart to Update' })).toBeNull();
  });

  it('keeps keyboard focus inside the stop-work install confirmation and restores the trigger', async () => {
    const user = userEvent.setup();
    installAgenticoMock({
      readiness: readySnapshot(),
      updates: defaultUpdateState({
        status: 'ready',
        targetVersion: '0.2.0',
        packageFormat: 'macos',
        signatureStatus: 'verified',
        message: 'A verified update is downloaded and ready to install.',
        activeWorkSummary: '1 workflow and the supervisor',
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const trigger = await screen.findByRole('button', { name: 'Stop Work and Install Now' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Install update confirmation' });
    expect(dialog).toHaveTextContent('Workflows may be interrupted');
    expect(dialog).not.toHaveTextContent(/AMA/);
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    const confirm = within(dialog).getByRole('button', { name: 'Stop Work and Install Now' });
    await waitFor(() => expect(cancel).toHaveFocus());

    await user.tab();
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Install update confirmation' })).toBeNull(),
    );
    expect(trigger).toHaveFocus();
  });
});

describe('Settings server update card', () => {
  it('renders the connected server card with the auto policy and no idle verb', async () => {
    installAgenticoMock({
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Connected.',
        ownership: 'external',
        kind: 'remote',
        serverKey: 'b'.repeat(32),
        serverName: 'flux-box',
      },
      readiness: readySnapshot(),
      serverUpdate: defaultServerUpdateState({
        status: 'available',
        policy: 'auto',
        latestVersion: '0.2.0',
        releaseUrl: 'https://github.com/doordash-oss/agentic-orchestrator/releases/tag/v0.2.0',
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const card = await screen.findByRole('region', { name: 'Server updates' });
    expect(
      await within(card).findByRole('heading', { name: 'Server: flux-box (v0.1.0)' }),
    ).toBeVisible();
    expect(
      await within(card).findByText(
        'Version 0.2.0 is available. Automatic policy installs it once the server is idle; nothing is scheduled yet.',
      ),
    ).toBeVisible();
    expect(within(card).getByText('Installs automatically when idle')).toBeVisible();
    expect(within(card).getByText(/Install now is the only manual choice/)).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Check now' })).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Install now' })).toBeVisible();
    expect(within(card).queryByRole('button', { name: 'Install when idle' })).toBeNull();
  });

  it('asks for consent before stopping work and forwards the permission', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({
      readiness: readySnapshot(),
      serverUpdate: defaultServerUpdateState({
        status: 'available',
        latestVersion: '0.2.0',
        activeWorkSummary: '1 feature and the supervisor active on the server.',
        activity: {
          features: 1,
          supervisorActive: true,
          supervisorWaiting: false,
          repository: 0,
          pendingAdmissions: 0,
          detectionFailed: false,
        },
      }),
    });
    render(<SettingsPaneHost pane="updates" />);

    const card = await screen.findByRole('region', { name: 'Server updates' });
    await user.click(
      await within(card).findByRole('button', { name: 'Stop work and install now' }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: 'Install server update confirmation',
    });
    expect(dialog).toHaveTextContent('1 feature and the supervisor active on the server.');
    expect(dialog).toHaveTextContent('Workflows may be interrupted');
    expect(dialog).not.toHaveTextContent(/chat/i);
    await user.click(within(dialog).getByRole('button', { name: 'Stop work and install now' }));
    await waitFor(() =>
      expect(mock.api.installServerUpdate).toHaveBeenCalledWith({
        when: 'now',
        stopActiveWork: true,
        expected: { serverKey: 'default-runtime', generation: 0, version: '0.2.0' },
      }),
    );
    expect(await within(card).findByRole('button', { name: 'Cancel install' })).toBeVisible();
  });

  it('is read-only for the app-managed local runtime', async () => {
    installAgenticoMock({
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Connected.',
        ownership: 'app-owned',
        kind: 'local',
        serverKey: 'a'.repeat(32),
      },
      readiness: readySnapshot(),
      serverUpdate: defaultServerUpdateState({
        status: 'disabled',
        policy: 'off',
        installation: 'app_bundle',
      }),
    });
    render(<SettingsPaneHost pane="updates" />);
    const card = await screen.findByRole('region', { name: 'Server updates' });
    expect(
      await within(card).findByRole('heading', { name: 'Server: Local runtime (v0.1.0)' }),
    ).toBeVisible();
    expect(within(card).getByText('Managed by the app')).toBeVisible();
    expect(within(card).getByText('Bundled')).toBeVisible();
    expect(within(card).getByText('Tracks the app')).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Check now' })).toBeDisabled();
    expect(within(card).queryByRole('button', { name: /install/i })).toBeNull();
  });
});

describe('Settings diagnostics pane', () => {
  it('keeps keyboard focus inside Clear Diagnostics confirmation and restores the trigger', async () => {
    const user = userEvent.setup();
    installAgenticoMock({ readiness: readySnapshot() });
    render(<SettingsPaneHost pane="diagnostics" />);

    const trigger = await screen.findByRole('button', { name: 'Clear Diagnostics' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Clear diagnostics confirmation' });
    expect(within(dialog).getByRole('heading', { name: 'Clear Diagnostics?' })).toBeVisible();
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    const confirm = within(dialog).getByRole('button', { name: 'Clear Diagnostics' });
    await waitFor(() => expect(cancel).toHaveFocus());

    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Clear diagnostics confirmation' })).toBeNull(),
    );
    expect(trigger).toHaveFocus();
  });
});

describe('Settings workspace defaults pane', () => {
  it('stays rendered when the workspace inquireness default changes', async () => {
    const user = userEvent.setup();
    const mock = installAgenticoMock({ readiness: readySnapshot() });
    mock.api.getWorkspaceDefaults.mockResolvedValue(WORKSPACE_DEFAULTS);
    mock.api.getModelCatalogue.mockResolvedValue({
      providerOrder: [],
      providerModels: {},
      phaseDefaults: {},
      phaseProviderModels: {},
    });
    render(<SettingsPaneHost pane="workspace-defaults" />);

    await user.click(await screen.findByRole('radio', { name: /High/ }));

    expect(screen.getByRole('region', { name: 'Settings and readiness' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Workspace defaults' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });
});

const READY_REMOTE: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Runtime ready.',
  ownership: 'external',
  kind: 'remote',
};

describe('Settings workspace roots on a remote server', () => {
  it('exposes no root mutation controls and explains the administrator action', async () => {
    installAgenticoMock({
      connection: READY_REMOTE,
      readiness: readySnapshot({
        workspaceRoots: [{ path: '/srv/work', valid: true, cloneEligible: true }],
      }),
    });
    render(<SettingsPaneHost pane="workspace-roots" />);

    // The root list is still visible (the clone form's root selector may
    // list the same path, so assert on at least one match).
    expect((await screen.findAllByText('/srv/work')).length).toBeGreaterThan(0);

    // No add, remove or reorder controls and no native chooser: root
    // mutation stays with the administrator. The only typed path is the
    // read-only lookup, which filters the catalogue and never saves a root.
    expect(screen.queryByRole('button', { name: 'Add workspace root' })).toBeNull();
    expect(
      within(
        screen.getByRole('search', { name: 'Find repositories by server folder' }),
      ).getByLabelText('Folder path on the server'),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add root' })).toBeNull();
    expect(screen.queryByRole('button', { name: /choose folder/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move up /srv/work' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move down /srv/work' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove /srv/work' })).toBeNull();

    // The managed-by-administrator message is shown.
    expect(screen.getByText(/managed by the server administrator/)).toBeVisible();
  });

  it("renders an invalid root's issue as a FieldError beside the row", async () => {
    installAgenticoMock({
      readiness: readySnapshot({
        workspaceRoots: [
          {
            path: '/work/gone',
            valid: false,
            cloneEligible: false,
            issue: {
              code: 'invalid_workspace_root',
              class: 'blocking',
              title: 'Invalid workspace root',
              summary: 'The workspace root /work/gone does not exist.',
            },
          },
        ],
      }),
    });
    render(<SettingsPaneHost pane="workspace-roots" />);

    const roots = await screen.findByRole('region', { name: 'Workspace roots' });
    const row = await waitFor(() => {
      const item = within(roots)
        .getAllByRole('listitem')
        .find((candidate) => within(candidate).queryByText('/work/gone') !== null);
      expect(item).toBeDefined();
      return item as HTMLElement;
    });
    expect(within(row).getByText('The workspace root /work/gone does not exist.')).toBeVisible();
  });
});

describe('Settings load failures', () => {
  it('renders a rejected load as a compact ErrorSurface whose Retry re-invokes the load', async () => {
    const mock = installAgenticoMock({ readiness: readySnapshot() });
    mock.api.getReadiness
      .mockRejectedValueOnce(ipcError('E_NOT_CONNECTED', 'The app is not connected.'))
      .mockResolvedValueOnce(readySnapshot());
    render(<SettingsPaneHost pane="workspace-roots" />);

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_NOT_CONNECTED')).toBeVisible();
    expect(within(surface).getByText('The app is not connected.')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
