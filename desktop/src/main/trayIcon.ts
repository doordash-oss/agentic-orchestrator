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
 * The tray's artwork: the two strokes of Agentico's A as a hand-tuned
 * monochrome silhouette (src/shared/brandMark.json, rendered to PNG at 1x and
 * 2x by scripts/generate-icons.mjs), plus an attention dot cut clear of the
 * strokes. macOS gets template art the menu bar tints for light and dark;
 * Linux gets a light silhouette with a dark halo that reads on either panel.
 */
import fs from 'node:fs';
import path from 'node:path';
import { nativeImage, type NativeImage } from 'electron';
import type { AttentionCountState } from './nativeCommands';

/** none: a confirmed zero; solid: a positive current count; ring: stale or unknown. */
export type TrayDot = 'none' | 'solid' | 'ring';
export type TrayStyle = 'template' | 'neutral';

export interface TrayIconDescriptor {
  dot: TrayDot;
  style: TrayStyle;
  /** macOS template image: black and alpha, tinted by the menu bar. */
  template: boolean;
  /** Asset file names per scale factor, relative to the tray directory. */
  files: { scaleFactor: 1 | 2; file: string }[];
}

export function trayDot(status: {
  attentionCount: number;
  attentionState: AttentionCountState;
}): TrayDot {
  if (status.attentionState !== 'current') return 'ring';
  return status.attentionCount > 0 ? 'solid' : 'none';
}

/** Which artwork the tray shows for a status, as a pure description. */
export function trayIconDescriptor(
  status: { attentionCount: number; attentionState: AttentionCountState },
  platform: NodeJS.Platform = process.platform,
): TrayIconDescriptor {
  const dot = trayDot(status);
  const style: TrayStyle = platform === 'darwin' ? 'template' : 'neutral';
  return {
    dot,
    style,
    template: style === 'template',
    files: [
      { scaleFactor: 1, file: `tray-${style}-${dot}.png` },
      { scaleFactor: 2, file: `tray-${style}-${dot}@2x.png` },
    ],
  };
}

/**
 * Loads a descriptor's PNGs into one multi-resolution image. Throws when the
 * art is missing or does not decode, so a failed installation surfaces as
 * the tray fallback instead of an invisible tray.
 */
export function loadTrayImage(
  descriptor: TrayIconDescriptor,
  directory: string,
  readFile: (file: string) => Buffer = (file) => fs.readFileSync(file),
): NativeImage {
  const image = nativeImage.createEmpty();
  for (const { scaleFactor, file } of descriptor.files) {
    image.addRepresentation({ scaleFactor, buffer: readFile(path.join(directory, file)) });
  }
  if (image.isEmpty()) throw new Error(`tray art did not decode from ${directory}`);
  image.setTemplateImage(descriptor.template);
  return image;
}
