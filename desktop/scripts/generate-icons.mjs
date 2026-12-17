#!/usr/bin/env node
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
 * Regenerates every packaged icon from src/shared/brandMark.json:
 *
 *   npm run generate:icons            write desktop/build/**
 *   npm run generate:icons -- --check fail if any committed asset is stale
 *   npm run generate:icons -- --preview <dir>
 *                                     also write inspection sheets on light
 *                                     and dark grounds (not packaged)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TRAY_DOTS,
  TRAY_STYLES,
  flatten,
  generateAssets,
  iconScene,
  loadBrand,
  rasterize,
  trayScene,
} from './lib/brand-icons.mjs';
import { encodePng, matchesIcon } from './lib/png-icns.mjs';

export const BUILD_DIR = path.join(import.meta.dirname, '../build');

/** Writes the generated set; returns the relative paths written. */
export function writeAssets(buildDir = BUILD_DIR, files = generateAssets()) {
  for (const [relative, bytes] of files) {
    const target = path.join(buildDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  return [...files.keys()];
}

/** Relative paths whose committed assets differ from a fresh generation. */
export function staleAssets(buildDir = BUILD_DIR, files = generateAssets()) {
  const stale = [];
  for (const [relative, bytes] of files) {
    const target = path.join(buildDir, relative);
    if (!fs.existsSync(target) || !matchesIcon(relative, fs.readFileSync(target), bytes))
      stale.push(relative);
  }
  return stale;
}

/** Copies `src` (w × h RGBA) into `dst` at (x, y), magnified by `zoom`. */
function blit(dst, dstWidth, src, w, h, x, y, zoom = 1) {
  for (let sy = 0; sy < h * zoom; sy++) {
    for (let sx = 0; sx < w * zoom; sx++) {
      const from = (Math.floor(sy / zoom) * w + Math.floor(sx / zoom)) * 4;
      const to = ((y + sy) * dstWidth + x + sx) * 4;
      dst.set(src.subarray(from, from + 4), to);
    }
  }
}

function sheet(width, height, ground, cells) {
  const pixels = new Uint8Array(width * height * 4);
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(ground.slice(i, i + 2), 16));
  for (let i = 0; i < pixels.length; i += 4) pixels.set([r, g, b, 255], i);
  for (const { rgba, size, x, y, zoom } of cells) {
    blit(pixels, width, flatten(rgba, ground), size, size, x, y, zoom);
  }
  return encodePng(width, height, pixels);
}

/** Inspection sheets: icons and tray states on contrasting grounds. */
export function writePreviews(dir, brand = loadBrand()) {
  fs.mkdirSync(dir, { recursive: true });
  const grounds = { light: '#F4F5F7', dark: '#1E1E1E', mid: '#7A7F87' };
  const sizes = [16, 24, 32, 48, 128];
  for (const [groundName, ground] of Object.entries(grounds)) {
    for (const variant of ['dark', 'light']) {
      const cells = [];
      let x = 16;
      for (const size of sizes) {
        const rgba = rasterize(iconScene(brand, variant, size), size);
        cells.push({ rgba, size, x, y: 16, zoom: 1 });
        if (size <= 48) cells.push({ rgba, size, x, y: 160, zoom: Math.floor(192 / size) });
        x += Math.max(size, 192) + 16;
      }
      fs.writeFileSync(
        path.join(dir, `icon-${variant}-on-${groundName}.png`),
        sheet(x, 368, ground, cells),
      );
    }
    for (const style of TRAY_STYLES) {
      const size = brand.tray[style].size;
      const cells = [];
      let x = 16;
      for (const dot of TRAY_DOTS) {
        const scene = trayScene(brand, style, dot);
        const one = rasterize(scene, size);
        const two = rasterize(scene, size * 2);
        cells.push({ rgba: one, size, x, y: 16, zoom: 1 });
        cells.push({ rgba: two, size: size * 2, x: x + size + 12, y: 16, zoom: 1 });
        cells.push({ rgba: two, size: size * 2, x, y: 80, zoom: 4 });
        x += size * 8 + 24;
      }
      fs.writeFileSync(
        path.join(dir, `tray-${style}-on-${groundName}.png`),
        sheet(x, 80 + size * 8 + 16, ground, cells),
      );
    }
  }
  const master = (variant) => rasterize(iconScene(brand, variant, 512), 512);
  for (const [groundName, ground] of Object.entries(grounds)) {
    fs.writeFileSync(
      path.join(dir, `launcher-512-on-${groundName}.png`),
      sheet(1072, 544, ground, [
        { rgba: master('dark'), size: 512, x: 16, y: 16, zoom: 1 },
        { rgba: master('light'), size: 512, x: 544, y: 16, zoom: 1 },
      ]),
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const files = generateAssets();
  if (args.includes('--check')) {
    const stale = staleAssets(BUILD_DIR, files);
    if (stale.length > 0) {
      console.error(`Icon assets are stale; run npm run generate:icons:\n  ${stale.join('\n  ')}`);
      process.exit(1);
    }
    console.log(`All ${files.size} icon assets match src/shared/brandMark.json.`);
  } else {
    const written = writeAssets(BUILD_DIR, files);
    console.log(`Wrote ${written.length} icon assets to ${BUILD_DIR}.`);
  }
  const previewIndex = args.indexOf('--preview');
  if (previewIndex !== -1 && args[previewIndex + 1] !== undefined) {
    writePreviews(path.resolve(args[previewIndex + 1]));
  }
}
