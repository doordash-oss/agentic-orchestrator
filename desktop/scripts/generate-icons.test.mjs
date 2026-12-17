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

import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { BUILD_DIR, staleAssets } from './generate-icons.mjs';
import {
  ICNS_TYPES,
  ICONSET_ENTRIES,
  LINUX_SIZES,
  TRAY_DOTS,
  TRAY_STYLES,
  generateAssets,
  iconScene,
  loadBrand,
  rasterize,
  trayAssetName,
  trayScene,
} from './lib/brand-icons.mjs';
import { RUNTIME_ICON_RESOURCES } from './lib/package-layout.mjs';
import {
  buildIcns,
  decodePng,
  encodePng,
  matchesIcon,
  parseIcns,
  pngSize,
} from './lib/png-icns.mjs';

const brand = loadBrand();
const read = (relative) => fs.readFileSync(path.join(BUILD_DIR, relative));
const alphaAt = ({ width, rgba }, x, y) => rgba[(Math.floor(y) * width + Math.floor(x)) * 4 + 3];

let generated;
beforeAll(() => {
  generated = generateAssets(brand);
}, 60_000);

describe('generated icon assets', () => {
  it('match a fresh render of src/shared/brandMark.json', () => {
    expect(staleAssets(BUILD_DIR, generated)).toEqual([]);
  });

  it('accept different DEFLATE encodings in standalone and embedded PNGs', () => {
    const png = generated.get('icons/16x16.png');
    const { width, height, rgba } = decodePng(png);
    const stored = encodePng(width, height, rgba, 0);
    expect(stored.equals(png)).toBe(false);
    expect(matchesIcon('icon.png', stored, png)).toBe(true);
    const bundle = (data) => buildIcns([{ type: 'icp4', png: data }]);
    expect(matchesIcon('icon.icns', bundle(stored), bundle(png))).toBe(true);
  });

  it('reject changed pixels, damaged checksums and changed ICNS element types', () => {
    const png = generated.get('icons/16x16.png');
    const { width, height, rgba } = decodePng(png);
    rgba[0] ^= 1;
    const changed = encodePng(width, height, rgba);
    expect(matchesIcon('icon.png', changed, png)).toBe(false);
    const damaged = Buffer.from(png);
    damaged[damaged.length - 13] ^= 1;
    expect(matchesIcon('icon.png', damaged, png)).toBe(false);
    const bundle = (type, data) => buildIcns([{ type, png: data }]);
    const expected = bundle('icp4', png);
    expect(matchesIcon('icon.icns', bundle('icp4', changed), expected)).toBe(false);
    expect(matchesIcon('icon.icns', bundle('icp5', png), expected)).toBe(false);
  });

  it('ship the default, both themed 1024 masters and the full macOS iconset', () => {
    for (const name of ['icon.png', 'icon-dark.png', 'icon-light.png']) {
      expect(pngSize(read(name))).toEqual({ width: 1024, height: 1024 });
    }
    expect(read('icon.png').equals(read('icon-dark.png'))).toBe(true);
    expect(ICONSET_ENTRIES.map((entry) => entry.name)).toEqual([
      'icon_16x16.png',
      'icon_16x16@2x.png',
      'icon_32x32.png',
      'icon_32x32@2x.png',
      'icon_128x128.png',
      'icon_128x128@2x.png',
      'icon_256x256.png',
      'icon_256x256@2x.png',
      'icon_512x512.png',
      'icon_512x512@2x.png',
    ]);
    for (const { name, pixels } of ICONSET_ENTRIES) {
      expect(pngSize(read(`icon.iconset/${name}`))).toEqual({ width: pixels, height: pixels });
    }
  });

  it('assemble every size from 16 to 1024 px into icon.icns', () => {
    const entries = parseIcns(read('icon.icns'));
    expect(entries.map((entry) => entry.type)).toEqual(ICNS_TYPES.map((entry) => entry.type));
    const sizes = new Set();
    for (const [index, entry] of entries.entries()) {
      const { width, height } = pngSize(entry.data);
      expect({ width, height }).toEqual({
        width: ICNS_TYPES[index].pixels,
        height: ICNS_TYPES[index].pixels,
      });
      sizes.add(width);
    }
    expect([...sizes].sort((a, b) => a - b)).toEqual([16, 32, 64, 128, 256, 512, 1024]);
  });

  it('ship Linux launcher PNGs at every size', () => {
    for (const size of LINUX_SIZES) {
      expect(pngSize(read(`icons/${size}x${size}.png`))).toEqual({ width: size, height: size });
    }
  });

  it('keep the outside of the tile transparent and share one silhouette across themes', () => {
    const dark = decodePng(read('icon-dark.png'));
    const light = decodePng(read('icon-light.png'));
    for (const image of [dark, light]) {
      expect(alphaAt(image, 4, 4)).toBe(0);
      expect(alphaAt(image, 1020, 1020)).toBe(0);
      expect(alphaAt(image, 512, 60)).toBe(0);
      expect(alphaAt(image, 512, 512)).toBe(255);
    }
    let differing = 0;
    for (let index = 3; index < dark.rgba.length; index += 4) {
      if (dark.rgba[index] !== light.rgba[index]) differing++;
    }
    expect(differing).toBe(0);
  });

  it('keep the two feet apart and the summit closed at 16 px', () => {
    const scene = iconScene(brand, 'dark', 16);
    const human = scene.layers.find((layer) => layer.id === 'human');
    const agent = scene.layers.find((layer) => layer.id === 'agent');
    const pixels = rasterize({ ...scene, layers: [human, agent] }, 16);
    const coverage = (x, y) => pixels[(Math.floor(y) * 16 + Math.floor(x)) * 4 + 3];
    // Between the feet the ground shows through: some pixel in the foot row
    // is at most a quarter covered. At the apex the strokes meet solidly.
    const footRow = brand.mark.leftFoot[1] / 64;
    const between = [6, 7, 8, 9].map((x) => coverage(x, footRow));
    expect(Math.min(...between)).toBeLessThan(64);
    expect(coverage(brand.mark.apex[0] / 64, brand.mark.apex[1] / 64)).toBe(255);
  });

  it('draw the masters from the canonical geometry without a glass sheen', () => {
    for (const variant of ['dark', 'light']) {
      const svg = read(`icon-${variant}.svg`).toString('utf8');
      expect(svg).not.toMatch(/sheen/);
      expect(svg).toContain(brand.variants[variant].agent);
      expect(svg).toContain('clip-path="url(#human-clip)"');
    }
  });
});

describe('tray silhouettes', () => {
  it('ship each dot state at 1x and 2x', () => {
    for (const style of TRAY_STYLES) {
      const size = brand.tray[style].size;
      for (const dot of TRAY_DOTS) {
        expect(pngSize(read(`tray/${trayAssetName(style, dot, 1)}`)).width).toBe(size);
        expect(pngSize(read(`tray/${trayAssetName(style, dot, 2)}`)).width).toBe(size * 2);
      }
    }
  });

  it('draw template art in black and alpha only', () => {
    for (const dot of TRAY_DOTS) {
      const { rgba } = decodePng(read(`tray/${trayAssetName('template', dot, 2)}`));
      for (let index = 0; index < rgba.length; index += 4) {
        if (rgba[index + 3] > 0)
          expect([rgba[index], rgba[index + 1], rgba[index + 2]]).toEqual([0, 0, 0]);
      }
    }
  });

  it('distinguish no dot, a solid dot and a hollow ring, each clear of the strokes', () => {
    for (const style of TRAY_STYLES) {
      const spec = brand.tray[style];
      const [cx, cy] = spec.dot.center.map((value) => value * 2);
      const image = (dot) => decodePng(read(`tray/${trayAssetName(style, dot, 2)}`));
      expect(alphaAt(image('none'), cx, cy)).toBe(0);
      expect(alphaAt(image('solid'), cx, cy)).toBe(255);
      expect(alphaAt(image('ring'), cx, cy)).toBe(0);
      // A clear gap separates the dot (and its halo) from the strokes:
      // rendered at 4x, a full circle midway through the gap is empty.
      const halo = spec.dot.halo ?? spec.halo ?? 0;
      const gap = (spec.dot.radius + halo + spec.dot.clear / 2) * 4;
      const [qx, qy] = spec.dot.center.map((value) => value * 4);
      for (const dot of ['solid', 'ring']) {
        const pixels = spec.size * 4;
        const decoded = { width: pixels, height: pixels };
        decoded.rgba = rasterize(trayScene(brand, style, dot), pixels);
        for (let angle = 0; angle < 360; angle += 5) {
          const x = qx + gap * Math.cos((angle * Math.PI) / 180);
          const y = qy + gap * Math.sin((angle * Math.PI) / 180);
          if (x < 0 || y < 0 || x >= decoded.width || y >= decoded.height) continue;
          expect(alphaAt(decoded, x, y), `${style} ${dot} at ${angle}°`).toBe(0);
        }
      }
    }
  });
});

describe('packaged runtime icon resources', () => {
  it('are all generated', () => {
    for (const resource of RUNTIME_ICON_RESOURCES) {
      const relative = resource.startsWith('icons/') ? resource.slice('icons/'.length) : resource;
      expect(generated.has(relative), resource).toBe(true);
    }
  });
});
