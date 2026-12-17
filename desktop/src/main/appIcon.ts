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
 * Where the app's own artwork lives at runtime. Packaged builds read the
 * extraResources copies (electron-builder.yml); dev runs read desktop/build
 * directly. Every file is generated from src/shared/brandMark.json.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface IconLocation {
  isPackaged: boolean;
  resourcesPath: string;
  /** The bundled main entry's directory (out/main). */
  mainDir: string;
}

/** The running app's icon location. */
export function defaultLocation(isPackaged: boolean): IconLocation {
  return { isPackaged, resourcesPath: process.resourcesPath, mainDir: import.meta.dirname };
}

/** The directory holding icon-dark.png, icon-light.png and icon.png. */
export function appIconDir(location: IconLocation): string {
  return location.isPackaged
    ? path.join(location.resourcesPath, 'icons')
    : path.join(location.mainDir, '../../build');
}

/** The directory holding the tray silhouettes (tray-<style>-<dot>[@2x].png). */
export function trayIconDir(location: IconLocation): string {
  return location.isPackaged
    ? path.join(location.resourcesPath, 'tray')
    : path.join(location.mainDir, '../../build/tray');
}

/**
 * The default artwork (the dark tile) for surfaces that show one app icon:
 * Linux window icons, and the Dock when a themed variant is missing.
 * Returns undefined when even that is absent, so callers keep the icon the
 * desktop already shows rather than a blank one.
 */
export function appIconPath(
  isPackaged: boolean,
  exists: (file: string) => boolean = fs.existsSync,
  location: IconLocation = defaultLocation(isPackaged),
): string | undefined {
  const icon = path.join(appIconDir(location), 'icon.png');
  return exists(icon) ? icon : undefined;
}

/**
 * The Dock artwork for the resolved appearance: the matching themed tile,
 * else the default artwork, else undefined (leave the bundle's icon as is).
 * Brand colours are baked into the artwork, so the system accent never
 * reaches it.
 */
export function dockIconPath(
  dark: boolean,
  isPackaged: boolean,
  exists: (file: string) => boolean = fs.existsSync,
  location: IconLocation = defaultLocation(isPackaged),
): string | undefined {
  const themed = path.join(appIconDir(location), dark ? 'icon-dark.png' : 'icon-light.png');
  return exists(themed) ? themed : appIconPath(isPackaged, exists, location);
}

export interface DockAppearanceDeps {
  isPackaged: boolean;
  shouldUseDarkColors(): boolean;
  /** nativeTheme 'updated': appearance, contrast or accent changed. */
  onAppearanceChange(listener: () => void): void;
  /** Installs the file as the Dock icon; false when it does not decode. */
  setIcon(file: string): boolean;
  exists?: (file: string) => boolean;
  location?: IconLocation;
}

/**
 * Keeps the Dock tile on the resolved appearance from launch and through
 * live changes. A missing or undecodable themed variant falls back to the
 * default artwork; if that fails too the Dock keeps what it shows. Repeat
 * notifications (an accent change, say) that resolve to the same artwork
 * leave the Dock untouched.
 */
export function followAppearanceInDock(deps: DockAppearanceDeps): void {
  const exists = deps.exists ?? fs.existsSync;
  const location = deps.location ?? defaultLocation(deps.isPackaged);
  let installed: string | undefined;
  const update = () => {
    const candidates = [
      dockIconPath(deps.shouldUseDarkColors(), deps.isPackaged, exists, location),
      appIconPath(deps.isPackaged, exists, location),
    ];
    for (const file of candidates) {
      if (file === undefined) continue;
      if (file === installed) return;
      if (deps.setIcon(file)) {
        installed = file;
        return;
      }
    }
  };
  update();
  deps.onAppearanceChange(update);
}
