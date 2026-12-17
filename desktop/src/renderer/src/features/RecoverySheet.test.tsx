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
import type { FeatureSnapshot } from '../../../shared/ipc';
import { ExplainChatProvider } from '../explainChat';
import { installAgenticoMock } from '../test/agenticoMock';
import { RecoverySheet } from './RecoverySheet';
import { resetRecoveryScansForTests, setRecoveryServer } from './recovery/recoveryScans';
import {
  BULK_IDS,
  bulkPreviewOf,
  deferred,
  featureWith,
  orphan,
  scanOf,
} from './recovery/testFixtures';

beforeEach(() => setRecoveryServer('local'));
afterEach(() => {
  cleanup();
  resetRecoveryScansForTests();
});

const frames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

describe('RecoverySheet', () => {
  it('stacks Orphan sessions above Bulk resume / retry, starts on orphans, scans once and never previews', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    render(<RecoverySheet serverKey="local" bulkPreviewKey={null} onClose={() => {}} />);
    const sheet = screen.getByRole('dialog', { name: 'Recovery' });
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    const orphans = within(sheet).getByRole('region', { name: 'Orphan sessions' });
    const bulk = within(sheet).getByRole('region', { name: 'Bulk resume / retry' });
    expect(orphans.compareDocumentPosition(bulk) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(orphans).getByRole('heading', { name: 'Orphan sessions' })).toHaveFocus();
    await screen.findByText(/No orphan sessions\. Every/);
    expect(mock.api.scanRecovery).toHaveBeenCalledTimes(1);
    expect(mock.api.bulkPreview).not.toHaveBeenCalled();
  });

  it('starts on the bulk section and asks for a preview when the bulk route opened it', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 1)));
    render(<RecoverySheet serverKey="local" bulkPreviewKey={7} onClose={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Bulk resume / retry' })).toHaveFocus();
    await screen.findByRole('checkbox', { name: 'Select Bulk 1 to resume' });
    expect(mock.api.bulkPreview).toHaveBeenCalledTimes(1);
    // The bulk preview and the orphan section share one scan in flight.
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('closes on Escape, the scrim and Close, but not on a click inside', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', []));
    const onClose = vi.fn();
    render(<RecoverySheet serverKey="local" bulkPreviewKey={null} onClose={onClose} />);
    const sheet = screen.getByRole('dialog', { name: 'Recovery' });
    fireEvent.mouseDown(sheet);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(sheet.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
    await userEvent.setup().click(within(sheet).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('defers Escape to the nested Kill confirmation first', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [orphan()]));
    const onClose = vi.fn();
    render(<RecoverySheet serverKey="local" bulkPreviewKey={null} onClose={onClose} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Kill' }));
    await screen.findByRole('dialog', { name: 'Confirm Kill' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Confirm Kill' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await frames();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('cannot be dismissed while the bulk queue runs, and withholds links and Explain', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [orphan()]));
    mock.api.bulkPreview.mockResolvedValue(bulkPreviewOf(BULK_IDS.slice(0, 1)));
    const read = deferred<FeatureSnapshot>();
    mock.api.getFeature.mockReturnValue(read.promise);
    const onClose = vi.fn();
    render(
      <ExplainChatProvider requestRoute={vi.fn()}>
        <RecoverySheet
          serverKey="local"
          bulkPreviewKey={1}
          onClose={onClose}
          onNavigateToFeature={vi.fn()}
        />
      </ExplainChatProvider>,
    );
    const user = userEvent.setup();
    expect(await screen.findAllByRole('button', { name: 'Explain in chat' })).not.toHaveLength(0);
    await user.click(await screen.findByRole('checkbox', { name: 'Select Bulk 1 to resume' }));
    await user.click(screen.getByRole('button', { name: 'Run 1 action' }));
    await waitFor(() => expect(mock.api.getFeature).toHaveBeenCalled());
    const sheet = screen.getByRole('dialog', { name: 'Recovery' });
    expect(within(sheet).getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(sheet.parentElement!);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Explain in chat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Live target' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel after current' })).toBeEnabled();
    await act(async () => read.resolve(featureWith(BULK_IDS[0]!, 'resume')));
    await screen.findByRole('region', { name: 'Outcome' });
    expect(within(sheet).getByRole('button', { name: 'Close' })).toBeEnabled();
  });

  it('hands a feature link to its caller', async () => {
    const mock = installAgenticoMock();
    mock.api.scanRecovery.mockResolvedValue(scanOf('s1', [orphan()]));
    const onNavigateToFeature = vi.fn();
    render(
      <RecoverySheet
        serverKey="local"
        bulkPreviewKey={null}
        onClose={() => {}}
        onNavigateToFeature={onNavigateToFeature}
      />,
    );
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Live target' }));
    expect(onNavigateToFeature).toHaveBeenCalledWith(orphan().featureId);
  });
});
