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
import { featureSnapshot } from '../../test/agenticoMock';
import { SessionHandoffSchema } from '../../../../shared/ipc';
import { SidebarDisclosureStore } from './sidebarDisclosure';
import { buildSidebarModel } from './sidebarGroups';

const feature = (id: string, status: string) =>
  featureSnapshot({
    id,
    name: id,
    status,
    setup: { status: 'done', attempt: 1, tasks: [] },
    actions: [],
  });

const doneOnly = buildSidebarModel([feature('d', 'Done')], []);
const withResting = buildSidebarModel([feature('d', 'Done'), feature('r', 'CodeReady')], []);
const empty = buildSidebarModel([], []);

describe('SidebarDisclosureStore defaults', () => {
  it('opens Needs you and Running, and Ready & past only for unfinished work', () => {
    const store = new SidebarDisclosureStore();
    expect(store.isOpen('a', 'needs-you', null)).toBe(true);
    expect(store.isOpen('a', 'running', doneOnly)).toBe(true);
    expect(store.isOpen('a', 'ready', doneOnly)).toBe(false);
    expect(store.isOpen('a', 'ready', withResting)).toBe(true);
  });

  it('opens an untouched done-only group once unfinished work arrives, then keeps it open', () => {
    const store = new SidebarDisclosureStore();
    store.observe('a', doneOnly);
    expect(store.isOpen('a', 'ready', doneOnly)).toBe(false);
    store.observe('a', withResting);
    expect(store.isOpen('a', 'ready', withResting)).toBe(true);
    // Everything finishes: it stays open.
    store.observe('a', doneOnly);
    expect(store.isOpen('a', 'ready', doneOnly)).toBe(true);
  });

  it('never settles the choice from loading or empty lists', () => {
    const store = new SidebarDisclosureStore();
    store.observe('a', empty);
    expect(store.isOpen('a', 'ready', null)).toBe(false);
    expect(store.isOpen('a', 'ready', doneOnly)).toBe(false);
    store.observe('a', withResting);
    expect(store.isOpen('a', 'ready', doneOnly)).toBe(true);
  });
});

describe('SidebarDisclosureStore manual choices', () => {
  it('lets a choice win through regrouping and the group vanishing and returning', () => {
    const store = new SidebarDisclosureStore();
    store.setOpen('a', 'ready', false);
    store.observe('a', withResting);
    expect(store.isOpen('a', 'ready', withResting)).toBe(false);
    store.observe('a', empty);
    expect(store.isOpen('a', 'ready', withResting)).toBe(false);
    store.setOpen('a', 'running', false);
    expect(store.isOpen('a', 'running', empty)).toBe(false);
  });

  it('keeps each server separate across A–B–A switches', () => {
    const store = new SidebarDisclosureStore();
    store.setOpen('a', 'running', false);
    expect(store.isOpen('b', 'running', null)).toBe(true);
    store.setOpen('b', 'needs-you', false);
    expect(store.isOpen('a', 'running', null)).toBe(false);
    expect(store.isOpen('a', 'needs-you', null)).toBe(true);
  });

  it('notifies only on a real change', () => {
    const store = new SidebarDisclosureStore();
    let calls = 0;
    store.subscribe(() => (calls += 1));
    store.setOpen('a', 'running', false);
    store.setOpen('a', 'running', false);
    expect(calls).toBe(1);
  });
});

describe('SidebarDisclosureStore handoff', () => {
  it('survives a reload or window recreation through a valid handoff', () => {
    const store = new SidebarDisclosureStore();
    store.setOpen('a', 'ready', true);
    store.setOpen('a', 'needs-you', false);
    store.observe('b', withResting);
    const sidebar = store.exportHandoff();
    expect(() => SessionHandoffSchema.parse({ generation: 1, servers: [], sidebar })).not.toThrow();

    const restored = new SidebarDisclosureStore();
    restored.importHandoff(sidebar);
    expect(restored.isOpen('a', 'ready', doneOnly)).toBe(true);
    expect(restored.isOpen('a', 'needs-you', null)).toBe(false);
    expect(restored.isOpen('b', 'ready', doneOnly)).toBe(true);
    // A fresh process starts from defaults.
    expect(new SidebarDisclosureStore().isOpen('a', 'needs-you', null)).toBe(true);
  });
});
