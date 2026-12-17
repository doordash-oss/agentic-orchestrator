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
import { deliveryPreflight, deliverySnapshot, preflightRepo } from './deliveryFixtures';
import { classifyRepos } from './deliveryRepos';
import {
  blockingRows,
  changesConsentRequired,
  failingRepoOf,
  markRows,
  mergeFailureReport,
  rowSignature,
  scopeRows,
} from './mergeModel';

const error = (diagnostics: string) => ({ summary: 'Merge failed.', diagnostics });

describe('merge scope', () => {
  it('keeps the server order and classifies behind, blocked and rebasing apart', () => {
    const rows = scopeRows(
      deliverySnapshot({
        repoStatus: [{ name: 'c', publishable: false, rebaseStatus: 'running' }],
      }),
      deliveryPreflight([
        preflightRepo('b', { freshness: 'behind' }),
        preflightRepo('a', { status: 'blocked', blocker: 'rebase target not found' }),
        preflightRepo('c', { publishable: false }),
      ]),
    );
    expect(rows.map((row) => [row.repo, row.position])).toEqual([
      ['b', 'behind'],
      ['a', 'blocked'],
      ['c', 'rebasing'],
    ]);
    expect(blockingRows(rows).map((row) => row.repo)).toEqual(['a', 'c']);
  });

  it('treats a missing cleanliness report as needing consent', () => {
    const clean = scopeRows(deliverySnapshot(), deliveryPreflight([preflightRepo('a')]));
    expect(changesConsentRequired(clean)).toBe(false);
    const unknown = scopeRows(
      deliverySnapshot(),
      deliveryPreflight([preflightRepo('a', { pendingDirty: undefined })]),
    );
    expect(changesConsentRequired(unknown)).toBe(true);
  });

  it('marks a same-count file change, an addition and a removal', () => {
    const before = scopeRows(
      deliverySnapshot(),
      deliveryPreflight([
        preflightRepo('a', { pendingDirty: true, pendingDirtyFiles: ['x'] }),
        preflightRepo('b'),
      ]),
    );
    const after = scopeRows(
      deliverySnapshot(),
      deliveryPreflight([
        preflightRepo('a', { pendingDirty: true, pendingDirtyFiles: ['y'] }),
        preflightRepo('c'),
      ]),
    );
    expect(markRows(before, after, rowSignature).map((r) => [r.row.repo, r.mark])).toEqual([
      ['a', 'changed'],
      ['c', 'added'],
      ['b', 'removed'],
    ]);
  });
});

describe('stopped merge', () => {
  it('names only a known repository, preferring the longest match', () => {
    expect(failingRepoOf(error('api-v2: conflict'), ['api', 'api-v2'])).toBe('api-v2');
    expect(failingRepoOf(error('commit failed: web: exit 1'), ['api', 'web'])).toBe('web');
    expect(failingRepoOf(error('something broke'), ['api'])).toBeUndefined();
  });

  it('confirms merges only from the refreshed status and marks later repositories unattempted', () => {
    const reviewed = scopeRows(
      deliverySnapshot(),
      deliveryPreflight([
        preflightRepo('a', { publishable: false }),
        preflightRepo('b', { publishable: false }),
        preflightRepo('c', { publishable: false, pendingDirty: undefined }),
        preflightRepo('d', { publishable: false }),
      ]),
    );
    const after = classifyRepos(
      deliveryPreflight([
        preflightRepo('a', { publishable: false, status: 'completed' }),
        preflightRepo('b', { publishable: false }),
        preflightRepo('c', { publishable: false }),
        preflightRepo('d', { publishable: false }),
      ]),
    );
    const report = mergeFailureReport(reviewed, after, error('c: conflict'));
    expect(report.failing).toBe('c');
    expect(report.repos.map((r) => [r.repo, r.outcome])).toEqual([
      ['a', 'merged'],
      ['b', 'unknown'],
      ['c', 'failed'],
      ['d', 'not-attempted'],
    ]);
    expect(report.repos[2]!.note).toContain('may have committed');
    expect(mergeFailureReport(reviewed, null, error('c: x')).repos[0]!.outcome).toBe('unknown');
  });
});
