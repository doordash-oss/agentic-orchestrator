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

import { useLayoutEffect, useRef } from 'react';
import { usePrefersReducedMotion } from '../hooks';

export type AgenticoActivityState = 'working' | 'complete' | 'resting';

// The app monogram's two strokes, scaled from its 1024-unit viewBox to 24.
// Cubics keep the same topology through the ridge line and the final checkmark.
const MONOGRAM = [
  'M 7.73 18.98 C 9.15 14.61 10.58 10.23 12 5.86',
  'M 16.27 18.98 C 14.85 14.61 13.42 10.23 12 5.86',
] as const;
const CHECK = ['M 5.5 12.5 C 7 14 8.5 15.5 10 17', 'M 10 17 C 13 13.67 16 10.33 19 7'];

// Two ridges move past the sun at different speeds. Each is a single cubic
// so the slopes can join into the completion tick from anywhere in the loop.
const RIDGE = [
  'M 2.8 16 C 8.5 5.5 9.4 9.3 16 17.6',
  'M 8.3 17.6 C 14.8 11.4 16 7.8 21.2 16',
] as const;
const RIDGE_POSES = [
  RIDGE,
  ['M 2.8 16 C 6 9 9 11 16 17.6', 'M 8.3 17.6 C 13.6 11 15.4 3.6 21.2 16'],
  ['M 2.8 16 C 9 9.8 11.2 8 16 17.6', 'M 8.3 17.6 C 15 11.6 17 9.6 21.2 16'],
  ['M 2.8 16 C 8.5 4.1 10.1 7.1 16 17.6', 'M 8.3 17.6 C 13 13 16.4 9.4 21.2 16'],
  RIDGE,
];
const pathValue = (d: string) => `path("${d}")`;
const RIDGE_FRAMES = [0, 1].map((index) =>
  RIDGE_POSES.map((pair) => ({
    d: pathValue(pair[index]!),
    easing: 'cubic-bezier(.42,0,.58,1)',
  })),
);

/** The same two paths live through work and completion; historical ticks stay still. */
export function AgenticoActivityMark({ state }: { state: AgenticoActivityState }) {
  const svg = useRef<SVGSVGElement>(null);
  const previous = useRef<AgenticoActivityState | null>(null);
  const pose = useRef<string[]>([]);
  const reducedMotion = usePrefersReducedMotion();

  useLayoutEffect(() => {
    const paths = [...(svg.current?.querySelectorAll('path') ?? [])];
    const wasWorking = previous.current === 'working';
    previous.current = state;
    const animations: Animation[] = [];

    paths.forEach((path, index) => {
      const target = pathValue(
        (state === 'complete' ? CHECK : state === 'working' ? RIDGE : MONOGRAM)[index]!,
      );
      path.style.d = target;
      if (reducedMotion || typeof path.animate !== 'function') return;

      if (state === 'working') {
        animations.push(
          path.animate(RIDGE_FRAMES[index]!, { duration: 4200, iterations: Infinity }),
        );
      } else if (state === 'complete' && wasWorking) {
        // Capture happens in the previous effect's cleanup, before cancelling
        // the ridge animation, so completion starts exactly where it left off.
        animations.push(
          path.animate([{ d: pose.current[index] ?? target }, { d: target }], {
            duration: 640,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          }),
        );
      }
    });

    return () => {
      pose.current = paths.map((path) => getComputedStyle(path).d);
      animations.forEach((animation) => animation.cancel());
    };
  }, [state, reducedMotion]);

  return (
    <svg
      ref={svg}
      className="agentico-activity-mark"
      data-state={state}
      viewBox="0 0 24 24"
      width="26"
      height="26"
      fill="none"
      strokeWidth="2.4"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle className="agentico-activity-mark__sun" cx="14" cy="6" r="2.4" />
      <path d={MONOGRAM[0]} />
      <path d={MONOGRAM[1]} />
    </svg>
  );
}
