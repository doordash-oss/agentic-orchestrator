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
 * Agentico's A carried into work. The two master strokes (src/shared/
 * brandMark.ts) stand on fixed feet in a fixed box; while work runs their
 * upper ends breathe apart and meet again at the summit, and nothing else
 * moves. Waiting adds a stationary amber notch; a live success settles the
 * same two strokes into a check; resting and historical marks stay still.
 * The mark is decorative: the words beside it carry the state.
 */
import { useLayoutEffect, useMemo, useRef } from 'react';
import { checkPose, fitMark, legPath, summitPose, type Point } from '../../../shared/brandMark';
import { usePrefersReducedMotion } from '../hooks';
import { BrandMarkStrokes } from './BrandMarkStrokes';

export type AgenticoActivityState = 'working' | 'waiting' | 'complete' | 'resting';

const VIEW = 24;
/** How far each tip slides down its own leg at the top of a breath. */
const BREATH = 0.12;
/** One half-breath; the loop alternates, so a full breath is twice this. */
const BREATH_MS = 2200;
const SETTLE_MS = 320;

/** The strokes, their poses and the waiting notch for a mark `size` px square. */
export function activityMarkGeometry(size: number) {
  const box = { x: 2, y: 2, width: VIEW - 4, height: VIEW - 4 };
  const strokes = fitMark(box, (size * box.height) / VIEW);
  const height = strokes.leftFoot[1] - strokes.apex[1];
  const open = summitPose(strokes, BREATH);
  const check = checkPose(strokes);
  // The notch rides level with the upper third, clear of the agent stroke.
  const notchY = strokes.apex[1] + height * 0.3;
  const notchX = strokes.apex[0] + (strokes.rightFoot[0] - strokes.apex[0]) * 0.3 + strokes.width;
  const notchWidth = strokes.width * 0.55;
  const notchEnd: Point = [Math.min(notchX + height * 0.22, VIEW - notchWidth / 2), notchY];
  return {
    strokes,
    poses: {
      rest: {
        human: legPath(strokes.leftFoot, strokes.apex),
        agent: legPath(strokes.rightFoot, strokes.apex),
      },
      open: {
        human: legPath(strokes.leftFoot, open.human),
        agent: legPath(strokes.rightFoot, open.agent),
      },
      check: {
        human: legPath(check.human.foot, check.human.tip),
        agent: legPath(check.agent.foot, check.agent.tip),
      },
    },
    checkWidth: Number((strokes.width * 0.7).toFixed(3)),
    notch: { d: legPath([notchX, notchY], notchEnd), width: Number(notchWidth.toFixed(3)) },
  };
}

/** The default 26 px mark's geometry. */
export const ACTIVITY_MARK_GEOMETRY = activityMarkGeometry(26);

const pathValue = (d: string) => `path("${d}")`;
type Leg = 'human' | 'agent';

export function AgenticoActivityMark({
  state,
  size = 26,
}: {
  state: AgenticoActivityState;
  /** Rendered px; the box never changes size with the state. */
  size?: number;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const previous = useRef<AgenticoActivityState | null>(null);
  const pose = useRef<string[]>([]);
  const reducedMotion = usePrefersReducedMotion();
  const geometry = useMemo(
    () => (size === 26 ? ACTIVITY_MARK_GEOMETRY : activityMarkGeometry(size)),
    [size],
  );

  useLayoutEffect(() => {
    const paths = [...(svg.current?.querySelectorAll<SVGPathElement>('path[data-leg]') ?? [])];
    const wasWorking = previous.current === 'working';
    previous.current = state;
    const animations: Animation[] = [];
    const { poses } = geometry;
    const settled = state === 'complete' ? poses.check : poses.rest;

    paths.forEach((path, index) => {
      const leg = path.dataset.leg as Leg;
      const target = pathValue(settled[leg]);
      path.style.d = target;
      if (reducedMotion || typeof path.animate !== 'function') return;

      if (state === 'working') {
        animations.push(
          path.animate([{ d: pathValue(poses.rest[leg]) }, { d: pathValue(poses.open[leg]) }], {
            duration: BREATH_MS,
            direction: 'alternate',
            easing: 'ease-in-out',
            iterations: Infinity,
          }),
        );
      } else if (state === 'complete' && wasWorking) {
        // The breath's pose is captured in the previous cleanup, so the
        // check settles from wherever the summit was without a snap.
        animations.push(
          path.animate([{ d: pose.current[index] ?? target }, { d: target }], {
            duration: SETTLE_MS,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          }),
        );
      }
    });

    return () => {
      pose.current = paths.map((path) => getComputedStyle(path).d);
      animations.forEach((animation) => animation.cancel());
    };
  }, [state, reducedMotion, geometry]);

  return (
    <svg
      ref={svg}
      className="agentico-activity-mark"
      data-state={state}
      viewBox={`0 0 ${VIEW} ${VIEW}`}
      width={size}
      height={size}
      fill="none"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      style={
        state === 'complete'
          ? ({ '--activity-check-width': geometry.checkWidth } as React.CSSProperties)
          : undefined
      }
    >
      <BrandMarkStrokes strokes={geometry.strokes} className="agentico-activity-mark" />
      {state === 'waiting' ? (
        <path
          className="agentico-activity-mark__notch"
          d={geometry.notch.d}
          strokeWidth={geometry.notch.width}
        />
      ) : null}
    </svg>
  );
}
