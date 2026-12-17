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
 * Forward reopens the last comparison: Supervisor → a feature's Changes,
 * three files across two repositories and a mode change, one Back to
 * Supervisor, then Forward lands on the third comparison exactly.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSettings,
  type ConnectionState,
  type FeatureSummaryView,
  type RepositoryDiffRequest,
  type RepositoryDiffResult,
} from '../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';
import { WorkspaceShell } from './WorkspaceShell';

vi.mock('monaco-editor', () => ({
  editor: {
    create: vi.fn(() => ({
      dispose: vi.fn(),
      onDidChangeModelContent: vi.fn(),
      getValue: vi.fn(() => ''),
      setValue: vi.fn(),
    })),
    createModel: vi.fn(() => ({ dispose: vi.fn() })),
    createDiffEditor: vi.fn(() => ({ dispose: vi.fn(), setModel: vi.fn() })),
    setTheme: vi.fn(),
  },
}));

afterEach(cleanup);

const FEATURE_ID = 'abcd1234ef567890';

const connection: ConnectionState = {
  status: 'ready',
  stage: 'ready',
  detail: 'Connected.',
  ownership: 'external',
  kind: 'remote',
  serverKey: 'key-alpha',
  serverName: 'key-alpha',
};

const feature = featureSnapshot({
  id: FEATURE_ID,
  name: 'Alpha search',
  status: 'Implementing',
  currentPhase: 'Implement',
  repos: ['repo-a', 'repo-b'],
  actions: [{ id: 'publish', enabled: true, disabledReasons: [] }],
});

const summary: FeatureSummaryView = {
  id: feature.id,
  name: feature.name,
  status: feature.status,
  currentPhase: feature.currentPhase,
  repos: feature.repos,
  createdAt: feature.createdAt,
  activeRun: feature.activeRun,
  runCount: 1,
  warnings: [],
  errors: [],
};

function repositoryDiff(request: RepositoryDiffRequest): Promise<RepositoryDiffResult> {
  return Promise.resolve({
    featureId: request.featureId,
    repo: request.repo,
    sourceRevision: 'rev-1',
    files: ['README.md', 'src/main.go', 'src/util.go'].map((path) => ({
      path,
      operation: 'modify',
      fingerprint: `${request.repo}:${path}`,
    })),
    ...(request.filePath === undefined
      ? {}
      : { fileDiff: `@@ -1 +1 @@\n-${request.repo}\n+${request.filePath}` }),
  });
}

describe('WorkspaceShell reopening the last comparison', () => {
  it('returns to Supervisor with one Back and restores the third comparison with Forward', async () => {
    const mock = installAgenticoMock({
      settings: { ...defaultSettings(), shell: { featureByServer: {}, sidebarCollapsed: false } },
      features: [summary],
      feature,
      connection,
    });
    mock.api.preflightCompletion.mockResolvedValue({
      featureId: FEATURE_ID,
      sourceRevision: 'rev-1',
      canMarkDone: false,
      repos: [
        { repo: 'repo-a', publishable: true, touched: true, status: 'eligible' },
        { repo: 'repo-b', publishable: true, touched: true, status: 'eligible' },
      ],
    });
    mock.api.getRepositoryDiff.mockImplementation(repositoryDiff);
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
    await user.click(await screen.findByRole('tab', { name: 'Changes' }));

    const files = () => screen.getByRole('complementary', { name: 'Changed files' });
    await user.click(
      await within(await screen.findByRole('complementary', { name: 'Changed files' })).findByRole(
        'button',
        { name: /src\/main\.go/ },
      ),
    );
    await screen.findByLabelText('Changes in src/main.go');
    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    await user.click(
      await within(await screen.findByRole('complementary', { name: 'Changed files' })).findByRole(
        'button',
        { name: /README\.md/ },
      ),
    );
    await screen.findByLabelText('Changes in README.md');
    await user.click(within(files()).getByRole('button', { name: /src\/main\.go/ }));
    await screen.findByLabelText('Changes in src/main.go');
    await user.click(screen.getByRole('button', { name: 'Unified' }));

    const history = screen.getByRole('group', { name: 'History' });
    await user.click(within(history).getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('region', { name: 'Supervisor' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Feature Alpha search' })).toBeNull();

    mock.api.getRepositoryDiff.mockClear();
    await user.click(within(history).getByRole('button', { name: 'Forward' }));
    await screen.findByRole('region', { name: 'Feature Alpha search' });
    expect(await screen.findByLabelText('Changes in src/main.go')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /repo-b/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Unified' })).toHaveAttribute('aria-pressed', 'true');
    expect(mock.api.getRepositoryDiff).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      repo: 'repo-b',
      filePath: 'src/main.go',
    });
    expect(mock.api.getRepositoryDiff).not.toHaveBeenCalledWith(
      expect.objectContaining({ repo: 'repo-a', filePath: expect.any(String) }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText('Changes in src/main.go')).toHaveTextContent('+src/main.go'),
    );
  });
});
