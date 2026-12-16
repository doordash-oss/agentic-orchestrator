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

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MASTER_MARK } from '../../../../shared/brandMark';
import { SupervisorWelcome } from './SupervisorWelcome';

afterEach(cleanup);

const MASTER_LEAN =
  (MASTER_MARK.rightFoot[0] - MASTER_MARK.apex[0]) /
  (MASTER_MARK.rightFoot[1] - MASTER_MARK.apex[1]);

function leg(d: string | null): { foot: [number, number]; tip: [number, number] } {
  const [fx, fy, tx, ty] = (d ?? '').match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  return { foot: [fx!, fy!], tip: [tx!, ty!] };
}

describe('SupervisorWelcome', () => {
  it.each(['morning', 'afternoon', 'evening'] as const)(
    'keeps the %s composition while its A stands on the master lean',
    (daypart) => {
      const { container } = render(
        <SupervisorWelcome greeting="Good day." daypart={daypart} prompt="What next?" />,
      );
      for (const art of container.querySelectorAll('.supervisor-welcome__art')) {
        expect(art).toHaveAttribute('data-daypart', daypart);
        expect(art).toHaveAttribute('aria-hidden', 'true');
        const [you, agent] = [...art.querySelectorAll('.welcome-leg')].map((path) =>
          leg(path.getAttribute('d')),
        );
        // Both legs meet at one apex, centred on the canvas, feet on one ground.
        expect(you!.tip).toEqual(agent!.tip);
        expect(you!.tip[0]).toBe(1200);
        expect(you!.foot[1]).toBe(agent!.foot[1]);
        for (const stroke of [you!, agent!]) {
          const lean = Math.abs(stroke.foot[0] - stroke.tip[0]) / (stroke.foot[1] - stroke.tip[1]);
          expect(lean).toBeCloseTo(MASTER_LEAN, 3);
        }
      }
    },
  );
});
