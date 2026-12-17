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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAgenticoMock } from '../../test/agenticoMock';
import { draftRevision } from '../../../../shared/draftItems';
import {
  draftKeyId,
  hasDirty,
  markDirty,
  resetSettingsDraftsForTests,
} from '../settings/settingsDrafts';
import { SettingsCloseGuard } from './SettingsCloseGuard';

afterEach(() => {
  cleanup();
  resetSettingsDraftsForTests();
  vi.restoreAllMocks();
});

function unload(): Event {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe('SettingsCloseGuard', () => {
  it('lets a clean window close without asking', () => {
    const mock = installAgenticoMock();
    render(<SettingsCloseGuard />);
    expect(unload().defaultPrevented).toBe(false);
    act(() => mock.emitSettingsCloseRequested());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('holds the close for every dirty workspace and discards only on request', async () => {
    const mock = installAgenticoMock();
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined);
    markDirty(
      { serverKey: 'srv-a', editor: 'workspace-defaults' },
      {},
      { label: 'Workspace defaults on Lab' },
    );
    markDirty(
      { serverKey: 'srv-b', editor: 'workspace-defaults' },
      {},
      { label: 'Workspace defaults on Local' },
    );
    render(<SettingsCloseGuard />);
    expect(unload().defaultPrevented).toBe(true);

    act(() => mock.emitSettingsCloseRequested());
    const dialog = screen.getByRole('dialog', { name: 'Close Settings with unsaved changes?' });
    expect(within(dialog).getByText('Workspace defaults on Lab')).toBeVisible();
    expect(within(dialog).getByText('Workspace defaults on Local')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toHaveFocus();

    const user = userEvent.setup();
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(close).not.toHaveBeenCalled();
    expect(hasDirty()).toBe(true);

    act(() => mock.emitSettingsCloseRequested());
    await user.click(screen.getByRole('button', { name: 'Discard and close' }));
    expect(hasDirty()).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(unload().defaultPrevented).toBe(false);
  });

  it('answers a draft capture with its unsaved forms, by name, after re-reporting them', async () => {
    const mock = installAgenticoMock();
    const key = { serverKey: 'srv-a', editor: 'workspace-defaults' as const };
    markDirty(key, { model: 'secret value' }, { label: 'Workspace defaults on Lab' });
    render(<SettingsCloseGuard />);
    mock.api.reportDraftHolds.mockClear();

    act(() => mock.emitDraftCaptureRequested({ requestId: 'cap-s' }));
    await waitFor(() => expect(mock.api.completeDraftCapture).toHaveBeenCalledOnce());
    expect(mock.api.reportDraftHolds).toHaveBeenCalledOnce();
    expect(mock.api.reportDraftHolds.mock.invocationCallOrder[0]).toBeLessThan(
      mock.api.completeDraftCapture.mock.invocationCallOrder[0]!,
    );
    const id = draftKeyId(key);
    expect(mock.api.completeDraftCapture).toHaveBeenCalledWith({
      requestId: 'cap-s',
      items: [
        {
          id,
          kind: 'configuration-form',
          serverKey: null,
          label: 'Workspace defaults on Lab',
          carried: true,
          revision: await draftRevision({ id, content: { model: 'secret value' } }),
        },
      ],
    });
    expect(JSON.stringify(mock.api.completeDraftCapture.mock.calls)).not.toContain('secret value');
  });

  it('answers a clean window with no items and stops listening on unmount', async () => {
    const mock = installAgenticoMock();
    render(<SettingsCloseGuard />);
    act(() => mock.emitDraftCaptureRequested({ requestId: 'cap-clean' }));
    await waitFor(() =>
      expect(mock.api.completeDraftCapture).toHaveBeenCalledWith({
        requestId: 'cap-clean',
        items: [],
      }),
    );
    cleanup();
    mock.api.completeDraftCapture.mockClear();
    mock.emitDraftCaptureRequested({ requestId: 'late' });
    await Promise.resolve();
    expect(mock.api.completeDraftCapture).not.toHaveBeenCalled();
  });
});
