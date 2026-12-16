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

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPose, legPath } from '../../../shared/brandMark';
import { dispatchMediaChange, matchMediaState } from '../test/setup';
import {
  ACTIVITY_MARK_GEOMETRY,
  AgenticoActivityMark,
  type AgenticoActivityState,
} from './AgenticoActivityMark';

const animate = vi.fn((_frames: Keyframe[], _options: KeyframeAnimationOptions) => ({
  cancel: vi.fn(),
}));
const originalAnimate = SVGElement.prototype.animate;

afterEach(() => {
  cleanup();
  SVGElement.prototype.animate = originalAnimate;
  animate.mockClear();
  matchMediaState.reducedMotion = false;
  vi.restoreAllMocks();
});

function installAnimation() {
  SVGElement.prototype.animate = animate as unknown as typeof SVGElement.prototype.animate;
}

const mark = () => document.querySelector<SVGSVGElement>('svg.agentico-activity-mark')!;
const stroke = (part: 'human' | 'agent') =>
  mark().querySelector<SVGPathElement>(`.agentico-activity-mark__${part}`)!;
const { strokes: A } = ACTIVITY_MARK_GEOMETRY;
const HUMAN_A = legPath(A.leftFoot, A.apex);
const AGENT_A = legPath(A.rightFoot, A.apex);
const CHECK = checkPose(A);
const HUMAN_CHECK = legPath(CHECK.human.foot, CHECK.human.tip);

const foot = (d: string) => /^path\("M ([\d.]+ [\d.]+) L/.exec(d)?.[1];

describe('AgenticoActivityMark', () => {
  it('draws the master strokes: human and agent legs meeting at the apex, overlap at the summit', () => {
    render(<AgenticoActivityMark state="resting" />);
    expect(stroke('human').getAttribute('d')).toBe(HUMAN_A);
    expect(stroke('agent').getAttribute('d')).toBe(AGENT_A);
    // The overlap is the agent stroke shown only where the human one lies.
    const overlap = mark().querySelector('.agentico-activity-mark__overlap')!;
    expect(overlap.getAttribute('d')).toBe(AGENT_A);
    const maskId = /^url\(#(.+)\)$/.exec(overlap.getAttribute('mask') ?? '')?.[1];
    expect(maskId).toBeTruthy();
    expect(mark().querySelector(`mask[id="${maskId!}"] path`)?.getAttribute('d')).toBe(HUMAN_A);
    expect(Number(stroke('human').getAttribute('stroke-width'))).toBeCloseTo(A.width, 2);
    expect(mark()).toHaveAttribute('stroke-linecap', 'round');
  });

  it('is decorative and holds one fixed box through every state', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="resting" size={20} />);
    for (const state of ['working', 'waiting', 'complete', 'resting'] as AgenticoActivityState[]) {
      rerender(<AgenticoActivityMark state={state} size={20} />);
      expect(mark()).toHaveAttribute('data-state', state);
      expect(mark()).toHaveAttribute('aria-hidden', 'true');
      expect(mark()).toHaveAttribute('focusable', 'false');
      expect(mark()).toHaveAttribute('width', '20');
      expect(mark()).toHaveAttribute('height', '20');
    }
  });

  it('breathes at the summit while working: feet anchored, nothing orbits', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    expect(animate).toHaveBeenCalled();
    for (const [frames, options] of animate.mock.calls) {
      expect(options.iterations).toBe(Infinity);
      expect(options.direction).toBe('alternate');
      expect(Number(options.duration)).toBeGreaterThanOrEqual(1600);
      for (const frame of frames) {
        expect(Object.keys(frame).filter((key) => key !== 'offset' && key !== 'easing')).toEqual([
          'd',
        ]);
        // Every pose starts from the same foot as the resting A.
        const start = foot(String(frame.d));
        expect([foot(`path("${HUMAN_A}")`), foot(`path("${AGENT_A}")`)]).toContain(start);
      }
      expect(frames[0]?.d).not.toEqual(frames.at(-1)?.d);
    }
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="working" />);
    expect(animate).toHaveBeenCalledTimes(calls);
  });

  it('settles a live turn into the check from wherever the breath was', () => {
    installAnimation();
    const pose = `path("${legPath(A.leftFoot, [11, 4])}")`;
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ d: pose } as CSSStyleDeclaration);
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    const breaths = animate.mock.results.map((result) => result.value);
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="complete" />);
    breaths.forEach((animation) => expect(animation.cancel).toHaveBeenCalledOnce());
    const settle = animate.mock.calls.slice(calls);
    expect(settle.length).toBeGreaterThan(0);
    expect(settle[0]?.[0]).toEqual([{ d: pose }, { d: `path("${HUMAN_CHECK}")` }]);
    settle.forEach(([, options]) => {
      expect(options.iterations ?? 1).toBe(1);
      expect(Number(options.duration)).toBeLessThanOrEqual(400);
    });
    expect(stroke('human').style.d).toBe(`path("${HUMAN_CHECK}")`);
  });

  it('shows a historical completion as a still check', () => {
    installAnimation();
    render(<AgenticoActivityMark state="complete" />);
    expect(animate).not.toHaveBeenCalled();
    expect(stroke('human').style.d).toBe(`path("${HUMAN_CHECK}")`);
  });

  it('waits with a stationary notch on a still A', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    const breaths = animate.mock.results.map((result) => result.value);
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="waiting" />);
    breaths.forEach((animation) => expect(animation.cancel).toHaveBeenCalledOnce());
    expect(animate).toHaveBeenCalledTimes(calls);
    expect(mark().querySelector('.agentico-activity-mark__notch')).not.toBeNull();
    expect(stroke('human').style.d).toBe(`path("${HUMAN_A}")`);
    rerender(<AgenticoActivityMark state="resting" />);
    expect(mark().querySelector('.agentico-activity-mark__notch')).toBeNull();
  });

  it('rests still on a non-successful outcome and can resume working', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="resting" />);
    expect(animate).toHaveBeenCalledTimes(calls);
    expect(stroke('agent').style.d).toBe(`path("${AGENT_A}")`);
    rerender(<AgenticoActivityMark state="working" />);
    expect(animate).toHaveBeenCalledTimes(calls * 2);
  });

  it('removes all movement under reduced motion but still shows each state', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    const breaths = animate.mock.results.map((result) => result.value);
    act(() => dispatchMediaChange('(prefers-reduced-motion: reduce)', true));
    breaths.forEach((animation) => expect(animation.cancel).toHaveBeenCalledOnce());
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="working" />);
    expect(stroke('human').style.d).toBe(`path("${HUMAN_A}")`);
    rerender(<AgenticoActivityMark state="waiting" />);
    expect(mark().querySelector('.agentico-activity-mark__notch')).not.toBeNull();
    rerender(<AgenticoActivityMark state="complete" />);
    expect(stroke('human').style.d).toBe(`path("${HUMAN_CHECK}")`);
    expect(animate).toHaveBeenCalledTimes(calls);
  });

  it('never animates when reduced motion is set from the start', () => {
    installAnimation();
    matchMediaState.reducedMotion = true;
    render(<AgenticoActivityMark state="working" />);
    expect(animate).not.toHaveBeenCalled();
  });
});
