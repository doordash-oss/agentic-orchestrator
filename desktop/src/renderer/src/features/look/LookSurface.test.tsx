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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Look } from '../../../../shared/ipc';
import { SessionNavigation, SessionNavigationContext } from '../../navigation/sessionNavigation';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { LookSurface } from './LookSurface';

const FEATURE_ID = 'abcd1234ef567890';
const LOOK: Look = {
  featureId: FEATURE_ID,
  runNumber: 1,
  state: 'ready',
  round: 1,
  screens: [
    { id: 'plan', name: 'Plan' },
    { id: 'helm', name: 'At the helm' },
  ],
  options: [
    { id: 'A', summary: 'Map first.' },
    { id: 'B', summary: 'One clear answer.' },
    { id: 'C', summary: 'A timeline.' },
  ],
};
const PICTURE = { url: 'data:image/png;base64,iVBORw0KGgo=', width: 786, height: 1704 };

let readLook: ReturnType<typeof vi.fn>;
let readLookImage: ReturnType<typeof vi.fn>;
let decideLook: ReturnType<typeof vi.fn>;

beforeEach(() => {
  const api = installAgenticoMock().api as unknown as Record<string, ReturnType<typeof vi.fn>>;
  readLook = api['readLook']!.mockResolvedValue(LOOK);
  readLookImage = api['readLookImage']!.mockResolvedValue(PICTURE);
  decideLook = api['decideLook']!.mockResolvedValue({ type: 'saved' });
});

afterEach(cleanup);

function renderLook(navigation = new SessionNavigation()) {
  const onDecided = vi.fn();
  const onResolved = vi.fn(() => Promise.resolve());
  const surface = (workSeconds: number) => (
    <SessionNavigationContext.Provider value={navigation}>
      <LookSurface
        serverKey="local"
        featureId={FEATURE_ID}
        workSeconds={workSeconds}
        onDecided={onDecided}
        onResolved={onResolved}
      />
    </SessionNavigationContext.Provider>
  );
  const view = render(surface(60));
  return {
    ...view,
    navigation,
    onDecided,
    onResolved,
    user: userEvent.setup(),
    /** The feature was refreshed; the run has worked this long now. */
    refresh: (workSeconds: number) => act(async () => view.rerender(surface(workSeconds))),
  };
}

const notes = () => screen.getByRole('textbox', { name: 'Anything to change?' });
const button = (name: string) => screen.getByRole('button', { name });

describe('LookSurface', () => {
  it('shows every picture, takes one choice and sends it once with the notes', async () => {
    const { user, onDecided, onResolved } = renderLook();
    expect(await screen.findAllByRole('img')).toHaveLength(6);
    expect(screen.getByRole('img', { name: 'At the helm, option C' })).toBeVisible();
    expect(screen.queryByText(/^Round/)).toBeNull();
    expect(button('Use this look')).toBeDisabled();

    await user.click(within(screen.getByRole('radiogroup')).getByRole('radio', { name: /^B/ }));
    await user.type(notes(), ' Less orange. ');
    let settle: (value: unknown) => void = () => undefined;
    decideLook.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    await user.dblClick(button('Use this look'));
    expect(button('Make another round')).toBeDisabled();
    settle({ type: 'saved' });

    await waitFor(() => expect(onResolved).toHaveBeenCalled());
    expect(decideLook.mock.calls).toEqual([
      [{ featureId: FEATURE_ID, round: 1, decision: 'pick', option: 'B', notes: 'Less orange.' }],
    ]);
    expect(onDecided).toHaveBeenCalledWith('Look B picked. The design comes next.');
  });

  it('asks for another round without a choice', async () => {
    const { user } = renderLook();
    await user.type(await screen.findByRole('textbox'), 'Warmer.');
    await user.click(button('Make another round'));
    expect(decideLook).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      round: 1,
      decision: 'another_round',
      notes: 'Warmer.',
    });
  });

  it('confirms before continuing without a look', async () => {
    const { user } = renderLook();
    await screen.findByRole('radiogroup');
    await user.click(button('Continue without a look'));
    const dialog = screen.getByRole('alertdialog', { name: 'Continue without a look?' });
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(decideLook).not.toHaveBeenCalled();

    await user.click(button('Continue without a look'));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'Continue without a look',
      }),
    );
    expect(decideLook).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      round: 1,
      decision: 'skip',
    });
  });

  it('keeps unsent notes and the choice when the reader leaves and comes back', async () => {
    const first = renderLook();
    await first.user.click(await screen.findByRole('radio', { name: /^C/ }));
    await first.user.type(notes(), 'Less orange.');
    first.unmount();
    renderLook(first.navigation);
    expect(await screen.findByRole('radio', { name: /^C/ })).toBeChecked();
    expect(notes()).toHaveValue('Less orange.');
  });

  it('preselects the earlier pick after a rewind and says so', async () => {
    readLook.mockResolvedValue({ ...LOOK, round: 2, option: 'A', notes: 'Keep the map.' });
    renderLook();
    expect(await screen.findByRole('radio', { name: /^A/ })).toBeChecked();
    expect(screen.getByText('You picked A earlier. Keep it or choose again.')).toBeVisible();
    expect(screen.getByText('Round 2')).toBeVisible();
    expect(notes()).toHaveValue('Keep the map.');
  });

  it('moves to a newer round on a conflict, explains it and keeps the notes', async () => {
    const { user, onResolved } = renderLook();
    await user.click(await screen.findByRole('radio', { name: /^B/ }));
    await user.type(notes(), 'Less orange.');
    decideLook.mockResolvedValue({ type: 'conflict' });
    readLook.mockResolvedValue({ ...LOOK, round: 2 });
    await user.click(button('Use this look'));

    expect(await screen.findByText(/Round 2 replaced the one you were looking at/)).toBeVisible();
    expect(onResolved).toHaveBeenCalled();
    expect(notes()).toHaveValue('Less orange.');
    expect(screen.getByRole('radio', { name: /^B/ })).not.toBeChecked();
    expect(readLookImage).toHaveBeenLastCalledWith(expect.objectContaining({ round: 2 }));
  });

  it('shows the error and refreshes when the round can’t be read after a conflict', async () => {
    const { user, onDecided, onResolved } = renderLook();
    await user.click(await screen.findByRole('radio', { name: /^B/ }));
    await user.type(notes(), 'Less orange.');
    decideLook.mockResolvedValue({ type: 'conflict' });
    readLook.mockRejectedValueOnce(
      ipcError('E_HTTP_REJECTED', 'The runtime rejected the request.'),
    );
    await user.click(button('Use this look'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The mockups couldn’t be loaded again',
    );
    expect(screen.getByText('That didn’t go through. Your notes are still here.')).toBeVisible();
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onDecided).not.toHaveBeenCalled();
    expect(notes()).toHaveValue('Less orange.');

    readLook.mockResolvedValue({ ...LOOK, round: 2 });
    await user.click(button('Try again'));
    expect(await screen.findByText(/Round 2 replaced the one you were looking at/)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads the round again only when the run has worked, and keeps notes and focus', async () => {
    const { user, refresh } = renderLook();
    await user.click(await screen.findByRole('radio', { name: /^B/ }));
    await user.type(notes(), 'Less orange.');
    await refresh(60);
    expect(readLook).toHaveBeenCalledTimes(1);

    let settle: (value: Look) => void = () => undefined;
    readLook.mockReturnValue(new Promise<Look>((resolve) => (settle = resolve)));
    await refresh(400);
    expect(readLook).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Loading the mockups…')).toBeNull();
    await user.type(notes(), ' Bigger map.');
    await act(async () => settle({ ...LOOK, round: 2 }));

    expect(screen.getByText('Round 2')).toBeVisible();
    expect(screen.getByText(/Round 2 replaced the one you were looking at/)).toBeVisible();
    expect(notes()).toHaveValue('Less orange. Bigger map.');
    expect(notes()).toHaveFocus();
    expect(screen.getByRole('radio', { name: /^B/ })).not.toBeChecked();
    expect(button('Use this look')).toBeDisabled();
    expect(readLook).toHaveBeenCalledTimes(2);
  });

  it('closes the large view when its round is replaced', async () => {
    const { user, refresh } = renderLook();
    await user.click(await screen.findByRole('button', { name: 'Open Plan, option A' }));
    readLook.mockResolvedValue({ ...LOOK, round: 2, screens: [{ id: 'log', name: 'Log' }] });
    await refresh(400);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('comes back from a round that was still being made, pictures included', async () => {
    readLook.mockResolvedValue({ ...LOOK, state: 'making', round: 2, screens: [], options: [] });
    const { refresh } = renderLook();
    expect(await screen.findByText(/This is no longer waiting for you/)).toBeVisible();
    readLook.mockResolvedValue({ ...LOOK, round: 2 });
    await refresh(400);
    expect(await screen.findAllByRole('img')).toHaveLength(6);
    expect(screen.queryByText(/This is no longer waiting for you/)).toBeNull();
    expect(button('Make another round')).toBeEnabled();
    expect(readLookImage).toHaveBeenCalledTimes(6);
  });

  it('never lets an older answer replace a newer round', async () => {
    const { refresh } = renderLook();
    await screen.findByRole('radiogroup');
    let settleOld: (value: Look) => void = () => undefined;
    readLook.mockReturnValueOnce(new Promise<Look>((resolve) => (settleOld = resolve)));
    await refresh(400);
    readLook.mockResolvedValue({ ...LOOK, round: 3 });
    await refresh(800);
    expect(await screen.findByText('Round 3')).toBeVisible();
    await act(async () => settleOld({ ...LOOK, round: 2 }));
    expect(screen.getByText('Round 3')).toBeVisible();
  });

  it('says so when the look was decided somewhere else', async () => {
    const { user, onDecided } = renderLook();
    await user.click(await screen.findByRole('radio', { name: /^B/ }));
    decideLook.mockResolvedValue({ type: 'conflict' });
    readLook.mockResolvedValue({ ...LOOK, state: 'picked', option: 'A' });
    await user.click(button('Use this look'));
    await waitFor(() =>
      expect(onDecided).toHaveBeenCalledWith('This was already decided somewhere else.'),
    );
    expect(button('Use this look')).toBeDisabled();
  });

  it('keeps the notes and lets the reader try again after a server error', async () => {
    const { user, onDecided } = renderLook();
    await user.click(await screen.findByRole('radio', { name: /^B/ }));
    await user.type(notes(), 'Less orange.');
    decideLook.mockRejectedValueOnce(
      ipcError('E_HTTP_REJECTED', 'The runtime rejected the request.'),
    );
    await user.click(button('Use this look'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your notes are still here.');
    expect(onDecided).not.toHaveBeenCalled();
    expect(notes()).toHaveValue('Less orange.');
    await user.click(button('Use this look'));
    await waitFor(() => expect(onDecided).toHaveBeenCalled());
  });

  it('retries the round and single pictures that could not be loaded', async () => {
    readLook.mockRejectedValueOnce(
      ipcError('E_HTTP_REJECTED', 'The runtime rejected the request.'),
    );
    readLookImage.mockRejectedValueOnce(new Error('gone'));
    const { user } = renderLook();
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await user.click(await screen.findByRole('button', { name: 'Try again: Plan, option A' }));
    expect(await screen.findByRole('img', { name: 'Plan, option A' })).toBeVisible();
    expect(readLookImage).toHaveBeenCalledTimes(7);
  });

  it('opens a picture large, compares with the arrow keys and returns focus', async () => {
    const { user } = renderLook();
    const opener = await screen.findByRole('button', { name: 'Open Plan, option A' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Mockup' });
    const shown = (name: string) =>
      expect(within(dialog).getByRole('img', { name })).toBeInTheDocument();
    shown('Plan, option A');
    await user.keyboard('{ArrowRight}');
    shown('At the helm, option A');
    await user.keyboard('{ArrowDown}');
    shown('At the helm, option B');
    await user.keyboard('{ArrowRight}{ArrowLeft}{ArrowUp}');
    shown('Plan, option A');
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());

    await user.click(opener);
    await user.click(button('Choose A'));
    expect(screen.getByRole('radio', { name: /^A/ })).toBeChecked();
  });
});
