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
 * The renderer's copy of Agentico's two strokes, read from the same
 * brandMark.json the icon pipeline (scripts/lib/brand-icons.mjs) draws the
 * packaged icons from. The left stroke is the human, the right the agent;
 * they lean into each other and overlap only at the summit. Every tile-free
 * mark scales these strokes into its own box, so the apex, the lean and the
 * round ends read the same from a 9 px phase cue to the panorama.
 */
import brand from './brandMark.json';

export type Point = readonly [x: number, y: number];

/** Two round-capped strokes from their feet to a shared apex. */
export interface MarkStrokes {
  apex: Point;
  leftFoot: Point;
  rightFoot: Point;
  /** Stroke width in the same units as the points. */
  width: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type MarkVariant = keyof typeof brand.variants;

const point = (value: readonly number[]): Point => [value[0]!, value[1]!];

/** The 1024-unit master strokes. */
export const MASTER_MARK: MarkStrokes = {
  apex: point(brand.mark.apex),
  leftFoot: point(brand.mark.leftFoot),
  rightFoot: point(brand.mark.rightFoot),
  width: brand.mark.width,
};

/** Per-theme stroke colours: human, agent, their overlap and the lit core. */
export const MARK_COLORS = brand.variants;

const LEG_HEIGHT = MASTER_MARK.leftFoot[1] - MASTER_MARK.apex[1];
const HALF_SPAN = MASTER_MARK.rightFoot[0] - MASTER_MARK.apex[0];

const OPTICAL = Object.entries(brand.opticalWidth)
  .map(([size, width]) => [Number(size), width] as const)
  .sort((a, b) => a[0] - b[0]);

/**
 * The master-unit stroke width for the 1024 canvas rendered at `pixels`:
 * small sizes get optical weight. Mirrors `opticalWidth` in brand-icons.mjs.
 */
export function opticalWidth(pixels: number): number {
  for (const [size, width] of OPTICAL) if (pixels <= size) return width;
  return MASTER_MARK.width;
}

/**
 * The master-unit stroke width for a tile-free mark whose strokes, caps
 * included, are `pixels` tall: the weight the icon carries at the same scale.
 */
export function markOpticalWidth(pixels: number): number {
  return opticalWidth((pixels * brand.canvas) / (LEG_HEIGHT + MASTER_MARK.width));
}

/**
 * Scales the master strokes into `box`, caps included, centred, at the
 * optical weight for a mark rendered `pixels` tall (default: the box height,
 * for a box drawn one unit per pixel).
 */
export function fitMark(box: Box, pixels: number = box.height): MarkStrokes {
  const weight = markOpticalWidth(pixels);
  const scale = Math.min(box.height / (LEG_HEIGHT + weight), box.width / (2 * HALF_SPAN + weight));
  const cx = box.x + box.width / 2;
  const top = box.y + (box.height - (LEG_HEIGHT + weight) * scale) / 2 + (weight * scale) / 2;
  const ground = top + LEG_HEIGHT * scale;
  return {
    apex: [cx, top],
    leftFoot: [cx - HALF_SPAN * scale, ground],
    rightFoot: [cx + HALF_SPAN * scale, ground],
    width: weight * scale,
  };
}

/** The point `t` of the way from `a` to `b`. */
const along = (a: Point, b: Point, t: number): Point => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
];

/**
 * The strokes' upper ends with each tip slid `open` of the way down its own
 * leg. Feet never move; at 0 both tips are the apex.
 */
export function summitPose(mark: MarkStrokes, open: number): { human: Point; agent: Point } {
  return {
    human: along(mark.apex, mark.leftFoot, open),
    agent: along(mark.apex, mark.rightFoot, open),
  };
}

/**
 * The check the two strokes settle into: the human stroke becomes the short
 * fall, the agent stroke the long rise, and they still meet at one point.
 * Placed relative to the A so it sits in the same box.
 */
export function checkPose(mark: MarkStrokes): {
  human: { foot: Point; tip: Point };
  agent: { foot: Point; tip: Point };
} {
  const height = mark.leftFoot[1] - mark.apex[1];
  const at = (dx: number, dy: number): Point => [
    mark.apex[0] + dx * height,
    mark.apex[1] + dy * height,
  ];
  const vertex = at(-0.11, 0.77);
  return {
    human: { foot: at(-0.35, 0.53), tip: vertex },
    agent: { foot: at(0.37, 0.23), tip: vertex },
  };
}

const coordinate = (value: number) => String(Number(value.toFixed(3)));

/** One straight stroke from `foot` to `tip` as SVG path data. */
export function legPath(foot: Point, tip: Point): string {
  return `M ${coordinate(foot[0])} ${coordinate(foot[1])} L ${coordinate(tip[0])} ${coordinate(tip[1])}`;
}
