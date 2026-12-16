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

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The renderer draws text exclusively with system faces (--bench-font-* in
// tokens.css), so no text webfont payload may ship inside app.asar.
// verify-package.mjs enforces that as a packaged invariant; this predicate is
// the shared, pure half so it can be unit-tested without building a package.
const FONT_PAYLOAD_EXTENSIONS = Object.freeze(['.woff2', '.woff', '.ttf', '.otf', '.eot']);

// The single permitted exception: monaco-editor's `codicon` glyph font, which
// is an icon set (editor gutter/widget glyphs), not a text face, and is a
// runtime dependency of the bundled editor. Vite content-hashes it into
// out/renderer/assets/, and monaco's ESM tree carries the original copy.
const ALLOWED_FONT_ASSETS = Object.freeze([/(^|\/)codicon(-[A-Za-z0-9_-]+)?\.ttf$/i]);

/**
 * Disallowed font payloads among ASAR entry paths (normalized to forward
 * slashes). Empty means the package ships system text faces only.
 */
export function findDisallowedFontAssets(entries) {
  return entries.filter(
    (entry) =>
      FONT_PAYLOAD_EXTENSIONS.some((extension) => entry.toLowerCase().endsWith(extension)) &&
      !ALLOWED_FONT_ASSETS.some((allowed) => allowed.test(entry)),
  );
}

/**
 * Icon resources the main process reads at runtime from extraResources:
 * the default and theme-matched Dock artwork and every tray dot state at 1x
 * and 2x. Mirrors electron-builder.yml and src/main/{appIcon,trayIcon}.ts.
 */
export const RUNTIME_ICON_RESOURCES = [
  'icons/icon.png',
  'icons/icon-dark.png',
  'icons/icon-light.png',
  ...['template', 'neutral'].flatMap((style) =>
    ['none', 'solid', 'ring'].flatMap((dot) => [
      `tray/tray-${style}-${dot}.png`,
      `tray/tray-${style}-${dot}@2x.png`,
    ]),
  ),
];

/** Runtime icon resources missing from, or not PNGs in, a resources directory. */
export function findMissingIconResources(resourcesDir) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return RUNTIME_ICON_RESOURCES.filter((relative) => {
    const file = join(resourcesDir, relative);
    if (!existsSync(file)) return true;
    return !readFileSync(file).subarray(0, 8).equals(signature);
  });
}

export function unpackedExecutablePath(
  desktopDir,
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    return join(
      desktopDir,
      'dist',
      'mac-universal',
      'Agentico.app',
      'Contents',
      'MacOS',
      'Agentico',
    );
  }
  if (platform === 'linux') {
    const unpackedDir = arch === 'arm64' ? 'linux-arm64-unpacked' : 'linux-unpacked';
    return join(desktopDir, 'dist', unpackedDir, 'agentico');
  }
  throw new Error(`unsupported packaged app host: ${platform}`);
}
