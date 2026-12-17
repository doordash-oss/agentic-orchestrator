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
const { rest, check } = ACTIVITY_MARK_GEOMETRY.poses;

describe('AgenticoActivityMark', () => {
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

  it('keeps working without restarting the animation on a refresh', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    expect(animate).toHaveBeenCalled();
    for (const [, options] of animate.mock.calls) expect(options.iterations).toBe(Infinity);
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="working" />);
    expect(animate).toHaveBeenCalledTimes(calls);
  });

  it('settles a live turn into the check from wherever the breath was', () => {
    installAnimation();
    const pose = 'path("M 3 20 L 11 4")';
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ d: pose } as CSSStyleDeclaration);
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    const breaths = animate.mock.results.map((result) => result.value);
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="complete" />);
    breaths.forEach((animation) => expect(animation.cancel).toHaveBeenCalledOnce());
    const settle = animate.mock.calls.slice(calls);
    expect(settle.length).toBeGreaterThan(0);
    expect(settle[0]?.[0]).toEqual([{ d: pose }, { d: `path("${check.human}")` }]);
    settle.forEach(([, options]) => {
      expect(options.iterations ?? 1).toBe(1);
      expect(Number(options.duration)).toBeLessThanOrEqual(400);
    });
    expect(stroke('human').style.d).toBe(`path("${check.human}")`);
  });

  it('shows a historical completion as a still check', () => {
    installAnimation();
    render(<AgenticoActivityMark state="complete" />);
    expect(animate).not.toHaveBeenCalled();
    expect(stroke('human').style.d).toBe(`path("${check.human}")`);
  });

  it('stops while waiting, clears the notch at rest and resumes working', () => {
    installAnimation();
    const { rerender } = render(<AgenticoActivityMark state="working" />);
    const breaths = animate.mock.results.map((result) => result.value);
    const calls = animate.mock.calls.length;
    rerender(<AgenticoActivityMark state="waiting" />);
    breaths.forEach((animation) => expect(animation.cancel).toHaveBeenCalledOnce());
    expect(animate).toHaveBeenCalledTimes(calls);
    expect(mark().querySelector('.agentico-activity-mark__notch')).not.toBeNull();
    expect(stroke('human').style.d).toBe(`path("${rest.human}")`);
    rerender(<AgenticoActivityMark state="resting" />);
    expect(mark().querySelector('.agentico-activity-mark__notch')).toBeNull();
    expect(animate).toHaveBeenCalledTimes(calls);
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
    expect(stroke('human').style.d).toBe(`path("${rest.human}")`);
    rerender(<AgenticoActivityMark state="waiting" />);
    expect(mark().querySelector('.agentico-activity-mark__notch')).not.toBeNull();
    rerender(<AgenticoActivityMark state="complete" />);
    expect(stroke('human').style.d).toBe(`path("${check.human}")`);
    expect(animate).toHaveBeenCalledTimes(calls);
  });

  it('never animates when reduced motion is set from the start', () => {
    installAnimation();
    matchMediaState.reducedMotion = true;
    render(<AgenticoActivityMark state="working" />);
    expect(animate).not.toHaveBeenCalled();
  });
});
