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
 * A feature row's 16 px state symbol. Every state has its own shape, so the
 * state reads without colour; the row's visible state text carries the words.
 * Drawn on the shared 24-unit grid with round joins, like every other icon.
 */
import type { ReactNode } from 'react';
import type { RowState } from './sidebarGroups';

const SHAPES: Readonly<Record<RowState, ReactNode>> = {
  failed: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m9 9 6 6M15 9l-6 6" />
    </>
  ),
  waiting: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v5.5" />
      <path d="M12 16.4v.1" />
    </>
  ),
  paused: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M10 9v6M14 9v6" />
    </>
  ),
  running: (
    <>
      <path d="M12 3.5a8.5 8.5 0 1 1-8.5 8.5" />
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
    </>
  ),
  // Two paths that meet: work handed between agents.
  coordinating: (
    <>
      <path d="M4.5 18 12 6l7.5 12" />
      <path d="M8 13.5h8" />
    </>
  ),
  'at-rest': <circle cx="12" cy="12" r="8.5" />,
  published: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.5 14.5 15 9M10.5 9H15v4.5" />
    </>
  ),
  done: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.5 12.3 2.4 2.4 4.6-5" />
    </>
  ),
};

export function RowStateGlyph({ state }: { state: RowState }) {
  return (
    <svg
      className="sidebar__state-glyph"
      data-state={state}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {SHAPES[state]}
    </svg>
  );
}
