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

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { installAgenticoMock, ipcError } from '../test/agenticoMock';
import { openModelPicker, pickModel } from '../test/modelPicker';
import { FeatureConfigPanel, WorkspaceDefaultsPanel } from './ConfigEditor';
import { resetSettingsDraftsForTests } from './settings/settingsDrafts';
import type { FeatureConfigSnapshot, ModelCatalogue, WorkspaceDefaults } from '../../../shared/ipc';

afterEach(() => {
  cleanup();
  resetSettingsDraftsForTests();
});

/** Pickers lock until fresh capabilities arrive; wait for the catalogue. */
async function catalogueLoaded(label = 'Implementation model') {
  await waitFor(() => expect(screen.getByRole('button', { name: label })).toBeEnabled());
}

const CATALOGUE: ModelCatalogue = {
  providerOrder: ['claude', 'codex'],
  providerModels: {
    claude: [
      { id: 'sonnet', displayName: 'Sonnet', effortCapabilities: ['low', 'medium', 'high'] },
      {
        id: 'opus',
        displayName: 'Opus',
        aliases: ['opus-latest'],
        effortCapabilities: ['low', 'medium', 'high', 'max'],
      },
    ],
    codex: [{ id: 'gpt-a', displayName: 'GPT A', effortCapabilities: ['low', 'medium'] }],
  },
  phaseDefaults: { implementation: 'claude:sonnet' },
  phaseProviderModels: {
    implementation: { claude: ['sonnet', 'opus'], codex: ['gpt-a'] },
  },
};

const SNAPSHOT: FeatureConfigSnapshot = {
  featureId: 'feat-1',
  current: {
    models: { implementation: 'claude:opus' },
    effort: { implementation: 'high' },
    inquireness: 'medium',
    checkpoints: {
      inquiryReview: true,
      researchReview: false,
      designReview: false,
      roadmapReview: true,
      phasePlanReview: true,
      manualPublish: true,
      draftPublish: false,
    },
    pipeline: 'large',
    inputNotifications: 'default',
    automaticReviewMode: 'default',
  },
  defaults: {
    models: { implementation: 'claude:sonnet' },
    effort: { implementation: 'auto' },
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
    inputNotifications: 'default',
    automaticReviewMode: 'default',
  },
  manualPublishAvailable: true,
};

describe('FeatureConfigPanel', () => {
  it('renders provider-grouped model options with the effective default named', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    const user = userEvent.setup();
    render(<FeatureConfigPanel featureId="feat-1" />);

    const trigger = await screen.findByRole('button', { name: 'Implementation model' });
    expect(trigger).toHaveTextContent('Opus');
    const panel = await openModelPicker(user, 'Implementation model');
    const options = within(panel).getAllByRole('option');
    expect(options[0]).toHaveTextContent('Default — claude:sonnet');
    // Two providers detected: values carry the provider prefix, and the
    // phase default carries the recommendation marker.
    const sonnet = within(panel).getByRole('option', { name: 'Sonnet' });
    expect(sonnet).toHaveAttribute('data-value', 'claude:sonnet');
    expect(sonnet).toHaveTextContent('★');
    expect(within(panel).getByRole('group', { name: 'codex' })).toBeInTheDocument();
  });

  it('marks a catalogue fallback as unavailable when it is absent from live discovery', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue({
      ...CATALOGUE,
      phaseDefaults: { implementation: 'sonnet[200K]' },
      providerOrder: ['claude'],
      providerModels: { claude: [{ id: 'sonnet[1M]', displayName: 'Sonnet 1M' }] },
      phaseProviderModels: { implementation: { claude: ['sonnet[1M]'] } },
    });
    const user = userEvent.setup();
    render(<FeatureConfigPanel featureId="feat-1" />);

    await screen.findByRole('button', { name: 'Implementation model' });
    await catalogueLoaded();
    const panel = await openModelPicker(user, 'Implementation model');
    expect(within(panel).getAllByRole('option')[0]).toHaveTextContent(
      'Default — sonnet[200K] (unavailable)',
    );
  });

  it('saves the full edited config and reports the saved state', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    mock.api.updateFeatureConfig.mockResolvedValue(SNAPSHOT);
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();

    const save = await screen.findByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await pickModel(user, 'Implementation model', 'claude:sonnet');
    await user.selectOptions(screen.getByLabelText('Implementation effort'), 'medium');
    await user.click(screen.getByRole('radio', { name: /High/ }));
    await user.click(screen.getByRole('checkbox', { name: /Research review/ }));
    expect(save).toBeEnabled();
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes');

    await user.click(save);
    await waitFor(() => expect(mock.api.updateFeatureConfig).toHaveBeenCalledTimes(1));
    expect(mock.api.updateFeatureConfig).toHaveBeenCalledWith({
      featureId: 'feat-1',
      config: {
        ...SNAPSHOT.current,
        models: { implementation: 'claude:sonnet' },
        effort: { implementation: 'medium' },
        inquireness: 'high',
        checkpoints: { ...SNAPSHOT.current.checkpoints, researchReview: true },
      },
    });
    await screen.findByText(/Saved\./);
  });

  it.each(['feature', 'workspace'] as const)(
    'confirms dangerous auto mode before saving %s settings',
    async (scope) => {
      const mock = installAgenticoMock();
      mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
      mock.api.getWorkspaceDefaults.mockResolvedValue(DEFAULTS);
      mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
      mock.api.updateFeatureConfig.mockResolvedValue(SNAPSHOT);
      mock.api.updateWorkspaceDefaults.mockResolvedValue(DEFAULTS);
      render(
        scope === 'feature' ? (
          <FeatureConfigPanel featureId="feat-1" />
        ) : (
          <WorkspaceDefaultsPanel />
        ),
      );
      const user = userEvent.setup();
      const group = await screen.findByRole('radiogroup', { name: 'Auto mode' });
      const skip = within(group).getByRole('radio', { name: 'Dangerously Skip Permissions' });
      const save = screen.getByRole('button', { name: 'Save changes' });
      await user.click(skip);
      const dialog = screen.getByRole('dialog', { name: 'Dangerously Skip Permissions?' });
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
      expect(skip).not.toBeChecked();
      expect(save).toBeDisabled();
      expect(mock.api.updateFeatureConfig).not.toHaveBeenCalled();
      expect(mock.api.updateWorkspaceDefaults).not.toHaveBeenCalled();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(skip).not.toBeChecked();
      await user.click(skip);
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(skip).not.toBeChecked();
      await user.click(skip);
      await user.click(screen.getByRole('button', { name: 'Confirm skip permissions' }));
      expect(skip).toBeChecked();
      expect(mock.api.updateFeatureConfig).not.toHaveBeenCalled();
      expect(mock.api.updateWorkspaceDefaults).not.toHaveBeenCalled();
      await user.click(save);
      await waitFor(() => {
        if (scope === 'feature')
          expect(mock.api.updateFeatureConfig).toHaveBeenCalledWith({
            featureId: 'feat-1',
            config: expect.objectContaining({
              automaticReviewMode: 'dangerously_skip_permissions',
            }),
          });
        else
          expect(mock.api.updateWorkspaceDefaults).toHaveBeenCalledWith(
            expect.objectContaining({
              dangerouslySkipPermissions: true,
              automaticReviewEnabled: false,
            }),
          );
      });
    },
  );

  it('edits the feature automatic-review override', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    mock.api.updateFeatureConfig.mockResolvedValue(SNAPSHOT);
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();

    const picker = await screen.findByRole('radiogroup', { name: 'Auto mode' });
    expect(within(picker).getByRole('radio', { name: 'Workspace default' })).toBeChecked();
    await user.click(within(picker).getByRole('radio', { name: 'Enabled' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(mock.api.updateFeatureConfig).toHaveBeenCalledTimes(1));
    expect(mock.api.updateFeatureConfig).toHaveBeenCalledWith({
      featureId: 'feat-1',
      config: expect.objectContaining({ automaticReviewMode: 'enabled' }),
    });
  });

  it('pairs each model with capability-aware effort and resets incompatible choices', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();

    const effort = await screen.findByLabelText('Implementation effort');
    expect(effort).toHaveValue('high');
    expect(
      within(effort).getByRole('option', { name: 'Auto — Large default (high)' }),
    ).toBeVisible();
    expect(within(effort).getByRole('option', { name: 'Max' })).toBeVisible();

    await pickModel(user, 'Implementation model', 'codex:gpt-a');
    expect(effort).toHaveValue('auto');
    await waitFor(() => expect(within(effort).queryByRole('option', { name: 'High' })).toBeNull());
    expect(screen.getByText('Effort reset to Auto for the selected model.')).toBeVisible();

    await pickModel(user, 'Implementation model', '');
    expect(within(effort).getByRole('option', { name: 'High' })).toBeVisible();
  });

  it('titles a long model label with its full name', async () => {
    const mock = installAgenticoMock();
    const longName = 'glm-5p2 (modal → fireworks fallback) (1.04M)';
    mock.api.getFeatureConfig.mockResolvedValue({
      ...SNAPSHOT,
      current: { ...SNAPSHOT.current, models: { implementation: 'claude:glm-5p2' } },
    });
    mock.api.getModelCatalogue.mockResolvedValue({
      ...CATALOGUE,
      providerModels: {
        claude: [
          { id: 'sonnet', displayName: 'Sonnet', effortCapabilities: ['low', 'medium', 'high'] },
          { id: 'glm-5p2', displayName: longName, effortCapabilities: ['low', 'medium', 'high'] },
        ],
        codex: [{ id: 'gpt-a', displayName: 'GPT A', effortCapabilities: ['low', 'medium'] }],
      },
      phaseProviderModels: {
        implementation: { claude: ['sonnet', 'glm-5p2'], codex: ['gpt-a'] },
      },
    });
    render(<FeatureConfigPanel featureId="feat-1" />);

    const model = await screen.findByLabelText('Implementation model');
    await catalogueLoaded();
    // Long labels clamp visually; the full label rides on the select's title.
    expect(model).toHaveAttribute('title', longName);
  });

  it('keeps a persisted model alias available with its canonical effort capabilities', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue({
      ...SNAPSHOT,
      current: {
        ...SNAPSHOT.current,
        models: { implementation: 'claude:opus-latest' },
      },
    });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(<FeatureConfigPanel featureId="feat-1" />);

    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Implementation model' });
    await catalogueLoaded();
    const panel = await openModelPicker(user, 'Implementation model');
    expect(
      within(panel).getByRole('option', { name: 'Opus — claude:opus-latest (alias)' }),
    ).toBeVisible();
    expect(
      within(screen.getByLabelText('Implementation effort')).getByRole('option', { name: 'Max' }),
    ).toBeVisible();
  });

  it('saves Astra ultra effort and hides it for models that do not support it', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.updateFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue({
      ...CATALOGUE,
      providerModels: {
        ...CATALOGUE.providerModels,
        codex: [
          {
            id: 'gpt-6-astra[872K]',
            displayName: 'GPT-6 Astra (872K)',
            aliases: ['gpt-6-astra'],
            effortCapabilities: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          },
        ],
      },
      phaseProviderModels: {
        implementation: { claude: ['sonnet', 'opus'], codex: ['gpt-6-astra[872K]'] },
      },
    });
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Implementation model' });
    await catalogueLoaded();
    const effort = screen.getByLabelText('Implementation effort');
    expect(within(effort).queryByRole('option', { name: 'Ultra' })).toBeNull();
    await pickModel(user, 'Implementation model', 'codex:gpt-6-astra[872K]');
    await user.selectOptions(effort, 'ultra');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(mock.api.updateFeatureConfig).toHaveBeenCalledWith({
        featureId: 'feat-1',
        config: {
          ...SNAPSHOT.current,
          models: { implementation: 'codex:gpt-6-astra[872K]' },
          effort: { implementation: 'ultra' },
        },
      }),
    );
  });

  it('links roadmap review to phase plan review and hides gates the pipeline drops', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue({
      ...SNAPSHOT,
      current: { ...SNAPSHOT.current, pipeline: 'medium' },
    });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();

    expect(await screen.findByLabelText('Planning model')).toBeInTheDocument();
    expect(screen.getByLabelText('Implementation model')).toBeInTheDocument();
    expect(screen.getByLabelText('Review model')).toBeInTheDocument();
    expect(screen.queryByLabelText('Clarify model')).toBeNull();
    expect(screen.queryByLabelText('Research model')).toBeNull();
    expect(screen.queryByLabelText('Utilities model')).toBeNull();

    const roadmap = await screen.findByRole('checkbox', { name: /Roadmap review/ });
    // Medium pipeline: inquiry/research/design gates are not applicable.
    expect(screen.queryByRole('checkbox', { name: /Inquiry review/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /Design review/ })).toBeNull();

    const phasePlan = screen.getByRole('checkbox', { name: /Phase plan review/ });
    await user.click(roadmap);
    expect(roadmap).not.toBeChecked();
    expect(phasePlan).not.toBeChecked();
    await user.click(roadmap);
    expect(phasePlan).toBeChecked();
  });

  it('forces Manual publish on, and says why, when a repository cannot be published', async () => {
    const mock = installAgenticoMock();
    // Eligibility comes from repository publishability, independent of the checked value.
    mock.api.getFeatureConfig.mockResolvedValue({
      ...SNAPSHOT,
      current: {
        ...SNAPSHOT.current,
        checkpoints: { ...SNAPSHOT.current.checkpoints, manualPublish: false },
      },
      manualPublishAvailable: false,
      unpublishableRepos: ['docs-site'],
    });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(<FeatureConfigPanel featureId="feat-1" />);

    const manual = await screen.findByRole('checkbox', { name: /Manual publish/ });
    expect(manual).toBeChecked();
    expect(manual).toBeDisabled();
    expect(screen.getByText(/docs-site can’t be published from here/)).toBeVisible();
  });

  it('keeps an unavailable persisted model selectable and flagged', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue({
      ...SNAPSHOT,
      current: { ...SNAPSHOT.current, models: { implementation: 'gone:model' } },
    });
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(<FeatureConfigPanel featureId="feat-1" />);

    const user = userEvent.setup();
    const trigger = await screen.findByRole('button', { name: 'Implementation model' });
    await catalogueLoaded();
    expect(trigger).toHaveTextContent('gone:model (unavailable)');
    const panel = await openModelPicker(user, 'Implementation model');
    expect(
      within(panel).getByRole('option', { name: 'gone:model (unavailable)' }),
    ).toBeInTheDocument();
  });

  it('surfaces a rejected load as a compact ErrorSurface whose Retry re-invokes it', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig
      .mockRejectedValueOnce(
        ipcError('E_IPC_UNREACHABLE', 'The application core did not respond.', {
          title: 'Application core unreachable',
        }),
      )
      .mockResolvedValueOnce(SNAPSHOT);
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_IPC_UNREACHABLE')).toBeVisible();
    expect(within(surface).getByText('Application core unreachable')).toBeVisible();

    await user.click(within(surface).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Save changes' });
  });

  it('renders a failed save as a compact ErrorSurface while a successful save stays a status line', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    mock.api.updateFeatureConfig.mockResolvedValue(SNAPSHOT);
    // The server refused the write: nothing changed, so Save stays the retry.
    mock.api.saveFeatureConfigTarget.mockResolvedValueOnce({
      outcome: 'rejected',
      error: {
        code: 'invalid_configuration',
        class: 'blocking',
        title: 'Invalid configuration',
        summary: 'The configuration did not match the schema.',
      },
    });
    render(<FeatureConfigPanel featureId="feat-1" />);
    const user = userEvent.setup();

    await screen.findByRole('button', { name: 'Implementation model' });
    await catalogueLoaded();
    await pickModel(user, 'Implementation model', 'claude:sonnet');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    // The failure branch is the canonical card; the bar's own Save button is
    // the retry, so the card carries no action of its own.
    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('invalid_configuration')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    // The success path returns to the plain status line (findByText, so the
    // Saving… intermediate doesn't satisfy the assertion).
    await screen.findByText(/Saved\./);
    expect(screen.getByRole('status')).toHaveTextContent(/Saved\./);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

const DEFAULTS: WorkspaceDefaults = {
  models: { planning: 'claude:sonnet' },
  effort: { planning: 'auto' },
  inquireness: 'medium',
  checkpoints: SNAPSHOT.current.checkpoints,
  pipeline: 'large',
  muteFeatureInput: false,
  automaticReviewEnabled: false,
};

describe('WorkspaceDefaultsPanel', () => {
  it('surfaces a rejected defaults load as a compact ErrorSurface whose Retry reloads', async () => {
    const mock = installAgenticoMock();
    mock.api.getWorkspaceDefaults
      .mockRejectedValueOnce(
        ipcError('E_NOT_CONNECTED', 'The app is not connected to an Agentico runtime.', {
          title: 'Not connected',
        }),
      )
      .mockResolvedValueOnce(DEFAULTS);
    render(<WorkspaceDefaultsPanel />);
    const user = userEvent.setup();

    const surface = await screen.findByRole('alert');
    expect(within(surface).getByText('E_NOT_CONNECTED')).toBeVisible();
    expect(within(surface).getByText('Not connected')).toBeVisible();

    await user.click(within(surface).getByRole('button', { name: 'Retry' }));
    await screen.findByLabelText('Utilities model');
  });

  it('configures the automatic-review toggle and reviewer model independently', async () => {
    const mock = installAgenticoMock();
    mock.api.getWorkspaceDefaults.mockResolvedValue(DEFAULTS);
    mock.api.getModelCatalogue.mockResolvedValue({
      ...CATALOGUE,
      phaseProviderModels: {
        ...CATALOGUE.phaseProviderModels,
        automatic_review: { claude: ['sonnet'], codex: ['gpt-a'] },
      },
    });
    mock.api.updateWorkspaceDefaults.mockResolvedValue(DEFAULTS);
    render(<WorkspaceDefaultsPanel />);
    const user = userEvent.setup();

    await screen.findByRole('button', { name: 'Auto mode reviewer model' });
    const reviewerPanel = await openModelPicker(user, 'Auto mode reviewer model');
    expect(within(reviewerPanel).getByRole('option', { name: /Automatic/ })).toBeVisible();
    await pickModel(user, 'Auto mode reviewer model', 'claude:sonnet');
    await user.click(
      within(screen.getByRole('radiogroup', { name: 'Auto mode' })).getByRole('radio', {
        name: 'Enabled',
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(mock.api.updateWorkspaceDefaults).toHaveBeenCalledTimes(1));
    expect(mock.api.updateWorkspaceDefaults).toHaveBeenCalledWith(
      expect.objectContaining({
        automaticReviewEnabled: true,
        models: expect.objectContaining({ automaticReview: 'claude:sonnet' }),
      }),
    );
  });

  it('isolates its inquireness radio group from other config editors', async () => {
    const mock = installAgenticoMock();
    mock.api.getFeatureConfig.mockResolvedValue(SNAPSHOT);
    mock.api.getWorkspaceDefaults.mockResolvedValue(DEFAULTS);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    render(
      <>
        <FeatureConfigPanel featureId="feat-1" />
        <WorkspaceDefaultsPanel />
      </>,
    );
    const user = userEvent.setup();

    const editors = await screen.findAllByLabelText(/configuration editor|defaults editor/);
    const featureEditor = editors[0]!;
    const defaultsEditor = editors[1]!;

    expect(within(featureEditor).getByRole('radio', { name: /Medium/ })).toBeChecked();
    expect(within(defaultsEditor).getByRole('radio', { name: /Medium/ })).toBeChecked();

    await user.click(within(defaultsEditor).getByRole('radio', { name: /High/ }));

    expect(within(featureEditor).getByRole('radio', { name: /Medium/ })).toBeChecked();
    expect(within(defaultsEditor).getByRole('radio', { name: /High/ })).toBeChecked();
  });

  it('shows the utilities model row and maps input alerts to the mute flag', async () => {
    const mock = installAgenticoMock();
    mock.api.getWorkspaceDefaults.mockResolvedValue(DEFAULTS);
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    mock.api.updateWorkspaceDefaults.mockResolvedValue({ ...DEFAULTS, muteFeatureInput: true });
    render(<WorkspaceDefaultsPanel />);
    const user = userEvent.setup();

    await screen.findByLabelText('Utilities model');
    await user.selectOptions(screen.getByLabelText('Input alerts'), 'muted');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(mock.api.updateWorkspaceDefaults).toHaveBeenCalledTimes(1));
    expect(mock.api.updateWorkspaceDefaults).toHaveBeenCalledWith({
      ...DEFAULTS,
      muteFeatureInput: true,
    });
  });
});
