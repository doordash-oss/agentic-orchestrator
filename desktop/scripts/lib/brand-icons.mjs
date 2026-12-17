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
 * Agentico's icon pipeline without native dependencies. Every scene is built
 * from src/shared/brandMark.json and drawn two ways from the same layers: as
 * the SVG master (the 1024 vector source) and by a small analytic rasterizer
 * that renders each size directly from the vectors. Shapes are signed
 * distance fields, so pixels away from an edge are exact and only edge
 * pixels are supersampled; the output is deterministic for a brand file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildIcns, encodePng } from './png-icns.mjs';

export const BRAND_FILE = path.join(import.meta.dirname, '../../src/shared/brandMark.json');

export function loadBrand(file = BRAND_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** macOS iconset entries (1× and 2×) through 1024 px. */
export const ICONSET_ENTRIES = [16, 32, 128, 256, 512].flatMap((size) => [
  { name: `icon_${size}x${size}.png`, pixels: size },
  { name: `icon_${size}x${size}@2x.png`, pixels: size * 2 },
]);
/** Linux launcher sizes, written as build/icons/<size>x<size>.png. */
export const LINUX_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
/** ICNS element types that carry PNG payloads, by pixel size. */
export const ICNS_TYPES = [
  { type: 'icp4', pixels: 16 },
  { type: 'ic11', pixels: 32 },
  { type: 'icp5', pixels: 32 },
  { type: 'ic12', pixels: 64 },
  { type: 'icp6', pixels: 64 },
  { type: 'ic07', pixels: 128 },
  { type: 'ic13', pixels: 256 },
  { type: 'ic08', pixels: 256 },
  { type: 'ic14', pixels: 512 },
  { type: 'ic09', pixels: 512 },
  { type: 'ic10', pixels: 1024 },
];
export const TRAY_STYLES = ['template', 'neutral'];
export const TRAY_DOTS = ['none', 'solid', 'ring'];

/** Tray asset file names; src/main/trayIcon.ts resolves the same names. */
export function trayAssetName(style, dot, scale) {
  return `tray-${style}-${dot}${scale === 1 ? '' : `@${scale}x`}.png`;
}

// --- scenes ----------------------------------------------------------------

const capsule = (a, b, r) => ({ type: 'capsule', a, b, r });

/** The stroke width for a rendered pixel size: small sizes get optical weight. */
export function opticalWidth(brand, pixels) {
  const table = Object.entries(brand.opticalWidth ?? {})
    .map(([size, width]) => [Number(size), width])
    .sort((a, b) => a[0] - b[0]);
  for (const [size, width] of table) if (pixels <= size) return width;
  return brand.mark.width;
}

/**
 * The tiled app icon: tile and fine edge, the human stroke, the cobalt agent
 * stroke leaning into it, their exact overlap at the summit in a third tone,
 * and a small lit core confined inside that overlap.
 */
export function iconScene(brand, variant, pixels = brand.canvas) {
  const colors = brand.variants[variant];
  if (colors === undefined) throw new Error(`unknown icon variant ${variant}`);
  const { tile, mark } = brand;
  const r = opticalWidth(brand, pixels) / 2;
  const tileShape = {
    type: 'roundRect',
    x: tile.x,
    y: tile.y,
    w: tile.size,
    h: tile.size,
    r: tile.radius,
  };
  const human = capsule(mark.leftFoot, mark.apex, r);
  const agent = capsule(mark.rightFoot, mark.apex, r);
  const litR = r - mark.highlight.inset * (r / (mark.width / 2));
  return {
    width: brand.canvas,
    height: brand.canvas,
    layers: [
      {
        id: 'tile',
        shape: tileShape,
        paint: {
          gradient: {
            y1: tile.y,
            y2: tile.y + tile.size,
            stops: [
              [0, colors.tileTop],
              [1, colors.tileBottom],
            ],
          },
        },
      },
      {
        id: 'edge',
        shape: { type: 'band', of: tileShape, width: tile.edge },
        paint: { color: colors.edge },
      },
      { id: 'human', shape: human, paint: { color: colors.human } },
      { id: 'agent', shape: agent, paint: { color: colors.agent } },
      {
        id: 'overlap',
        shape: { type: 'intersect', shapes: [human, agent] },
        paint: { color: colors.overlap },
      },
      {
        id: 'lit',
        shape: {
          type: 'intersect',
          shapes: [
            capsule(mark.leftFoot, mark.apex, litR),
            capsule(mark.rightFoot, mark.apex, litR),
          ],
        },
        paint: { color: colors.lit },
      },
    ],
  };
}

/**
 * The monochrome tray silhouette. Template art is black with alpha for macOS
 * to tint; neutral art (Linux) is a light silhouette with a dark halo, so it
 * reads on light and dark panels alike. Dots: none for a confirmed zero,
 * solid for a positive current count, a hollow ring for a stale or unknown
 * count. The dot's clear zone is cut out of the strokes.
 */
export function trayScene(brand, style, dot) {
  const spec = brand.tray[style];
  if (spec === undefined) throw new Error(`unknown tray style ${style}`);
  if (!TRAY_DOTS.includes(dot)) throw new Error(`unknown tray dot ${dot}`);
  const r = spec.width / 2;
  const legs = [capsule(spec.leftFoot, spec.apex, r), capsule(spec.rightFoot, spec.apex, r)];
  const { center, radius, ring } = spec.dot;
  const dotShape =
    dot === 'solid'
      ? { type: 'circle', c: center, r: radius }
      : dot === 'ring'
        ? { type: 'ring', c: center, r: radius - ring / 2, w: ring }
        : null;
  const halo = spec.halo ?? 0;
  const dotHalo = spec.dot.halo ?? halo;
  const clear = { type: 'circle', c: center, r: radius + dotHalo + spec.dot.clear };
  const cut = (shape) =>
    dotShape === null ? shape : { type: 'subtract', base: shape, cut: clear };
  const layers = [];
  if (halo > 0) {
    const paint = { color: spec.haloInk, opacity: spec.haloOpacity };
    const grow = (shape, by) => ({ type: 'grow', of: shape, by });
    const legHalo = { type: 'union', shapes: legs.map((leg) => grow(leg, halo)) };
    layers.push({ id: 'halo', shape: cut(legHalo), paint });
    if (dotShape !== null) {
      layers.push({ id: 'dot-halo', shape: grow(dotShape, dotHalo), paint });
    }
  }
  const legShape = cut({ type: 'union', shapes: legs });
  layers.push({ id: 'mark', shape: legShape, paint: { color: spec.ink } });
  if (dotShape !== null) {
    // A solid dot may carry its own ink so it reads as filled on any panel.
    const ink = dot === 'solid' ? (spec.dot.ink ?? spec.ink) : spec.ink;
    layers.push({ id: 'dot', shape: dotShape, paint: { color: ink } });
  }
  return { width: spec.size, height: spec.size, layers };
}

// --- rasterizer ----------------------------------------------------------------

function sdf(shape, x, y) {
  switch (shape.type) {
    case 'roundRect': {
      const hw = shape.w / 2;
      const hh = shape.h / 2;
      const qx = Math.abs(x - (shape.x + hw)) - (hw - shape.r);
      const qy = Math.abs(y - (shape.y + hh)) - (hh - shape.r);
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - shape.r;
    }
    case 'capsule': {
      const [ax, ay] = shape.a;
      const [bx, by] = shape.b;
      const dx = bx - ax;
      const dy = by - ay;
      const t = Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0), 1);
      return Math.hypot(x - ax - t * dx, y - ay - t * dy) - shape.r;
    }
    case 'circle':
      return Math.hypot(x - shape.c[0], y - shape.c[1]) - shape.r;
    case 'ring':
      return Math.abs(Math.hypot(x - shape.c[0], y - shape.c[1]) - shape.r) - shape.w / 2;
    case 'band': {
      const d = sdf(shape.of, x, y);
      return Math.max(d, -(d + shape.width));
    }
    case 'grow':
      return sdf(shape.of, x, y) - shape.by;
    case 'union':
      return Math.min(...shape.shapes.map((s) => sdf(s, x, y)));
    case 'intersect':
      return Math.max(...shape.shapes.map((s) => sdf(s, x, y)));
    case 'subtract':
      return Math.max(sdf(shape.base, x, y), -sdf(shape.cut, x, y));
    default:
      throw new Error(`unknown shape ${shape.type}`);
  }
}

function parseHex(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function paintAt(paint, y) {
  if (paint.color !== undefined) return parseHex(paint.color);
  const { y1, y2, stops } = paint.gradient;
  const t = Math.min(Math.max((y - y1) / (y2 - y1), 0), 1);
  for (let i = 1; i < stops.length; i++) {
    const [o1, c1] = stops[i - 1];
    const [o2, c2] = stops[i];
    if (t <= o2) {
      const k = o2 === o1 ? 0 : (t - o1) / (o2 - o1);
      const a = parseHex(c1);
      const b = parseHex(c2);
      return a.map((v, axis) => v + (b[axis] - v) * k);
    }
  }
  return parseHex(stops.at(-1)[1]);
}

const SUPERSAMPLE = 16;

/**
 * Renders a scene to `pixels` × `pixels` straight-alpha RGBA. Each layer's
 * coverage is exact away from its edge and box-filtered from a 16 × 16 grid
 * within a pixel of it. Layers composite "over" in premultiplied space, so a
 * partly covered edge pixel keeps its colour and only loses alpha: no dark or
 * light fringe on a transparent ground.
 */
export function rasterize(scene, pixels) {
  const unit = scene.width / pixels;
  const reach = unit * Math.SQRT1_2;
  const out = new Uint8Array(pixels * pixels * 4);
  for (let py = 0; py < pixels; py++) {
    for (let px = 0; px < pixels; px++) {
      const cx = (px + 0.5) * unit;
      const cy = (py + 0.5) * unit;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (const layer of scene.layers) {
        const d = sdf(layer.shape, cx, cy);
        if (d >= reach) continue;
        let coverage = 1;
        if (d > -reach) {
          let inside = 0;
          for (let sy = 0; sy < SUPERSAMPLE; sy++) {
            const y = (py + (sy + 0.5) / SUPERSAMPLE) * unit;
            for (let sx = 0; sx < SUPERSAMPLE; sx++) {
              const x = (px + (sx + 0.5) / SUPERSAMPLE) * unit;
              if (sdf(layer.shape, x, y) <= 0) inside++;
            }
          }
          coverage = inside / (SUPERSAMPLE * SUPERSAMPLE);
          if (coverage === 0) continue;
        }
        const alpha = coverage * (layer.paint.opacity ?? 1);
        const [lr, lg, lb] = paintAt(layer.paint, cy);
        r = lr * alpha + r * (1 - alpha);
        g = lg * alpha + g * (1 - alpha);
        b = lb * alpha + b * (1 - alpha);
        a = alpha + a * (1 - alpha);
      }
      const offset = (py * pixels + px) * 4;
      if (a > 0) {
        out[offset] = Math.round(Math.min(r / a, 255));
        out[offset + 1] = Math.round(Math.min(g / a, 255));
        out[offset + 2] = Math.round(Math.min(b / a, 255));
        out[offset + 3] = Math.round(a * 255);
      }
    }
  }
  return out;
}

/** Composites straight-alpha RGBA over an opaque ground (for previews). */
export function flatten(rgba, ground) {
  const [gr, gg, gb] = parseHex(ground);
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    out[i] = Math.round(rgba[i] * a + gr * (1 - a));
    out[i + 1] = Math.round(rgba[i + 1] * a + gg * (1 - a));
    out[i + 2] = Math.round(rgba[i + 2] * a + gb * (1 - a));
    out[i + 3] = 255;
  }
  return out;
}

// --- SVG master -------------------------------------------------------------------

const num = (value) => String(Math.round(value * 1000) / 1000);

/** A capsule as a filled outline, so it can serve as an exact clip path. */
function capsulePath({ a, b, r }) {
  const [ax, ay] = a;
  const [bx, by] = b;
  const length = Math.hypot(bx - ax, by - ay);
  const nx = (-(by - ay) / length) * r;
  const ny = ((bx - ax) / length) * r;
  const p = (x, y) => `${num(x)} ${num(y)}`;
  return [
    `M ${p(ax + nx, ay + ny)}`,
    `L ${p(bx + nx, by + ny)}`,
    `A ${num(r)} ${num(r)} 0 0 0 ${p(bx - nx, by - ny)}`,
    `L ${p(ax - nx, ay - ny)}`,
    `A ${num(r)} ${num(r)} 0 0 0 ${p(ax + nx, ay + ny)} Z`,
  ].join(' ');
}

function rectAttrs(shape) {
  return `x="${num(shape.x)}" y="${num(shape.y)}" width="${num(shape.w)}" height="${num(shape.h)}" rx="${num(shape.r)}"`;
}

/** The 1024 master as SVG, drawn from the same layers the rasterizer paints. */
export function iconSvg(brand, variant) {
  const scene = iconScene(brand, variant);
  const byId = Object.fromEntries(scene.layers.map((layer) => [layer.id, layer]));
  const colors = brand.variants[variant];
  const tile = byId.tile.shape;
  const [human, agent] = byId.overlap.shape.shapes;
  const [litHuman, litAgent] = byId.lit.shape.shapes;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${brand.canvas}" height="${brand.canvas}" viewBox="0 0 ${brand.canvas} ${brand.canvas}">
  <!-- Generated by scripts/generate-icons.mjs from src/shared/brandMark.json. Do not edit by hand. -->
  <defs>
    <linearGradient id="tile" gradientUnits="userSpaceOnUse" x1="0" y1="${num(tile.y)}" x2="0" y2="${num(tile.y + tile.h)}">
      <stop offset="0" stop-color="${colors.tileTop}"/>
      <stop offset="1" stop-color="${colors.tileBottom}"/>
    </linearGradient>
    <clipPath id="tile-clip"><rect ${rectAttrs(tile)}/></clipPath>
    <clipPath id="human-clip"><path d="${capsulePath(human)}"/></clipPath>
    <clipPath id="lit-clip"><path d="${capsulePath(litHuman)}"/></clipPath>
  </defs>
  <rect ${rectAttrs(tile)} fill="url(#tile)"/>
  <rect ${rectAttrs(tile)} fill="none" stroke="${colors.edge}" stroke-width="${num(brand.tile.edge * 2)}" clip-path="url(#tile-clip)"/>
  <!-- The human stroke, then the cobalt agent stroke leaning into it. -->
  <path d="${capsulePath(human)}" fill="${colors.human}"/>
  <path d="${capsulePath(agent)}" fill="${colors.agent}"/>
  <!-- Where they meet at the summit: the exact overlap and its small lit core. -->
  <path d="${capsulePath(agent)}" fill="${colors.overlap}" clip-path="url(#human-clip)"/>
  <path d="${capsulePath(litAgent)}" fill="${colors.lit}" clip-path="url(#lit-clip)"/>
</svg>
`;
}

// --- the generated set ---------------------------------------------------------------

/**
 * Every generated file, keyed by its path relative to desktop/build. Each
 * distinct (variant, size) is rendered once, directly from the vectors.
 */
export function generateAssets(brand = loadBrand()) {
  const cache = new Map();
  const iconPng = (variant, pixels) => {
    const key = `${variant}:${pixels}`;
    if (!cache.has(key)) {
      const rgba = rasterize(iconScene(brand, variant, pixels), pixels);
      cache.set(key, encodePng(pixels, pixels, rgba));
    }
    return cache.get(key);
  };
  const files = new Map();
  files.set('icon-dark.svg', Buffer.from(iconSvg(brand, 'dark')));
  files.set('icon-light.svg', Buffer.from(iconSvg(brand, 'light')));
  // The default artwork is the dark tile; both themed variants feed the Dock.
  files.set('icon.png', iconPng('dark', 1024));
  files.set('icon-dark.png', iconPng('dark', 1024));
  files.set('icon-light.png', iconPng('light', 1024));
  for (const { name, pixels } of ICONSET_ENTRIES) {
    files.set(`icon.iconset/${name}`, iconPng('dark', pixels));
  }
  files.set(
    'icon.icns',
    buildIcns(ICNS_TYPES.map(({ type, pixels }) => ({ type, png: iconPng('dark', pixels) }))),
  );
  for (const size of LINUX_SIZES) {
    files.set(`icons/${size}x${size}.png`, iconPng('dark', size));
  }
  for (const style of TRAY_STYLES) {
    const size = brand.tray[style].size;
    for (const dot of TRAY_DOTS) {
      const scene = trayScene(brand, style, dot);
      for (const scale of [1, 2]) {
        const pixels = size * scale;
        files.set(
          `tray/${trayAssetName(style, dot, scale)}`,
          encodePng(pixels, pixels, rasterize(scene, pixels)),
        );
      }
    }
  }
  return files;
}
