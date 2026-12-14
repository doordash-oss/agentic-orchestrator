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
import { SessionHandoffStore } from '../sessionHandoff';
import type { SessionHandoff } from '../../shared/ipc';

const MAIN = 7;
const SETTINGS = 8;

function store(mainId: { current: number } = { current: MAIN }) {
  return new SessionHandoffStore({ isMainWindowSender: (id) => id === mainId.current });
}

function handoff(generation: number, featureId = 'abcd1234ef567890'): SessionHandoff {
  return {
    generation,
    servers: [
      {
        serverKey: 'default-runtime',
        entries: [{ kind: 'supervisor' }, { kind: 'feature', featureId }],
        index: 1,
        views: [],
      },
    ],
  };
}

describe('SessionHandoffStore', () => {
  it('starts empty: a fresh process has no session data', () => {
    expect(store().read(MAIN)).toEqual({ handoff: null });
  });

  it('hands the latest state to the main window across a reload', () => {
    const handoffs = store();
    expect(handoffs.replace(MAIN, handoff(1))).toEqual({ accepted: true });
    expect(handoffs.read(MAIN).handoff).toEqual(handoff(1));
  });

  it('refuses another window, reading or replacing', () => {
    const handoffs = store();
    handoffs.replace(MAIN, handoff(1));
    expect(() => handoffs.read(SETTINGS)).toThrow();
    expect(() => handoffs.replace(SETTINGS, handoff(9, 'ffff0000ffff0000'))).toThrow();
    expect(handoffs.read(MAIN).handoff).toEqual(handoff(1));
  });

  it('serves a recreated main window, and refuses a stale generation', () => {
    const mainId = { current: MAIN };
    const handoffs = store(mainId);
    handoffs.replace(MAIN, handoff(3));
    // The window is recreated under a new webContents id.
    mainId.current = 11;
    expect(() => handoffs.read(MAIN)).toThrow();
    expect(handoffs.read(11).handoff?.generation).toBe(3);
    expect(handoffs.replace(11, handoff(2, 'ffff0000ffff0000'))).toEqual({ accepted: false });
    expect(handoffs.replace(11, handoff(4, 'ffff0000ffff0000'))).toEqual({ accepted: true });
    expect(handoffs.read(11).handoff?.generation).toBe(4);
  });

  it('keeps the newest drafts: a stale window cannot clear or replace them', () => {
    const handoffs = store();
    const withDrafts = (generation: number, help: string): SessionHandoff => ({
      ...handoff(generation),
      drafts: {
        supervisor: [],
        creation: [],
        attention: [
          {
            serverKey: 'default-runtime',
            questions: [],
            help: [{ requestKey: 'help:1', text: help }],
          },
        ],
      },
    });
    handoffs.replace(MAIN, withDrafts(5, 'newer'));
    expect(handoffs.replace(MAIN, withDrafts(4, 'older'))).toEqual({ accepted: false });
    expect(handoffs.replace(MAIN, handoff(4))).toEqual({ accepted: false });
    expect(handoffs.read(MAIN).handoff?.drafts?.attention[0]?.help[0]?.text).toBe('newer');
  });
});
