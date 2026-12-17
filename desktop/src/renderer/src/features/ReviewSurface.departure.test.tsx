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

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editors } from '../test/mockMonacoEditor';
import {
  FEATURE_ID,
  REVIEW_LOOKUP,
  connectionFor,
  createReviewWorld,
  newReviewEditStore,
  reviewSession,
  typeInto,
  type ReviewWorld,
} from '../test/reviewSurfaceFixture';
import { dispatchMediaChange } from '../test/setup';
import { setDocumentWidth } from '../test/reviewSurfaceFixture';
import { REVIEW_VIEW_SLOT } from './ReviewSurface';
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
  dispatchMediaChange('(max-width: 900px)', false);
});

describe('ReviewSurface: leaving on the final keystroke', () => {
  it('captures the last character in memory and writes it on departure, never saving remotely', async () => {
    const { editor, unmount } = await world.open();
    vi.useFakeTimers();
    typeInto(editor, '# Plan!');
    unmount();
    expect(world.store.latest(REVIEW_LOOKUP)?.text).toBe('# Plan!');
    await vi.advanceTimersByTimeAsync(0);
    expect(world.disk.text()).toBe('# Plan!');
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS * 2);
    expect(world.disk.calls).toEqual(['save:rev-1:# Plan!']);
    expect(world.api.saveReview).not.toHaveBeenCalled();
  });

  it('keeps the ordinary delayed recovery while the review stays open', async () => {
    const { editor } = await world.open();
    vi.useFakeTimers();
    typeInto(editor, '# Plan!');
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS - 1);
    expect(world.disk.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(world.disk.calls).toEqual(['save:rev-1:# Plan!']);
  });

  it('leaving just before the debounce expires writes once, with the last character', async () => {
    const { editor, unmount } = await world.open();
    vi.useFakeTimers();
    typeInto(editor, '# Plan A');
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS - 1);
    typeInto(editor, '# Plan AB');
    unmount();
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS * 2);
    expect(world.disk.calls).toEqual(['save:rev-1:# Plan AB']);
  });

  it('leaving during a write lands the last character after it; an immediate return prefers memory', async () => {
    const first = await world.open();
    vi.useFakeTimers();
    typeInto(first.editor, '# Plan 1');
    world.disk.holdNext();
    await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_DEBOUNCE_MS);
    typeInto(first.editor, '# Plan 12');
    first.unmount();
    vi.useRealTimers();

    world.api.loadLocalReviewDraft.mockClear();
    const second = await world.open(world.store, 'Unsaved changes restored.');
    expect(second.editor.getValue()).toBe('# Plan 12');
    expect(world.api.loadLocalReviewDraft).not.toHaveBeenCalled();
    expect(screen.getByText('Unsaved changes')).toBeVisible();

    world.disk.releaseAll();
    await waitFor(() => expect(world.disk.text()).toBe('# Plan 12'));
    expect(world.disk.calls).toEqual(['save:rev-1:# Plan 1', 'save:rev-1:# Plan 12']);
  });

  it('a reload resumes the handed-off edit; without a handoff, the completed disk copy', async () => {
    const { editor, unmount } = await world.open();
    typeInto(editor, '# Plan!');
    unmount();
    await waitFor(() => expect(world.disk.text()).toBe('# Plan!'));

    const handedOff = newReviewEditStore();
    handedOff.importEdits(world.store.exportEdits());
    const resumed = await world.open(handedOff, 'Unsaved changes restored.');
    expect(resumed.editor.getValue()).toBe('# Plan!');
    resumed.unmount();

    const cold = await world.open(newReviewEditStore(), 'Recovered unsaved draft loaded.');
    expect(cold.editor.getValue()).toBe('# Plan!');
  });

  it('switching servers keeps each server’s edit to itself', async () => {
    const onA = await world.open();
    typeInto(onA.editor, '# Plan on A');
    onA.unmount();

    world.api.getConnectionStatus.mockResolvedValue(connectionFor('server-b'));
    const onB = await world.open();
    expect(onB.editor.getValue()).toBe('# Plan');
    onB.unmount();

    world.api.getConnectionStatus.mockResolvedValue(connectionFor('server-a'));
    const back = await world.open(world.store, 'Unsaved changes restored.');
    expect(back.editor.getValue()).toBe('# Plan on A');
  });

  it('revalidates the revision: an edit against an older revision goes to reconciliation', async () => {
    const { editor, unmount } = await world.open();
    typeInto(editor, '# Plan mine');
    unmount();
    world.api.openReview.mockResolvedValue({
      ...reviewSession,
      text: '# Plan theirs',
      draftRevision: 'rev-2',
    });
    render(world.surface());
    expect(
      await screen.findByText('Your unsaved draft needs reconciliation with a newer server draft.'),
    ).toBeVisible();
    for (const name of ['Take server draft', 'Keep mine', 'Replace server', 'Cancel']) {
      expect(screen.getByRole('button', { name })).toBeVisible();
    }
  });
});

describe('ReviewSurface: returning to the same view', () => {
  it('restores the selection with its direction and the paragraph being read', async () => {
    const { editor, unmount } = await world.open();
    act(() => {
      editor.select({
        selectionStartLineNumber: 3,
        selectionStartColumn: 5,
        positionLineNumber: 1,
        positionColumn: 2,
      });
      editor.scroll(40);
    });
    unmount();
    expect(
      world.navigation.recallView(
        'server-a',
        { kind: 'feature', featureId: FEATURE_ID },
        REVIEW_VIEW_SLOT,
      ),
    ).toMatchObject({
      reviewId: 'phase-plan',
      draftRevision: 'rev-1',
      view: 'edit',
      editorTopLine: 3,
    });

    const back = await world.open();
    expect(back.editor.setSelection).toHaveBeenCalledWith({
      selectionStartLineNumber: 3,
      selectionStartColumn: 5,
      positionLineNumber: 1,
      positionColumn: 2,
    });
    expect(back.editor.setScrollTop).toHaveBeenCalledWith(40);
  });

  it('restores Preview with its scroll, and the editor host forwards focus into the editor', async () => {
    const { editor, unmount } = await world.open();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByLabelText('Sanitized Markdown preview');
    expect(preview).toHaveAttribute('tabindex', '0');
    preview.scrollTop = 120;
    act(() => {
      preview.dispatchEvent(new Event('scroll'));
    });
    unmount();

    render(world.surface());
    await screen.findByText('Server draft loaded.');
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Sanitized Markdown preview').scrollTop).toBe(120);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }));
    const restored = await waitFor(() => {
      const next = editors[editors.length - 1];
      expect(next).not.toBe(editor);
      return next!;
    });
    act(() => {
      document.getElementById('review-draft-editor')!.focus();
    });
    expect(restored.focus).toHaveBeenCalled();
  });

  it('opens a changed saved review at the nearest passage, explains it and offers a comparison', async () => {
    const { editor, unmount } = await world.open();
    act(() => {
      editor.select({
        selectionStartLineNumber: 1,
        selectionStartColumn: 7,
        positionLineNumber: 1,
        positionColumn: 1,
      });
    });
    unmount();
    world.api.openReview.mockResolvedValue({
      ...reviewSession,
      text: '# P',
      draftRevision: 'rev-2',
    });
    render(world.surface());
    expect(
      await screen.findByText(
        'This document changed since you last read it. You are at the nearest passage.',
      ),
    ).toBeVisible();
    // The remembered mode comes back; a selection past the new text does not.
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
    const reopened = await waitFor(() => {
      const next = editors[editors.length - 1];
      expect(next).not.toBe(editor);
      return next!;
    });
    expect(reopened.setSelection).not.toHaveBeenCalled();
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Compare with what you read' }));
    expect(screen.getByRole('region', { name: 'Compare drafts' })).toBeVisible();
    expect(screen.getByText('What you last read')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Close comparison' }));
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('offers Split only above 900 px of document space and brings it back with the room', async () => {
    await world.open();
    setDocumentWidth(900);
    expect(screen.queryByRole('button', { name: 'Split' })).toBeNull();
    setDocumentWidth(901);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getByLabelText('Sanitized Markdown preview')).toBeInTheDocument();
    // Without room the last deliberate pane shows; Split stays preferred.
    setDocumentWidth(700);
    expect(screen.queryByRole('button', { name: 'Split' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
    setDocumentWidth(1200);
    expect(screen.getByRole('button', { name: 'Split' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('falls back to the pane last scrolled, and an explicit choice outlasts the room', async () => {
    await world.open();
    setDocumentWidth(1200);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Split' }));
    const preview = screen.getByLabelText('Sanitized Markdown preview');
    act(() => {
      preview.dispatchEvent(new Event('scroll'));
    });
    setDocumentWidth(800);
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    setDocumentWidth(1200);
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens a fresh saved document in Preview and recovered text in Edit', async () => {
    render(world.surface());
    await screen.findByText('Server draft loaded.');
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(editors).toHaveLength(0);
    cleanup();
    world.disk.seed('# Plan recovered');
    render(world.surface());
    await screen.findByText('Recovered unsaved draft loaded.');
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('an unclaimed Escape in the editor moves to the strip’s status without acting', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan edited');
    const host = document.getElementById('review-draft-editor')!;
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const status = document.getElementById('review-doc-status')!;
    expect(status).toHaveFocus();
    expect(status).toHaveTextContent('Unsaved changes');
    expect(world.api.saveReview).not.toHaveBeenCalled();
    expect(screen.getByText(/leaves the editor/)).toBeVisible();
    // An Escape the editor already handled stays with it.
    host.focus();
    const claimed = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    claimed.preventDefault();
    host.dispatchEvent(claimed);
    expect(status).not.toHaveFocus();
  });

  it('keeps keyboard Save and inert previews', async () => {
    const { editor } = await world.open();
    typeInto(editor, '# Plan\n<script>window.__x = 1</script>\n[x](javascript:alert(1))');
    world.api.saveReview.mockResolvedValueOnce({
      type: 'saved',
      session: { ...reviewSession, text: editor.getValue(), draftRevision: 'rev-2' },
    });
    await userEvent.setup().keyboard('{Control>}s{/Control}');
    expect(await screen.findByText('Saved to the server.')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByLabelText('Sanitized Markdown preview');
    expect(preview.querySelector('script')).toBeNull();
    expect(preview.querySelector('a')).toBeNull();
  });
});
