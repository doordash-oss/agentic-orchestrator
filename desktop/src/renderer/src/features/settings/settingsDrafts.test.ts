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

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clear,
  discard,
  draftKeyId,
  getDraft,
  hasDirty,
  list,
  markDirty,
  resetSettingsDraftsForTests,
  subscribe,
  useSettingsDrafts,
  type DraftKey,
} from './settingsDrafts';

afterEach(() => resetSettingsDraftsForTests());

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const defaultsA: DraftKey = { serverKey: A, editor: 'workspace-defaults' };
const defaultsB: DraftKey = { serverKey: B, editor: 'workspace-defaults' };
const featureA1: DraftKey = {
  serverKey: A,
  editor: 'feature-config',
  featureId: 'f1',
  runId: 'r1',
};
const featureA1OtherRun: DraftKey = { ...featureA1, runId: 'r2' };

describe('settingsDrafts', () => {
  it('keeps independent drafts per server, editor, feature and run', () => {
    markDirty(defaultsA, { inquireness: 'high' }, { label: 'Workspace defaults' });
    markDirty(defaultsB, { inquireness: 'none' });
    markDirty(featureA1, { model: 'x' });

    expect(getDraft(defaultsA)?.draft).toEqual({ inquireness: 'high' });
    expect(getDraft(defaultsA)?.label).toBe('Workspace defaults');
    expect(getDraft(defaultsB)?.draft).toEqual({ inquireness: 'none' });
    expect(getDraft(featureA1OtherRun)).toBeUndefined();
    expect(list(A).map((entry) => entry.key.editor)).toEqual([
      'workspace-defaults',
      'feature-config',
    ]);
    expect(list()).toHaveLength(3);
    expect(draftKeyId(featureA1)).not.toBe(draftKeyId(featureA1OtherRun));
  });

  it('answers hasDirty for one server or any', () => {
    expect(hasDirty()).toBe(false);
    markDirty(defaultsB, 1);
    expect(hasDirty()).toBe(true);
    expect(hasDirty(A)).toBe(false);
    expect(hasDirty(B)).toBe(true);
  });

  it('replaces a draft on a repeat markDirty and distinguishes clear from discard', () => {
    const changes: string[] = [];
    const unsubscribe = subscribe((change) => changes.push(change.type));
    markDirty(defaultsA, 1);
    markDirty(defaultsA, 2);
    expect(getDraft(defaultsA)?.draft).toBe(2);
    expect(list()).toHaveLength(1);

    clear(defaultsA);
    markDirty(defaultsA, 3);
    discard(defaultsA);
    // Clearing or discarding an absent draft is silent.
    discard(defaultsA);
    clear(defaultsB);
    expect(changes).toEqual(['dirty', 'dirty', 'cleared', 'dirty', 'discarded']);

    unsubscribe();
    markDirty(defaultsA, 4);
    expect(changes).toHaveLength(5);
  });

  it('copies keys so a caller mutating its key cannot move a draft', () => {
    const key: DraftKey = { serverKey: A, editor: 'workspace-defaults' };
    markDirty(key, 'draft');
    key.serverKey = B;
    expect(hasDirty(A)).toBe(true);
    expect(hasDirty(B)).toBe(false);
  });

  it('re-renders subscribers with a stable snapshot between changes', () => {
    const renders = vi.fn();
    const { result } = renderHook(() => {
      const drafts = useSettingsDrafts(A);
      renders(drafts);
      return drafts;
    });
    expect(result.current).toEqual([]);
    const first = result.current;
    act(() => markDirty(defaultsB, 'other server'));
    // Another server's change re-renders but yields an equal list for A.
    expect(result.current).toEqual(first);
    act(() => markDirty(defaultsA, 'mine'));
    expect(result.current.map((entry) => entry.draft)).toEqual(['mine']);
    act(() => discard(defaultsA));
    expect(result.current).toEqual([]);
  });
});
