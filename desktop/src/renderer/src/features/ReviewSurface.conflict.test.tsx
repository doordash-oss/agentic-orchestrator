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
  newReviewEditStore,
  reviewSession,
  typeInto,
  type ReviewWorld,
} from '../test/reviewSurfaceFixture';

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

const theirs = { ...reviewSession, text: '# Plan theirs', draftRevision: 'rev-2' };

/** Opens with a local copy on the original base while the server moved on. */
async function openStale(): Promise<void> {
  world.disk.seed('# Plan mine');
  world.api.openReview.mockResolvedValue(theirs);
  world.api.readReview.mockResolvedValue(theirs);
  render(world.surface());
  await screen.findByRole('region', { name: 'Reconcile stale review draft' });
}

const strip = () => screen.getByRole('region', { name: 'Review decision' });

describe('ReviewSurface: comparing a stale draft', () => {
  it('labels both versions and explains each choice before anything is written', async () => {
    await openStale();
    const comparison = screen.getByRole('region', { name: 'Reconcile stale review draft' });
    expect(within(comparison).getByText('Current server draft')).toBeVisible();
    expect(within(comparison).getByText('Your local draft')).toBeVisible();
    expect(
      within(comparison).getByRole('button', { name: 'Replace server' }),
    ).toHaveAccessibleDescription(
      'Saves your text over the server draft, after you confirm. Decide separately.',
    );
    expect(world.api.saveReview).not.toHaveBeenCalled();
  });

  it('Cancel resumes editing with Compare visible; Save, its shortcut and decisions stay blocked', async () => {
    await openStale();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Compare to server' })).toBeVisible();
    expect(within(strip()).getByRole('button', { name: 'Save draft' })).toBeDisabled();
    expect(within(strip()).getByRole('button', { name: 'Iterate' })).toBeDisabled();
    expect(within(strip()).getByRole('button', { name: 'Approve' })).toBeDisabled();
    await user.keyboard('{Control>}s{/Control}');
    expect(world.api.saveReview).not.toHaveBeenCalled();
    // The conflict and its comparison come back on demand.
    await user.click(screen.getByRole('button', { name: 'Compare to server' }));
    expect(screen.getByRole('region', { name: 'Reconcile stale review draft' })).toBeVisible();
  });

  it('Keep mine edits on without writing; the first Save confirms the overwrite, later saves do not', async () => {
    await openStale();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(world.api.saveReview).not.toHaveBeenCalled();
    const editor = editors[editors.length - 1]!;
    expect(editor.getValue()).toBe('# Plan mine');

    // The first save, even by keyboard, asks before replacing the newer draft.
    await user.keyboard('{Control>}s{/Control}');
    const dialog = screen.getByRole('alertdialog', { name: 'Save over the newer server draft?' });
    expect(within(dialog).getByLabelText('Server text that will be replaced')).toHaveTextContent(
      '# Plan theirs',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(world.api.saveReview).not.toHaveBeenCalled();

    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...theirs, text: '# Plan mine', draftRevision: 'rev-3' },
    });
    await user.click(within(strip()).getByRole('button', { name: 'Save draft' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Save and replace' }),
    );
    await screen.findByText('Saved to the server.');
    expect(world.api.saveReview).toHaveBeenCalledWith({
      featureId: reviewSession.featureId,
      reviewId: reviewSession.reviewId,
      baseRevision: 'rev-2',
      text: '# Plan mine',
    });
    // The original base copy goes only after the save succeeded.
    await waitFor(() => expect(world.disk.text('rev-1')).toBeUndefined());

    typeInto(editor, '# Plan mine again');
    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...theirs, text: '# Plan mine again', draftRevision: 'rev-4' },
    });
    await user.click(within(strip()).getByRole('button', { name: 'Save draft' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(world.api.saveReview).toHaveBeenCalledTimes(2));
  });

  it('carries Keep mine through a detour, but a full restart compares again from the original base', async () => {
    await openStale();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Keep mine' }));
    const editor = editors[editors.length - 1]!;
    typeInto(editor, '# Plan mine, more');
    cleanup();

    // A same-session detour: no comparison, editing continues.
    render(world.surface());
    expect(
      await screen.findByText(
        'Your text is kept against the newer server draft. Saving replaces it.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Reconcile stale review draft' })).toBeNull();
    await waitFor(() => expect(world.disk.text('rev-1')).toBe('# Plan mine, more'));
    cleanup();

    // A full restart: only the disk copy, still on its original base.
    render(world.surface(newReviewEditStore()));
    expect(
      await screen.findByRole('region', { name: 'Reconcile stale review draft' }),
    ).toBeVisible();
  });

  it('Take server draft confirms the exact local text, then retires its copy without writing', async () => {
    await openStale();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Take server draft' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Take the server draft?' });
    expect(within(dialog).getByText('phase-plan.md')).toBeVisible();
    expect(within(dialog).getByLabelText('Local text that will be removed')).toHaveTextContent(
      '# Plan mine',
    );
    // Escape keeps both versions.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(world.disk.text('rev-1')).toBe('# Plan mine');
    await user.click(screen.getByRole('button', { name: 'Take server draft' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Take server draft' }),
    );
    await waitFor(() => expect(world.disk.text('rev-1')).toBeUndefined());
    expect(world.api.saveReview).not.toHaveBeenCalled();
    expect(screen.getByText('Saved draft')).toBeVisible();
  });

  it('Replace server confirms, saves the displayed text once, and still needs a decision', async () => {
    await openStale();
    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...theirs, text: '# Plan mine', draftRevision: 'rev-3' },
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Replace server' }));
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'Replace the server draft?' })).getByRole(
        'button',
        { name: 'Replace server' },
      ),
    );
    expect(
      await screen.findByText(
        'Your text replaced the server draft. It is saved and still needs a decision.',
      ),
    ).toBeVisible();
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
    expect(world.api.saveReview).toHaveBeenCalledWith(
      expect.objectContaining({ baseRevision: 'rev-2', text: '# Plan mine' }),
    );
    expect(world.api.decideReview).not.toHaveBeenCalled();
  });

  it('a second conflict refreshes the comparison and asks again', async () => {
    await openStale();
    const newer = { ...theirs, text: '# Plan newer', draftRevision: 'rev-5' };
    world.api.saveReview.mockResolvedValueOnce({ type: 'conflict' });
    world.api.readReview.mockResolvedValue(newer);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Replace server' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Replace server' }),
    );
    expect(
      await screen.findByText('The server draft changed again. Compare and choose again.'),
    ).toBeVisible();
    expect(screen.getByRole('region', { name: 'Reconcile stale review draft' })).toBeVisible();
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh keeps the local text safe, blocks stale choices and offers Retry', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    world.api.saveReview.mockResolvedValueOnce({ type: 'conflict' });
    world.api.readReview.mockRejectedValueOnce(ipcError('E_REQUEST_TIMEOUT', 'timed out'));
    const user = userEvent.setup();
    await user.click(within(strip()).getByRole('button', { name: 'Save draft' }));
    const failure = await screen.findByText(
      'Couldn’t load the current server draft. Your text is safe here.',
    );
    expect(screen.getByRole('button', { name: 'Take server draft' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Replace server' })).toBeDisabled();
    world.api.readReview.mockResolvedValueOnce(theirs);
    await user.click(
      within(failure.closest('[role="alert"]') as HTMLElement).getByRole('button', {
        name: 'Retry',
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Take server draft' })).toBeEnabled(),
    );
    expect(world.store.latest(REVIEW_LOOKUP)?.text).toBe('# Plan A');
  });

  it('consent ends when the compared text changes', async () => {
    await openStale();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Keep mine' }));
    await userEvent.setup().click(within(strip()).getByRole('button', { name: 'Save draft' }));
    expect(screen.getByRole('alertdialog')).toBeVisible();
    typeInto(editors[editors.length - 1]!, '# Plan mine, changed');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('The text changed, so nothing was done. Choose again.')).toBeVisible();
    expect(world.api.saveReview).not.toHaveBeenCalled();
  });

  it('a save whose reply was lost checks the server draft before offering another write', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    world.api.saveReview.mockRejectedValueOnce(ipcError('E_REQUEST_TIMEOUT', 'timed out'));
    world.api.readReview.mockResolvedValueOnce({
      ...reviewSession,
      text: '# Plan A',
      draftRevision: 'rev-2',
    });
    await userEvent.setup().click(within(strip()).getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Saved to the server.')).toBeVisible();
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
  });
});

describe('ReviewSurface: saving and validating', () => {
  it('invalidates eligibility on every edit and accepts only the answer for the text on screen', async () => {
    const { editor } = await world.open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    let answerOld!: (value: unknown) => void;
    world.api.validateReview.mockImplementationOnce(
      () => new Promise((resolve) => (answerOld = resolve)),
    );
    typeInto(editor, '# Plan B');
    // Approve goes at once, before any answer.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await waitFor(() => expect(world.api.validateReview).toHaveBeenCalledTimes(2));
    world.api.validateReview.mockResolvedValueOnce({
      applicable: true,
      valid: false,
      revision: 'rev-1',
      findings: [{ code: 'x', message: 'Needs a title.' }],
    });
    typeInto(editor, '# Plan C');
    await screen.findByText(/^1 issue\.?$/);
    // The late answer for "# Plan B" does not replace the current one.
    await act(async () =>
      answerOld({ applicable: true, valid: true, revision: 'rev-1', findings: [] }),
    );
    expect(screen.getByText(/^1 issue\.?$/)).toBeVisible();
  });

  it('dispatches Save once for a double click and ignores repeated or composing shortcuts', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan A');
    let finish!: (value: unknown) => void;
    world.api.saveReview.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const save = within(strip()).getByRole('button', { name: 'Save draft' });
    act(() => {
      save.click();
      save.click();
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, repeat: true }));
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
    await act(async () =>
      finish({
        type: 'saved',
        session: { ...reviewSession, text: '# Plan A', draftRevision: 'rev-2' },
      }),
    );
    typeInto(editor, '# Plan AB');
    const pane = screen.getByRole('region', { name: 'Editor' });
    pane.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    expect(world.api.saveReview).toHaveBeenCalledTimes(1);
    pane.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
});

describe('ReviewSurface: deciding once', () => {
  it('sends Approve once, holds the text read-only meanwhile and refreshes the owner', async () => {
    await world.open();
    const editor = editors[editors.length - 1]!;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    let finish!: (value: unknown) => void;
    world.api.decideReview.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const approve = screen.getByRole('button', { name: 'Approve' });
    act(() => {
      approve.click();
      approve.click();
    });
    expect(world.api.decideReview).toHaveBeenCalledTimes(1);
    expect(world.api.decideReview).toHaveBeenCalledWith({
      featureId: reviewSession.featureId,
      reviewId: 'phase-plan',
      baseRevision: 'rev-1',
      decision: 'proceed',
    });
    expect(editor.updateOptions).toHaveBeenCalledWith({ readOnly: true });
    await act(async () => finish({ type: 'saved', result: 'Approved.' }));
    expect(await screen.findByText('Approved.')).toBeVisible();
    expect(world.onResolved).toHaveBeenCalledTimes(1);
    expect(world.api.saveReview).not.toHaveBeenCalled();
  });

  it('a definite refusal restores editing for the same review', async () => {
    await world.open();
    const editor = editors[editors.length - 1]!;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Iterate' })).toBeEnabled());
    world.api.decideReview.mockRejectedValueOnce(ipcError('forbidden', 'Not allowed.'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Iterate' }));
    expect(await screen.findByText('Iterate was refused')).toBeVisible();
    expect(editor.updateOptions).toHaveBeenLastCalledWith({ readOnly: false });
    expect(world.api.readReview).not.toHaveBeenCalled();
  });

  it('a decision on a changed revision compares and only offers to open the latest', async () => {
    await world.open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    world.api.decideReview.mockResolvedValueOnce({ type: 'conflict' });
    world.api.readReview.mockResolvedValueOnce(theirs);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const comparison = await screen.findByRole('region', { name: 'Compare drafts' });
    expect(within(comparison).getByText('Version you decided on')).toBeVisible();
    expect(within(comparison).queryByRole('button', { name: 'Replace server' })).toBeNull();
    await user.click(within(comparison).getByRole('button', { name: 'Open the latest' }));
    expect(
      screen.getByText('The latest server draft is open. Decide again when ready.'),
    ).toBeVisible();
    expect(world.api.decideReview).toHaveBeenCalledTimes(1);
  });

  it('a lost reply checks the review, never replays, and warns before an explicit resend', async () => {
    await world.open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    world.api.decideReview.mockRejectedValueOnce(ipcError('E_REQUEST_TIMEOUT', 'timed out'));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(
      await screen.findByText(
        'The review is still waiting, so the decision was not recorded. You can decide again.',
      ),
    ).toBeVisible();
    expect(world.api.decideReview).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Approve again?' });
    world.api.decideReview.mockResolvedValueOnce({ type: 'saved', result: 'Approved.' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved.')).toBeVisible();
    expect(world.api.decideReview).toHaveBeenCalledTimes(2);
  });

  it('a lost reply for a review that is gone settles without sending again', async () => {
    await world.open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Iterate' })).toBeEnabled());
    world.api.decideReview.mockRejectedValueOnce(ipcError('E_REQUEST_TIMEOUT', 'timed out'));
    world.api.readReview.mockRejectedValueOnce(ipcError('conflict', 'not paused on a review'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Iterate' }));
    expect(
      await screen.findByText('The review is no longer waiting, so the decision was recorded.'),
    ).toBeVisible();
    expect(world.onResolved).toHaveBeenCalledTimes(1);
    expect(world.api.decideReview).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh after an accepted decision offers a status check, not another decision', async () => {
    await world.open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    world.api.decideReview.mockResolvedValueOnce({ type: 'saved', result: 'Approved.' });
    world.onResolved.mockRejectedValueOnce(new Error('offline'));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const check = await screen.findByRole('button', { name: 'Check status' });
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await user.click(check);
    expect(world.onResolved).toHaveBeenCalledTimes(2);
    expect(world.api.decideReview).toHaveBeenCalledTimes(1);
  });
});
