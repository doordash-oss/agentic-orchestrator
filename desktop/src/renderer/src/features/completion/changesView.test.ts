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
import {
  fileListLabels,
  parseFeatureChangesView,
  rememberFilePosition,
  MAX_REMEMBERED_FILES,
} from './changesView';

describe('fileListLabels', () => {
  it('shows the shortest distinguishing folders for a shared name', () => {
    const labels = fileListLabels([
      'web/src/app/index.ts',
      'api/src/app/index.ts',
      'README.md',
      'docs/guide.md',
    ]);
    expect(labels.get('web/src/app/index.ts')).toEqual({ name: 'index.ts', folder: 'web/src/app' });
    expect(labels.get('api/src/app/index.ts')).toEqual({ name: 'index.ts', folder: 'api/src/app' });
    expect(labels.get('README.md')).toEqual({ name: 'README.md', folder: '' });
    expect(labels.get('docs/guide.md')).toEqual({ name: 'guide.md', folder: 'docs' });
  });

  it('stops at the first differing folder', () => {
    const labels = fileListLabels(['a/x/b/main.go', 'a/y/c/main.go']);
    expect(labels.get('a/x/b/main.go')?.folder).toBe('…/b');
    expect(labels.get('a/y/c/main.go')?.folder).toBe('…/c');
  });

  it('tells a root file from a nested one of the same name', () => {
    const labels = fileListLabels(['main.go', 'cmd/main.go']);
    expect(labels.get('main.go')?.folder).toBe('');
    expect(labels.get('cmd/main.go')?.folder).toBe('cmd');
  });
});

describe('remembered file positions', () => {
  it('keeps the most recent first, replaces the same identity and stays bounded', () => {
    let positions = [] as ReturnType<typeof rememberFilePosition>;
    for (let index = 0; index < MAX_REMEMBERED_FILES + 5; index += 1) {
      positions = rememberFilePosition(positions, { repo: 'r', path: `f${index}`, diffTop: index });
    }
    positions = rememberFilePosition(positions, { repo: 'r', path: 'f10', diffTop: 99 });
    expect(positions).toHaveLength(MAX_REMEMBERED_FILES);
    expect(positions[0]).toEqual({ repo: 'r', path: 'f10', diffTop: 99 });
    expect(positions.filter((entry) => entry.path === 'f10')).toHaveLength(1);
  });

  it('validates a remembered view with positions and per-repository files', () => {
    expect(
      parseFeatureChangesView({
        repo: 'r',
        runNumber: 3,
        repoFiles: [{ repo: 'r', path: 'a' }],
        positions: [{ repo: 'r', path: 'a', line: { side: 'new', number: 4 }, mode: 'unified' }],
      }),
    ).toBeDefined();
    expect(parseFeatureChangesView({ repo: 'r', positions: [{ repo: 'r' }] })).toBeUndefined();
  });
});
