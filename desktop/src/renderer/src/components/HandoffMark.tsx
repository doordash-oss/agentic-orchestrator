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
 * stationary amber notch, active work breathes the A at its summit on fixed
 * feet, and only a confirmed success settles to a check. Failure and pause have their own
 * shapes, never the check. The mark is decorative: the words beside it
 * carry the meaning for assistive technology unless a `label` names it.
 */
import type { CSSProperties } from 'react';
import { fitMark, legPath } from '../../../shared/brandMark';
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

/**
 * The master strokes (src/shared/brandMark.ts) fitted 18 units tall, caps
 * included, centred in the 20 × 24 box: the icon's apex, lean, round ends
 * and optical weight at gutter size.
 */
export const HANDOFF_STROKES = fitMark({ x: 0, y: 3, width: 20, height: 18 });
const LEFT_LEG = legPath(HANDOFF_STROKES.leftFoot, HANDOFF_STROKES.apex);
const RIGHT_LEG = legPath(HANDOFF_STROKES.rightFoot, HANDOFF_STROKES.apex);
const LEG_WIDTH = Number(HANDOFF_STROKES.width.toFixed(3));
// Level with the A's upper third, clear of the agent stroke.
const NOTCH = 'M 15.5 9 L 18.5 9';
const CHECK = 'M 4.5 13 L 8.5 17.5 L 16 6.5';
const CROSS = 'M 6 7 L 14 17 M 14 7 L 6 17';
const PAUSE = 'M 7.5 7 L 7.5 17 M 12.5 7 L 12.5 17';

function legClass(voice: 'you' | 'agent', kind: HandoffMarkKind): string {
  const names = ['handoff-mark__leg', `handoff-mark__leg--${voice}`];
  if (voice === 'agent' && kind === 'you') names.push('handoff-mark__leg--echo');
  // Work moves both tips at the summit; the feet never move.
  if (kind === 'active') names.push('handoff-mark__leg--breath');
  return names.join(' ');
}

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
          {kind === 'agent' ? null : (
            <path
              className={legClass('you', kind)}
              d={LEFT_LEG}
              strokeWidth={LEG_WIDTH}
              pathLength={1}
            />
          )}
          {kind === 'you' && !echoing ? null : (
            <path
              className={legClass('agent', kind)}
              d={RIGHT_LEG}
              strokeWidth={LEG_WIDTH}
              pathLength={1}
            />
          )}
          {kind === 'waiting' ? <path className="handoff-mark__notch" d={NOTCH} /> : null}
        </>
      )}
    </svg>
  );
}
