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
 * Runs are places inside a feature, not history destinations: choosing a
 * sealed run adds no Back step, one Back leaves the feature, and Forward
 * reopens the feature on the sealed run the reader left.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSettings,
  type ConnectionState,
  type FeatureSummaryView,
} from '../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';
import { WorkspaceShell } from './WorkspaceShell';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

afterEach(cleanup);

const FEATURE_ID = 'abcd1234ef567890';
const SERVER = 'key-alpha';

const connection: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'external',
  kind: 'remote',
  serverKey: SERVER,
  serverName: SERVER,
};

const feature = featureSnapshot({
  id: FEATURE_ID,
  name: 'Alpha search',
  status: 'Implementing',
  currentPhase: 'Implement',
  activeRun: 3,
  actions: [{ id: 'pause-stop', enabled: true, disabledReasons: [] }],
});

const summary: FeatureSummaryView = {
  id: feature.id,
  name: feature.name,
  status: feature.status,
  currentPhase: feature.currentPhase,
  repos: feature.repos,
  createdAt: feature.createdAt,
  activeRun: feature.activeRun,
  runCount: 3,
  warnings: [],
  errors: [],
};

describe('WorkspaceShell run history', () => {
  it('keeps run choices out of Back and Forward and restores the sealed run on Forward', async () => {
    const mock = installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
      features: [summary],
      feature,
      connection,
    });
    mock.api.listRuns.mockImplementation(({ page }: { page: number }) =>
      Promise.resolve({
        runs: [3, 2, 1].map((runNumber) => ({
          runNumber,
          artifactCount: 0,
          currentPhase: 'implement',
          ...(runNumber === 3 ? {} : { sealReason: 'Completed', sealedAt: '2026-08-03T11:00:00Z' }),
        })),
        page,
        pageSize: 8,
        total: 3,
        totalPages: 1,
      }),
    );
    mock.api.getRun.mockImplementation(({ runNumber }: { runNumber: number }) =>
      Promise.resolve({
        runNumber,
        artifactCount: 0,
        currentPhase: 'Implement',
        sealReason: 'Completed',
      }),
    );
    mock.api.listRunSessions.mockImplementation(({ runNumber }: { runNumber: number }) =>
      Promise.resolve({ runNumber, sessions: [] }),
    );
    const navigation = new SessionNavigation();
    const user = userEvent.setup();
    render(
      <SessionNavigationContext.Provider value={navigation}>
        <WorkspaceShell />
      </SessionNavigationContext.Provider>,
    );

    await screen.findByRole('region', { name: 'Supervisor' });
    await user.click(await screen.findByRole('option', { name: /Alpha search/ }));
    await screen.findByRole('region', { name: 'Feature Alpha search' });

    for (const run of [2, 1]) {
      await user.click(await screen.findByRole('button', { name: /^Switch run/ }));
      await user.click(
        await screen.findByRole('menuitemradio', { name: new RegExp(`^Run ${run}\\b`) }),
      );
      await screen.findByRole('button', { name: `Switch run. Showing sealed Run ${run}` });
    }
    expect(navigation.history(SERVER)).toEqual([
      { kind: 'supervisor' },
      { kind: 'feature', featureId: FEATURE_ID },
    ]);

    const history = screen.getByRole('group', { name: 'History' });
    await user.click(within(history).getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeInTheDocument();

    await user.click(within(history).getByRole('button', { name: 'Forward' }));
    await screen.findByRole('region', { name: 'Feature Alpha search' });
    expect(
      await screen.findByRole('button', { name: 'Switch run. Showing sealed Run 1' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(mock.api.getRun).toHaveBeenLastCalledWith({ featureId: FEATURE_ID, runNumber: 1 }),
    );
    expect(navigation.history(SERVER)).toHaveLength(2);
  });
});
