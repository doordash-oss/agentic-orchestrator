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
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  FeatureConfig,
  FeatureConfigSaveOutcome,
  FeatureConfigSaveRequest,
  FeatureConfigTarget,
  ModelCatalogue,
} from '../../../../shared/ipc';
import {
  featureConfigSnapshot,
  installAgenticoMock,
  mockFeatureConfigTarget,
  mockWorkspaceDefaults,
} from '../../test/agenticoMock';
import { pickModel } from '../../test/modelPicker';
import {
  list as listDrafts,
  markDirty,
  resetSettingsDraftsForTests,
} from '../settings/settingsDrafts';
import { FeatureConfigEditor, type FeatureConfigDismissGuard } from './FeatureConfigEditor';

afterEach(() => {
  cleanup();
  resetSettingsDraftsForTests();
});

const CATALOGUE: ModelCatalogue = {
  providerOrder: ['claude'],
  providerModels: {
    claude: [
      { id: 'sonnet', displayName: 'Sonnet', effortCapabilities: ['low', 'medium', 'high'] },
      { id: 'opus', displayName: 'Opus', effortCapabilities: ['low', 'medium', 'high'] },
    ],
  },
  phaseDefaults: { implementation: 'sonnet' },
  phaseProviderModels: { implementation: { claude: ['sonnet', 'opus'] } },
};

const CURRENT: FeatureConfig = featureConfigSnapshot({ current: { pipeline: 'large' } }).current;

function target(
  current: Partial<FeatureConfig> = {},
  extra: Partial<FeatureConfigTarget> = {},
  workspace = mockWorkspaceDefaults(),
): FeatureConfigTarget {
  return mockFeatureConfigTarget(
    featureConfigSnapshot({ featureId: 'feat-1', current: { ...CURRENT, ...current } }),
    workspace,
    { featureName: 'Search revamp', activeRun: 2, ...extra },
  );
}

function paired(
  parent: Partial<FeatureConfig> = {},
  child: Partial<FeatureConfig> = {},
): FeatureConfigTarget {
  const other = featureConfigSnapshot({
    featureId: 'child-1',
    current: { ...CURRENT, pipeline: 'medium', ...child },
  });
  return target(parent, {
    pair: {
      parentId: 'feat-1',
      parentName: 'Search revamp',
      childId: 'child-1',
      childName: 'Slop removal pass',
      other,
    },
  });
}

function setup(read: FeatureConfigTarget | (() => Promise<FeatureConfigTarget>)) {
  const mock = installAgenticoMock();
  mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
  mock.api.readFeatureConfigTarget.mockImplementation(
    typeof read === 'function' ? read : () => Promise.resolve(read),
  );
  mock.api.saveFeatureConfigTarget.mockImplementation((request: FeatureConfigSaveRequest) =>
    Promise.resolve({ outcome: 'saved', target: target(request.config) }),
  );
  return mock;
}

async function ready() {
  await screen.findByRole('button', { name: 'Save changes' });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Implementation model' })).toBeEnabled(),
  );
}

function sent(mock: ReturnType<typeof setup>): FeatureConfigSaveRequest[] {
  return mock.api.saveFeatureConfigTarget.mock.calls.map(
    (call: unknown[]) => call[0] as FeatureConfigSaveRequest,
  );
}

/** The save bar's own status line (an error card may add another). */
const saveStatus = () =>
  screen.getAllByRole('status').find((el) => el.classList.contains('config-editor__status'));

const inquireness = (name: string) =>
  within(screen.getByRole('radiogroup', { name: 'Inquireness' })).getByRole('radio', {
    name: new RegExp(`^${name}`),
  });

describe('feature-only verification permission', () => {
  it('requires an explicit change and Save, and permits revocation', async () => {
    const mock = setup(target({ allowRemoteVerification: false }));
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    const allow = () => screen.getByRole('checkbox', { name: 'Allow remote verification' });
    expect(allow()).not.toBeChecked();
    expect(screen.getByText('verification/feat-1')).toBeVisible();
    await user.click(allow());
    expect(sent(mock)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(sent(mock)[0]?.config.allowRemoteVerification).toBe(true));
    await waitFor(() => expect(allow()).toBeEnabled());
    await user.click(allow());
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(sent(mock)[1]?.config.allowRemoteVerification).toBe(false));
  });

  it.each([target(), paired({ allowRemoteVerification: false })])(
    'hides the option on old servers and in paired edits (%#)',
    async (snapshot) => {
      setup(snapshot);
      render(<FeatureConfigEditor featureId="feat-1" />);
      await ready();
      expect(screen.queryByText('Allow remote verification')).toBeNull();
    },
  );
});

describe('Pick a look', () => {
  const pickLook = { checkpoints: { ...CURRENT.checkpoints, pickLook: false } };

  it('sits between Research review and Design review, and saves', async () => {
    const mock = setup(target(pickLook));
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    const gates = within(screen.getByRole('group', { name: 'Gates' }))
      .getAllByRole('checkbox')
      .map((gate) => gate.closest('label')?.querySelector('b')?.textContent);
    expect(gates.slice(1, 4)).toEqual(['Research review', 'Pick a look', 'Design review']);
    await user.click(screen.getByRole('checkbox', { name: /^Pick a look/ }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(sent(mock)[0]?.config.checkpoints.pickLook).toBe(true));
  });

  it.each([
    ['a server without it', target()],
    ['a medium feature', target({ ...pickLook, pipeline: 'medium' })],
    ['a paired edit', paired(pickLook, pickLook)],
  ])('is not offered for %s', async (_name, snapshot) => {
    setup(snapshot);
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    expect(screen.queryByRole('checkbox', { name: /^Pick a look/ })).toBeNull();
  });
});

describe('models and effort (feature scope)', () => {
  it('falls back to the catalogue and offers the workspace model once, explaining the copy', async () => {
    setup(target({}, {}, mockWorkspaceDefaults({ models: { implementation: 'opus' } })));
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();

    expect(
      screen.getByText(/Uses Sonnet, Auto effort .* · catalogue recommendation/),
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Use workspace model (Opus)' }));
    expect(screen.getByRole('button', { name: 'Implementation model' })).toHaveTextContent('Opus');
    expect(
      screen.getByText('Copied from Workspace defaults. Later workspace edits won’t change it.'),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: /Use workspace model/ })).toBeNull();
  });

  it('keeps stored values through a catalogue failure, saves unrelated edits and retries', async () => {
    const mock = setup(
      target({ models: { implementation: 'opus' }, effort: { implementation: 'high' } }),
    );
    mock.api.getModelCatalogue.mockReset();
    mock.api.getModelCatalogue.mockRejectedValueOnce(new Error('offline'));
    mock.api.getModelCatalogue.mockResolvedValue(CATALOGUE);
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await screen.findByText(/Models could not be loaded/);

    const picker = screen.getByRole('button', { name: 'Implementation model' });
    expect(picker).toHaveTextContent('opus');
    expect(picker).toBeDisabled();
    expect(screen.getByLabelText('Implementation effort')).toHaveValue('high');

    await user.click(inquireness('High'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1));
    const request = sent(mock)[0]!;
    expect(request.config.models).toEqual({ implementation: 'opus' });
    expect(request.config.effort).toEqual({ implementation: 'high' });
    expect(request.config.inquireness).toBe('high');

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Implementation model' })).toBeEnabled(),
    );
  });

  it('never rewrites an effort the model no longer supports until the model is changed', async () => {
    const mock = setup(
      target({ models: { implementation: 'opus' }, effort: { implementation: 'max' } }),
    );
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    const effort = screen.getByLabelText('Implementation effort');
    expect(effort).toHaveValue('max');
    expect(within(effort).getByRole('option', { name: 'Max (unavailable)' })).toBeInTheDocument();

    await user.click(inquireness('None'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1));
    expect(sent(mock)[0]!.config.effort.implementation).toBe('max');

    await pickModel(user, 'Implementation model', 'sonnet');
    expect(screen.getByLabelText('Implementation effort')).toHaveValue('auto');
    expect(screen.getByText('Effort reset to Auto for the selected model.')).toBeVisible();
  });
});

describe('behavior and consent', () => {
  it('asks before inheriting a workspace that skips permissions and keeps the prior value on Cancel', async () => {
    const mock = setup(
      target(
        { automaticReviewMode: 'enabled' },
        {},
        mockWorkspaceDefaults({ dangerouslySkipPermissions: true, muteFeatureInput: true }),
      ),
    );
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    expect(screen.getByText(/Workspace default is currently Muted/)).toBeVisible();

    const group = screen.getByRole('radiogroup', { name: 'Auto mode' });
    await user.click(within(group).getByRole('radio', { name: /^Workspace default/ }));
    const dialog = screen.getByRole('dialog', { name: 'Dangerously Skip Permissions?' });
    expect(within(dialog).getByText('Search revamp')).toBeVisible();
    expect(within(dialog).getByText(/permission reviewer does not check commands/)).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(within(group).getByRole('radio', { name: /^Enabled/ })).toBeChecked();
    expect(mock.api.saveFeatureConfigTarget).not.toHaveBeenCalled();
  });

  it('renews consent when what the save affects changed, and still needs a separate Save', async () => {
    let workspaceSkips = false;
    const mock = setup(() =>
      Promise.resolve(
        target(
          { automaticReviewMode: 'enabled' },
          {},
          mockWorkspaceDefaults({ dangerouslySkipPermissions: workspaceSkips }),
        ),
      ),
    );
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    const group = screen.getByRole('radiogroup', { name: 'Auto mode' });
    // Inheriting a workspace that doesn't skip needs no consent.
    await user.click(within(group).getByRole('radio', { name: /^Workspace default/ }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // The workspace began skipping permissions after the choice was made.
    workspaceSkips = true;
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const dialog = await screen.findByRole('dialog', { name: 'Dangerously Skip Permissions?' });
    expect(within(dialog).getByText(/confirm again before saving/)).toBeVisible();
    expect(mock.api.saveFeatureConfigTarget).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Use workspace default' }));
    expect(mock.api.saveFeatureConfigTarget).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1));
    expect(sent(mock)[0]!.config.automaticReviewMode).toBe('default');
  });
});

const parked = (draft: Partial<FeatureConfig>, run = 2) => ({
  baseline: CURRENT,
  draft: { ...CURRENT, ...draft },
  identity: JSON.stringify([run, null, null]),
});

describe('unsaved edits', () => {
  it('asks Keep editing or Discard for a dirty editor and closes a clean one at once', async () => {
    setup(target());
    const user = userEvent.setup();
    const guard = createRef<FeatureConfigDismissGuard>();
    const onDismissed = vi.fn();
    render(
      <FeatureConfigEditor
        featureId="feat-1"
        serverKey="srv-a"
        runNumber={2}
        guardRef={guard}
        onDismissed={onDismissed}
      />,
    );
    await ready();
    await user.click(inquireness('High'));
    act(() => guard.current?.requestDismiss());
    const dialog = screen.getByRole('dialog', { name: 'Discard unsaved configuration changes?' });
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toHaveFocus(),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(onDismissed).not.toHaveBeenCalled();
    expect(inquireness('High')).toBeChecked();

    act(() => guard.current?.requestDismiss());
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onDismissed).toHaveBeenCalledTimes(1);
    expect(listDrafts('srv-a')).toEqual([]);

    act(() => guard.current?.requestDismiss());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDismissed).toHaveBeenCalledTimes(2);
  });

  it('restores a draft after a forced departure, reconciled with fresh values', async () => {
    let current = target();
    const mock = setup(() => Promise.resolve(current));
    const user = userEvent.setup();
    const first = render(
      <FeatureConfigEditor featureId="feat-1" serverKey="srv-a" runNumber={2} />,
    );
    await ready();
    await user.click(inquireness('High'));
    first.unmount();
    expect(listDrafts('srv-a')).toHaveLength(1);

    current = target({ inputNotifications: 'muted' });
    render(<FeatureConfigEditor featureId="feat-1" serverKey="srv-a" runNumber={2} />);
    await ready();
    expect(screen.getByText(/were restored and checked against the current values/)).toBeVisible();
    expect(inquireness('High')).toBeChecked();
    expect(screen.getByLabelText('Input alerts')).toHaveValue('muted');
    expect(mock.api.saveFeatureConfigTarget).not.toHaveBeenCalled();
  });

  it('never applies a draft to a run other than the one it was made for', async () => {
    const mock = setup(target({}, { activeRun: 3 }));
    markDirty(
      { serverKey: 'srv-a', editor: 'feature-config', featureId: 'feat-1', runId: '2' },
      parked({ inquireness: 'high' }),
    );
    render(<FeatureConfigEditor featureId="feat-1" serverKey="srv-a" runNumber={2} />);
    await screen.findByText(/made for run 2\. This feature is now on run 3/);
    expect(inquireness('Medium')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Discard these edits' }));
    expect(listDrafts('srv-a')).toEqual([]);
    expect(mock.api.saveFeatureConfigTarget).not.toHaveBeenCalled();
  });

  it('keeps drafts of two servers with the same feature id apart', async () => {
    setup(target());
    markDirty(
      { serverKey: 'srv-a', editor: 'feature-config', featureId: 'feat-1', runId: '2' },
      parked({ inquireness: 'high' }),
    );
    render(<FeatureConfigEditor featureId="feat-1" serverKey="srv-b" runNumber={2} />);
    await ready();
    expect(inquireness('Medium')).toBeChecked();
    expect(screen.queryByText(/were restored/)).toBeNull();
    expect(listDrafts('srv-a')).toHaveLength(1);
    expect(listDrafts('srv-b')).toEqual([]);
  });
});

const timeout = {
  code: 'E_REQUEST_TIMEOUT',
  class: 'warning',
  title: 'Request timed out',
  summary: 'The server did not answer in time.',
} as const;

describe('competing edits and verified saves', () => {
  it('asks for an explicit choice per conflict and keeps independent changes', async () => {
    const mock = setup(target());
    mock.api.saveFeatureConfigTarget.mockResolvedValueOnce({
      outcome: 'changed',
      target: target({ inquireness: 'none', inputNotifications: 'muted' }),
    } satisfies FeatureConfigSaveOutcome);
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(inquireness('High'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const review = await screen.findByRole('region', {
      name: 'Changed elsewhere while you were editing',
    });
    const item = within(review).getByRole('group', { name: 'Inquireness' });
    expect(within(item).getByText('When you started').nextSibling).toHaveTextContent('Medium');
    expect(within(item).getByText('Saved now').nextSibling).toHaveTextContent('None');
    expect(within(item).getByText('Your change').nextSibling).toHaveTextContent('High');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(screen.getByLabelText('Input alerts')).toHaveValue('muted');

    await user.click(within(item).getByRole('radio', { name: 'Use my change' }));
    await user.click(within(review).getByRole('button', { name: 'Apply choices' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(2));
    const second = sent(mock)[1]!;
    expect(second.config.inquireness).toBe('high');
    expect(second.config.inputNotifications).toBe('muted');
    expect(second.expected.inquireness).toBe('none');
    expect(
      await screen.findByText((_, el) => el?.classList.contains('config-editor__status') === true),
    ).toHaveTextContent(/^Saved\./);
  });

  it('reconciles a save from another window without losing the draft', async () => {
    let current = target();
    const mock = setup(() => Promise.resolve(current));
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(inquireness('High'));
    current = target({ inputNotifications: 'enabled' });
    act(() =>
      mock.emitAppEvent({ type: 'invalidated', kind: 'config.updated', featureId: 'feat-1' }),
    );
    await waitFor(() => expect(screen.getByLabelText('Input alerts')).toHaveValue('enabled'));
    expect(inquireness('High')).toBeChecked();
    expect(saveStatus()).toHaveTextContent('Unsaved changes');
  });

  it('verifies an uncertain save before allowing another write, and submits once', async () => {
    let current = target();
    const mock = setup(() => Promise.resolve(current));
    mock.api.saveFeatureConfigTarget.mockResolvedValueOnce({
      outcome: 'uncertain',
      stage: 'write',
      error: timeout,
    });
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(inquireness('High'));
    const save = screen.getByRole('button', { name: 'Save changes' });
    await user.dblClick(save);
    await waitFor(() => expect(saveStatus()).toHaveTextContent(/may or may not have reached/));
    expect(save).toBeDisabled();
    expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1);

    current = target({ inquireness: 'high' });
    await user.click(screen.getByRole('button', { name: 'Check saved values' }));
    await waitFor(() => expect(saveStatus()).toHaveTextContent(/^Saved\./));
    expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1);
  });

  it('keeps edits made while a save was in flight', async () => {
    const mock = setup(target());
    let finish: (outcome: FeatureConfigSaveOutcome) => void = () => undefined;
    mock.api.saveFeatureConfigTarget.mockImplementation(
      () => new Promise<FeatureConfigSaveOutcome>((resolve) => (finish = resolve)),
    );
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(inquireness('High'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await user.selectOptions(screen.getByLabelText('Input alerts'), 'muted');
    await act(async () => finish({ outcome: 'saved', target: target({ inquireness: 'high' }) }));
    expect(screen.getByLabelText('Input alerts')).toHaveValue('muted');
    expect(inquireness('High')).toBeChecked();
    expect(saveStatus()).toHaveTextContent('Unsaved changes');
    expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1);
  });
});

describe('paired configuration', () => {
  it('names both records, marks single-pipeline settings and saves review stops before Auto mode', async () => {
    const mock = setup(paired());
    mock.api.saveFeatureConfigTarget.mockImplementation((request: FeatureConfigSaveRequest) =>
      Promise.resolve({
        outcome: 'saved',
        target: paired(request.config, { ...request.config, pipeline: 'medium' }),
      }),
    );
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    expect(screen.getByText(/Shared by/)).toHaveTextContent(
      /^Shared by Search revamp and Slop removal pass\./,
    );
    expect(screen.getAllByText('Search revamp only').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('checkbox', { name: /Design review/ }));
    const autoMode = screen.getByRole('radiogroup', { name: 'Auto mode' });
    await user.click(within(autoMode).getByRole('radio', { name: /^Enabled/ }));
    expect(screen.getByText(/saved in two steps/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText(/Step 1 saved/);
    expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1);
    const first = sent(mock)[0]!;
    expect(first.omit).toEqual({ checkpoints: false, automaticReviewMode: true });
    expect(first.config.checkpoints.designReview).toBe(true);
    expect(first.pair).toEqual(expect.objectContaining({ parentId: 'feat-1', childId: 'child-1' }));

    // The second step waits for a deliberate save.
    expect(within(autoMode).getByRole('radio', { name: /^Enabled/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Save Auto mode' }));
    await waitFor(() => expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(2));
    const second = sent(mock)[1]!;
    expect(second.omit).toEqual({ checkpoints: true, automaticReviewMode: false });
    expect(second.config.automaticReviewMode).toBe('enabled');
    await screen.findByText(/Auto mode saved/);
  });

  it('reports exactly what is unknown when the first step is interrupted', async () => {
    const mock = setup(paired());
    mock.api.saveFeatureConfigTarget.mockResolvedValue({
      outcome: 'uncertain',
      stage: 'readback',
      error: timeout,
    });
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(screen.getByRole('checkbox', { name: /Design review/ }));
    const autoMode = screen.getByRole('radiogroup', { name: 'Auto mode' });
    await user.click(within(autoMode).getByRole('radio', { name: /^Enabled/ }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText(
      /Step 1 may or may not have reached Search revamp and Slop removal pass, and Auto mode was not sent/,
    );
    expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('stops for review when the pairing changed before the write', async () => {
    const mock = setup(paired());
    mock.api.saveFeatureConfigTarget.mockResolvedValue({
      outcome: 'pair-changed',
      target: target(),
    });
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(inquireness('High'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      await screen.findByText((_, el) => el?.classList.contains('config-editor__status') === true),
    ).toHaveTextContent(/pairing changed/);
    expect(mock.api.saveFeatureConfigTarget).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Shared by/)).toBeNull();
    expect(inquireness('High')).toBeChecked();
  });

  it('refuses to save while the pass is being discarded', async () => {
    const mock = setup(target({}, { pairBlocked: 'discard-pending' }));
    const user = userEvent.setup();
    render(<FeatureConfigEditor featureId="feat-1" />);
    await ready();
    await user.click(inquireness('High'));
    expect(screen.getByText(/being discarded/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(mock.api.saveFeatureConfigTarget).not.toHaveBeenCalled();
  });
});
