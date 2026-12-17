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

import { describe, expect, it } from 'vitest';
import type { CanonicalError, CompletionPreflightRepo } from '../../../../shared/ipc';
import { deliveryPreflight, preflightRepo } from './deliveryFixtures';
import { classifyRepos } from './deliveryRepos';
import {
  buildPublishRequest,
  consentKey,
  deliveredMessage,
  dirtyEntries,
  groupPublish,
  initialSelection,
  publishChanges,
  reconcileResults,
  reconcileSelection,
  restoreDraft,
  resultText,
  selectionTotals,
  totalsPhrase,
  validateNarrative,
} from './publishModel';

function repos(list: CompletionPreflightRepo[]) {
  return classifyRepos(deliveryPreflight(list));
}

const failure = (code: string): CanonicalError => ({
  code,
  class: 'needs_action',
  title: 'Pull-request creation failed',
  summary: 'S',
});

const mixed = () =>
  repos([
    preflightRepo('api', { pendingCommits: 2 }),
    preflightRepo('cli', { pendingCommits: 2 }),
    preflightRepo('web', {
      status: 'unpublished_changes',
      prUrl: 'https://x/acme/web/pull/41',
      pendingCommits: 3,
    }),
    preflightRepo('docs', { status: 'already_published', prUrl: 'https://x/pull/7' }),
    preflightRepo('lib', { touched: false, status: 'untouched' }),
    preflightRepo('ops', { status: 'blocked', blocker: 'Worktree is missing' }),
    preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
  ]);

describe('grouping and selection', () => {
  it('groups new pull requests and updates, and explains every repository left out', () => {
    const groups = groupPublish(mixed());
    expect(groups.newPullRequests.map((r) => r.repo)).toEqual(['api', 'cli']);
    expect(groups.updates.map((r) => r.repo)).toEqual(['web']);
    expect(groups.notIncluded.map((e) => [e.repo.repo, e.reason])).toEqual([
      ['ops', 'Worktree is missing'],
      ['docs', 'Already published'],
      ['lib', 'No changes from this feature'],
      ['tools', 'Not publishable (local-only repository)'],
    ]);
    expect([...initialSelection(groups)]).toEqual(['api', 'cli', 'web']);
  });

  it('keeps accurate totals for the selection', () => {
    const groups = groupPublish(mixed());
    expect(totalsPhrase(selectionTotals(groups, new Set(['api', 'cli', 'web'])))).toBe(
      '3 selected · 2 new pull requests · 1 update · 7 commits',
    );
    expect(totalsPhrase(selectionTotals(groups, new Set()))).toBe('Nothing selected');
  });

  it('never adds a newly eligible repository to the selection', () => {
    const next = groupPublish([...mixed(), ...repos([preflightRepo('new-repo')])]);
    const result = reconcileSelection(new Set(['api']), new Set(['api', 'cli', 'web']), next);
    expect([...result.selected]).toEqual(['api']);
    expect(result.added).toEqual(['new-repo']);
  });

  it('restores a draft’s still-eligible choices and notes what moved', () => {
    const groups = groupPublish(mixed());
    const restored = restoreDraft(
      { title: 'T', body: '', selected: ['api', 'docs'], reviewedRevision: 'rev-0' },
      groups,
      'rev-1',
    );
    expect([...restored.selected]).toEqual(['api']);
    expect(restored.notes).toEqual([
      'The feature’s source revision changed since you left.',
      'docs is no longer eligible (Already published) and was dropped.',
    ]);
  });
});

describe('narrative', () => {
  it('requires a nonblank title of at most 200 characters only for new pull requests', () => {
    expect(validateNarrative({ title: '  ', body: '', needsTitle: true }).title).toBe(
      'Add a title to create the pull request.',
    );
    expect(validateNarrative({ title: 'x'.repeat(201), body: '', needsTitle: true }).title).toMatch(
      /200 characters/,
    );
    expect(
      validateNarrative({ title: 'ok', body: 'b'.repeat(4001), needsTitle: true }).body,
    ).toMatch(/4,000/);
    expect(validateNarrative({ title: '', body: '', needsTitle: false })).toEqual({});
  });

  it('builds one request: narrative only with new pull requests, trimmed title, blank body omitted', () => {
    expect(
      buildPublishRequest({
        featureId: 'f',
        revision: 'rev-1',
        targets: [
          { repo: 'api', kind: 'new' },
          { repo: 'web', kind: 'update' },
        ],
        title: '  Ship search  ',
        body: '   ',
      }),
    ).toEqual({
      featureId: 'f',
      action: 'publish',
      body: { source_revision: 'rev-1', repos: ['api', 'web'], title: 'Ship search' },
    });
    expect(
      buildPublishRequest({
        featureId: 'f',
        revision: 'rev-1',
        targets: [{ repo: 'web', kind: 'update' }],
        title: 'Left over',
        body: 'Left over',
      }).body,
    ).toEqual({ source_revision: 'rev-1', repos: ['web'] });
  });
});

describe('uncommitted files and consent', () => {
  it('reports true totals, omitted counts, unavailable lists and unverified cleanliness', () => {
    const entries = dirtyEntries(
      repos([
        preflightRepo('api', {
          pendingDirty: true,
          pendingDirtyFiles: ['a.ts', 'b.ts'],
          pendingDirtyFileTotal: 14,
        }),
        preflightRepo('web', { pendingDirty: true }),
        preflightRepo('cli', { pendingDirty: undefined }),
        preflightRepo('lib', { pendingDirty: false }),
      ]),
    );
    expect(entries.map((e) => [e.repo, e.unverified, e.omitted, e.listUnavailable])).toEqual([
      ['api', false, 12, false],
      ['cli', true, 0, false],
      ['web', false, 0, true],
    ]);
  });

  it('changes the consent key when the same-count dirty set changes', () => {
    const one = dirtyEntries(
      repos([
        preflightRepo('api', {
          pendingDirty: true,
          pendingDirtyFiles: ['a.ts'],
          pendingDirtyFileTotal: 1,
        }),
      ]),
    );
    const two = dirtyEntries(
      repos([
        preflightRepo('api', {
          pendingDirty: true,
          pendingDirtyFiles: ['b.ts'],
          pendingDirtyFileTotal: 1,
        }),
      ]),
    );
    expect(consentKey('rev-1', one)).not.toBe(consentKey('rev-1', two));
    expect(consentKey('rev-1', one)).not.toBe(consentKey('rev-2', one));
    expect(consentKey('rev-1', one)).toBe(consentKey('rev-1', [...one]));
  });
});

describe('change detection', () => {
  const before = { revision: 'rev-1', repos: mixed() };

  it('reports nothing for an identical reading', () => {
    expect(publishChanges(before, before, new Set(['api', 'web'])).changed).toBe(false);
  });

  it('reports revision, eligibility, scope and risk changes for the selection', () => {
    const after = {
      revision: 'rev-2',
      repos: repos([
        preflightRepo('api', { pendingCommits: 4, pushMode: 'rewrite' }),
        preflightRepo('cli', { status: 'already_published', prUrl: 'https://x/pull/2' }),
        preflightRepo('web', {
          status: 'unpublished_changes',
          prUrl: 'https://x/acme/web/pull/41',
          pendingCommits: 3,
          pendingDirty: true,
          pendingDirtyFiles: ['x.ts'],
        }),
      ]),
    };
    expect(publishChanges(before, after, new Set(['api', 'cli', 'web'])).notes).toEqual([
      'The feature’s source revision changed since you reviewed it.',
      'api now has 4 commits to publish (was 2).',
      'api would now rewrite its pull-request branch.',
      'cli can no longer be published: Already published.',
      'The uncommitted files in web changed.',
    ]);
  });

  it('counts a newly eligible unselected repository only when asked', () => {
    const after = { revision: 'rev-1', repos: [...mixed(), ...repos([preflightRepo('new-repo')])] };
    expect(publishChanges(before, after, new Set(['api'])).changed).toBe(false);
    expect(
      publishChanges(before, after, new Set(['api']), { includeUnselected: true }).notes,
    ).toEqual(['new-repo became eligible; it was not added to this publish.']);
  });
});

describe('result reconciliation', () => {
  const attempted = [
    { repo: 'api', kind: 'new' as const },
    { repo: 'cli', kind: 'new' as const },
    { repo: 'web', kind: 'update' as const },
    { repo: 'lib', kind: 'new' as const },
  ];

  it('reads each repository from evidence alone', () => {
    const after = repos([
      preflightRepo('api', {
        status: 'already_published',
        prUrl: 'https://x/pull/9',
        pendingCommits: 0,
      }),
      preflightRepo('cli', { error: failure('publish_pull_request_failed') }),
      preflightRepo('web', {
        status: 'already_published',
        prUrl: 'https://x/pull/41',
        pendingCommits: 0,
      }),
      preflightRepo('lib', { error: failure('publish_push_failed') }),
    ]);
    const results = reconcileResults(attempted, after);
    expect(results.map((r) => [r.repo, resultText(r)])).toEqual([
      ['api', 'Pull request opened'],
      ['cli', 'Branch pushed, pull request not created'],
      ['web', 'Updated'],
      ['lib', 'Failed: Pull-request creation failed'],
    ]);
  });

  it('confirms an update the server measured with its zero commit count omitted', () => {
    // The server's JSON omits `pending_commits: 0`; the push mode it reports
    // only after measuring the pull-request branch is the evidence.
    const withoutCount = (overrides: Partial<CompletionPreflightRepo>) => {
      const { pendingCommits: _omitted, ...rest } = preflightRepo('web', {
        status: 'already_published',
        prUrl: 'https://x/pull/41',
        ...overrides,
      });
      return rest;
    };
    const measured = repos([withoutCount({ pushMode: 'fast_forward' })]);
    expect(reconcileResults([{ repo: 'web', kind: 'update' }], measured)[0]!.outcome).toBe(
      'updated',
    );
    const unmeasured = repos([withoutCount({})]);
    expect(reconcileResults([{ repo: 'web', kind: 'update' }], unmeasured)[0]!.outcome).toBe(
      'not-confirmed',
    );
  });

  it('never claims success without evidence or after a failed read', () => {
    const unchanged = repos([
      preflightRepo('web', {
        status: 'unpublished_changes',
        prUrl: 'https://x/pull/41',
        pendingCommits: 3,
      }),
    ]);
    expect(reconcileResults([{ repo: 'web', kind: 'update' }], unchanged)[0]!.outcome).toBe(
      'not-confirmed',
    );
    expect(reconcileResults(attempted, null).every((r) => r.outcome === 'not-confirmed')).toBe(
      true,
    );
  });

  it('announces what was confirmed and what was not', () => {
    expect(
      deliveredMessage([
        { repo: 'api', kind: 'new', outcome: 'opened', prUrl: 'u' },
        { repo: 'web', kind: 'update', outcome: 'updated' },
      ]),
    ).toBe('Opened a pull request for api; updated web.');
    expect(
      deliveredMessage([
        { repo: 'api', kind: 'new', outcome: 'opened', prUrl: 'u' },
        { repo: 'web', kind: 'update', outcome: 'not-confirmed' },
      ]),
    ).toBe('Opened a pull request for api. web is not confirmed yet.');
  });
});
