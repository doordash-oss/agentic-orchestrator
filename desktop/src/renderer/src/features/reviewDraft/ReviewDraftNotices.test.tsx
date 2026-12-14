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
import { ipcError } from '../../test/agenticoMock';
import {
  FEATURE_ID,
  REVIEW_LOOKUP,
  createReviewWorld,
  typeInto,
  type ReviewWorld,
} from '../../test/reviewSurfaceFixture';
import { ReviewDraftNotices } from './ReviewDraftNotices';
import { ReviewEditsContext } from './reviewEditSession';
import { reviewEditId } from './reviewEditStore';

vi.mock('monaco-editor', async () => (await import('../../test/mockMonacoEditor')).monacoModule);

let world: ReviewWorld;

beforeEach(() => {
  world = createReviewWorld();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const SENTENCE = 'Your draft for phase-plan.md is only in memory — saving it to disk failed.';
const KEY = { ...REVIEW_LOOKUP, baseDraftRevision: 'rev-1' };
const CONTEXT = { label: 'phase-plan.md', baseText: '# Plan', destinationFeatureId: FEATURE_ID };

function notices(serverKey: string, activeFeatureId: string | null) {
  return (
    <ReviewEditsContext.Provider value={world.store}>
      <ReviewDraftNotices serverKey={serverKey} activeFeatureId={activeFeatureId} />
    </ReviewEditsContext.Provider>
  );
}

function cardOf(text: string): HTMLElement {
  return screen.getByText(text).closest('[role="alert"], [role="status"]') as HTMLElement;
}

describe('a local write failure', () => {
  it('names the review in the review, retries until the write lands and never moves focus', async () => {
    const { editor } = await world.open();
    world.disk.failNext(ipcError('E_INTERNAL', 'disk full'), ipcError('E_INTERNAL', 'disk full'));
    typeInto(editor, '# Plan!');
    expect(await screen.findByText(SENTENCE, {}, { timeout: 2000 })).toBeVisible();
    const user = userEvent.setup();
    await user.click(within(cardOf(SENTENCE)).getByRole('button', { name: 'Retry' }));
    // A repeated failure keeps the warning and the text.
    await waitFor(() => expect(world.api.saveLocalReviewDraft).toHaveBeenCalledTimes(2));
    expect(screen.getByText(SENTENCE)).toBeVisible();
    expect(world.store.latest(REVIEW_LOOKUP)?.text).toBe('# Plan!');
    const retry = within(cardOf(SENTENCE)).getByRole('button', { name: 'Retry' });
    await user.click(retry);
    await waitFor(() => expect(screen.queryByText(SENTENCE)).toBeNull());
    expect(world.disk.text()).toBe('# Plan!');
  });

  it('shows on that server’s workspace after departure only, and a newer edit can resolve it', async () => {
    world.disk.failNext(ipcError('E_INTERNAL', 'disk full'));
    world.store.edit(KEY, '# Plan!', CONTEXT);
    await world.store.flush(KEY);
    const before = document.activeElement;
    const { rerender } = render(notices('server-a', null));
    expect(screen.getByText(SENTENCE)).toBeVisible();
    expect(document.activeElement).toBe(before);

    rerender(notices('server-b', null));
    expect(screen.queryByText(SENTENCE)).toBeNull();

    rerender(notices('server-a', 'another-feature'));
    expect(screen.getByText(SENTENCE)).toBeVisible();
    act(() => world.store.edit(KEY, '# Plan!!', CONTEXT));
    await act(() => world.store.flush(KEY));
    expect(screen.queryByText(SENTENCE)).toBeNull();
  });

  it('defers to the review while it is mounted', async () => {
    world.disk.failNext(ipcError('E_INTERNAL', 'disk full'));
    world.store.edit(KEY, '# Plan!', CONTEXT);
    await world.store.flush(KEY);
    const release = world.store.mount(REVIEW_LOOKUP);
    render(notices('server-a', FEATURE_ID));
    expect(screen.queryByText(SENTENCE)).toBeNull();
    act(release);
    expect(screen.getByText(SENTENCE)).toBeVisible();
  });

  it('retries a failed removal from the workspace even though the edit itself is gone', async () => {
    world.store.edit(KEY, '# Plan!', CONTEXT);
    await world.store.flush(KEY);
    world.disk.failNext(ipcError('E_INTERNAL', 'read-only disk'));
    await world.store.retire(KEY, CONTEXT);
    render(notices('server-a', null));
    const sentence =
      'An old copy of your draft for phase-plan.md is still on disk — removing it failed.';
    await userEvent.setup().click(within(cardOf(sentence)).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(sentence)).toBeNull());
    expect(world.disk.files.size).toBe(0);
  });
});

describe('a draft whose target disappeared', () => {
  it('offers a deleted feature’s draft from Supervisor as read-only text with its selection and Copy', async () => {
    world.store.edit(KEY, '# Plan with my notes', CONTEXT);
    world.store.setSelection(KEY, { start: 7, end: 11 });
    await world.store.flush(KEY);
    world.store.markFeatureDeleted('server-a', FEATURE_ID);
    const sentence = 'Your unsaved draft for phase-plan.md is kept — its feature was deleted.';

    const { rerender } = render(notices('server-a', 'other-feature'));
    expect(screen.queryByText(sentence)).toBeNull();
    rerender(notices('server-b', null));
    expect(screen.queryByText(sentence)).toBeNull();
    rerender(notices('server-a', null));
    const user = userEvent.setup();
    const viewButton = within(cardOf(sentence)).getByRole('button', { name: 'View draft' });
    await user.click(viewButton);

    const dialog = screen.getByRole('dialog', { name: 'Unsaved draft for phase-plan.md' });
    const text = within(dialog).getByRole<HTMLTextAreaElement>('textbox');
    expect(text).toHaveAttribute('readonly');
    expect(text.value).toBe('# Plan with my notes');
    expect([text.selectionStart, text.selectionEnd]).toEqual([7, 11]);
    // Only Copy and Close: nothing can revive or apply the draft.
    expect(
      within(dialog)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Close', 'Copy']);
    await user.click(within(dialog).getByRole('button', { name: 'Copy' }));
    expect(world.api.writeClipboardText).toHaveBeenCalledWith('# Plan with my notes');
    expect(await within(dialog).findByText('Copied.')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(viewButton).toHaveFocus();

    await user.click(within(cardOf(sentence)).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(sentence)).toBeNull();
    await waitFor(() => expect(world.disk.files.size).toBe(0));
    expect(world.store.latest(REVIEW_LOOKUP)).toBeNull();
  });

  it('shows a review closed elsewhere on its own feature with the preserved draft', async () => {
    world.store.edit(KEY, '# Plan mine', CONTEXT);
    world.store.markReviewsClosed('server-a', FEATURE_ID);
    const sentence = 'Your unsaved draft for phase-plan.md is kept — the review closed elsewhere.';
    const { rerender } = render(notices('server-a', null));
    expect(screen.queryByText(sentence)).toBeNull();
    rerender(notices('server-a', FEATURE_ID));
    expect(screen.getByText(sentence)).toBeVisible();
    expect(world.store.get(reviewEditId(KEY))?.text).toBe('# Plan mine');
  });

  it('opening a newer review of the feature marks the older edit closed and keeps it read-only', async () => {
    const older = { ...KEY, reviewId: 'older-review' };
    world.store.edit(older, '# Older notes', { ...CONTEXT, label: 'design.md' });
    await world.open();
    expect(world.store.orphans('server-a')).toMatchObject([
      { orphan: 'closed', text: '# Older notes' },
    ]);
  });
});
