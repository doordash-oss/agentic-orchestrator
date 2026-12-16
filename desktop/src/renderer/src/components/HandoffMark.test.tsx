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

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { legPath } from '../../../shared/brandMark';
import { matchMediaState } from '../test/setup';
import { HANDOFF_ECHO_MS, HANDOFF_STROKES, HandoffMark } from './HandoffMark';

afterEach(() => {
  cleanup();
  matchMediaState.reducedMotion = false;
});

function mark(): SVGElement {
  const element = document.querySelector<SVGElement>('svg.handoff-mark');
  if (element === null) throw new Error('no mark');
  return element;
}

describe('HandoffMark', () => {
  it('draws one leg per voice and both legs where the turn changes hands', () => {
    const { rerender } = render(<HandoffMark kind="you" />);
    expect(mark().querySelectorAll('.handoff-mark__leg--you')).toHaveLength(1);
    expect(mark().querySelectorAll('.handoff-mark__leg--agent')).toHaveLength(0);
    rerender(<HandoffMark kind="agent" />);
    expect(mark().querySelectorAll('.handoff-mark__leg--you')).toHaveLength(0);
    expect(mark().querySelectorAll('.handoff-mark__leg--agent')).toHaveLength(1);
    rerender(<HandoffMark kind="meet" />);
    expect(mark().querySelectorAll('.handoff-mark__leg')).toHaveLength(2);
  });

  it('draws its legs from the master strokes: shared apex, fixed feet, master weight', () => {
    const { rerender } = render(<HandoffMark kind="meet" />);
    const you = () => mark().querySelector('.handoff-mark__leg--you')!;
    const agent = () => mark().querySelector('.handoff-mark__leg--agent')!;
    expect(you().getAttribute('d')).toBe(legPath(HANDOFF_STROKES.leftFoot, HANDOFF_STROKES.apex));
    expect(agent().getAttribute('d')).toBe(
      legPath(HANDOFF_STROKES.rightFoot, HANDOFF_STROKES.apex),
    );
    expect(Number(you().getAttribute('stroke-width'))).toBeCloseTo(HANDOFF_STROKES.width, 2);
    // The A sits centred in the 20 px gutter with its round ends inside it.
    expect(HANDOFF_STROKES.apex[0]).toBeCloseTo(10, 9);
    expect(HANDOFF_STROKES.leftFoot[0] - HANDOFF_STROKES.width / 2).toBeGreaterThanOrEqual(0);
    expect(HANDOFF_STROKES.rightFoot[0] + HANDOFF_STROKES.width / 2).toBeLessThanOrEqual(20);
    // Active work keeps the whole A on its feet; only the summit moves.
    rerender(<HandoffMark kind="active" />);
    expect(mark().querySelectorAll('.handoff-mark__leg')).toHaveLength(2);
    expect(you().getAttribute('d')).toBe(legPath(HANDOFF_STROKES.leftFoot, HANDOFF_STROKES.apex));
    expect(mark().querySelectorAll('.handoff-mark__leg--breath')).toHaveLength(2);
  });

  it('adds the notch only while waiting and keeps success, failure and pause distinct', () => {
    const { rerender } = render(<HandoffMark kind="waiting" />);
    expect(mark().querySelector('.handoff-mark__notch')).not.toBeNull();
    rerender(<HandoffMark kind="complete" />);
    expect(mark().querySelector('.handoff-mark__check')).not.toBeNull();
    rerender(<HandoffMark kind="failed" />);
    expect(mark().querySelector('.handoff-mark__check')).toBeNull();
    expect(mark().querySelector('.handoff-mark__cross')).not.toBeNull();
    rerender(<HandoffMark kind="paused" />);
    expect(mark().querySelector('.handoff-mark__check')).toBeNull();
    expect(mark().querySelector('.handoff-mark__pause')).not.toBeNull();
  });

  it('is decorative unless named', () => {
    const { rerender } = render(<HandoffMark kind="active" />);
    expect(mark()).toHaveAttribute('aria-hidden', 'true');
    rerender(<HandoffMark kind="active" label="Working" />);
    expect(screen.getByRole('img', { name: 'Working' })).toBe(mark());
  });

  it('draws the summit echo while it is fresh and resumes it rather than replaying', () => {
    const { rerender } = render(<HandoffMark kind="you" echoStartedAt={Date.now() - 300} />);
    expect(mark()).toHaveAttribute('data-echo', 'true');
    expect(mark().querySelector('.handoff-mark__leg--echo')).not.toBeNull();
    expect(mark().style.getPropertyValue('--handoff-echo-delay')).toMatch(/^-\d+ms$/);
    rerender(<HandoffMark kind="you" echoStartedAt={Date.now() - HANDOFF_ECHO_MS - 1} />);
    expect(mark()).not.toHaveAttribute('data-echo');
    expect(mark().querySelector('.handoff-mark__leg--echo')).toBeNull();
  });

  it('never echoes under reduced motion', () => {
    matchMediaState.reducedMotion = true;
    render(<HandoffMark kind="you" echoStartedAt={Date.now()} />);
    expect(mark()).not.toHaveAttribute('data-echo');
  });
});
