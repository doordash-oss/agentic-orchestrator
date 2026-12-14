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
 * The plain-language voice of a tool run: what kind of work each step was,
 * what the live line says the agent is doing now, and the recap a finished
 * run folds to. The folded line never carries a path or a command; those
 * stay in the step details the reader opens.
 */

/** The kinds of work a tool step can be; `other` is the safe generic wording. */
export type ActivityKind =
  'read' | 'search' | 'edit' | 'command' | 'web' | 'delegate' | 'plan' | 'other';

/** One visible step in a run of tools, in order. */
export interface ActivityStep {
  /** The source row's identity, stable across paging and replays. */
  key: string;
  /** The sanitized label shown in the opened details. */
  label: string;
  kind: ActivityKind;
}

// First match wins: "todo write" is planning and "web search" is browsing,
// not an edit or a workspace search.
const KIND_PATTERNS: readonly (readonly [ActivityKind, RegExp])[] = [
  ['plan', /\b(todo|todos|plan)\b/],
  ['web', /\b(web|fetch|browse|browser|http|url)\b/],
  ['edit', /\b(edit|multi ?edit|write|apply ?patch|patch|str ?replace|create file)\b/],
  ['search', /\b(grep|glob|search|find|ls|list|rg|ripgrep)\b/],
  ['read', /\b(read|view|cat|open|head|tail)\b/],
  ['command', /\b(bash|shell|exec|command|run|terminal|sh|powershell)\b/],
  ['delegate', /\b(task|agent|subagent|delegate)\b/],
];

/** Classifies a tool by its (friendly or raw) name; unknown tools are `other`. */
export function activityKind(tool: string | undefined): ActivityKind {
  const name = (tool ?? '')
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLocaleLowerCase();
  if (name === '') return 'other';
  for (const [kind, pattern] of KIND_PATTERNS) {
    if (pattern.test(name)) return kind;
  }
  return 'other';
}

/** What the live line says while a step of this kind is the newest. */
const CURRENT_ACTION: Readonly<Record<ActivityKind, string>> = {
  read: 'Reading files',
  search: 'Searching',
  edit: 'Editing files',
  command: 'Running a command',
  web: 'Browsing the web',
  delegate: 'Delegating work',
  plan: 'Updating the plan',
  other: 'Using a tool',
};

/** How a finished run names each kind of work it did. */
const RECAP_PHRASE: Readonly<Record<ActivityKind, string>> = {
  read: 'read files',
  search: 'searched',
  edit: 'edited files',
  command: 'ran commands',
  web: 'browsed the web',
  delegate: 'delegated work',
  plan: 'updated the plan',
  other: 'used tools',
};

/** The most kinds a recap names before counting the rest. */
const RECAP_KINDS = 3;

/** The live line's plain-language action for the newest step. */
export function currentAction(steps: readonly ActivityStep[]): string {
  const latest = steps.at(-1);
  return latest === undefined ? '' : CURRENT_ACTION[latest.kind];
}

/** The distinct kinds of work in first-seen order. */
export function distinctKinds(steps: readonly ActivityStep[]): ActivityKind[] {
  return [...new Set(steps.map((step) => step.kind))];
}

/**
 * "Read files, searched and ran commands": the distinct kinds in first-seen
 * order. Past three kinds, the first two lead and the rest are counted:
 * "Read files, searched and 3 more".
 */
export function activityRecap(steps: readonly ActivityStep[]): string {
  const kinds = distinctKinds(steps).map((kind) => RECAP_PHRASE[kind]);
  if (kinds.length === 0) return '';
  const shown =
    kinds.length <= RECAP_KINDS
      ? kinds
      : [...kinds.slice(0, RECAP_KINDS - 1), `${String(kinds.length - (RECAP_KINDS - 1))} more`];
  const sentence =
    shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)!}`;
  return sentence.charAt(0).toLocaleUpperCase() + sentence.slice(1);
}

/** "1 step", "12 steps". */
export function stepCount(count: number): string {
  return `${String(count)} ${count === 1 ? 'step' : 'steps'}`;
}
