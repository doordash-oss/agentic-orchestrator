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
import type { RunListResult, RunSummaryView } from '../../../shared/ipc';
import {
  RUN_SERVER_PAGE_SIZE,
  canRevealOlder,
  failRunPage,
  initialRunHistory,
  mergeRunPage,
  pageOutOfRange,
  pageToFetch,
  restartRunHistory,
  revealOlder,
  visibleRuns,
  type RunHistoryPages,
} from './runHistoryPages';

const run = (runNumber: number): RunSummaryView => ({ runNumber, artifactCount: 0 });

/** A fake server over run numbers (ascending), newest first, with optional vanished runs. */
function serverPage(numbers: number[], page: number, vanished: number[] = []): RunListResult {
  const newestFirst = [...numbers].sort((a, b) => b - a);
  const total = newestFirst.length;
  const slice = newestFirst.slice((page - 1) * RUN_SERVER_PAGE_SIZE, page * RUN_SERVER_PAGE_SIZE);
  return {
    runs: slice.filter((n) => !vanished.includes(n)).map(run),
    page,
    pageSize: RUN_SERVER_PAGE_SIZE,
    total,
    totalPages: Math.ceil(total / RUN_SERVER_PAGE_SIZE),
  };
}

function drain(state: RunHistoryPages, numbers: () => number[], vanished: number[] = []) {
  let next = state;
  let page = pageToFetch(next);
  let guard = 0;
  while (page !== null && guard++ < 50) {
    next = mergeRunPage(next, page, serverPage(numbers(), page, vanished));
    page = pageToFetch(next);
  }
  return next;
}

const numbersOf = (state: RunHistoryPages) => visibleRuns(state).map((r) => r.runNumber);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('run history paging', () => {
  it('shows Current plus nine predecessors as eight, then the remaining one', () => {
    const all = range(1, 10);
    let state = drain(initialRunHistory(10), () => all);
    expect(numbersOf(state)).toEqual([9, 8, 7, 6, 5, 4, 3, 2]);
    expect(canRevealOlder(state)).toBe(true);
    state = drain(revealOlder(state), () => all);
    expect(numbersOf(state)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(canRevealOlder(state)).toBe(false);
  });

  it('never fabricates a vanished run and still fills eight from later pages', () => {
    const all = range(1, 12);
    const state = drain(initialRunHistory(12), () => all, [9, 5]);
    expect(numbersOf(state)).toEqual([11, 10, 8, 7, 6, 4, 3, 2]);
  });

  it('keeps a current-only history usable and exhausted', () => {
    const state = drain(initialRunHistory(1), () => [1]);
    expect(numbersOf(state)).toEqual([]);
    expect(canRevealOlder(state)).toBe(false);
  });

  it('does not repeat or skip runs when a new current run starts during paging', () => {
    let all = range(1, 20);
    let state = drain(initialRunHistory(20), () => all);
    expect(numbersOf(state)).toEqual(range(12, 19).reverse());
    // Run 21 starts: every server page shifts by one.
    all = range(1, 21);
    state = drain(revealOlder(state), () => all);
    expect(numbersOf(state)).toEqual(range(4, 19).reverse());
    state = drain(revealOlder(state), () => all);
    expect(numbersOf(state)).toEqual(range(1, 19).reverse());
    expect(new Set(numbersOf(state)).size).toBe(numbersOf(state).length);
  });

  it('rereads from the start when history shrinks rather than skipping a run', () => {
    let all = range(1, 20);
    let state = drain(initialRunHistory(20), () => all);
    all = all.filter((n) => n !== 15 && n !== 14);
    state = drain(revealOlder(state), () => all);
    expect(numbersOf(state)).toEqual(
      range(2, 19)
        .filter((n) => n !== 15 && n !== 14)
        .reverse(),
    );
  });

  it('keeps loaded choices and retries exactly the failed page', () => {
    const all = range(1, 20);
    let state = drain(initialRunHistory(20), () => all);
    state = revealOlder(state);
    const page = pageToFetch(state)!;
    state = failRunPage(state, page, { code: 'unavailable', message: 'x' } as never);
    // Every choice loaded so far stays (the first step needed two pages).
    expect(numbersOf(state)).toEqual(range(5, 19).reverse());
    expect(pageToFetch(state)).toBeNull();
    expect(state.error?.page).toBe(page);
    state = { ...state, error: null };
    expect(pageToFetch(state)).toBe(page);
  });

  it('distinguishes exhaustion from a page beyond the end', () => {
    const state = pageOutOfRange(revealOlder(drain(initialRunHistory(20), () => range(1, 20))));
    expect(state.exhausted).toBe(true);
    expect(state.error).toBeNull();
  });

  it('reveals the selected run and a neighbor on reopen, keeping loaded choices', () => {
    const all = range(1, 30);
    let state = drain(initialRunHistory(30), () => all);
    state = restartRunHistory(state, 30, 12);
    expect(numbersOf(state)).toHaveLength(8);
    state = drain(state, () => all);
    expect(numbersOf(state)).toContain(12);
    expect(numbersOf(state)).toContain(11);
  });

  it('reconciles a changed record by identity', () => {
    let state = drain(initialRunHistory(3), () => [1, 2, 3]);
    state = mergeRunPage(restartRunHistory(state, 3, null), 1, {
      runs: [{ ...run(2), sealReason: 'Rewind' }],
      page: 1,
      pageSize: 8,
      total: 3,
      totalPages: 1,
    });
    expect(visibleRuns(state).find((r) => r.runNumber === 2)?.sealReason).toBe('Rewind');
    expect(numbersOf(state)).toEqual([2, 1]);
  });

  it('takes the newest run as current when the owner does not know it', () => {
    const state = drain(initialRunHistory(0), () => range(1, 4));
    expect(state.currentRunNumber).toBe(4);
    expect(numbersOf(state)).toEqual([3, 2, 1]);
  });
});
