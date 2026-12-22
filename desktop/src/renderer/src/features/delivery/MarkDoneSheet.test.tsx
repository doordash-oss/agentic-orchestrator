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
import { MarkDoneSheet, OUTSTANDING_ACK_LABEL } from './MarkDoneSheet';

const SERVER = 'server-a';

let mock: AgenticoMock;
let server: { snapshot: FeatureSnapshot; preflight: CompletionPreflightResult };

const accepted: FeatureActionResult = {
  featureId: DELIVERY_FEATURE_ID,
  action: 'mark-done',
  result: 'done',
};

/** Fully delivered: one published repository and one local-only one. */
function deliveredPreflight(overrides: Partial<CompletionPreflightResult> = {}) {
  return deliveryPreflight(
    [
      preflightRepo('web', {
        status: 'already_published',
        prUrl: 'https://github.example/acme/web/pull/7',
        pendingCommits: 0,
      }),
      preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
    ],
    overrides,
  );
}

beforeEach(() => {
  resetOperationLedgerForTests();
  resetPublishLocksForTests();
  resetDeliverySessionForTests();
  mock = installAgenticoMock({ feature: deliverySnapshot() });
  // The default fixture: api ready to publish, web with unpublished updates.
  server = { snapshot: deliverySnapshot(), preflight: deliveryPreflight() };
  mock.api.getFeature.mockImplementation(() => Promise.resolve(server.snapshot));
  mock.api.preflightCompletion.mockImplementation(() => Promise.resolve(server.preflight));
});

afterEach(() => {
  resetOperationLedgerForTests();
  resetPublishLocksForTests();
  resetDeliverySessionForTests();
});

function renderSheet() {
  const snapshot = deliverySnapshot();
  const handlers = {
    onDismiss: vi.fn(),
    onDelivered: vi.fn(),
    onRefresh: vi.fn(() => Promise.resolve()),
  };
  render(
    <MarkDoneSheet
      serverKey={SERVER}
      snapshot={snapshot}
      openedContext={featureCommandContextOf(SERVER, snapshot)}
      openedEffect={null}
      {...handlers}
    />,
  );
  return handlers;
}

function markDone(): HTMLElement {
  return screen.getByRole('button', { name: 'Mark done' });
}

describe('MarkDoneSheet', () => {
  it('shows the first blocking reason and cannot be confirmed', async () => {
    server.preflight = deliveredPreflight({
      canMarkDone: false,
      markDoneBlocker: 'feature is still running',
    });
    renderSheet();
    expect(await screen.findByText('Feature is still running.')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Mark done' })).toBeInTheDocument();
    expect(markDone()).toBeDisabled();
  });

  it('explains it changes status only, and needs no acknowledgment when nothing is outstanding', async () => {
    server.preflight = deliveredPreflight();
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      server.snapshot = deliverySnapshot({ status: 'Done' });
      return Promise.resolve(accepted);
    });
    const { onDelivered, onRefresh } = renderSheet();
    expect(
      await screen.findByText(
        /Only the feature status changes. Agentico won’t push, merge or remove anything/,
      ),
    ).toBeVisible();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    await userEvent.click(markDone());
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: DELIVERY_FEATURE_ID,
      action: 'mark-done',
      body: { source_revision: 'rev-1' },
    });
    expect(onDelivered.mock.calls[0]![0]).toMatchObject({
      verb: 'mark-done',
      message: 'Search revamp is Done.',
    });
  });

  it('lists outstanding delivery and requires the acknowledgment', async () => {
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      server.snapshot = deliverySnapshot({ status: 'Done' });
      return Promise.resolve(accepted);
    });
    const { onDelivered } = renderSheet();
    const list = await screen.findByRole('region', { name: 'Delivery outstanding' });
    expect(within(list).getByRole('listitem', { name: 'api' })).toHaveTextContent('Publish');
    expect(within(list).getByRole('listitem', { name: 'web' })).toHaveTextContent(
      'Publish updates',
    );
    expect(screen.getByText(/Publish and Merge may become unavailable/)).toBeVisible();
    const ack = screen.getByRole('checkbox', { name: OUTSTANDING_ACK_LABEL });
    expect(ack).not.toBeChecked();
    expect(markDone()).toBeDisabled();
    await userEvent.click(ack);
    await userEvent.click(markDone());
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    const step = confirmedSteps(SERVER, DELIVERY_FEATURE_ID, 3)[0]!;
    expect(step.repos).toEqual([
      { repo: 'api', outcome: 'not-attempted' },
      { repo: 'web', outcome: 'not-attempted' },
    ]);
    expect(step.summary).toContain('Nothing was pushed or merged.');
    expect(step.summary.replace('Nothing was pushed or merged.', '')).not.toMatch(
      /\b(pushed|published|merged)\b/,
    );
  });

  it('withdraws the acknowledgment when the outstanding set changes at the recheck', async () => {
    renderSheet();
    await screen.findByRole('region', { name: 'Delivery outstanding' });
    await userEvent.click(screen.getByRole('checkbox', { name: OUTSTANDING_ACK_LABEL }));
    server.preflight = deliveryPreflight([
      ...deliveryPreflight().repos,
      preflightRepo('cli', { publishable: false }),
    ]);
    await userEvent.click(markDone());
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: OUTSTANDING_ACK_LABEL })).not.toBeChecked(),
    );
    const list = screen.getByRole('region', { name: 'Delivery outstanding' });
    expect(within(list).getByRole('listitem', { name: 'cli' })).toHaveTextContent(
      'New since you reviewed this',
    );
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('shows Done only after the refreshed status confirms it', async () => {
    server.preflight = deliveredPreflight();
    let release!: (value: FeatureActionResult) => void;
    mock.api.dispatchFeatureAction.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    const { onDelivered } = renderSheet();
    await screen.findByText(/Only the feature status changes/);
    await userEvent.click(markDone());
    await userEvent.click(markDone());
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Mark done keeps running on the server/)).toBeVisible();
    await act(async () => release(accepted));
    expect(await screen.findByText(/refreshed status does not show Done yet/)).toBeVisible();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('offers Retry after a failed read and never confirms from cache', async () => {
    mock.api.preflightCompletion.mockRejectedValueOnce(canonicalRejection('E_IPC_UNREACHABLE'));
    server.preflight = deliveredPreflight();
    renderSheet();
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByText(/Only the feature status changes/);
    expect(markDone()).toBeEnabled();
  });

  it('withholds the send when the check cannot be saved', async () => {
    server.preflight = deliveredPreflight();
    mock.api.recordOperationCheck.mockRejectedValueOnce(
      canonicalRejection('E_OPERATION_CHECK_SAVE_FAILED'),
    );
    renderSheet();
    await screen.findByText(/Only the feature status changes/);
    await userEvent.click(markDone());
    expect(await screen.findByRole('button', { name: 'Retry saving' })).toBeVisible();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('never resends a stale rejection or an unknown outcome', async () => {
    server.preflight = deliveredPreflight();
    mock.api.dispatchFeatureAction.mockRejectedValueOnce(
      canonicalRejection({
        code: 'conflict',
        class: 'blocking',
        title: 'Conflict',
        summary: 'Conflict.',
        diagnostics: 'stale completion preflight: source revision is not current',
      }),
    );
    renderSheet();
    await screen.findByText(/Only the feature status changes/);
    await userEvent.click(markDone());
    expect(await screen.findByText(/it will not be sent again/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Mark done' })).toBeNull();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });

  it('explains an unknown outcome', async () => {
    server.preflight = deliveredPreflight();
    mock.api.dispatchFeatureAction.mockRejectedValue(canonicalRejection('E_REQUEST_TIMEOUT'));
    const { onDelivered } = renderSheet();
    await screen.findByText(/Only the feature status changes/);
    await userEvent.click(markDone());
    expect(await screen.findByText(/keeps\s+this with Check again/)).toBeVisible();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
  });
});
