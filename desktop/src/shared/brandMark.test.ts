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

import { describe, expect, it } from 'vitest';
import brand from './brandMark.json';
import {
  MASTER_MARK,
  checkPose,
  fitMark,
  legPath,
  markOpticalWidth,
  opticalWidth,
  summitPose,
} from './brandMark';

const LEAN =
  (MASTER_MARK.rightFoot[0] - MASTER_MARK.apex[0]) /
  (MASTER_MARK.rightFoot[1] - MASTER_MARK.apex[1]);

describe('brandMark', () => {
  it('hands the renderer the JSON master strokes unchanged', () => {
    expect(MASTER_MARK.apex).toEqual(brand.mark.apex);
    expect(MASTER_MARK.leftFoot).toEqual(brand.mark.leftFoot);
    expect(MASTER_MARK.rightFoot).toEqual(brand.mark.rightFoot);
    expect(MASTER_MARK.width).toBe(brand.mark.width);
  });

  it('picks the icon pipeline’s optical width for a rendered canvas size', () => {
    expect(opticalWidth(16)).toBe(150);
    expect(opticalWidth(20)).toBe(142);
    expect(opticalWidth(24)).toBe(142);
    expect(opticalWidth(32)).toBe(136);
    expect(opticalWidth(48)).toBe(130);
    expect(opticalWidth(256)).toBe(brand.mark.width);
  });

  it('weights a tile-free mark by the canvas it would fill at the same scale', () => {
    // 16 px of mark is ~28 px of icon canvas, so it takes the 32 px weight.
    expect(markOpticalWidth(9)).toBe(150);
    expect(markOpticalWidth(16)).toBe(136);
    expect(markOpticalWidth(26)).toBe(130);
    expect(markOpticalWidth(96)).toBe(brand.mark.width);
    // Never lighter as it gets smaller.
    for (let px = 8; px < 96; px++) {
      expect(markOpticalWidth(px)).toBeGreaterThanOrEqual(markOpticalWidth(px + 1));
    }
  });

  it.each([16, 20, 26, 48, 240])(
    'fits the strokes into a %i px box keeping the summit, angles and round ends inside',
    (px) => {
      const box = { x: 0, y: 0, width: 24, height: 24 };
      const mark = fitMark(box, px);
      const r = mark.width / 2;
      // Feet share one ground line; the apex is centred between them.
      expect(mark.leftFoot[1]).toBeCloseTo(mark.rightFoot[1], 9);
      expect(mark.apex[0]).toBeCloseTo((mark.leftFoot[0] + mark.rightFoot[0]) / 2, 9);
      expect(mark.apex[0]).toBeCloseTo(12, 9);
      // The lean (one across for about three up) is the master's at every size.
      const lean = (mark.rightFoot[0] - mark.apex[0]) / (mark.rightFoot[1] - mark.apex[1]);
      expect(lean).toBeCloseTo(LEAN, 9);
      // Round caps stay inside the box: apex cap touches the top, feet the base.
      expect(mark.apex[1] - r).toBeCloseTo(0, 9);
      expect(mark.leftFoot[1] + r).toBeCloseTo(24, 9);
      expect(mark.leftFoot[0] - r).toBeGreaterThanOrEqual(0);
      expect(mark.rightFoot[0] + r).toBeLessThanOrEqual(24);
      // The stroke is the optical weight for that size, in box units.
      const scale =
        (mark.leftFoot[1] - mark.apex[1]) / (MASTER_MARK.leftFoot[1] - MASTER_MARK.apex[1]);
      expect(mark.width / scale).toBeCloseTo(markOpticalWidth(px), 9);
    },
  );

  it('fits a wide, short box by its height and centres the mark', () => {
    const mark = fitMark({ x: 100, y: 10, width: 400, height: 50 }, 50);
    expect(mark.apex[0]).toBeCloseTo(300, 9);
    expect(mark.apex[1] - mark.width / 2).toBeCloseTo(10, 9);
    expect(mark.leftFoot[1] + mark.width / 2).toBeCloseTo(60, 9);
  });

  it('breathes only at the summit: feet stay, tips slide down their own legs', () => {
    const mark = fitMark({ x: 0, y: 0, width: 24, height: 24 }, 26);
    const rest = summitPose(mark, 0);
    expect(rest.human).toEqual(mark.apex);
    expect(rest.agent).toEqual(mark.apex);
    const open = summitPose(mark, 0.1);
    // Each tip stays on its own leg, a tenth of the way down.
    const leftLean = (open.human[0] - mark.leftFoot[0]) / (open.human[1] - mark.leftFoot[1]);
    expect(leftLean).toBeCloseTo(
      (mark.apex[0] - mark.leftFoot[0]) / (mark.apex[1] - mark.leftFoot[1]),
      9,
    );
    expect(open.human[1]).toBeCloseTo(mark.apex[1] + 0.1 * (mark.leftFoot[1] - mark.apex[1]), 9);
    expect(open.human[0]).toBeLessThan(mark.apex[0]);
    expect(open.agent[0]).toBeGreaterThan(mark.apex[0]);
  });

  it('settles both strokes into a check that meets at one vertex', () => {
    const mark = fitMark({ x: 0, y: 0, width: 24, height: 24 }, 26);
    const check = checkPose(mark);
    expect(check.human.tip).toEqual(check.agent.tip);
    // The short stroke falls to the vertex; the long one rises from it.
    expect(check.human.foot[0]).toBeLessThan(check.human.tip[0]);
    expect(check.agent.foot[0]).toBeGreaterThan(check.agent.tip[0]);
    expect(check.agent.foot[1]).toBeLessThan(check.human.foot[1]);
    const length = (a: readonly number[], b: readonly number[]) =>
      Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!);
    expect(length(check.agent.foot, check.agent.tip)).toBeGreaterThan(
      1.5 * length(check.human.foot, check.human.tip),
    );
  });

  it('writes a leg as one straight segment from foot to tip', () => {
    expect(legPath([1, 20.5], [12.25, 3])).toBe('M 1 20.5 L 12.25 3');
    expect(legPath([1 / 3, 2], [3, 4])).toBe('M 0.333 2 L 3 4');
  });
});
