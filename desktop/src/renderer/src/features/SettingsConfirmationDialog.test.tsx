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

import { act, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installAgenticoMock } from '../test/agenticoMock';
import { SettingsConfirmationDialog } from './SettingsConfirmationDialog';

const NOTE = 'A request is waiting. Find it in the inbox when you finish here.';

describe('SettingsConfirmationDialog and notification clicks', () => {
  it('tells main while a confirmation is in front and clears it when the last one closes', () => {
    const mock = installAgenticoMock();
    const view = render(
      <SettingsConfirmationDialog ariaLabel="Outer" onCancel={() => {}}>
        <button type="button">Keep</button>
      </SettingsConfirmationDialog>,
    );
    expect(mock.api.publishSettingsBlocking).toHaveBeenLastCalledWith({ blocking: true });
    view.unmount();
    expect(mock.api.publishSettingsBlocking).toHaveBeenLastCalledWith({ blocking: false });
  });

  it('acknowledges a held-back click inside the innermost confirmation only, keeping focus', () => {
    const mock = installAgenticoMock();
    render(
      <>
        <SettingsConfirmationDialog ariaLabel="Outer" onCancel={() => {}}>
          <button type="button">Outer action</button>
        </SettingsConfirmationDialog>
        <SettingsConfirmationDialog ariaLabel="Inner" onCancel={() => {}}>
          <button type="button" data-autofocus>
            Cancel
          </button>
        </SettingsConfirmationDialog>
      </>,
    );
    const inner = screen.getByRole('dialog', { name: 'Inner' });
    const cancel = within(inner).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    expect(mock.api.publishSettingsBlocking).toHaveBeenCalledTimes(1);

    act(() => mock.emitAttentionClick({ type: 'blocked' }));

    expect(within(inner).getByRole('status')).toHaveTextContent(NOTE);
    expect(within(screen.getByRole('dialog', { name: 'Outer' })).queryByText(NOTE)).toBeNull();
    expect(cancel).toHaveFocus();
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
  });
});
