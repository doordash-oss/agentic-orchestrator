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
import type { RepositoryState } from '../../../shared/ipc';
import { mockRepoIdentity } from '../test/agenticoMock';
import {
  catalogueConfirmation,
  checkServerPath,
  moveWorkspaceRoot,
  repositoriesUnder,
  samePathOrder,
} from './folderPreparation';

const repo = (path: string): RepositoryState => ({
  name: path.split('/').pop() ?? path,
  path,
  valid: true,
  featureReady: true,
});

describe('repositoriesUnder counts by directory boundary', () => {
  it('counts the folder and its descendants, never a sibling sharing a prefix', () => {
    const repos = [repo('/a/b'), repo('/a/b/c'), repo('/a/bc'), repo('/a/bc/d'), repo('/a')];
    expect(repositoriesUnder(repos, '/a/b').map((r) => r.path)).toEqual(['/a/b', '/a/b/c']);
    expect(repositoriesUnder(repos, '/a/b/').map((r) => r.path)).toEqual(['/a/b', '/a/b/c']);
    expect(repositoriesUnder(repos, '/a')).toHaveLength(5);
  });
});

describe('moveWorkspaceRoot', () => {
  const roots = ['/one', '/two', '/three'];

  it('swaps with the neighbour in the chosen direction', () => {
    expect(moveWorkspaceRoot(roots, '/two', 'up')).toEqual(['/two', '/one', '/three']);
    expect(moveWorkspaceRoot(roots, '/two', 'down')).toEqual(['/one', '/three', '/two']);
  });

  it('refuses to move past either boundary or an unknown path', () => {
    expect(moveWorkspaceRoot(roots, '/one', 'up')).toBeNull();
    expect(moveWorkspaceRoot(roots, '/three', 'down')).toBeNull();
    expect(moveWorkspaceRoot(roots, '/four', 'up')).toBeNull();
  });
});

describe('samePathOrder', () => {
  it('compares order and membership, ignoring trailing separators', () => {
    expect(samePathOrder(['/a/', '/b'], ['/a', '/b'])).toBe(true);
    expect(samePathOrder(['/a', '/b'], ['/b', '/a'])).toBe(false);
    expect(samePathOrder(['/a', '/b'], ['/a', '/b', '/c'])).toBe(false);
  });
});

describe('checkServerPath', () => {
  it('accepts an absolute path and normalizes duplicate and trailing slashes', () => {
    expect(checkServerPath(' /srv//work/ ')).toEqual({ ok: true, path: '/srv/work' });
  });

  it('rejects relative paths and traversal segments with a clear message', () => {
    expect(checkServerPath('srv/work')).toMatchObject({ ok: false, message: /starting with \// });
    expect(checkServerPath('/srv/../etc')).toMatchObject({ ok: false, message: /“\.\.”/ });
    expect(checkServerPath('/srv/./work')).toMatchObject({ ok: false });
    expect(checkServerPath('')).toMatchObject({ ok: false });
  });
});

describe('catalogueConfirmation', () => {
  const identity = mockRepoIdentity('/w/new');
  const withIdentity = (path: string, id = mockRepoIdentity(path)): RepositoryState => ({
    ...repo(path),
    identity: id,
  });

  it('confirms only the same server-resolved identity at the reported path', () => {
    expect(catalogueConfirmation([withIdentity('/w/new')], '/w/new', identity)).toBe('confirmed');
    expect(catalogueConfirmation([withIdentity('/w/other')], '/w/new', identity)).toBe('missing');
    expect(
      catalogueConfirmation(
        [withIdentity('/w/new', mockRepoIdentity('/w/new', { inode: '9999' }))],
        '/w/new',
        identity,
      ),
    ).toBe('different');
    expect(catalogueConfirmation([repo('/w/new')], '/w/new', identity)).toBe('unverified');
    expect(catalogueConfirmation([withIdentity('/w/new')], '/w/new', undefined)).toBe('unverified');
  });
});
