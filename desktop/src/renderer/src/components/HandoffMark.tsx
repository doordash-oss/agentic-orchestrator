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

/** Two strokes mark phase changes and decisions that need attention. */
import { fitMark, legPath } from '../../../shared/brandMark';

export type HandoffMarkKind = 'meet' | 'waiting' | 'active' | 'complete' | 'failed' | 'paused';

interface HandoffMarkProps {
  kind: HandoffMarkKind;
  /** Names the mark when nothing beside it does. */
  label?: string;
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

export function HandoffMark({ kind, label }: HandoffMarkProps) {
  const breath = kind === 'active' ? ' handoff-mark__leg--breath' : '';
  const named = label !== undefined && label !== '';
  return (
    <svg
      className="handoff-mark"
      data-kind={kind}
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
          <path
            className={`handoff-mark__leg handoff-mark__leg--you${breath}`}
            d={LEFT_LEG}
            strokeWidth={LEG_WIDTH}
            pathLength={1}
          />
          <path
            className={`handoff-mark__leg handoff-mark__leg--agent${breath}`}
            d={RIGHT_LEG}
            strokeWidth={LEG_WIDTH}
            pathLength={1}
          />
          {kind === 'waiting' ? <path className="handoff-mark__notch" d={NOTCH} /> : null}
        </>
      )}
    </svg>
  );
}
