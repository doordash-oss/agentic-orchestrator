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

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperationCheck, RewindPreviewView, RunDetailView } from '../../../shared/ipc';
import {
  featureSnapshot,
  installAgenticoMock,
  ipcError,
  type AgenticoMock,
} from '../test/agenticoMock';
import { resetOperationLedgerForTests } from './operations/operationLedger';
import { resetRewindAttemptsForTests } from './operations/rewindAttempt';
import { RewindJourney } from './RewindJourney';

/** The sheet's state notice (a polite status; alerts belong to ErrorSurface). */
async function findNotice(): Promise<HTMLElement> {
  return waitFor(() => {
    const notice = document.querySelector<HTMLElement>('.operation-sheet__notice');
    expect(notice).not.toBeNull();
    return notice!;
  });
}

const FEATURE_ID = 'abcd1234ef567890';
const SERVER = 'server-a';

interface PreviewRequest {
  targetPhase: string;
  roadmapPhase?: number;
  upgradePipeline?: string;
}

function preview(overrides: Partial<RewindPreviewView> = {}): RewindPreviewView {
  return {
    eligible: true,
    sourceRunNumber: 3,
    sourceRevision: 'rev-3',
    targetPhase: 'plan',
    effectivePhase: 'plan',
    validPhases: [{ phase: 'plan' }, { phase: 'implement' }],
    carriedPhases: ['design'],
    carriedFromRun: 3,
    prConsequences: [{ repo: 'repo-a', prUrl: 'https://github.com/acme/repo-a/pull/42' }],
    worktreeConsequences: [{ repo: 'repo-a', resetKind: 'base' }],
    backupBranchRepos: ['repo-a'],
    ...overrides,
  };
}

/** Echoes the request the way the server does. */
function echo(extra: (request: PreviewRequest) => Partial<RewindPreviewView> = () => ({})) {
  return (request: PreviewRequest) =>
    Promise.resolve(
      preview({
        targetPhase: request.targetPhase,
        effectivePhase: request.targetPhase,
        ...(request.roadmapPhase === undefined ? {} : { roadmapPhase: request.roadmapPhase }),
        ...(request.upgradePipeline === undefined
          ? {}
          : { upgradePipeline: request.upgradePipeline }),
        ...(request.targetPhase === 'implement' ? { validRoadmapPhases: [1, 2] } : {}),
        ...extra(request),
      }),
    );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SEALED: RunDetailView = {
  runNumber: 3,
  artifactCount: 0,
  sealedAt: '2026-12-15T10:00:00Z',
  sealReason: 'rewind',
  rewindTarget: 'plan',
};
const SUCCESSOR: RunDetailView = {
  runNumber: 4,
  artifactCount: 0,
  carriedFromRun: 3,
  carriedPhases: ['design'],
  backupBranchRepos: ['repo-a'],
};

function renderJourney(
  overrides: Partial<
    Omit<Parameters<typeof RewindJourney>[0], 'onClose' | 'onRewindComplete'>
  > = {},
) {
  const onClose = vi.fn();
  const onRewindComplete = vi.fn();
  const props = {
    serverKey: SERVER,
    featureId: FEATURE_ID,
    featureName: 'Search revamp',
    validPhaseOptions: ['plan', 'implement'],
    currentPipeline: 'medium',
    reconcileSourceRunNumber: 3,
    ...overrides,
  };
  const view = render(
    <RewindJourney {...props} onClose={onClose} onRewindComplete={onRewindComplete} />,
  );
  return { ...view, props: { ...props, onClose, onRewindComplete } };
}

async function chooseAndContinue(user: ReturnType<typeof userEvent.setup>, phase = 'Plan') {
  await user.click(await screen.findByRole('radio', { name: phase }));
  const next = screen.getByRole('button', { name: 'Continue' });
  await waitFor(() => expect(next).toBeEnabled());
  await user.click(next);
}

async function confirmRewind(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/Type REWIND to confirm/), 'REWIND');
  await user.click(screen.getByRole('button', { name: 'Rewind' }));
}

let mock: AgenticoMock;

beforeEach(() => {
  resetOperationLedgerForTests();
  resetRewindAttemptsForTests();
  mock = installAgenticoMock({ feature: featureSnapshot({ id: FEATURE_ID, activeRun: 3 }) });
  mock.api.getRewindPreview.mockImplementation(echo());
});

afterEach(() => {
  cleanup();
  resetRewindAttemptsForTests();
});

describe('RewindJourney choices', () => {
  it('starts with no phase, scope or upgrade chosen and Continue unavailable', async () => {
    renderJourney();
    const targets = await screen.findByRole('radiogroup', { name: 'Target phase' });
    within(targets)
      .getAllByRole('radio')
      .forEach((radio) => expect(radio).not.toBeChecked());
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(screen.getByText(/Choose where to start again/)).toBeVisible();
    expect(screen.queryByRole('radiogroup', { name: 'Implement scope' })).not.toBeInTheDocument();
  });

  it('requires an explicit Implement scope, marks the current phase and explains a missing anchor', async () => {
    mock.api.getRewindPreview.mockImplementation(
      echo((request) =>
        request.targetPhase === 'implement' ? { validRoadmapPhases: [1, 2] } : {},
      ),
    );
    const user = userEvent.setup();
    renderJourney({ totalRoadmapPhases: 3, currentRoadmapPhase: 2 });
    await user.click(await screen.findByRole('radio', { name: 'Implement' }));

    const scope = await screen.findByRole('radiogroup', { name: 'Implement scope' });
    const current = await within(scope).findByRole('radio', { name: 'Phase 2 (current)' });
    await waitFor(() => expect(current).toBeEnabled());
    within(scope)
      .getAllByRole('radio')
      .forEach((radio) => expect(radio).not.toBeChecked());
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    // Phase 3 has no saved commit: unavailable, never silently widened.
    const third = within(scope).getByRole('radio', { name: 'Phase 3' });
    expect(third).toBeDisabled();
    expect(third).toHaveAccessibleDescription(/No saved commit from the end of phase 2/);

    await user.click(within(scope).getByRole('radio', { name: 'All of Implement' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    const lastCall = mock.api.getRewindPreview.mock.calls.at(-1)?.[0] as PreviewRequest;
    expect(lastCall.roadmapPhase).toBeUndefined();

    await user.click(within(scope).getByRole('radio', { name: 'Phase 2 (current)' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    expect((mock.api.getRewindPreview.mock.calls.at(-1)?.[0] as PreviewRequest).roadmapPhase).toBe(
      2,
    );

    // Another target removes the roadmap input.
    await user.click(screen.getByRole('radio', { name: 'Plan' }));
    expect(screen.queryByRole('radiogroup', { name: 'Implement scope' })).not.toBeInTheDocument();
  });

  it('hints at Advanced when upgrades exist and keeps the current pipeline available', async () => {
    mock.api.getRewindPreview.mockImplementation(
      echo(() => ({ upgradePipelineOptions: ['large', 'moonshot'] })),
    );
    const user = userEvent.setup();
    renderJourney();
    expect(await screen.findByText(/2 pipeline upgrades are available/)).toBeVisible();
    const advanced = screen.getByText('Advanced').closest('details')!;
    expect(advanced.open).toBe(false);
    await user.click(screen.getByText('Advanced'));
    const pipeline = screen.getByRole('radiogroup', { name: 'Pipeline' });
    expect(within(pipeline).getByRole('radio', { name: 'Keep the medium pipeline' })).toBeChecked();
    await user.click(within(pipeline).getByRole('radio', { name: 'Upgrade to large' }));
    await user.click(within(pipeline).getByRole('radio', { name: 'Keep the medium pipeline' }));
    expect(within(pipeline).getByRole('radio', { name: 'Keep the medium pipeline' })).toBeChecked();
  });

  it('expands Advanced when an upgrade is the only route', async () => {
    mock.api.getRewindPreview.mockImplementation((request: PreviewRequest) =>
      Promise.resolve(
        preview({
          eligible: request.upgradePipeline !== undefined,
          targetPhase: request.targetPhase,
          effectivePhase: request.targetPhase,
          validPhases: request.upgradePipeline === undefined ? [] : [{ phase: 'design' }],
          upgradePipelineOptions: ['large'],
        }),
      ),
    );
    renderJourney({ validPhaseOptions: [] });
    await waitFor(() => expect(screen.getByText('Advanced').closest('details')!.open).toBe(true));
    expect(screen.getByText(/Upgrading the pipeline is the only way to rewind/)).toBeVisible();
  });

  it('refreshes phases for the selected pipeline and clears an incompatible target', async () => {
    mock.api.getRewindPreview.mockImplementation(
      echo((request) => ({
        upgradePipelineOptions: ['large'],
        validPhases:
          request.upgradePipeline === 'large'
            ? [{ phase: 'design' }, { phase: 'implement' }]
            : [{ phase: 'plan' }, { phase: 'implement' }],
      })),
    );
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    await user.click(screen.getByText('Advanced'));
    await user.click(await screen.findByRole('radio', { name: 'Upgrade to large' }));

    expect(await screen.findByText(/Plan is not available on the large pipeline/)).toBeVisible();
    expect(await screen.findByRole('radio', { name: 'Design' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Plan' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Plan' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('explains a requested → effective phase change', async () => {
    mock.api.getRewindPreview.mockImplementation(
      echo((request) => ({
        effectivePhase: 'inquire',
        validPhases: [{ phase: 'plan', overridePhase: 'inquire' }],
        targetPhase: request.targetPhase,
      })),
    );
    const user = userEvent.setup();
    renderJourney({ validPhaseOptions: ['plan'] });
    const plan = await screen.findByRole('radio', { name: 'Plan' });
    await waitFor(() => expect(plan).toHaveAccessibleDescription(/Starts from Inquire instead/));
    await user.click(plan);
    expect(await screen.findByText(/You chose Plan; the server starts from Inquire/)).toBeVisible();
  });

  it('shows server findings at the choice and never authorizes an ineligible preview', async () => {
    mock.api.getRewindPreview.mockImplementation(
      echo(() => ({
        eligible: false,
        validationFindings: ['The worktree for repository "repo-a" has uncommitted changes.'],
      })),
    );
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    const findings = await screen.findByLabelText('Validation findings');
    expect(within(findings).getByText(/uncommitted changes/)).toBeVisible();
    expect(screen.getByRole('radiogroup', { name: 'Target phase' })).toHaveAccessibleDescription(
      'The worktree for repository "repo-a" has uncommitted changes.',
    );
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('names consequences: PR identifiers, reset kinds, backups and working copies at risk', async () => {
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    const ledger = await screen.findByRole('region', { name: 'Rewind preview' });
    await within(ledger).findByText('Seals Run 3 and starts a new run from Plan.');
    expect(within(ledger).getByText('repo-a #42')).toBeVisible();
    expect(within(ledger).getByText('Reset to the remote base branch')).toBeVisible();
    expect(within(ledger).getByText(/Backups protect commits only/)).toBeVisible();
    expect(within(ledger).getByText(/Creating one can fail/)).toBeVisible();
    expect(within(ledger).getByRole('region', { name: 'Preserved history' })).toBeVisible();
    expect(
      within(ledger).getByRole('region', { name: 'Working copies at risk (1)' }),
    ).toBeVisible();
  });

  it('puts long lists behind a keyboard disclosure after their counts', async () => {
    const repos = ['a', 'b', 'c', 'd', 'e', 'f'];
    mock.api.getRewindPreview.mockImplementation(
      echo(() => ({
        worktreeConsequences: repos.map((repo) => ({ repo, resetKind: 'base-local' as const })),
      })),
    );
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    const group = await screen.findByRole('region', { name: 'Working copies at risk (6)' });
    const summary = within(group).getByText('Show all 6');
    expect(summary.closest('details')!.open).toBe(false);
    // A native <summary> is focusable; jsdom only toggles it on click.
    expect(summary.tagName).toBe('SUMMARY');
    await user.click(summary);
    expect(summary.closest('details')!.open).toBe(true);
    expect(within(group).getAllByText('Reset to the local base branch')).toHaveLength(6);
  });
});

describe('RewindJourney authorization', () => {
  it('ignores a late answer for older choices: it cannot enable Continue', async () => {
    const plan = deferred<RewindPreviewView>();
    const implement = deferred<RewindPreviewView>();
    mock.api.getRewindPreview.mockImplementation((request: PreviewRequest) =>
      request.targetPhase === 'plan'
        ? plan.promise
        : request.targetPhase === 'implement'
          ? implement.promise
          : echo()(request),
    );
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    await user.click(screen.getByRole('radio', { name: 'Implement' }));
    // The Plan answer arrives after the change to Implement.
    await act(async () => plan.resolve(preview({ targetPhase: 'plan', effectivePhase: 'plan' })));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(screen.getByText('Reading what this rewind would change…')).toBeVisible();
    await act(async () =>
      implement.resolve(preview({ targetPhase: 'implement', effectivePhase: 'implement' })),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
  });

  it('withdraws authorization the moment a choice changes', async () => {
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    mock.api.getRewindPreview.mockImplementation(() => new Promise(() => {}));
    await user.click(screen.getByRole('radio', { name: 'Implement' }));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('does not authorize a preview for another run, without a revision, or after a failed read', async () => {
    mock.api.getRewindPreview.mockImplementation(echo(() => ({ sourceRevision: '' })));
    const user = userEvent.setup();
    renderJourney();
    await user.click(await screen.findByRole('radio', { name: 'Plan' }));
    await screen.findByText('Seals Run 3 and starts a new run from Plan.');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

    mock.api.getRewindPreview.mockRejectedValue(ipcError('E_INTERNAL', 'Preview failed.'));
    await user.click(screen.getByRole('button', { name: 'Refresh preview' }));
    expect(await screen.findByText('Preview failed.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

    mock.api.getRewindPreview.mockImplementation(echo(() => ({ sourceRunNumber: 4 })));
    await user.click(screen.getByRole('button', { name: 'Refresh preview' }));
    expect(await screen.findByText(/Run 4 has replaced Run 3/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
  });
});

describe('RewindJourney confirmation', () => {
  it('requires the exact uppercase phrase and a separate Rewind activation', async () => {
    const user = userEvent.setup();
    renderJourney();
    await chooseAndContinue(user);
    const input = screen.getByLabelText(/Type REWIND to confirm/);
    const rewind = screen.getByRole('button', { name: 'Rewind' });
    await user.type(input, 'rewind');
    expect(rewind).toBeDisabled();
    await user.clear(input);
    await user.type(input, 'REWIND{Enter}');
    // Enter in the phrase field is not the activation.
    expect(mock.api.executeRewind).not.toHaveBeenCalled();
    expect(rewind).toBeEnabled();
  });

  it('Back keeps the choices and clears the phrase', async () => {
    const user = userEvent.setup();
    renderJourney();
    await chooseAndContinue(user);
    await user.type(screen.getByLabelText(/Type REWIND to confirm/), 'REWIND');
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('radio', { name: 'Plan' })).toBeChecked();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByLabelText(/Type REWIND to confirm/)).toHaveValue('');
  });

  it('Cancel and Escape before submission send nothing', async () => {
    const user = userEvent.setup();
    const { props, unmount } = renderJourney();
    await chooseAndContinue(user);
    await user.type(screen.getByLabelText(/Type REWIND to confirm/), 'REWIND');
    await user.keyboard('{Escape}');
    expect(props.onClose).toHaveBeenCalledTimes(1);
    unmount();

    const second = renderJourney();
    await chooseAndContinue(user);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(second.props.onClose).toHaveBeenCalledTimes(1);
    expect(mock.api.executeRewind).not.toHaveBeenCalled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('a changed preview at confirmation clears consent, returns to the preview and marks the difference', async () => {
    const user = userEvent.setup();
    renderJourney();
    await chooseAndContinue(user);
    mock.api.getRewindPreview.mockImplementation(
      echo(() => ({
        sourceRevision: 'rev-4',
        prConsequences: [
          { repo: 'repo-a', prUrl: 'https://github.com/acme/repo-a/pull/42' },
          { repo: 'repo-b', prUrl: 'https://github.com/acme/repo-b/pull/7' },
        ],
      })),
    );
    await confirmRewind(user);

    expect(await findNotice()).toHaveTextContent(/What this rewind would change is different now/);
    expect(mock.api.executeRewind).not.toHaveBeenCalled();
    const prs = screen.getByRole('region', { name: 'Pull requests to close (2)' });
    const added = within(prs).getByText('repo-b #7').closest('li')!;
    expect(added).toHaveAttribute('data-mark', 'added');
    expect(within(added).getByText('New since you opened this')).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Plan' })).toBeChecked();
    // The fresh eligible preview is the latest for these choices.
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByLabelText(/Type REWIND to confirm/)).toHaveValue('');
  });

  it('records the check before sending, sends once and lands without a second dialog', async () => {
    const execute = deferred<unknown>();
    mock.api.executeRewind.mockReturnValue(execute.promise);
    mock.api.getRun.mockResolvedValue(SUCCESSOR);
    const user = userEvent.setup();
    const { props } = renderJourney();
    await chooseAndContinue(user);
    await user.type(screen.getByLabelText(/Type REWIND to confirm/), 'REWIND');
    const rewind = screen.getByRole('button', { name: 'Rewind' });
    await user.click(rewind);
    fireEvent.click(rewind);
    fireEvent.keyDown(rewind, { key: 'Enter', repeat: true });
    fireEvent.click(rewind);

    await waitFor(() => expect(mock.api.executeRewind).toHaveBeenCalledTimes(1));
    expect(vi.mocked(mock.api.recordOperationCheck).mock.invocationCallOrder[0]).toBeLessThan(
      mock.api.executeRewind.mock.invocationCallOrder[0]!,
    );
    expect(mock.api.recordOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        serverKey: SERVER,
        featureId: FEATURE_ID,
        sourceRun: 3,
        effect: 'rewind',
        rewind: { targetPhase: 'plan' },
      }),
    );
    expect(mock.api.executeRewind).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      targetPhase: 'plan',
      sourceRunNumber: 3,
      sourceRevision: 'rev-3',
    });
    expect(screen.getByText(/This cannot be cancelled/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();

    await act(async () =>
      execute.resolve({
        featureId: FEATURE_ID,
        action: 'rewind',
        result: 'rewound',
        sourceRunNumber: 3,
        newRunNumber: 4,
      }),
    );
    await waitFor(() => expect(props.onRewindComplete).toHaveBeenCalledTimes(1));
    const [outcome, options] = props.onRewindComplete.mock.calls[0]!;
    expect(outcome).toMatchObject({ sourceRunNumber: 3, newRunNumber: 4, warnings: [] });
    expect(outcome.detail).toEqual(SUCCESSOR);
    expect(options).toEqual({ focus: true });
    expect(mock.api.clearOperationCheck).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Open new run')).not.toBeInTheDocument();
    expect(mock.api.executeRewind).toHaveBeenCalledTimes(1);
  });

  it('withholds dispatch when the check cannot be saved and offers Retry saving', async () => {
    vi.mocked(mock.api.recordOperationCheck).mockRejectedValueOnce(
      ipcError('E_INTERNAL', 'The check could not be written.'),
    );
    const user = userEvent.setup();
    renderJourney();
    await chooseAndContinue(user);
    await confirmRewind(user);
    expect(await screen.findByText(/so Rewind was not sent/)).toBeVisible();
    expect(mock.api.executeRewind).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /without/i })).not.toBeInTheDocument();

    mock.api.executeRewind.mockReturnValue(new Promise(() => {}));
    await user.click(screen.getByRole('button', { name: 'Retry saving' }));
    await waitFor(() => expect(mock.api.executeRewind).toHaveBeenCalledTimes(1));
  });
});

describe('RewindJourney outcome determination', () => {
  function historyAfterLoss(source: RunDetailView, successor: RunDetailView | null, active = 4) {
    mock.api.getFeature.mockResolvedValue(featureSnapshot({ id: FEATURE_ID, activeRun: active }));
    mock.api.getRun.mockImplementation(({ runNumber }: { runNumber: number }) =>
      runNumber === 3
        ? Promise.resolve(source)
        : successor === null
          ? Promise.reject(ipcError('not_found', 'No run.'))
          : Promise.resolve(successor),
    );
  }

  async function submitAndLoseReply(user: ReturnType<typeof userEvent.setup>) {
    mock.api.executeRewind.mockRejectedValue(
      ipcError('E_REQUEST_TIMEOUT', 'The server did not answer in time.'),
    );
    await chooseAndContinue(user);
    await confirmRewind(user);
  }

  it('an uncertain reply keeps the check, offers only Check again and never resubmits', async () => {
    historyAfterLoss({ runNumber: 3, artifactCount: 0 }, null, 3);
    const user = userEvent.setup();
    const { props } = renderJourney();
    await submitAndLoseReply(user);

    expect(await screen.findByText(/Run 3 is not sealed yet/)).toBeVisible();
    expect(screen.getByText('The server did not answer in time.')).toBeVisible();
    expect(screen.getByText(/may already have changed/)).toBeVisible();
    expect(screen.queryByText(/preserved/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rewind' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument();
    expect(mock.api.updateOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'uncertain' }),
    );
    expect(mock.api.clearOperationCheck).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalledTimes(2));
    await user.click(await screen.findByRole('button', { name: 'Close' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mock.api.executeRewind).toHaveBeenCalledTimes(1);
    expect(mock.api.clearOperationCheck).not.toHaveBeenCalled();
  });

  it('a lost reply verified from history lands with warnings marked unavailable', async () => {
    historyAfterLoss(SEALED, SUCCESSOR);
    const user = userEvent.setup();
    const { props } = renderJourney();
    await submitAndLoseReply(user);
    await waitFor(() => expect(props.onRewindComplete).toHaveBeenCalledTimes(1));
    const [outcome] = props.onRewindComplete.mock.calls[0]!;
    expect(outcome).toMatchObject({ sourceRunNumber: 3, newRunNumber: 4, warnings: null });
    expect(mock.api.clearOperationCheck).toHaveBeenCalledTimes(1);
  });

  it('a different rewind of the same run is reported, not claimed', async () => {
    historyAfterLoss({ ...SEALED, rewindTarget: 'design' }, SUCCESSOR);
    const user = userEvent.setup();
    const { props } = renderJourney();
    await submitAndLoseReply(user);
    expect(await screen.findByText(/sealed by a different rewind/)).toBeVisible();
    expect(props.onRewindComplete).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });

  it('an unrelated fork stays uncertain', async () => {
    historyAfterLoss(SEALED, { ...SUCCESSOR, carriedFromRun: 1 });
    const user = userEvent.setup();
    const { props } = renderJourney();
    await submitAndLoseReply(user);
    expect(await screen.findByText(/its new run could not be found/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeVisible();
    expect(props.onRewindComplete).not.toHaveBeenCalled();
  });

  it('a successor still being created stays uncertain', async () => {
    historyAfterLoss(SEALED, { ...SUCCESSOR, committing: true });
    const user = userEvent.setup();
    const { props } = renderJourney();
    await submitAndLoseReply(user);
    expect(await screen.findByText(/Run 4 is still being created/)).toBeVisible();
    expect(props.onRewindComplete).not.toHaveBeenCalled();
    expect(mock.api.clearOperationCheck).not.toHaveBeenCalled();
  });

  it('a definitive refusal clears the check and returns to review only on request', async () => {
    mock.api.executeRewind.mockRejectedValue(
      ipcError('action_not_allowed', 'Rewind is not allowed right now.'),
    );
    const user = userEvent.setup();
    renderJourney();
    await chooseAndContinue(user);
    await confirmRewind(user);
    expect(await screen.findByText('Rewind is not allowed right now.')).toBeVisible();
    expect(mock.api.clearOperationCheck).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Back to review' }));
    expect(await screen.findByRole('radio', { name: 'Plan' })).toBeChecked();
    expect(mock.api.executeRewind).toHaveBeenCalledTimes(1);
  });

  it('a remounted dialog determines a recorded submission instead of offering the form', async () => {
    const recorded: OperationCheck = {
      id: '0b6f3c36-6a3c-4c39-8d0e-0c2a1d3b4e5f',
      serverKey: SERVER,
      featureId: FEATURE_ID,
      sourceRun: 3,
      effect: 'rewind',
      rewind: { targetPhase: 'plan' },
      recordedAt: '2026-12-15T10:00:00Z',
      status: 'pending',
    };
    vi.mocked(mock.api.listOperationChecks).mockResolvedValue([recorded]);
    historyAfterLoss(SEALED, SUCCESSOR);
    const { props } = renderJourney();
    await waitFor(() => expect(props.onRewindComplete).toHaveBeenCalledTimes(1));
    expect(mock.api.executeRewind).not.toHaveBeenCalled();
    expect(props.onRewindComplete.mock.calls[0]![0]).toMatchObject({ newRunNumber: 4 });
  });

  it('without a recorded submission an advanced run number proves nothing', async () => {
    historyAfterLoss(SEALED, SUCCESSOR, 4);
    const { props } = renderJourney();
    expect(await screen.findByRole('radiogroup', { name: 'Target phase' })).toBeVisible();
    await screen.findByRole('radio', { name: 'Plan' });
    expect(props.onRewindComplete).not.toHaveBeenCalled();
    expect(mock.api.getRun).not.toHaveBeenCalled();
  });
});
