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
  activityKind,
  activityRecap,
  currentAction,
  stepCount,
  type ActivityKind,
  type ActivityStep,
} from './activitySteps';

function steps(...kinds: ActivityKind[]): ActivityStep[] {
  return kinds.map((kind, index) => ({ key: `${String(index)}:0`, label: `step ${index}`, kind }));
}

describe('activityKind', () => {
  it.each([
    ['Read', 'read'],
    ['Grep', 'search'],
    ['Glob', 'search'],
    ['Edit', 'edit'],
    ['MultiEdit', 'edit'],
    ['apply_patch', 'edit'],
    ['Bash', 'command'],
    ['shell', 'command'],
    ['WebFetch', 'web'],
    ['WebSearch', 'web'],
    ['TodoWrite', 'plan'],
    ['Task', 'delegate'],
    ['mcp__linear__create_issue', 'other'],
    ['', 'other'],
  ] as const)('classifies %s as %s', (tool, kind) => {
    expect(activityKind(tool)).toBe(kind);
  });
});

describe('activity copy', () => {
  it('names the newest step in plain language and never its command or path', () => {
    expect(currentAction(steps('read', 'command'))).toBe('Running a command');
    expect(currentAction(steps('other'))).toBe('Using a tool');
    expect(currentAction([])).toBe('');
  });

  it('recaps distinct kinds in first-seen order, counting repeated calls once', () => {
    expect(activityRecap(steps('read', 'read', 'search', 'read', 'command'))).toBe(
      'Read files, searched and ran commands',
    );
    expect(activityRecap(steps('command'))).toBe('Ran commands');
    expect(activityRecap(steps('edit', 'read'))).toBe('Edited files and read files');
  });

  it('shortens a mixed group with a remaining-kind count', () => {
    expect(activityRecap(steps('read', 'search', 'edit', 'command', 'web'))).toBe(
      'Read files, searched and 3 more',
    );
  });

  it('counts steps', () => {
    expect(stepCount(1)).toBe('1 step');
    expect(stepCount(12)).toBe('12 steps');
  });
});
