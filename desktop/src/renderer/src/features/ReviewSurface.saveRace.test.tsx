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
import { ipcError } from '../test/agenticoMock';
import { editors } from '../test/mockMonacoEditor';
import {
  REVIEW_LOOKUP,
  createReviewWorld,
  reviewSession,
  typeInto,
  type ReviewWorld,
} from '../test/reviewSurfaceFixture';
import { LOCAL_RECOVERY_DEBOUNCE_MS } from './reviewDraft/reviewEditStore';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

let world: ReviewWorld;

beforeEach(() => {
  world = createReviewWorld();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

function holdSave() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  world.api.saveReview.mockImplementationOnce(
    () =>
      new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  return {
    resolve: (value: unknown) => act(async () => resolve(value)),
    reject: (error: unknown) => act(async () => reject(error)),
  };
}

function cardOf(text: string): HTMLElement {
  return screen.getByText(text).closest('[role="alert"], [role="status"]') as HTMLElement;
}

describe('ReviewSurface: saves and discards that finish later', () => {
  it('keeps edits typed during Save unsaved against the confirmed revision, caret intact', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    const pending = holdSave();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    expect(world.api.saveReview).toHaveBeenCalledWith(
      expect.objectContaining({ text: '# Plan A', baseRevision: 'rev-1' }),
    );
    typeInto(editor, '# Plan AB');
    await pending.resolve({
      type: 'saved',
      session: { ...reviewSession, text: '# Plan A', draftRevision: 'rev-2' },
    });

    expect(
      await screen.findByText('Saved what you submitted. Your later edits are not saved yet.'),
    ).toBeVisible();
    expect(screen.getByText('Unsaved changes')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    // No remount: the same editor instance keeps the caret.
    expect(editors).toHaveLength(1);
    await waitFor(() => expect(world.disk.text('rev-2')).toBe('# Plan AB'));
    await waitFor(() => expect(world.disk.text('rev-1')).toBeUndefined());
    expect(world.store.latest(REVIEW_LOOKUP)?.key.baseDraftRevision).toBe('rev-2');
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
  });

  it('a save of the whole edit retires exactly its key and leaves the editor in place', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    await waitFor(() => expect(world.disk.text()).toBe('# Plan A'));
    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...reviewSession, text: '# Plan A', draftRevision: 'rev-2' },
    });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Saved to the server.')).toBeVisible();
    await waitFor(() => expect(world.disk.calls).toContain('discard:rev-1'));
    expect(world.disk.files.size).toBe(0);
    expect(world.store.latest(REVIEW_LOOKUP)).toBeNull();
    expect(editors).toHaveLength(1);
  });

  it('a save racing an in-flight write never lets the write revive the saved draft', async () => {
    const { editor } = await world.open();
    vi.useFakeTimers();
    typeInto(editor, '# Plan A');
    world.disk.holdNext();
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS);
    vi.useRealTimers();
    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...reviewSession, text: '# Plan A', draftRevision: 'rev-2' },
    });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Saved to the server.')).toBeVisible();
    // The write finishes after the server save: the removal still comes last.
    world.disk.releaseAll();
    await waitFor(() => expect(world.disk.calls).toEqual(['save:rev-1:# Plan A', 'discard:rev-1']));
    expect(world.disk.files.size).toBe(0);
  });

  it('unexpected returned text keeps the local text and asks for an explicit choice', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    const pending = holdSave();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    typeInto(editor, '# Plan AB');
    await pending.resolve({
      type: 'saved',
      session: { ...reviewSession, text: '# Plan server', draftRevision: 'rev-2' },
    });
    expect(
      await screen.findByRole('region', { name: 'Reconcile stale review draft' }),
    ).toBeVisible();
    expect(screen.getByText('Show the original base draft')).toBeInTheDocument();
    expect(world.store.latest(REVIEW_LOOKUP)?.text).toBe('# Plan AB');
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
  });

  it('a conflict during Save reconciles the latest local text', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    const pending = holdSave();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    typeInto(editor, '# Plan AB');
    world.api.readReview.mockResolvedValue({
      ...reviewSession,
      text: '# Plan theirs',
      draftRevision: 'rev-2',
    });
    await pending.resolve({ type: 'conflict' });
    expect(
      await screen.findByRole('region', { name: 'Reconcile stale review draft' }),
    ).toBeVisible();
    await waitFor(() => expect(world.disk.text()).toBe('# Plan AB'));
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
  });

  it('a failed server save keeps the work recoverable in memory and on disk', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    const pending = holdSave();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    await pending.reject(ipcError('E_INTERNAL', 'the server refused the draft'));
    expect(await screen.findByText('Save failed')).toBeVisible();
    await waitFor(() => expect(world.disk.text()).toBe('# Plan A'));
    expect(world.store.latest(REVIEW_LOOKUP)?.text).toBe('# Plan A');
    expect(screen.getByText('Unsaved changes')).toBeVisible();
  });

  it('a failed cleanup after a server save is retried locally without saving again', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    await waitFor(() => expect(world.disk.text()).toBe('# Plan A'));
    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...reviewSession, text: '# Plan A', draftRevision: 'rev-2' },
    });
    world.disk.failNext(ipcError('E_INTERNAL', 'The disk is full.'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    const caption = 'Saved, but the local recovery copy could not be removed.';
    await screen.findByText(caption);
    await userEvent.setup().click(within(cardOf(caption)).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(caption)).toBeNull());
    expect(world.disk.files.size).toBe(0);
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
  });

  it('discarding a recovered draft during an in-flight write leaves nothing a fresh read revives', async () => {
    world.disk.seed('# Plan recovered');
    const first = await world.open(world.store, 'Recovered unsaved draft loaded.');
    vi.useFakeTimers();
    typeInto(first.editor, '# Plan recovered!');
    world.disk.holdNext();
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS);
    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Discard recovered draft' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'Discard recovered draft',
      }),
    );
    expect(await screen.findByText('Saved draft')).toBeVisible();
    first.unmount();

    // Reopening reads the disk only after the queued removal finishes.
    render(world.surface());
    world.disk.releaseAll();
    expect(await screen.findByText('Server draft loaded.')).toBeVisible();
    expect(world.disk.files.size).toBe(0);
    expect(world.disk.calls).toEqual(['save:rev-1:# Plan recovered!', 'discard:rev-1']);
  });

  it('reverting to the server text removes a written copy; a decision then has nothing to revive', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    await waitFor(() => expect(world.disk.text()).toBe('# Plan A'));
    typeInto(editor, '# Plan');
    await waitFor(() => expect(world.disk.files.size).toBe(0));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    world.api.decideReview.mockResolvedValueOnce({ type: 'decided', result: 'Approved.' });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByText('Approved.');
    expect(world.store.latest(REVIEW_LOOKUP)).toBeNull();
    expect(world.disk.files.size).toBe(0);
    expect(world.api.saveReview).not.toHaveBeenCalled();
  });
});
