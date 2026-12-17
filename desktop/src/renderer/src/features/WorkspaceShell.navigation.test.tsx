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
 * The workspace's session navigation: one owner of each server's current
 * destination above readiness, server-fenced list reads, command eligibility
 * only for a matching live feature, and routed actions consumed once.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSettings,
  type ConnectionState,
  type FeatureSummaryView,
  type MainWindowUiState,
  type Settings,
} from '../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';
import { WorkspaceShell } from './WorkspaceShell';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

afterEach(cleanup);

const SHARED_ID = 'abcd1234ef567890';

function readyAt(serverKey: string): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Connected.',
    ownership: 'external',
    kind: 'remote',
    serverKey,
    serverName: serverKey,
  };
}

function settingsFor(featureByServer: Record<string, string>): Settings {
  return { ...defaultSettings(), shell: { featureByServer, sidebarCollapsed: false } };
}

function summaryOf(feature: ReturnType<typeof featureSnapshot>): FeatureSummaryView {
  return {
    id: feature.id,
    name: feature.name,
    status: feature.status,
    currentPhase: feature.currentPhase,
    repos: feature.repos,
    createdAt: feature.createdAt,
    activeRun: feature.activeRun,
    runCount: 1,
    warnings: [],
    errors: feature.errors,
  };
}

function lastPush(mock: ReturnType<typeof installAgenticoMock>): MainWindowUiState {
  const calls = mock.api.publishUiState.mock.calls;
  return calls[calls.length - 1]![0] as MainWindowUiState;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const alphaFeature = featureSnapshot({
  id: SHARED_ID,
  name: 'Alpha search',
  status: 'Created',
  actions: [{ id: 'start', enabled: true, disabledReasons: [] }],
});

describe('WorkspaceShell session navigation', () => {
  it('shows slow remote lists during event bursts and performs only one trailing read', async () => {
    const first = deferred<{ features: FeatureSummaryView[]; warnings: [] }>();
    const next = deferred<{ features: FeatureSummaryView[]; warnings: [] }>();
    const mock = installAgenticoMock({ connection: readyAt('key-alpha') });
    mock.api.listFeatures.mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
    render(<WorkspaceShell />);
    await screen.findByRole('region', { name: 'Supervisor' });
    act(() => {
      for (let i = 0; i < 20; i++)
        mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: SHARED_ID });
    });
    expect(mock.api.listFeatures).toHaveBeenCalledTimes(1);
    const running = { ...summaryOf(alphaFeature), status: 'Implementing' };
    await act(async () => first.resolve({ features: [running], warnings: [] }));
    expect(await screen.findByRole('option', { name: /Alpha search/ })).toBeVisible();
    expect(mock.api.listFeatures).toHaveBeenCalledTimes(2);
    await act(async () =>
      next.resolve({ features: [{ ...running, name: 'Latest result' }], warnings: [] }),
    );
    expect(await screen.findByRole('option', { name: /Latest result/ })).toBeVisible();
    expect(mock.api.getFeature).not.toHaveBeenCalled();
    expect(mock.api.listFeatures).toHaveBeenCalledTimes(2);
  });

  it('shows the remote summary while waiting for live commands and detail', async () => {
    const detail = deferred<typeof alphaFeature>();
    const mock = installAgenticoMock({
      connection: readyAt('key-alpha'),
      settings: settingsFor({ 'key-alpha': SHARED_ID }),
      features: [{ ...summaryOf(alphaFeature), repos: ['remote-repo'] }],
    });
    mock.api.getFeature.mockReturnValue(detail.promise);
    render(<WorkspaceShell />);
    expect(await screen.findByRole('group', { name: 'Repository and branch' })).toHaveTextContent(
      'remote-repo',
    );
    expect(screen.getByText('Loading Alpha search from the runtime…')).toBeVisible();
    expect(lastPush(mock).featureCommands['feature.start']).toBe(false);
    expect(mock.api.getFeature).toHaveBeenCalledTimes(1);
    await act(async () => detail.resolve(alphaFeature));
    await waitFor(() => expect(lastPush(mock).featureCommands['feature.start']).toBe(true));
  });

  it('opens a cold launch on Supervisor while the feature list is still loading', async () => {
    const list = deferred<{ features: FeatureSummaryView[]; warnings: [] }>();
    const mock = installAgenticoMock({
      // A fresh process: the main session map is empty.
      settings: settingsFor({}),
      feature: alphaFeature,
      connection: readyAt('key-alpha'),
    });
    mock.api.listFeatures.mockReturnValue(list.promise);
    render(<WorkspaceShell />);

    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeVisible();
    expect(screen.getByRole('option', { name: 'Supervisor' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(mock.api.publishUiState).toHaveBeenCalled());
    expect(lastPush(mock).activeFeatureId).toBeNull();

    await act(async () => list.resolve({ features: [summaryOf(alphaFeature)], warnings: [] }));
    await screen.findByRole('option', { name: /Alpha search/ });
    expect(screen.getByRole('option', { name: /Alpha search/ })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.queryByRole('region', { name: 'Feature Alpha search' })).toBeNull();
    expect(mock.api.getFeature).not.toHaveBeenCalled();
    expect(mock.api.updateSettings).not.toHaveBeenCalled();
    expect(Object.values(lastPush(mock).featureCommands).some(Boolean)).toBe(false);
  });

  it('never enables feature commands before the live list carries the selection', async () => {
    const list = deferred<{ features: FeatureSummaryView[]; warnings: [] }>();
    const mock = installAgenticoMock({
      settings: settingsFor({ 'key-alpha': SHARED_ID }),
      feature: alphaFeature,
      connection: readyAt('key-alpha'),
    });
    mock.api.listFeatures.mockReturnValue(list.promise);
    render(<WorkspaceShell />);
    await screen.findByRole('region', { name: 'Feature Alpha search' });
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastPush(mock).featureCommands['feature.start']).toBe(false);

    await act(async () => list.resolve({ features: [summaryOf(alphaFeature)], warnings: [] }));
    await waitFor(() => expect(lastPush(mock).featureCommands['feature.start']).toBe(true));
  });

  it('clears stale feature eligibility on a switch to a server with the same feature id', async () => {
    const mock = installAgenticoMock({
      // Both servers record the same id; only alpha lists it.
      settings: settingsFor({ 'key-alpha': SHARED_ID, 'key-beta': SHARED_ID }),
      features: [summaryOf(alphaFeature)],
      feature: alphaFeature,
      connection: readyAt('key-alpha'),
    });
    render(<WorkspaceShell />);
    await waitFor(() => expect(lastPush(mock).featureCommands['feature.start']).toBe(true));

    mock.api.listFeatures.mockResolvedValue({ features: [], warnings: [] });
    act(() => mock.emitConnection(readyAt('key-beta')));
    await waitFor(() => expect(lastPush(mock).featureCommands['feature.start']).toBe(false));
    expect(Object.values(lastPush(mock).featureCommands).some(Boolean)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(Object.values(lastPush(mock).featureCommands).some(Boolean)).toBe(false);
  });

  it('ignores a late list result from the previous server after a switch', async () => {
    const alphaList = deferred<{ features: FeatureSummaryView[]; warnings: [] }>();
    const betaFeature = featureSnapshot({ id: '0000beta0000beef', name: 'Beta billing' });
    const mock = installAgenticoMock({
      settings: settingsFor({}),
      connection: readyAt('key-alpha'),
    });
    mock.api.getFeature.mockImplementation((id: string) =>
      Promise.resolve(id === betaFeature.id ? betaFeature : alphaFeature),
    );
    mock.api.listFeatures.mockReturnValueOnce(alphaList.promise);
    mock.api.listFeatures.mockResolvedValue({ features: [summaryOf(betaFeature)], warnings: [] });
    render(<WorkspaceShell />);
    await screen.findByRole('option', { name: 'Supervisor' });

    act(() => mock.emitConnection(readyAt('key-beta')));
    expect(await screen.findByRole('option', { name: /Beta billing/ })).toBeInTheDocument();

    await act(async () => alphaList.resolve({ features: [summaryOf(alphaFeature)], warnings: [] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('option', { name: /Alpha search/ })).toBeNull();
    expect(screen.getByRole('option', { name: /Beta billing/ })).toBeInTheDocument();
  });

  it('keeps the session destination when a remount reads a stale stored value', async () => {
    const navigation = new SessionNavigation();
    const mock = installAgenticoMock({
      settings: settingsFor({}),
      features: [summaryOf(alphaFeature)],
      feature: alphaFeature,
      connection: readyAt('key-alpha'),
    });
    const first = render(
      <SessionNavigationContext.Provider value={navigation}>
        <WorkspaceShell />
      </SessionNavigationContext.Provider>,
    );
    await userEvent.click(await screen.findByRole('option', { name: /Alpha search/ }));
    await screen.findByRole('region', { name: 'Feature Alpha search' });
    first.unmount();

    // A reconnect whose settings read raced the destination write.
    render(
      <SessionNavigationContext.Provider value={navigation}>
        <WorkspaceShell />
      </SessionNavigationContext.Provider>,
    );
    expect(await screen.findByRole('region', { name: 'Feature Alpha search' })).toBeVisible();
    expect(mock.api.getSettings).toHaveBeenCalledTimes(2);
    expect(navigation.history('key-alpha')).toEqual([
      { kind: 'supervisor' },
      { kind: 'feature', featureId: SHARED_ID },
    ]);
  });

  it('keeps overlays and repeated selections out of the session history', async () => {
    const navigation = new SessionNavigation();
    installAgenticoMock({
      settings: settingsFor({}),
      features: [summaryOf(alphaFeature)],
      feature: alphaFeature,
      connection: readyAt('key-alpha'),
    });
    const tree = (routeRequest: Parameters<typeof WorkspaceShell>[0]['routeRequest']) => (
      <SessionNavigationContext.Provider value={navigation}>
        <WorkspaceShell routeRequest={routeRequest} />
      </SessionNavigationContext.Provider>
    );
    const { rerender } = render(tree(null));
    const row = await screen.findByRole('option', { name: /Alpha search/ });
    await userEvent.click(row);
    await userEvent.click(row);
    await screen.findByRole('region', { name: 'Feature Alpha search' });

    rerender(tree({ id: 1, event: { target: 'new-feature' } }));
    await screen.findByRole('form', { name: /create a feature/i });
    rerender(tree({ id: 2, event: { target: 'recovery' } }));
    await waitFor(() => expect(navigation.history('key-alpha')).toHaveLength(2));
    expect(navigation.history('key-alpha')).toEqual([
      { kind: 'supervisor' },
      { kind: 'feature', featureId: SHARED_ID },
    ]);
  });

  it('consumes a routed new-conversation exactly once across a remount', async () => {
    const navigation = new SessionNavigation();
    const mock = installAgenticoMock({
      settings: settingsFor({}),
      features: [],
      connection: readyAt('key-alpha'),
    });
    const request = { id: 7, event: { target: 'new-conversation' as const } };
    const first = render(
      <SessionNavigationContext.Provider value={navigation}>
        <WorkspaceShell routeRequest={request} />
      </SessionNavigationContext.Provider>,
    );
    await waitFor(() => expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1));
    first.unmount();

    // The same (still latest) request reaches a remounted shell after a reconnect.
    render(
      <SessionNavigationContext.Provider value={navigation}>
        <WorkspaceShell routeRequest={request} />
      </SessionNavigationContext.Provider>,
    );
    await screen.findByRole('region', { name: 'Supervisor' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.api.resetSupervisor).toHaveBeenCalledTimes(1);
  });
});
