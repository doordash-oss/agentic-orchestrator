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
import { chunkSelectionUpdates, matchesFileScope } from './feedbackFilters';
import type { ReviewFeedbackDraftCommentView } from './reviewFeedbackDraftApi';

function comment(repo: string, path?: string): ReviewFeedbackDraftCommentView {
  return {
    stableRef: `${repo}:${path ?? 'none'}`,
    repo,
    id: 1,
    type: 'review',
    selected: false,
    ...(path === undefined ? {} : { path }),
  };
}

describe('matchesFileScope', () => {
  const scope = { repo: 'a', path: 'src/x.ts', oldPath: 'src/y.ts' };

  it('matches the exact repository and path only', () => {
    expect(matchesFileScope(comment('a', 'src/x.ts'), scope, false)).toBe(true);
    expect(matchesFileScope(comment('b', 'src/x.ts'), scope, false)).toBe(false);
    expect(matchesFileScope(comment('a', 'src/x.ts.orig'), scope, false)).toBe(false);
    expect(matchesFileScope(comment('a', 'SRC/X.TS'), scope, false)).toBe(false);
    expect(matchesFileScope(comment('a'), scope, true)).toBe(false);
  });

  it('includes the rename source only when asked', () => {
    expect(matchesFileScope(comment('a', 'src/y.ts'), scope, false)).toBe(false);
    expect(matchesFileScope(comment('a', 'src/y.ts'), scope, true)).toBe(true);
  });
});

describe('chunkSelectionUpdates', () => {
  it('deduplicates by reference and bounds each batch at 512', () => {
    const updates = Array.from({ length: 513 }, (_, index) => ({
      stableRef: `r${index}`,
      selected: true,
    }));
    const batches = chunkSelectionUpdates([...updates, { stableRef: 'r0', selected: false }]);
    expect(batches.map((batch) => batch.length)).toEqual([512, 1]);
    expect(batches[0]![0]).toEqual({ stableRef: 'r0', selected: true });
  });
});
