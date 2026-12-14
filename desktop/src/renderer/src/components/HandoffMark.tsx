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
 * The live margin's vocabulary: short strokes that echo the two legs of
 * Agentico's A. Graphite is you, cobalt is the agent; where a turn changes
 * hands they meet at a translucent summit. A waiting decision adds a
 * stationary amber notch, active work moves one stroke subtly, and only a
 * confirmed success settles to a check. Failure and pause have their own
 * shapes, never the check. The mark is decorative: the words beside it
 * carry the meaning for assistive technology unless a `label` names it.
 */
import type { CSSProperties } from 'react';
import { usePrefersReducedMotion } from '../hooks';

export type HandoffMarkKind =
  'you' | 'agent' | 'meet' | 'waiting' | 'active' | 'complete' | 'failed' | 'paused';

/** How long the first-send echo takes to draw and settle, in ms. */
export const HANDOFF_ECHO_MS = 900;

interface HandoffMarkProps {
  kind: HandoffMarkKind;
  /** A reply cut short: its cobalt stroke breaks. */
  interrupted?: boolean;
  /**
   * When the first-send handoff began (ms since epoch): the summit draws
   * both strokes together, then settles to the graphite stroke. Passing the
   * start time lets a remounted row resume the same motion instead of
   * replaying it.
   */
  echoStartedAt?: number;
  /** Names the mark when nothing beside it does. */
  label?: string;
  className?: string;
}

// The A's legs lean one unit across for every three up, as in the app icon.
const LEFT_LEG = 'M 5.5 21 L 10 4';
const RIGHT_LEG = 'M 14.5 21 L 10 4';
const NOTCH = 'M 15.5 11 L 19 11';
const CHECK = 'M 4.5 13 L 8.5 17.5 L 16 6.5';
const CROSS = 'M 6 7 L 14 17 M 14 7 L 6 17';
const PAUSE = 'M 7.5 7 L 7.5 17 M 12.5 7 L 12.5 17';

export function HandoffMark({
  kind,
  interrupted = false,
  echoStartedAt,
  label,
  className,
}: HandoffMarkProps) {
  const reducedMotion = usePrefersReducedMotion();
  const echoElapsed = echoStartedAt === undefined ? null : Date.now() - echoStartedAt;
  const echoing =
    !reducedMotion && kind === 'you' && echoElapsed !== null && echoElapsed < HANDOFF_ECHO_MS;
  const named = label !== undefined && label !== '';
  return (
    <svg
      className={className === undefined ? 'handoff-mark' : `handoff-mark ${className}`}
      data-kind={kind}
      data-interrupted={interrupted ? 'true' : undefined}
      data-echo={echoing ? 'true' : undefined}
      // A remounted row continues the echo where it was instead of replaying it.
      style={
        echoing
          ? ({ '--handoff-echo-delay': `-${String(echoElapsed)}ms` } as CSSProperties)
          : undefined
      }
      viewBox="0 0 20 24"
      width="20"
      height="24"
      fill="none"
      role={named ? 'img' : undefined}
      aria-label={named ? label : undefined}
      aria-hidden={named ? undefined : 'true'}
      focusable="false"
    >
      {kind === 'complete' ? (
        <path className="handoff-mark__check" d={CHECK} />
      ) : kind === 'failed' ? (
        <path className="handoff-mark__cross" d={CROSS} />
      ) : kind === 'paused' ? (
        <path className="handoff-mark__pause" d={PAUSE} />
      ) : (
        <>
          {kind === 'agent' || kind === 'active' ? null : (
            <path
              className="handoff-mark__leg handoff-mark__leg--you"
              d={LEFT_LEG}
              pathLength={1}
            />
          )}
          {kind === 'you' && !echoing ? null : (
            <path
              className={
                kind === 'you'
                  ? 'handoff-mark__leg handoff-mark__leg--agent handoff-mark__leg--echo'
                  : 'handoff-mark__leg handoff-mark__leg--agent'
              }
              d={RIGHT_LEG}
              pathLength={1}
            />
          )}
          {kind === 'waiting' ? <path className="handoff-mark__notch" d={NOTCH} /> : null}
        </>
      )}
    </svg>
  );
}
