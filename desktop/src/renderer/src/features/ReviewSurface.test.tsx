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

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewSession } from '../../../shared/ipc';
import { installAgenticoMock, ipcError } from '../test/agenticoMock';
import { editors } from '../test/mockMonacoEditor';
import { ReviewSurface } from './ReviewSurface';
import { SessionNavigation, SessionNavigationContext } from '../navigation/sessionNavigation';
import { ReviewEditsContext } from './reviewDraft/reviewEditSession';
import { ReviewEditStore } from './reviewDraft/reviewEditStore';

vi.mock('monaco-editor', async () => (await import('../test/mockMonacoEditor')).monacoModule);

let edits: ReviewEditStore;

beforeEach(() => {
  editors.length = 0;
  edits = new ReviewEditStore({
    save: (request) => window.agentico.saveLocalReviewDraft(request),
    discard: (key) => window.agentico.discardLocalReviewDraft(key),
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderSurface(
  props: { featureId?: string; navigation?: SessionNavigation; store?: ReviewEditStore } = {},
) {
  const navigation = props.navigation ?? new SessionNavigation();
  const store = props.store ?? edits;
  const tree = (featureId: string) => (
    <SessionNavigationContext.Provider value={navigation}>
      <ReviewEditsContext.Provider value={store}>
        <ReviewSurface featureId={featureId} onResolved={() => Promise.resolve()} />
      </ReviewEditsContext.Provider>
    </SessionNavigationContext.Provider>
  );
  const result = render(tree(props.featureId ?? FEATURE_ID));
  return { ...result, navigation, store, tree };
}

const FEATURE_ID = 'abcd1234ef567890';
const session: ReviewSession = {
  featureId: FEATURE_ID,
  reviewId: 'phase-plan',
  reviewMode: 'phase_plan',
  targetPhase: 'Plan',
  runNumber: 5,
  artifactId: 'phase-plan.md',
  text: '# Current plan',
  draftRevision: 'revision-current',
  sourceRevision: 'source-current',
  canIterate: true,
};

interface MockApi {
  openReview: ReturnType<typeof vi.fn>;
  validateReview: ReturnType<typeof vi.fn>;
  loadLocalReviewDraft: ReturnType<typeof vi.fn>;
  readReview: ReturnType<typeof vi.fn>;
  discardLocalReviewDraft: ReturnType<typeof vi.fn>;
  saveLocalReviewDraft: ReturnType<typeof vi.fn>;
  saveReview: ReturnType<typeof vi.fn>;
  decideReview: ReturnType<typeof vi.fn>;
  getSettings: ReturnType<typeof vi.fn>;
}

function installMocks(
  overrides?: Partial<{
    localDraft: unknown;
    validation: unknown;
  }>,
): MockApi {
  const mock = installAgenticoMock();
  const api = mock.api as unknown as MockApi;
  api.openReview.mockResolvedValue(session);
  api.validateReview.mockResolvedValue(
    overrides?.validation ?? {
      applicable: true,
      valid: true,
      revision: session.draftRevision,
      findings: [],
    },
  );
  api.loadLocalReviewDraft.mockResolvedValue(overrides?.localDraft ?? null);
  api.readReview.mockResolvedValue(session);
  return api;
}

describe('ReviewSurface recovery and containment', () => {
  it('names a failed validation instead of reporting it as pending, and can retry', async () => {
    const api = installMocks();
    api.validateReview.mockRejectedValueOnce(
      ipcError('E_PAYLOAD_TOO_LARGE', 'The request body is too large.'),
    );
    renderSurface();

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Draft validation failed')).toBeVisible();
    expect(within(alert).getByText('E_PAYLOAD_TOO_LARGE')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(
      screen.getByText('The check failed. Retry validation.', {
        selector: '.review-doc__blocker *',
      }),
    ).toBeVisible();
    expect(screen.queryByText('Checking the saved draft…')).toBeNull();

    // The retry re-runs the check; the mock now resolves and Approve unlocks.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry validation' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('restores a matching local draft with an honest recovery label and can discard it', async () => {
    const api = installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: session.draftRevision,
        text: '# Recovered plan',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    renderSurface();
    expect(await screen.findByText('Recovered unsaved draft')).toBeVisible();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Discard recovered draft' }));
    // The loss is confirmed first: the dialog names the document and the text.
    const dialog = screen.getByRole('alertdialog', { name: 'Discard recovered draft?' });
    expect(within(dialog).getByText('phase-plan.md')).toBeVisible();
    expect(within(dialog).getByLabelText('Local text that will be removed')).toHaveTextContent(
      '# Recovered plan',
    );
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.discardLocalReviewDraft).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Discard recovered draft' }));
    expect(api.discardLocalReviewDraft).toHaveBeenCalledWith({
      runtimeId: 'default-runtime',
      featureId: FEATURE_ID,
      reviewId: session.reviewId,
      baseDraftRevision: session.draftRevision,
    });
    // After discard the state label flips to "Saved draft".
    expect(await screen.findByText('Saved draft')).toBeVisible();
  });

  it('shows a compare-to-server action on the recovered draft', async () => {
    installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: session.draftRevision,
        text: '# Recovered plan',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    renderSurface();
    expect(await screen.findByText('Recovered unsaved draft')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Compare to server' })).toBeVisible();
  });

  it('renders sanitized Markdown structure in preview mode', async () => {
    installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: session.draftRevision,
        text: '# Plan\n\n## Overview\n\n- Item one\n- Item two\n\n```js\nalert(1)\n```\n\n[unsafe](javascript:alert(1))\n<script>alert(1)</script>',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    renderSurface();
    await screen.findByText('Recovered unsaved draft');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Preview' }));
    const preview = within(screen.getByLabelText('Sanitized Markdown preview'));
    // Headings, lists and code blocks render as real structure.
    expect(preview.getByRole('heading', { level: 1, name: 'Plan' })).toBeVisible();
    expect(preview.getByRole('heading', { level: 2, name: 'Overview' })).toBeVisible();
    const list = preview.getByRole('list');
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Item one', 'Item two']);
    expect(preview.getByRole('code')).toHaveTextContent('alert(1)');
    // Scripts show as escaped text and unsafe links are never navigable.
    expect(preview.getByText(/<script>alert\(1\)<\/script>/)).toBeVisible();
    expect(preview.queryByRole('link')).not.toBeInTheDocument();
  });

  it('opens explicit reconciliation when a recovered base revision is stale', async () => {
    installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: 'revision-old',
        text: '# My local change',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    renderSurface();

    expect(
      await screen.findByRole('region', { name: 'Reconcile stale review draft' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Take server draft' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep mine' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Replace server' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible();
    // Each choice says what it changes.
    expect(screen.getByRole('button', { name: 'Keep mine' })).toHaveAccessibleDescription(
      'Keeps editing your text against this server draft. Writes nothing until you save.',
    );
    // Base is unavailable for recovered-stale drafts — show honest note, not wrong text.
    expect(screen.getByText(/original base isn’t kept with a recovered draft/)).toBeVisible();
  });

  it('take-server resolution discards the local draft with the correct 4-field key', async () => {
    const api = installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: 'revision-old',
        text: '# My local change',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    api.discardLocalReviewDraft.mockResolvedValue(true);
    renderSurface();

    await screen.findByRole('region', { name: 'Reconcile stale review draft' });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Take server draft' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Take the server draft?' });
    expect(api.discardLocalReviewDraft).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Take server draft' }));

    // The discard call must carry exactly the 4 key fields — no text or savedAt.
    expect(api.discardLocalReviewDraft).toHaveBeenCalledWith({
      runtimeId: 'default-runtime',
      featureId: FEATURE_ID,
      reviewId: session.reviewId,
      baseDraftRevision: 'revision-old',
    });
    expect(
      await screen.findByText('Using the current server draft. Nothing was written to the server.'),
    ).toBeVisible();
    expect(api.saveReview).not.toHaveBeenCalled();
  });

  it('shows a disabled-reason when Approve is blocked by validation failure', async () => {
    installMocks({
      validation: {
        applicable: true,
        valid: false,
        revision: session.draftRevision,
        findings: [
          { code: 'missing_title', message: 'Phase plans need a top-level Markdown title.' },
        ],
      },
    });
    renderSurface();
    await screen.findByLabelText('Review editor');
    expect(
      await screen.findByText('Fix 1 issue before approving.', {
        selector: '.review-doc__blocker *',
      }),
    ).toBeVisible();
    expect(screen.getByText(/^1 issue\.?$/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAccessibleDescription(
      'Fix 1 issue before approving.',
    );
    // Findings open on demand above the strip, and closing returns focus.
    const user = userEvent.setup();
    const details = screen.getByRole('button', { name: 'Details' });
    await user.click(details);
    const findings = screen.getByRole('list', { name: 'Validation findings' });
    expect(
      within(findings).getByText('Phase plans need a top-level Markdown title.'),
    ).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('list', { name: 'Validation findings' })).toBeNull();
    expect(details).toHaveFocus();
  });

  it('completes the save and warns when the local draft discard fails', async () => {
    const api = installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: session.draftRevision,
        text: '# Recovered plan',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    api.saveReview.mockResolvedValue({
      type: 'saved',
      session: { ...session, text: '# Recovered plan' },
    });
    // The preload rejections the surface decodes: the authored canonical
    // rides the sentinel-prefixed message, exactly as the context bridge
    // delivers it.
    api.discardLocalReviewDraft.mockRejectedValue(ipcError('E_INTERNAL', 'The disk is full.'));

    renderSurface();
    await screen.findByText('Recovered unsaved draft');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));

    expect(api.saveReview).toHaveBeenCalledWith({
      featureId: FEATURE_ID,
      reviewId: session.reviewId,
      baseRevision: session.draftRevision,
      text: '# Recovered plan',
    });
    // A local recovery-copy failure renders as a compact ErrorSurface with
    // the old lead as its caption.
    const alert = await screen.findByRole('alert');
    expect(
      within(alert).getByText('Saved, but the local recovery copy could not be removed.'),
    ).toBeVisible();
    expect(within(alert).getByText('E_INTERNAL')).toBeVisible();
    expect(within(alert).getByText('The disk is full.')).toBeVisible();
  });

  it('renders "Saving…" as a status line and a failed save as a compact ErrorSurface', async () => {
    const api = installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: session.draftRevision,
        text: '# Recovered plan',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    let rejectSave!: (reason: Error) => void;
    api.saveReview.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    renderSurface();
    await screen.findByText('Recovered unsaved draft');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Save draft' }));
    // While the request is in flight the notice slot is a plain status line.
    expect(screen.getByRole('status')).toHaveTextContent('Saving draft…');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // A definite answer from the server: no status check is needed.
    rejectSave(ipcError('forbidden', 'the server refused the draft'));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Save failed')).toBeVisible();
    expect(within(alert).getByText('forbidden')).toBeVisible();
    expect(within(alert).getByText('the server refused the draft')).toBeVisible();
    expect(api.readReview).not.toHaveBeenCalled();
    expect(screen.queryByText('Saving draft…')).not.toBeInTheDocument();
  });

  it('shows a disabled-reason when Iterate is blocked by a dirty draft', async () => {
    installMocks({
      localDraft: {
        runtimeId: 'default-runtime',
        featureId: FEATURE_ID,
        reviewId: session.reviewId,
        baseDraftRevision: session.draftRevision,
        text: '# Recovered plan',
        savedAt: '2026-07-16T00:00:00.000Z',
      },
    });
    renderSurface();
    await screen.findByText('Recovered unsaved draft');
    expect(screen.getByRole('button', { name: 'Iterate' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Iterate' })).toHaveAccessibleDescription(
      'Save the draft before you iterate.',
    );
  });
});
