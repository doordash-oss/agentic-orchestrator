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

/**
 * Pure paging model behind the run switcher. The server lists runs newest
 * first in fixed pages that include the current run, may skip a run that
 * vanished (a gap) and shift when a new run starts while the reader pages.
 * The switcher instead reveals eight distinct sealed predecessors per Load
 * older step, so this model accumulates server pages by run identity and
 * decides when another page is needed. It never fabricates a run number and
 * never repeats one.
 */
import type { CanonicalError, RunListResult, RunSummaryView } from '../../../shared/ipc';

/** Sealed predecessors revealed per Load older step. */
export const RUN_REVEAL_STEP = 8;
/** Server page size requested for the run list. */
export const RUN_SERVER_PAGE_SIZE = 8;

export interface RunHistoryPages {
  /** The current run, which the list pins separately and never repeats. */
  currentRunNumber: number;
  /** Distinct sealed predecessors seen so far, newest first by number. */
  runs: readonly RunSummaryView[];
  /** The next server page to request. */
  nextPage: number;
  /** The server's last reported total, used to detect history that shrank. */
  serverTotal: number | null;
  /** No more server pages remain. */
  exhausted: boolean;
  /** How many sealed predecessors the reader asked to see. */
  revealed: number;
  /** A run the reader must be able to reach (the selection on reopen). */
  mustReveal: number | null;
  /** The failed page, kept so Retry asks for exactly it. */
  error: { error: CanonicalError; page: number } | null;
  /** Run numbers returned since the last pass began at page 1. */
  passSeen: readonly number[];
  /** After history shrank, every page up to this one is read again before stopping. */
  rereadThrough: number;
}

export function initialRunHistory(currentRunNumber: number): RunHistoryPages {
  return {
    currentRunNumber,
    runs: [],
    nextPage: 1,
    serverTotal: null,
    exhausted: false,
    revealed: RUN_REVEAL_STEP,
    mustReveal: null,
    error: null,
    passSeen: [],
    rereadThrough: 0,
  };
}

/**
 * Starts a fresh pass from the first server page while keeping every loaded
 * choice (opening the menu again, or a changed current run). Choices are
 * reconciled by run number as pages return.
 */
export function restartRunHistory(
  state: RunHistoryPages,
  currentRunNumber: number,
  mustReveal: number | null,
): RunHistoryPages {
  return {
    ...state,
    currentRunNumber,
    runs: state.runs.filter((run) => run.runNumber !== currentRunNumber),
    nextPage: 1,
    exhausted: false,
    mustReveal,
    error: null,
    passSeen: [],
  };
}

/** One more Load older step. */
export function revealOlder(state: RunHistoryPages): RunHistoryPages {
  const shown = visibleRuns(state).length;
  return { ...state, revealed: shown + RUN_REVEAL_STEP, error: null };
}

/** Merges one server page, reconciling by run identity. */
export function mergeRunPage(
  state: RunHistoryPages,
  page: number,
  result: RunListResult,
): RunHistoryPages {
  // History that shrank shifts later runs onto pages already read. Discard
  // this page and read again from the start through it rather than skip one.
  if (state.serverTotal !== null && result.total < state.serverTotal && page > 1) {
    return {
      ...state,
      nextPage: 1,
      serverTotal: result.total,
      exhausted: false,
      error: null,
      passSeen: [],
      rereadThrough: page,
    };
  }
  // An owner whose current run is not known here (a pass's parent) takes its
  // newest run as current: run numbers only grow and the newest is current.
  const currentRunNumber =
    state.currentRunNumber > 0 || page !== 1 || result.runs.length === 0
      ? state.currentRunNumber
      : Math.max(...result.runs.map((run) => run.runNumber));
  const passSeen = page === 1 ? [] : [...state.passSeen];
  const byNumber = new Map(state.runs.map((run) => [run.runNumber, run] as const));
  for (const run of result.runs) {
    if (run.runNumber <= 0) continue;
    passSeen.push(run.runNumber);
    if (run.runNumber === currentRunNumber) continue;
    byNumber.set(run.runNumber, run);
  }
  // Within the span this pass has covered, the server's list is the truth:
  // a remembered run it no longer returns is gone, not hidden.
  const seen = new Set(passSeen);
  const oldest = passSeen.length === 0 ? Infinity : Math.min(...passSeen);
  const runs = [...byNumber.values()]
    .filter((run) => run.runNumber < oldest || seen.has(run.runNumber))
    .sort((a, b) => b.runNumber - a.runNumber);
  return {
    ...state,
    currentRunNumber,
    runs,
    nextPage: page + 1,
    serverTotal: result.total,
    exhausted: result.totalPages === 0 || page >= result.totalPages,
    error: null,
    passSeen,
  };
}

/** A page beyond the end (history shrank mid-paging) reads as exhaustion. */
export function pageOutOfRange(state: RunHistoryPages): RunHistoryPages {
  return { ...state, exhausted: true, error: null };
}

export function failRunPage(
  state: RunHistoryPages,
  page: number,
  error: CanonicalError,
): RunHistoryPages {
  return { ...state, error: { error, page } };
}

/** The page to request next, or null when the visible target is satisfied. */
export function pageToFetch(state: RunHistoryPages): number | null {
  if (state.error !== null || state.exhausted) return null;
  if (state.nextPage === 1 || state.nextPage <= state.rereadThrough) return state.nextPage;
  const reached =
    state.mustReveal === null || state.runs.some((run) => run.runNumber === state.mustReveal);
  if (state.runs.length >= state.revealed && reached) return null;
  return state.nextPage;
}

/** Sealed choices shown: the revealed count, stretched to include the selection and one neighbor. */
export function visibleRuns(state: RunHistoryPages): readonly RunSummaryView[] {
  let count = Math.min(state.revealed, state.runs.length);
  if (state.mustReveal !== null) {
    const index = state.runs.findIndex((run) => run.runNumber === state.mustReveal);
    if (index >= 0) count = Math.max(count, Math.min(index + 2, state.runs.length));
  }
  return state.runs.slice(0, count);
}

/** Whether Load older has anything left to show. */
export function canRevealOlder(state: RunHistoryPages): boolean {
  return visibleRuns(state).length < state.runs.length || !state.exhausted;
}
