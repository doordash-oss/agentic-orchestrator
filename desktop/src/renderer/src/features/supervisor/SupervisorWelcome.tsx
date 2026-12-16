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
 * The empty Supervisor conversation: a landscape across the whole pane in
 * which two paths leave the ridgelines from opposite edges and meet in
 * Agentico's open-footed A, above the greeting and one direct question (or
 * the setup step that stands between the person and a working composer).
 *
 * The art is decorative and drawn on a 2400-unit-wide canvas whose centre
 * holds the A: `xMidYMax slice` scales it by height and crops the outer
 * slopes symmetrically, so the apex and both feet survive every width the
 * pane can take. A short window gets the separately composed strip.
 */
import { MASTER_MARK } from '../../../../shared/brandMark';
import type { WelcomeDaypart } from './supervisorWelcome';

export interface SupervisorWelcomeProps {
  greeting: string;
  daypart: WelcomeDaypart;
  /** The question under the greeting, or the setup cue that replaces it. */
  prompt: string;
  /** True when `prompt` names a missing setup step rather than asking. */
  setupCue?: boolean;
}

export function SupervisorWelcome({
  greeting,
  daypart,
  prompt,
  setupCue = false,
}: SupervisorWelcomeProps) {
  return (
    <div className="supervisor-welcome">
      <WelcomePanorama daypart={daypart} />
      <WelcomeStrip daypart={daypart} />
      <div className="supervisor-welcome__text">
        <h2 id="supervisor-welcome-greeting" className="supervisor-welcome__greeting">
          {greeting}
        </h2>
        <p className="supervisor-welcome__prompt" data-setup={setupCue ? 'true' : undefined}>
          {prompt}
        </p>
      </div>
    </div>
  );
}

/*
 * The A shares the master geometry (src/shared/brandMark.ts): the icon's
 * lean, about one unit across for every three up, round terminals and no
 * crossbar. It stands in the pass between two shoulders of the far ridge,
 * feet on the near ground at y=196 of the 240-unit canvas, apex at y=20.
 */
const LEAN =
  (MASTER_MARK.rightFoot[0] - MASTER_MARK.apex[0]) /
  (MASTER_MARK.rightFoot[1] - MASTER_MARK.apex[1]);
const spread = (height: number) => Number((height * LEAN).toFixed(3));
const APEX = { x: 1200, y: 20 };
const LEFT_FOOT = { x: APEX.x - spread(196 - APEX.y), y: 196 };
const RIGHT_FOOT = { x: APEX.x + spread(196 - APEX.y), y: 196 };
/** The short-window strip's smaller A, on the same lean. */
const STRIP_APEX = { x: 1200, y: 8 };
const STRIP_FEET = {
  left: STRIP_APEX.x - spread(80 - STRIP_APEX.y),
  right: STRIP_APEX.x + spread(80 - STRIP_APEX.y),
  y: 80,
};

export function WelcomePanorama({ daypart }: { daypart: WelcomeDaypart }) {
  return (
    <svg
      className="supervisor-welcome__art supervisor-welcome__art--panorama"
      data-daypart={daypart}
      viewBox="0 0 2400 240"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id="welcome-horizon" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="welcome-horizon__top" />
          <stop offset="0.7" className="welcome-horizon__band" />
          <stop offset="1" className="welcome-horizon__base" />
        </linearGradient>
        <linearGradient
          id="welcome-reflection"
          gradientUnits="userSpaceOnUse"
          x1="960"
          y1="0"
          x2="1440"
          y2="0"
        >
          <stop offset="0" className="welcome-reflection__edge" />
          <stop offset="0.5" className="welcome-reflection__core" />
          <stop offset="1" className="welcome-reflection__edge" />
        </linearGradient>
      </defs>
      <rect
        className="welcome-sky"
        x="0"
        y="0"
        width="2400"
        height="240"
        fill="url(#welcome-horizon)"
      />

      {/* Three translucent low ridges, farthest first. The far one rises to
          a shoulder on each side and opens into the pass the A stands in. */}
      <path
        className="welcome-ridge welcome-ridge--far"
        d="M 0 150 C 180 132, 340 146, 520 128 S 820 104, 960 112 S 1120 160, 1200 166 S 1360 108, 1440 108 S 1720 120, 1900 132 S 2240 136, 2400 124 L 2400 240 L 0 240 Z"
      />
      {/* Evening's narrow apricot reflection, low in the pass. */}
      <path
        className="welcome-reflection"
        d="M 960 168 C 1080 172, 1320 172, 1440 168"
        stroke="url(#welcome-reflection)"
      />
      <path
        className="welcome-ridge welcome-ridge--mid"
        d="M 0 172 C 220 160, 420 176, 640 166 S 960 150, 1060 162 S 1160 182, 1200 184 S 1300 166, 1380 158 S 1760 170, 1980 164 S 2280 156, 2400 162 L 2400 240 L 0 240 Z"
      />
      <path
        className="welcome-ridge welcome-ridge--near"
        d="M 0 186 C 300 180, 620 194, 900 194 S 1100 196, 1200 197 S 1500 194, 1700 192 S 2140 180, 2400 186 L 2400 240 L 0 240 Z"
      />

      {/* Fine contours running in from opposing edges, fading before the A. */}
      <g className="welcome-contours">
        <path d="M 0 136 C 200 120, 380 134, 560 116 S 840 94, 960 100" />
        <path d="M 0 162 C 220 150, 420 160, 640 150 S 900 136, 1010 142" />
        <path d="M 2400 112 C 2220 122, 2000 110, 1800 104 S 1520 96, 1440 98" />
        <path d="M 2400 146 C 2200 150, 1980 140, 1760 144 S 1480 140, 1390 146" />
      </g>

      {/* The two paths: each follows the near ground in from its own edge
          and, at its foot, turns up the hill as one leg of the A. */}
      <path
        className="welcome-path welcome-path--you"
        d={`M 0 186 C 300 180, 620 194, 900 194 S 1100 ${LEFT_FOOT.y}, ${LEFT_FOOT.x} ${LEFT_FOOT.y}`}
      />
      <path
        className="welcome-path welcome-path--agent"
        d={`M 2400 186 C 2100 180, 1780 194, 1500 194 S 1300 ${RIGHT_FOOT.y}, ${RIGHT_FOOT.x} ${RIGHT_FOOT.y}`}
      />
      <path
        className="welcome-leg welcome-leg--you"
        d={`M ${LEFT_FOOT.x} ${LEFT_FOOT.y} L ${APEX.x} ${APEX.y}`}
      />
      {/* Drawn second and translucent: the overlap at the summit is exact. */}
      <path
        className="welcome-leg welcome-leg--agent"
        d={`M ${RIGHT_FOOT.x} ${RIGHT_FOOT.y} L ${APEX.x} ${APEX.y}`}
      />

      {/* A sparse foreground line with a few survey ticks for scale. */}
      <g className="welcome-foreground">
        <path d="M 640 212 L 1000 212 M 1400 212 L 1760 212" />
        <path d="M 760 212 L 760 205 M 880 212 L 880 207 M 1520 212 L 1520 206 M 1640 212 L 1640 208" />
      </g>
    </svg>
  );
}

/*
 * The short-window strip: one ridge band and a smaller A on its own
 * 2400 × 96 canvas, so the mark keeps its proportions instead of squashing.
 */
function WelcomeStrip({ daypart }: { daypart: WelcomeDaypart }) {
  return (
    <svg
      className="supervisor-welcome__art supervisor-welcome__art--strip"
      data-daypart={daypart}
      viewBox="0 0 2400 96"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
      focusable="false"
    >
      {/* Its own gradient: a hidden panorama's definitions do not paint. */}
      <defs>
        <linearGradient id="welcome-horizon-strip" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="welcome-horizon__top" />
          <stop offset="0.7" className="welcome-horizon__band" />
          <stop offset="1" className="welcome-horizon__base" />
        </linearGradient>
      </defs>
      <rect
        className="welcome-sky"
        x="0"
        y="0"
        width="2400"
        height="96"
        fill="url(#welcome-horizon-strip)"
      />
      <path
        className="welcome-ridge welcome-ridge--far"
        d="M 0 62 C 300 54, 700 58, 960 48 S 1140 64, 1200 68 S 1340 50, 1440 48 S 2100 56, 2400 58 L 2400 96 L 0 96 Z"
      />
      <path
        className="welcome-ridge welcome-ridge--near"
        d="M 0 76 C 400 72, 800 80, 1200 80 S 2000 72, 2400 76 L 2400 96 L 0 96 Z"
      />
      <path
        className="welcome-path welcome-path--you"
        d={`M 0 76 C 400 72, 900 80, ${STRIP_FEET.left} ${STRIP_FEET.y}`}
      />
      <path
        className="welcome-path welcome-path--agent"
        d={`M 2400 76 C 2000 72, 1500 80, ${STRIP_FEET.right} ${STRIP_FEET.y}`}
      />
      <path
        className="welcome-leg welcome-leg--you"
        d={`M ${STRIP_FEET.left} ${STRIP_FEET.y} L ${STRIP_APEX.x} ${STRIP_APEX.y}`}
      />
      <path
        className="welcome-leg welcome-leg--agent"
        d={`M ${STRIP_FEET.right} ${STRIP_FEET.y} L ${STRIP_APEX.x} ${STRIP_APEX.y}`}
      />
    </svg>
  );
}
