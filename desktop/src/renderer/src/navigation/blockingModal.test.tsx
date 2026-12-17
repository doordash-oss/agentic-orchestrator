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

import { act, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { useBlockingModalOpen } from './blockingModal';

function Probe() {
  const open = useBlockingModalOpen();
  const [modal, setModal] = useState<'none' | 'modal' | 'plain'>('none');
  return (
    <div>
      <output aria-label="modal state">{open ? 'blocked' : 'free'}</output>
      <button type="button" onClick={() => setModal('modal')}>
        modal
      </button>
      <button type="button" onClick={() => setModal('plain')}>
        plain
      </button>
      <button type="button" onClick={() => setModal('none')}>
        none
      </button>
      {modal === 'modal' ? <div role="dialog" aria-modal="true" aria-label="Sheet" /> : null}
      {modal === 'plain' ? <div role="dialog" aria-label="Popover" /> : null}
    </div>
  );
}

const flush = () => act(async () => await Promise.resolve());

describe('useBlockingModalOpen', () => {
  it('follows a modal dialog opening and closing, ignoring non-modal dialogs', async () => {
    render(<Probe />);
    const state = screen.getByRole('status', { hidden: true, name: 'modal state' });
    expect(state.textContent).toBe('free');

    act(() => screen.getByRole('button', { name: 'plain' }).click());
    await flush();
    expect(state.textContent).toBe('free');

    act(() => screen.getByRole('button', { name: 'modal' }).click());
    await flush();
    expect(state.textContent).toBe('blocked');

    act(() => screen.getByRole('button', { name: 'none' }).click());
    await flush();
    expect(state.textContent).toBe('free');
  });

  it('notices aria-modal toggled on an existing dialog', async () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    render(<Probe />);
    const state = screen.getByRole('status', { hidden: true, name: 'modal state' });
    expect(state.textContent).toBe('free');
    act(() => dialog.setAttribute('aria-modal', 'true'));
    await flush();
    expect(state.textContent).toBe('blocked');
    dialog.remove();
    await flush();
    expect(state.textContent).toBe('free');
  });
});
