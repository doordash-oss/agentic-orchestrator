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
 * How the Changes workspace spends its measured width: which diff mode shows
 * and whether the changed-file list docks as a rail or waits in a drawer.
 * The preference is what the reader chose (null: none yet); the decision is
 * what fits. Split needs more than 900 px of diff width. A deliberate Split
 * may push the list into the drawer to fit; the default never does, keeping
 * the docked list with Unified. A small band below each threshold holds the
 * current decision so a resize at the edge does not flip back and forth.
 */
export type ChangesMode = 'unified' | 'side-by-side';
export type FileListPresentation = 'rail' | 'drawer';

/** The rail's preferred width, including its divider. */
export const FILE_RAIL_WIDTH = 264;
/** Split needs strictly more diff width than this. */
export const SPLIT_MIN_WIDTH = 900;
/** Narrowest diff width that keeps Unified readable beside the rail. */
const UNIFIED_MIN_WIDTH = 380;
/** Width a current decision may lose before it gives way. */
const HYSTERESIS = 24;

export interface ChangesLayoutDecision {
  mode: ChangesMode;
  list: FileListPresentation;
  /** True when Split was chosen but does not fit, so Unified shows instead. */
  fallback?: true;
}

export function decideChangesLayout({
  width,
  preference,
  previous,
}: {
  width: number;
  preference: ChangesMode | null;
  previous?: ChangesLayoutDecision;
}): ChangesLayoutDecision {
  const slack = (holds: boolean) => (holds ? HYSTERESIS : 0);
  const splitBeside =
    width - FILE_RAIL_WIDTH >
    SPLIT_MIN_WIDTH - slack(previous?.mode === 'side-by-side' && previous.list === 'rail');
  const splitAlone =
    width >
    SPLIT_MIN_WIDTH - slack(previous?.mode === 'side-by-side' && previous.list === 'drawer');
  const unifiedList: FileListPresentation =
    width - FILE_RAIL_WIDTH >= UNIFIED_MIN_WIDTH - slack(previous?.list === 'rail')
      ? 'rail'
      : 'drawer';

  if (preference === 'unified') return { mode: 'unified', list: unifiedList };
  if (splitBeside) return { mode: 'side-by-side', list: 'rail' };
  if (preference === 'side-by-side') {
    if (splitAlone) return { mode: 'side-by-side', list: 'drawer' };
    return { mode: 'unified', list: unifiedList, fallback: true };
  }
  return { mode: 'unified', list: unifiedList };
}
