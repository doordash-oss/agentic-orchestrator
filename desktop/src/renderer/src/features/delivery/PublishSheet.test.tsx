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

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletionPreflightRepo, FeatureSnapshot } from '../../../../shared/ipc';
import { installAgenticoMock, type AgenticoMock } from '../../test/agenticoMock';
import { featureCommandContextOf } from '../featureCommands';
import { resetOperationLedgerForTests } from '../operations/operationLedger';
import {
  canonicalRejection,
  deliveryPreflight,
  deliverySnapshot,
  preflightRepo,
  DELIVERY_FEATURE_ID,
} from './deliveryFixtures';
import { PUBLISH_LOCKED_REASON } from './deliveryGate';
import {
  confirmedSteps,
  recallPublishDraft,
  rememberPublishDraft,
  resetDeliverySessionForTests,
} from './deliverySession';
import { resetPublishLocksForTests } from './publishLocks';
import { PublishSheet, type PublishSheetProps } from './PublishSheet';

const SERVER = 'server-a';
const ID = DELIVERY_FEATURE_ID;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const api = (overrides: Partial<CompletionPreflightRepo> = {}) => preflightRepo('api', overrides);
const web = (overrides: Partial<CompletionPreflightRepo> = {}) =>
  preflightRepo('web', {
    status: 'unpublished_changes',
    prUrl: 'https://github.example/acme/web/pull/41',
    pendingCommits: 3,
    ...overrides,
  });
const tools = () =>
  preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' });
const published = (name: string, url: string) =>
  preflightRepo(name, { status: 'already_published', prUrl: url, pendingCommits: 0 });

const failedError = {
  code: 'publish_failed',
  class: 'needs_action' as const,
  title: 'Publish failed',
  summary: 'One repository could not be published.',
};
const prFailed = {
  code: 'publish_pull_request_failed',
  class: 'needs_action' as const,
  title: 'Pull-request creation failed',
  summary: 'The branch was pushed but the pull request was not created.',
  diagnostics: 'HTTP 502 from the forge',
};

describe('PublishSheet', () => {
  let mock: AgenticoMock;
  const onDismiss = vi.fn();
  const onDelivered = vi.fn();
  const onRefresh = vi.fn(() => Promise.resolve());

  function setRepos(repos: CompletionPreflightRepo[], revision = 'rev-1') {
    mock.api.preflightCompletion.mockResolvedValue(
      deliveryPreflight(repos, { sourceRevision: revision }),
    );
  }

  /** Switches the preflight to `after` as soon as the single send goes out. */
  function afterSend(repos: CompletionPreflightRepo[], outcome: 'ok' | Error = 'ok') {
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      setRepos(repos, 'rev-2');
      return outcome === 'ok'
        ? Promise.resolve({ featureId: ID, action: 'publish', result: 'published' })
        : Promise.reject(outcome);
    });
  }

  beforeEach(() => {
    resetOperationLedgerForTests();
    resetPublishLocksForTests();
    resetDeliverySessionForTests();
    onDismiss.mockReset();
    onDelivered.mockReset();
    onRefresh.mockClear();
    mock = installAgenticoMock({ feature: deliverySnapshot() });
    mock.api.getFeature.mockResolvedValue(deliverySnapshot());
    setRepos([api(), web(), tools()]);
    mock.api.dispatchFeatureAction.mockResolvedValue({
      featureId: ID,
      action: 'publish',
      result: 'published',
    });
  });
  afterEach(() => {
    resetOperationLedgerForTests();
    resetPublishLocksForTests();
    resetDeliverySessionForTests();
  });

  function renderSheet(
    props: Partial<PublishSheetProps> = {},
    snapshot: FeatureSnapshot = deliverySnapshot(),
  ) {
    const serverKey = props.serverKey ?? SERVER;
    return render(
      <PublishSheet
        serverKey={serverKey}
        snapshot={snapshot}
        openedContext={featureCommandContextOf(serverKey, snapshot)}
        openedEffect="publish:publish"
        onDismiss={onDismiss}
        onDelivered={onDelivered}
        onRefresh={onRefresh}
        {...props}
      />,
    );
  }

  async function ready(name = 'Publish'): Promise<HTMLElement> {
    const button = await screen.findByRole('button', { name });
    await waitFor(() => expect(button).toBeEnabled());
    return button;
  }

  it('groups new pull requests and updates, selects both and explains the rest', async () => {
    const openExternal = vi.fn();
    setRepos([api(), web(), published('docs', 'https://github.example/acme/docs/pull/7'), tools()]);
    renderSheet({ openExternal });
    const dialog = screen.getByRole('dialog', { name: 'Publish reviewed changes' });
    await ready();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const fresh = within(dialog).getByRole('region', { name: 'New pull requests' });
    expect(fresh).toHaveTextContent('feature/search-revamp → new pull request');
    expect(within(fresh).getByRole('checkbox', { name: 'api' })).toBeChecked();
    const updates = within(dialog).getByRole('region', { name: 'Updates to open pull requests' });
    expect(updates).toHaveTextContent('feature/search-revamp → #41');
    expect(updates).toHaveTextContent('3 commits');
    expect(within(updates).getByRole('checkbox', { name: 'web' })).toBeChecked();
    const aside = within(dialog).getByRole('region', { name: 'Not in this publish' });
    expect(aside).toHaveTextContent('Already published');
    expect(aside).toHaveTextContent('Not publishable (local-only repository)');
    expect(within(aside).queryByRole('checkbox')).toBeNull();
    await userEvent
      .setup()
      .click(within(aside).getByRole('button', { name: 'Open pull request for docs' }));
    expect(openExternal).toHaveBeenCalledWith('https://github.example/acme/docs/pull/7');
    expect(dialog).toHaveTextContent('2 selected · 1 new pull request · 1 update · 5 commits');
  });

  it('cancels before dispatch without changing anything', async () => {
    renderSheet();
    await ready();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('shows a newly eligible repository unselected after a refresh', async () => {
    renderSheet();
    await ready();
    setRepos([api(), web(), preflightRepo('cli'), tools()]);
    mock.emitAppEvent({ type: 'invalidated', kind: 'resync' });
    const row = await screen.findByRole('checkbox', { name: 'cli' });
    expect(row).not.toBeChecked();
    expect(row.closest('li')).toHaveTextContent('New since you opened this');
    expect(screen.getByRole('checkbox', { name: 'api' })).toBeChecked();
  });

  it('keeps the focused decision usable while a background refresh reads', async () => {
    renderSheet();
    const publish = await ready();
    publish.focus();
    let release!: (snapshot: FeatureSnapshot) => void;
    const calls = mock.api.getFeature.mock.calls.length;
    mock.api.getFeature.mockImplementationOnce(
      () => new Promise<FeatureSnapshot>((resolve) => (release = resolve)),
    );
    mock.emitAppEvent({ type: 'invalidated', kind: 'resync' });
    await waitFor(() => expect(mock.api.getFeature.mock.calls.length).toBe(calls + 1));
    // The re-read is in flight: the shown review stands, so focus is not lost.
    expect(publish).toBeEnabled();
    expect(publish).toHaveFocus();
    release(deliverySnapshot());
    await waitFor(() => expect(publish).toBeEnabled());
    expect(publish).toHaveFocus();
  });

  it('never submits an empty selection', async () => {
    renderSheet();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'api' }));
    await user.click(screen.getByRole('checkbox', { name: 'web' }));
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(screen.getByText('Select at least one repository to publish.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('Nothing selected');
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('requires a nonblank title of at most 200 characters and focuses it', async () => {
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.click(button);
    const title = screen.getByRole('textbox', { name: 'PR title' });
    await waitFor(() => expect(title).toHaveFocus());
    expect(title).toHaveAttribute('aria-invalid', 'true');
    expect(title).toHaveAccessibleDescription('Add a title to create the pull request.');
    await user.click(title);
    await user.paste('x'.repeat(201));
    await user.click(button);
    expect(title).toHaveAccessibleDescription(/200 characters or fewer/);
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(screen.getByText(/server writes it while publishing/)).toBeInTheDocument();
  });

  it('hides and omits the narrative when only updating open pull requests', async () => {
    setRepos([web(), tools()]);
    afterSend([published('web', 'https://github.example/acme/web/pull/41'), tools()]);
    renderSheet({ openedEffect: 'publish:updates' });
    const button = await ready('Publish updates');
    expect(screen.queryByRole('textbox', { name: 'PR title' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'PR body' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Generate narrative' })).toBeNull();
    await userEvent.setup().click(button);
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: ID,
      action: 'publish',
      body: { source_revision: 'rev-1', repos: ['web'] },
    });
    expect(onDelivered.mock.calls[0]![0]).toMatchObject({
      verb: 'publish',
      message: 'Updated web.',
    });
  });

  it('sends only the reviewed repositories, revision and narrative once, then delivers', async () => {
    afterSend([
      published('api', 'https://github.example/acme/api/pull/9'),
      published('web', 'https://github.example/acme/web/pull/41'),
      tools(),
    ]);
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), '  Ship search  ');
    await user.dblClick(button);
    button.focus();
    await user.keyboard('{Enter>3/}');
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: ID,
      action: 'publish',
      body: { source_revision: 'rev-1', repos: ['api', 'web'], title: 'Ship search' },
    });
    expect(mock.api.recordOperationCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        effect: 'publish',
        targets: [
          { repo: 'api', kind: 'publish-new' },
          { repo: 'web', kind: 'publish-update' },
        ],
      }),
    );
    const outcome = onDelivered.mock.calls[0]![0];
    expect(outcome.message).toBe('Opened a pull request for api; updated web.');
    expect(outcome.step.repos).toEqual([
      {
        repo: 'api',
        outcome: 'published',
        kind: 'new',
        prUrl: 'https://github.example/acme/api/pull/9',
      },
      {
        repo: 'web',
        outcome: 'published',
        kind: 'update',
        prUrl: 'https://github.example/acme/web/pull/41',
      },
    ]);
    expect(confirmedSteps(SERVER, ID, 3)).toHaveLength(1);
    expect(onRefresh).toHaveBeenCalled();
  });

  describe('narrative generation', () => {
    beforeEach(() => {
      setRepos([api(), preflightRepo('cli'), web(), tools()]);
    });

    it('uses only the selected new pull requests, fills untouched fields and never publishes', async () => {
      mock.api.generatePublishDescription.mockResolvedValue({
        featureId: ID,
        title: 'Search revamp',
        body: 'Narrative body',
      });
      renderSheet();
      await ready();
      const user = userEvent.setup();
      await user.click(screen.getByRole('checkbox', { name: 'cli' }));
      await user.click(screen.getByRole('button', { name: 'Generate narrative' }));
      await waitFor(() =>
        expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('Search revamp'),
      );
      expect(screen.getByRole('textbox', { name: 'PR body' })).toHaveValue('Narrative body');
      expect(mock.api.generatePublishDescription).toHaveBeenCalledWith({
        featureId: ID,
        repos: ['api'],
      });
      expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
      expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    });

    it('never overwrites text typed while generating; Apply or Keep decides', async () => {
      const first = deferred<{ featureId: string; title: string; body: string }>();
      mock.api.generatePublishDescription.mockReturnValueOnce(first.promise);
      renderSheet();
      await ready();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Generate narrative' }));
      const title = screen.getByRole('textbox', { name: 'PR title' });
      await user.type(title, 'My title');
      first.resolve({ featureId: ID, title: 'Suggested', body: 'Suggested body' });
      const suggestion = await screen.findByRole('group', { name: 'Narrative suggestion' });
      expect(title).toHaveValue('My title');
      expect(suggestion).toHaveTextContent('Suggested body');
      await user.click(within(suggestion).getByRole('button', { name: 'Keep my text' }));
      expect(title).toHaveValue('My title');
      expect(screen.queryByRole('group', { name: 'Narrative suggestion' })).toBeNull();

      mock.api.generatePublishDescription.mockResolvedValueOnce({
        featureId: ID,
        title: 'Second',
        body: 'Second body',
      });
      await user.click(screen.getByRole('button', { name: 'Generate narrative' }));
      await user.click(await screen.findByRole('button', { name: 'Apply suggestion' }));
      expect(title).toHaveValue('Second');
      expect(screen.getByRole('textbox', { name: 'PR body' })).toHaveValue('Second body');
    });

    it('discards a suggestion made obsolete by a selection change', async () => {
      const pending = deferred<{ featureId: string; title: string; body: string }>();
      mock.api.generatePublishDescription.mockReturnValueOnce(pending.promise);
      renderSheet();
      await ready();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Generate narrative' }));
      expect(mock.api.generatePublishDescription).toHaveBeenCalledWith({
        featureId: ID,
        repos: ['api', 'cli'],
      });
      await user.click(screen.getByRole('checkbox', { name: 'cli' }));
      pending.resolve({ featureId: ID, title: 'Obsolete', body: 'Obsolete body' });
      expect(await screen.findByText(/the suggestion was discarded/)).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('');
      expect(screen.queryByRole('group', { name: 'Narrative suggestion' })).toBeNull();
    });

    it('keeps typed text through a failure and offers Retry', async () => {
      mock.api.generatePublishDescription.mockRejectedValueOnce(
        canonicalRejection('E_REQUEST_TIMEOUT'),
      );
      renderSheet();
      await ready();
      const user = userEvent.setup();
      const title = screen.getByRole('textbox', { name: 'PR title' });
      await user.type(title, 'Mine');
      await user.click(screen.getByRole('button', { name: 'Generate narrative' }));
      expect(await screen.findByText('Narrative generation failed')).toBeInTheDocument();
      expect(title).toHaveValue('Mine');
      expect(title).not.toHaveAttribute('readonly');
      mock.api.generatePublishDescription.mockResolvedValueOnce({
        featureId: ID,
        title: 'Generated',
        body: 'Body',
      });
      await user.click(screen.getByRole('button', { name: 'Retry' }));
      expect(
        await screen.findByRole('group', { name: 'Narrative suggestion' }),
      ).toBeInTheDocument();
      expect(title).toHaveValue('Mine');
      expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    });
  });

  it('lists dirty paths with true totals and requires unchecked consent, also when unverified', async () => {
    setRepos([
      api({ pendingDirty: true, pendingDirtyFiles: ['a.ts', 'b.ts'], pendingDirtyFileTotal: 14 }),
      web({ pendingDirty: undefined }),
    ]);
    renderSheet();
    const button = await ready();
    const dirty = screen.getByRole('region', { name: 'Uncommitted changes' });
    expect(dirty).toHaveTextContent('api — 14 uncommitted files will be committed and pushed:');
    expect(dirty).toHaveTextContent('a.ts');
    expect(dirty).toHaveTextContent('+12 more not listed');
    expect(dirty).toHaveTextContent(
      'web — the server did not report whether this worktree is clean',
    );
    const consent = within(dirty).getByRole('checkbox', { name: 'Commit uncommitted files' });
    expect(consent).not.toBeChecked();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.click(button);
    await waitFor(() => expect(consent).toHaveFocus());
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    await user.click(consent);
    await user.click(button);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
  });

  it('says when the file list is unavailable', async () => {
    setRepos([api({ pendingDirty: true })]);
    renderSheet();
    await ready();
    expect(screen.getByRole('region', { name: 'Uncommitted changes' })).toHaveTextContent(
      'file list unavailable',
    );
  });

  it('withdraws consent when the same-count dirty set changes at the recheck', async () => {
    setRepos([
      api({ pendingDirty: true, pendingDirtyFiles: ['a.ts'], pendingDirtyFileTotal: 1 }),
      web(),
    ]);
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Keep me');
    await user.click(screen.getByRole('checkbox', { name: 'Commit uncommitted files' }));
    setRepos([
      api({ pendingDirty: true, pendingDirtyFiles: ['b.ts'], pendingDirtyFileTotal: 1 }),
      web(),
    ]);
    await user.click(button);
    const notice = await screen.findByRole('status', {
      name: 'Changed before publishing — review again',
    });
    expect(notice).toHaveTextContent('The uncommitted files in api changed.');
    await waitFor(() => expect(notice).toHaveFocus());
    expect(screen.getByRole('checkbox', { name: 'Commit uncommitted files' })).not.toBeChecked();
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('Keep me');
    expect(screen.getByRole('checkbox', { name: 'web' })).toBeChecked();
    expect(screen.getByRole('region', { name: 'Uncommitted changes' })).toHaveTextContent('b.ts');
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    await user.click(screen.getByRole('checkbox', { name: 'Commit uncommitted files' }));
    await user.click(button);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
  });

  it('names a predicted rewrite in the confirmation and separates it from the live check', async () => {
    setRepos([api(), web({ pushMode: 'rewrite' })]);
    renderSheet();
    const button = await ready();
    expect(button).toHaveAccessibleDescription(
      'Rewrites the pull-request branch of web with a safety lease.',
    );
    expect(screen.getByRole('checkbox', { name: 'web' }).closest('li')).toHaveTextContent(
      'rewrites this branch with a safety lease',
    );
    expect(screen.getByRole('region', { name: 'Branch rewrites' })).toHaveTextContent(
      'The server checks the remote again before pushing and stops if it moved.',
    );
    await userEvent.setup().click(screen.getByRole('checkbox', { name: 'web' }));
    expect(button).not.toHaveAccessibleDescription(/Rewrites/);
  });

  it('never enables confirmation from cached data after a failed read', async () => {
    mock.api.preflightCompletion.mockRejectedValueOnce(canonicalRejection('E_REQUEST_TIMEOUT'));
    renderSheet();
    const caption = await screen.findByText(
      'Delivery status could not be read, so Publish is unavailable',
    );
    expect(caption).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const button = await ready();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    // The read immediately before sending fails: nothing is sent, Retry is local.
    mock.api.preflightCompletion.mockRejectedValueOnce(canonicalRejection('E_REQUEST_TIMEOUT'));
    await user.click(button);
    await screen.findByText('Delivery status could not be read, so Publish is unavailable');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('Ship');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
  });

  it('explains a changed scope at the recheck, keeps input and asks again before sending', async () => {
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.type(screen.getByRole('textbox', { name: 'PR body' }), 'Body text');
    setRepos([api(), web({ pendingCommits: 4 })]);
    await user.click(button);
    const notice = await screen.findByRole('status', {
      name: 'Changed before publishing — review again',
    });
    expect(notice).toHaveTextContent('web now has 4 commits to publish (was 3).');
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('Ship');
    expect(screen.getByRole('textbox', { name: 'PR body' })).toHaveValue('Body text');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      '2 selected · 1 new pull request · 1 update · 6 commits',
    );
    await user.click(button);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction.mock.calls[0]![0].body).toEqual({
      source_revision: 'rev-1',
      repos: ['api', 'web'],
      title: 'Ship',
      body: 'Body text',
    });
  });

  it('never resends after a stale rejection: it re-reads and asks again', async () => {
    afterSend(
      [api(), web({ pendingCommits: 5 })],
      canonicalRejection({
        code: 'conflict',
        class: 'blocking',
        title: 'Conflict',
        summary: 'The request conflicts with the current state.',
        diagnostics: 'stale completion preflight: source revision "rev-1" is not current',
      }),
    );
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.click(button);
    const notice = await screen.findByRole('status', {
      name: 'Changed before publishing — review again',
    });
    expect(notice).toHaveTextContent('nothing was published');
    expect(notice).toHaveTextContent('web now has 5 commits to publish (was 3).');
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('Ship');
    await ready();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(onDelivered).not.toHaveBeenCalled();
  });

  it('sends nothing when the pending check cannot be saved, and offers Retry saving', async () => {
    mock.api.recordOperationCheck.mockRejectedValueOnce(
      canonicalRejection('E_OPERATION_CHECK_SAVE_FAILED'),
    );
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.click(button);
    const retrySaving = await screen.findByRole('button', { name: 'Retry saving' });
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
    await user.click(retrySaving);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
  });

  it('reconciles a partial failure per repository and retries one repository on its own', async () => {
    setRepos([api(), preflightRepo('cli'), web(), tools()]);
    afterSend(
      [
        published('api', 'https://github.example/acme/api/pull/9'),
        preflightRepo('cli', { error: prFailed }),
        published('web', 'https://github.example/acme/web/pull/41'),
        tools(),
      ],
      canonicalRejection(failedError),
    );
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship search');
    await user.type(screen.getByRole('textbox', { name: 'PR body' }), 'Body');
    await user.click(button);
    const results = await screen.findByRole('region', { name: 'Publish results' });
    const rows = within(results).getAllByRole('listitem');
    const row = (name: string) => rows.find((li) => li.textContent?.startsWith(name))!;
    expect(row('api')).toHaveTextContent('Pull request opened');
    expect(
      within(row('api')).getByRole('button', { name: 'Open pull request for api' }),
    ).toBeVisible();
    expect(row('web')).toHaveTextContent('Updated');
    expect(row('cli')).toHaveTextContent('Branch pushed, pull request not created');
    await waitFor(() => expect(row('cli').querySelector('.error-surface')).toHaveFocus());
    expect(row('cli')).toHaveTextContent('Diagnostics');
    expect(screen.queryByText('Publish did not finish')).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(recallPublishDraft(SERVER, ID, 3)).toMatchObject({
      title: 'Ship search',
      body: 'Body',
      selected: ['cli'],
    });

    // Retry opens a fresh single-repository review with the retained text.
    mock.api.dispatchFeatureAction.mockClear();
    afterSend([
      published('api', 'https://github.example/acme/api/pull/9'),
      published('cli', 'https://github.example/acme/cli/pull/10'),
      published('web', 'https://github.example/acme/web/pull/41'),
      tools(),
    ]);
    await user.click(within(row('cli')).getByRole('button', { name: 'Retry publish cli' }));
    const retry = await screen.findByRole('dialog', { name: 'Retry publish cli' });
    const confirm = await ready('Retry publish');
    expect(within(retry).getByRole('textbox', { name: 'PR title' })).toHaveValue('Ship search');
    expect(within(retry).queryByRole('checkbox', { name: 'api' })).toBeNull();
    await user.click(confirm);
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledWith({
      featureId: ID,
      action: 'publish',
      body: { source_revision: 'rev-2', repos: ['cli'], title: 'Ship search', body: 'Body' },
    });
    expect(recallPublishDraft(SERVER, ID, 3)).toBeUndefined();
  });

  it('shows a form-level error when no repository owns the failure', async () => {
    afterSend([api(), web(), tools()], canonicalRejection(failedError));
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.click(button);
    const results = await screen.findByRole('region', { name: 'Publish results' });
    expect(within(results).getAllByText('Not confirmed')).toHaveLength(2);
    const caption = await screen.findByText('Publish did not finish');
    await waitFor(() => expect(caption.closest('.error-surface')).toHaveFocus());
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/rolled back/i);
  });

  it('refuses a retry whose repository is already resolved and sends nothing', async () => {
    setRepos([published('api', 'https://github.example/acme/api/pull/9'), web()]);
    renderSheet({ target: { repo: 'api' }, openedEffect: null });
    expect(screen.getByRole('dialog', { name: 'Retry publish api' })).toBeInTheDocument();
    expect(await screen.findByText(/api is already published/)).toHaveTextContent(
      'Nothing will be sent.',
    );
    expect(screen.getByRole('button', { name: 'Retry publish' })).toBeDisabled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
  });

  it('retries one repository independently of the bulk selection', async () => {
    setRepos([api({ error: prFailed }), web()]);
    renderSheet({ target: { repo: 'api' }, openedEffect: null });
    const button = await ready('Retry publish');
    expect(screen.queryByRole('checkbox', { name: 'web' })).toBeNull();
    const user = userEvent.setup();
    await user.click(button);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveFocus());
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Retry title');
    await user.click(button);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(mock.api.dispatchFeatureAction.mock.calls[0]![0].body).toEqual({
      source_revision: 'rev-1',
      repos: ['api'],
      title: 'Retry title',
    });
  });

  it('restores an unfinished draft for the same server, feature and run, renewing consent', async () => {
    rememberPublishDraft(SERVER, ID, 3, {
      title: 'Kept title',
      body: 'Kept body',
      selected: ['api', 'docs'],
      reviewedRevision: 'rev-0',
    });
    setRepos([
      api({ pendingDirty: true, pendingDirtyFiles: ['a.ts'], pendingDirtyFileTotal: 1 }),
      web(),
      published('docs', 'https://github.example/acme/docs/pull/7'),
    ]);
    const first = renderSheet();
    await ready();
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('Kept title');
    expect(screen.getByRole('textbox', { name: 'PR body' })).toHaveValue('Kept body');
    expect(screen.getByRole('checkbox', { name: 'api' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'web' })).not.toBeChecked();
    const notice = screen.getByRole('status', { name: 'Changed since you left' });
    expect(notice).toHaveTextContent('source revision changed since you left');
    expect(notice).toHaveTextContent(
      'docs is no longer eligible (Already published) and was dropped.',
    );
    expect(screen.getByRole('checkbox', { name: 'Commit uncommitted files' })).not.toBeChecked();
    first.unmount();

    renderSheet({ serverKey: 'server-b' });
    await ready();
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'web' })).toBeChecked();
  });

  it('does not restore a draft from another run', async () => {
    rememberPublishDraft(SERVER, ID, 2, {
      title: 'Old run',
      body: '',
      selected: ['api'],
      reviewedRevision: 'rev-1',
    });
    renderSheet();
    await ready();
    expect(screen.getByRole('textbox', { name: 'PR title' })).toHaveValue('');
  });

  it('treats a lost reply as unknown, shows the publish lock and never resends', async () => {
    afterSend([api(), web(), tools()], canonicalRejection('E_REQUEST_TIMEOUT'));
    renderSheet();
    const button = await ready();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.click(button);
    expect(await screen.findByText('Publish outcome unknown')).toBeInTheDocument();
    expect(screen.getByText(PUBLISH_LOCKED_REASON)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalled();
  });

  it('waits for a recreated window to read the publish lock and then honours it', async () => {
    // A fresh renderer knows no locks yet; main still holds one from before.
    const locks = deferred<string[]>();
    mock.api.listPublishLocks.mockReturnValueOnce(locks.promise);
    renderSheet();
    await waitFor(() => expect(mock.api.preflightCompletion).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    await act(async () => locks.resolve([ID]));
    expect(await screen.findByText(PUBLISH_LOCKED_REASON)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(mock.api.recordOperationCheck).not.toHaveBeenCalled();
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('never treats a failed publish-lock read as unlocked, and Retry reads again', async () => {
    mock.api.listPublishLocks.mockRejectedValueOnce(canonicalRejection('E_INTERNAL'));
    renderSheet();
    await screen.findByText('Delivery status could not be read, so Publish is unavailable');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
    expect(mock.api.listPublishLocks).toHaveBeenCalledTimes(2);
    expect(mock.api.dispatchFeatureAction).not.toHaveBeenCalled();
  });

  it('never treats unread saved operation checks as none', async () => {
    mock.api.listOperationChecks.mockRejectedValueOnce(canonicalRejection('E_INTERNAL'));
    renderSheet();
    await screen.findByText('Delivery status could not be read, so Publish is unavailable');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
  });

  it('keeps the attempt running after Close and still delivers', async () => {
    const reply = deferred<{ featureId: string; action: 'publish'; result: string }>();
    mock.api.dispatchFeatureAction.mockImplementation(() => {
      setRepos(
        [published('api', 'https://github.example/acme/api/pull/9'), web(), tools()],
        'rev-2',
      );
      return reply.promise;
    });
    const view = renderSheet();
    onDismiss.mockImplementation(() => view.unmount());
    const user = userEvent.setup();
    const button = await ready();
    await user.click(screen.getByRole('checkbox', { name: 'web' }));
    await user.type(screen.getByRole('textbox', { name: 'PR title' }), 'Ship');
    await user.click(button);
    await waitFor(() => expect(mock.api.dispatchFeatureAction).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Publish keeps running on the server. Close only hides this view.',
    );
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    reply.resolve({ featureId: ID, action: 'publish', result: 'published' });
    await waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1));
    expect(onDelivered.mock.calls[0]![0].message).toBe('Opened a pull request for api.');
  });
});
