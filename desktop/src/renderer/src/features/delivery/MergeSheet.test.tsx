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

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CanonicalError,
  CompletionPreflightResult,
  FeatureActionResult,
  FeatureSnapshot,
} from '../../../../shared/ipc';
import { installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { featureCommandContextOf } from '../featureCommands';
import { resetOperationLedgerForTests } from '../operations/operationLedger';
import {
  canonicalRejection,
  deliveryPreflight,
  deliverySnapshot,
  preflightRepo,
  DELIVERY_FEATURE_ID,
} from './deliveryFixtures';
import { confirmedSteps, resetDeliverySessionForTests } from './deliverySession';
import { resetPublishLocksForTests } from './publishLocks';
import { COMMIT_CONSENT_LABEL, MergeSheet, REVISIT_ACK_LABEL } from './MergeSheet';

const SERVER = 'server-a';

/** A mixed feature: a local repository with work, a publishable member and an untouched one. */
function mixedPreflight(overrides: Partial<CompletionPreflightResult> = {}) {
  return deliveryPreflight(
    [
      preflightRepo('core', { publishable: false, pendingCommits: 2 }),
      preflightRepo('web', {
        status: 'already_published',
        prUrl: 'https://github.example/acme/web/pull/7',
        pendingCommits: 0,
      }),
      preflightRepo('docs', {
        publishable: false,
        touched: false,
        status: 'untouched',
        pendingCommits: 0,
      }),
    ],
    overrides,
  );
}

let mock: AgenticoMock;
let server: { snapshot: FeatureSnapshot; preflight: CompletionPreflightResult };

beforeEach(() => {
  resetOperationLedgerForTests();
  resetPublishLocksForTests();
  resetDeliverySessionForTests();
  mock = installAgenticoMock({ feature: deliverySnapshot() });
  server = { snapshot: deliverySnapshot(), preflight: mixedPreflight() };
  mock.api.getFeature.mockImplementation(() => Promise.resolve(server.snapshot));
  mock.api.preflightCompletion.mockImplementation(() => Promise.resolve(server.preflight));
});

afterEach(() => {
  resetOperationLedgerForTests();
  resetPublishLocksForTests();
  resetDeliverySessionForTests();
});

function renderSheet(overrides: { rebaseAvailable?: boolean; onDismiss?: () => void } = {}): {
  onDismiss: ReturnType<typeof vi.fn>;
  onDelivered: ReturnType<typeof vi.fn>;
  onRefresh: ReturnType<typeof vi.fn>;
  onStartRebase: ReturnType<typeof vi.fn>;
  unmount: () => void;
} {
  const snapshot = deliverySnapshot();
  const handlers = {
    onDismiss: vi.fn(overrides.onDismiss ?? (() => {})),
    onDelivered: vi.fn(),
    onRefresh: vi.fn(() => Promise.resolve()),
    onStartRebase: vi.fn(),
  };
  const { unmount } = render(
    <MergeSheet
      serverKey={SERVER}
      snapshot={snapshot}
      openedContext={featureCommandContextOf(SERVER, snapshot)}
      openedEffect={null}
      rebaseAvailable={overrides.rebaseAvailable ?? true}
      {...handlers}
    />,
  );
  return { ...handlers, unmount };
}

async function scope(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: 'Repositories Merge visits' });
}

function mergeButton(): HTMLElement {
  return screen.getByRole('button', { name: /^Merge( updates| again)?$/ });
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

const accepted: FeatureActionResult = {
  featureId: DELIVERY_FEATURE_ID,
  action: 'merge',
  result: 'merged',
};

function stopError(diagnostics: string): CanonicalError {
  return {
    code: 'bad_request',
    class: 'blocking',
    title: 'Bad request',
    summary: 'The merge could not finish.',
    diagnostics,
  };
}

describe('MergeSheet review', () => {
  it('shows every repository the server visits, with branches and membership', async () => {
    renderSheet();
    const list = await scope();
    expect(screen.getByRole('dialog', { name: 'Merge locally' })).toBeInTheDocument();
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['core', 'web', 'docs']);
    const core = within(list).getByRole('listitem', { name: 'core' });
    expect(core).toHaveTextContent('Will merge');
    expect(core).toHaveTextContent('feature/search-revamp → main');
    expect(core).toHaveTextContent('2 commits');
    expect(within(list).getByRole('listitem', { name: 'web' })).toHaveTextContent('Publishable');
    expect(within(list).getByRole('listitem', { name: 'docs' })).toHaveTextContent(
      'Local · untouched',
    );
    expect(screen.getByText(/the feature becomes\s+Done/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    expect(mergeButton()).toBeEnabled();
  });

  it('distinguishes behind from blocked, and only blocked holds confirmation', async () => {
    server.preflight = mixedPreflight();
    server.preflight.repos[1] = { ...server.preflight.repos[1]!, freshness: 'behind' };
    const { onStartRebase } = renderSheet();
    const list = await scope();
    expect(within(list).getByRole('listitem', { name: 'web' })).toHaveTextContent('Behind base');
    expect(mergeButton()).toBeEnabled();
    expect(onStartRebase).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Start rebase pass' }));
    expect(onStartRebase).toHaveBeenCalledTimes(1);
  });

  it('blocks confirmation for a missing worktree and explains it', async () => {
    server.preflight = mixedPreflight();
    server.preflight.repos[2] = {
      ...server.preflight.repos[2]!,
      status: 'blocked',
      blocker: 'worktree not available',
    };
    renderSheet();
    const list = await scope();
    const docs = within(list).getByRole('listitem', { name: 'docs' });
    expect(docs).toHaveTextContent('Blocked');
    expect(docs).toHaveTextContent('The working copy is missing');
    expect(screen.getByText('Merge is unavailable until these are resolved:')).toBeVisible();
    expect(mergeButton()).toBeDisabled();
  });

  it('blocks confirmation while a rebase is in progress in the snapshot', async () => {
    server.snapshot = deliverySnapshot({
      repoStatus: [{ name: 'core', publishable: false, rebaseStatus: 'conflict' }],
    });
    renderSheet();
    const list = await scope();
    expect(within(list).getByRole('listitem', { name: 'core' })).toHaveTextContent(
      'Rebase in progress',
    );
    expect(mergeButton()).toBeDisabled();
  });

  it('asks consent when any repository, publishable ones included, has unverified changes', async () => {
    server.preflight = mixedPreflight();
    const { pendingDirty: _clean, ...web } = server.preflight.repos[1]!;
    server.preflight.repos[1] = web;
    renderSheet();
    const list = await scope();
    expect(within(list).getByRole('listitem', { name: 'web' })).toHaveTextContent(
      'not reported by the server',
    );
    const consent = screen.getByRole('checkbox', { name: COMMIT_CONSENT_LABEL });
    expect(consent).not.toBeChecked();
    expect(mergeButton()).toBeDisabled();
    await userEvent.click(consent);
    expect(mergeButton()).toBeEnabled();
  });

  it('discloses reported files with true totals', async () => {
    server.preflight = mixedPreflight();
    server.preflight.repos[0] = {
      ...server.preflight.repos[0]!,
      pendingDirty: true,
      pendingDirtyFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
      pendingDirtyFileTotal: 9,
    };
    renderSheet();
    const list = await scope();
    const core = within(list).getByRole('listitem', { name: 'core' });
    expect(core).toHaveTextContent('9 uncommitted files');
    expect(within(core).getByText('+1 more in core')).toBeInTheDocument();
    expect(core).toHaveTextContent('+3 more not listed by the server.');
  });

  it('withdraws consent when the dirty files change at the recheck, even at the same count', async () => {
    server.preflight = mixedPreflight();
    server.preflight.repos[0] = {
      ...server.preflight.repos[0]!,
      pendingDirty: true,
      pendingDirtyFiles: ['a.ts'],
      pendingDirtyFileTotal: 1,
    };
    renderSheet();
    await scope();
    await userEvent.click(screen.getByRole('checkbox', { name: COMMIT_CONSENT_LABEL }));
    server.preflight = {
      ...server.preflight,
      repos: [
        { ...server.preflight.repos[0]!, pendingDirtyFiles: ['b.ts'] },
        ...server.preflight.repos.slice(1),
      ],
    };
    await userEvent.click(mergeButton());
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: COMMIT_CONSENT_LABEL })).not.toBeChecked(),
    );
    const core = within(await scope()).getByRole('listitem', { name: 'core' });
    expect(core).toHaveTextContent('Changed since you reviewed this');
    expect(core).toHaveTextContent('b.ts');
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    expect(mergeButton()).toBeDisabled();
  });
});

describe('MergeSheet sending', () => {
  it('never enables Merge from a failed read, and Retry reads again', async () => {
    mock.api.getFeature.mockRejectedValueOnce(canonicalRejection('E_IPC_UNREACHABLE'));
    renderSheet();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(mergeButton()).toBeDisabled();
    await userEvent.click(retry);
    await scope();
    expect(mergeButton()).toBeEnabled();
  });

  it('sends exactly once with the reviewed revision, then completes only on a refreshed Done', async () => {
    const reply = deferred<FeatureActionResult>();
    mock.api.dispatchFeatureAction.mockImplementation(() => reply.promise);
    const { onDelivered, onRefresh } = renderSheet();
    await scope();
    const button = mergeButton();
    await userEvent.click(button);
    await userEvent.click(button);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: DELIVERY_FEATURE_ID,
      action: 'merge',
      body: { source_revision: 'rev-1' },
    });
    expect(screen.getByText(/Merge keeps running on the server/)).toBeVisible();
    server.snapshot = deliverySnapshot({ status: 'Done' });
    await act(async () => reply.resolve(accepted));
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalled();
    expect(onDelivered.mock.calls[0]![0]).toMatchObject({
      verb: 'merge',
      message: 'Merged. The feature is Done.',
      step: { verb: 'merge', accepted: true },
    });
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(
      mock.api.dispatchFeatureAction.mock.calls.some(
        (call: unknown[]) => (call[0] as { action: string }).action === 'mark-done',
      ),
    ).toBe(false);
  });

  it('does not claim completion when the refreshed status is not Done', async () => {
    mock.api.dispatchFeatureAction.mockResolvedValue(accepted);
    const { onDelivered } = renderSheet();
    await scope();
    await userEvent.click(mergeButton());
    expect(await screen.findByText(/does not show the feature as Done yet/)).toBeVisible();
    expect(onDelivered).not.toHaveBeenCalled();
    server.snapshot = deliverySnapshot({ status: 'Done' });
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('keeps the attempt running when closed mid-send', async () => {
    const reply = deferred<FeatureActionResult>();
    mock.api.dispatchFeatureAction.mockImplementation(() => reply.promise);
    let unmount = () => {};
    const handlers = renderSheet({ onDismiss: () => unmount() });
    unmount = handlers.unmount;
    await scope();
    await userEvent.click(mergeButton());
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    server.snapshot = deliverySnapshot({ status: 'Done' });
    await act(async () => reply.resolve(accepted));
    await waitFor(() => expect(handlers.onDelivered).toHaveBeenCalledTimes(1));
  });

  it('withholds the send when the check cannot be saved, then retries saving', async () => {
    mock.api.recordOperationCheck.mockRejectedValueOnce(
      canonicalRejection('E_OPERATION_CHECK_SAVE_FAILED'),
    );
    mock.api.dispatchFeatureAction.mockResolvedValue(accepted);
    renderSheet();
    await scope();
    await userEvent.click(mergeButton());
    const retry = await screen.findByRole('button', { name: 'Retry saving' });
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    await userEvent.click(retry);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
  });

  it('never resends after a stale rejection', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(
      canonicalRejection({
        code: 'conflict',
        class: 'blocking',
        title: 'Conflict',
        summary: 'The request conflicts with the current state.',
        diagnostics: 'stale completion preflight: source revision "rev-1" is not current',
      }),
    );
    renderSheet();
    await scope();
    await userEvent.click(mergeButton());
    expect(await screen.findByText(/it will not be sent again/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Merge/ })).toBeNull();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('explains an unknown outcome and never resends it', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    const { onDelivered } = renderSheet();
    await scope();
    await userEvent.click(mergeButton());
    expect(await screen.findByText(/It will not be sent again. The feature keeps/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Merge/ })).toBeNull();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('reports a stop: the failing repository, confirmed merges, unattempted work and uncertainty', async () => {
    server.preflight = deliveryPreflight([
      preflightRepo('core', { publishable: false }),
      preflightRepo('lib', { publishable: false, pendingDirty: true, pendingDirtyFiles: ['x.go'] }),
      preflightRepo('web', {
        status: 'already_published',
        prUrl: 'https://github.example/acme/web/pull/7',
        pendingCommits: 0,
      }),
    ]);
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      // core merged before lib stopped.
      server.preflight = {
        ...server.preflight,
        sourceRevision: 'rev-2',
        repos: [
          { ...server.preflight.repos[0]!, status: 'completed', pendingCommits: 0 },
          ...server.preflight.repos.slice(1),
        ],
      };
      return Promise.reject(canonicalRejection(stopError('lib: merge conflict in api.go')));
    });
    const { onStartRebase, onDelivered } = renderSheet();
    await scope();
    await userEvent.click(screen.getByRole('checkbox', { name: COMMIT_CONSENT_LABEL }));
    await userEvent.click(mergeButton());
    const outcome = await screen.findByRole('region', { name: 'What Merge did' });
    expect(within(outcome).getByRole('listitem', { name: 'core' })).toHaveTextContent(
      'Merged — the refreshed status confirms it.',
    );
    const lib = within(outcome).getByRole('listitem', { name: 'lib' });
    expect(lib).toHaveTextContent('Failed');
    expect(lib).toHaveTextContent('may have committed uncommitted files');
    expect(within(outcome).getByRole('listitem', { name: 'web' })).toHaveTextContent(
      'Not attempted',
    );
    expect(screen.getByText(/offers no partial merge/)).toBeVisible();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(confirmedSteps(SERVER, DELIVERY_FEATURE_ID, 3)).toMatchObject([
      { verb: 'merge', accepted: false },
    ]);
    expect(onStartRebase).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Start rebase pass' }));
    expect(onStartRebase).toHaveBeenCalledTimes(1);

    // A re-attempt reviews the whole scope again and acknowledges the revisit.
    await scope();
    const again = await screen.findByRole('button', { name: 'Merge again' });
    const ack = await screen.findByRole('checkbox', { name: REVISIT_ACK_LABEL });
    expect(ack).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: COMMIT_CONSENT_LABEL }));
    expect(again).toBeDisabled();
    mock.api.dispatchFeatureAction.mockReset();
    mock.api.dispatchFeatureAction.mockResolvedValue(accepted);
    await userEvent.click(ack);
    expect(again).toBeEnabled();
    server.snapshot = deliverySnapshot({ status: 'Done' });
    await userEvent.click(again);
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: DELIVERY_FEATURE_ID,
      action: 'merge',
      body: { source_revision: 'rev-2' },
    });
  });

  it('says what is unknown when the stop names no repository', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection(stopError('merge failed')));
    renderSheet({ rebaseAvailable: false });
    await scope();
    await userEvent.click(mergeButton());
    const outcome = await screen.findByRole('region', { name: 'What Merge did' });
    expect(within(outcome).getByRole('listitem', { name: 'core' })).toHaveTextContent(
      'did not name the repository that failed',
    );
    expect(screen.queryByRole('button', { name: 'Start rebase pass' })).toBeNull();
    expect(screen.getByText(/not available for this feature right now/)).toBeVisible();
  });

  it('asks for the revisit acknowledgment when reopened after a recorded stop', async () => {
    mock.api.dispatchFeatureAction.mockRejectedValue(
      canonicalRejection(stopError('core: conflict')),
    );
    const first = renderSheet();
    await scope();
    await userEvent.click(mergeButton());
    await screen.findByRole('region', { name: 'What Merge did' });
    first.unmount();
    renderSheet();
    await scope();
    expect(screen.getByRole('checkbox', { name: REVISIT_ACK_LABEL })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Merge again' })).toBeDisabled();
  });
});
