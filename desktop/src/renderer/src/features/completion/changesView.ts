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
 * A feature's remembered comparison (slot `featureChanges`): repository, file
 * identity, diff mode, offsets, visible hunk and focused part. The Changes
 * surface revalidates it against the fresh manifest and file before applying
 * any position.
 */
import { useCallback, useMemo } from 'react';
import {
  FeatureChangesViewSchema,
  type ChangesFilePosition,
  type FeatureChangesView,
  type RepositoryDiffResult,
} from '../../../../shared/ipc';
import { useSessionNavigation, type Destination } from '../../navigation/sessionNavigation';

export const FEATURE_CHANGES_VIEW_SLOT = 'featureChanges';

export type ChangedFile = RepositoryDiffResult['files'][number];
export type ChangesHunk = NonNullable<FeatureChangesView['hunk']>;

export function parseFeatureChangesView(value: unknown): FeatureChangesView | undefined {
  const parsed = FeatureChangesViewSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Recall and remember one feature's comparison on one server. */
export function useFeatureChangesMemory(
  serverKey: string,
  featureId: string,
): { recall(): FeatureChangesView | undefined; remember(view: FeatureChangesView): void } {
  const navigation = useSessionNavigation();
  const destination = useMemo<Destination>(() => ({ kind: 'feature', featureId }), [featureId]);
  const recall = useCallback(
    () =>
      parseFeatureChangesView(
        navigation.recallView(serverKey, destination, FEATURE_CHANGES_VIEW_SLOT),
      ),
    [destination, navigation, serverKey],
  );
  const remember = useCallback(
    (view: FeatureChangesView) => {
      const parsed = parseFeatureChangesView(view);
      if (parsed !== undefined) {
        navigation.rememberView(serverKey, destination, FEATURE_CHANGES_VIEW_SLOT, parsed);
      }
    },
    [destination, navigation, serverKey],
  );
  return { recall, remember };
}

/** Bound on remembered per-file positions; mirrors the slot schema. */
export const MAX_REMEMBERED_FILES = 20;
/** Bound on remembered per-repository last files; mirrors the slot schema. */
const MAX_REMEMBERED_REPOS = 50;

type FileIdentity = { repo: string; path: string; oldPath?: string };

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.repo === b.repo && a.path === b.path && (a.oldPath ?? '') === (b.oldPath ?? '');
}

/** Records a file's reading position: most recent first, one per identity, bounded. */
export function rememberFilePosition(
  positions: readonly ChangesFilePosition[],
  position: ChangesFilePosition,
): ChangesFilePosition[] {
  return [position, ...positions.filter((entry) => !sameFile(entry, position))].slice(
    0,
    MAX_REMEMBERED_FILES,
  );
}

/** A file's remembered position: same rename identity first, else the same path. */
export function findFilePosition(
  positions: readonly ChangesFilePosition[],
  file: FileIdentity,
): ChangesFilePosition | undefined {
  return (
    positions.find((entry) => sameFile(entry, file)) ??
    positions.find((entry) => entry.repo === file.repo && entry.path === file.path)
  );
}

/** Records the last file read in a repository, most recent first, bounded. */
export function rememberRepoFile(
  repoFiles: readonly FileIdentity[],
  file: FileIdentity,
): FileIdentity[] {
  return [file, ...repoFiles.filter((entry) => entry.repo !== file.repo)].slice(
    0,
    MAX_REMEMBERED_REPOS,
  );
}

/** A short, stable hash for DOM ids (FNV-1a, base 36). */
function hash(value: string): string {
  let h = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    h ^= value.charCodeAt(index);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** The repository tab's stable id; distinct for every repository name. */
export function changesRepoDomId(repo: string): string {
  return `changes-repo-${hash(repo)}`;
}

/** The file entry's stable id, scoped by repository so equal paths never collide. */
export function changesFileDomId(repo: string, path: string): string {
  return `changes-file-${hash(repo)}-${hash(path)}`;
}

/** The remembered file in a fresh list: same path and rename source, else same path. */
export function findRememberedFile(
  files: readonly ChangedFile[],
  remembered: NonNullable<FeatureChangesView['file']>,
): ChangedFile | undefined {
  return (
    files.find(
      (file) =>
        file.path === remembered.path && (file.oldPath ?? '') === (remembered.oldPath ?? ''),
    ) ?? files.find((file) => file.path === remembered.path)
  );
}

/**
 * Whether the file's content may differ from what was read: by fingerprint
 * when both reads carry one, else by the repository revision.
 */
export function fileContentChanged(
  remembered: FeatureChangesView,
  diff: RepositoryDiffResult,
  file: ChangedFile,
): boolean {
  const before = remembered.file?.fingerprint;
  if (before !== undefined && file.fingerprint !== undefined) return before !== file.fingerprint;
  if (remembered.sourceRevision !== undefined && diff.sourceRevision !== undefined) {
    return remembered.sourceRevision !== diff.sourceRevision;
  }
  return false;
}

/** The surviving entry nearest to where a lost path sorted in the list. */
export function closestSurvivingFile(
  files: readonly ChangedFile[],
  lostPath: string,
): ChangedFile | undefined {
  return files.find((file) => file.path.localeCompare(lostPath) > 0) ?? files.at(-1);
}

/** The start lines of a unified-diff hunk header, or null for any other line. */
export function parseHunkHeader(line: string): { oldStart: number; newStart: number } | null {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  return match === null ? null : { oldStart: Number(match[1]), newStart: Number(match[2]) };
}

function hunkOf(element: HTMLElement): ChangesHunk | null {
  const ordinal = Number(element.dataset.hunk);
  const oldStart = Number(element.dataset.oldStart);
  const newStart = Number(element.dataset.newStart);
  if (![ordinal, oldStart, newStart].every(Number.isInteger)) return null;
  return { ordinal, oldStart, newStart };
}

function hunkElements(container: HTMLElement): HTMLElement[] {
  const seen = new Set<string>();
  return Array.from(container.querySelectorAll<HTMLElement>('[data-hunk]')).filter((element) => {
    const key = element.dataset.hunk ?? '';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The hunk at the top of the diff's viewport: the last one starting at or above it. */
export function visibleHunk(container: HTMLElement): ChangesHunk | undefined {
  const top = container.getBoundingClientRect().top;
  let current: ChangesHunk | undefined;
  for (const element of hunkElements(container)) {
    if (element.getBoundingClientRect().top > top + 1 && current !== undefined) break;
    current = hunkOf(element) ?? current;
  }
  return current;
}

/** The rendered hunk matching a remembered one by new start line, else the nearest. */
export function nearestHunkElement(
  container: HTMLElement,
  remembered: ChangesHunk | undefined,
): HTMLElement | undefined {
  const elements = hunkElements(container);
  if (remembered === undefined) return elements[0];
  let best: { element: HTMLElement; distance: number } | undefined;
  for (const element of elements) {
    const hunk = hunkOf(element);
    if (hunk === null) continue;
    const distance = Math.abs(hunk.newStart - remembered.newStart);
    if (best === undefined || distance < best.distance) best = { element, distance };
  }
  return best?.element;
}

/**
 * Whether a repository diff qualifies the comparison for review space: a
 * current read (this feature, the selected repository) listing two or more
 * distinct files. Repository count, one file, loading or a failed read never
 * qualify on their own.
 */
export function revealsMultipleFiles(
  diff: RepositoryDiffResult | null,
  featureId: string,
  repo: string | null,
): boolean {
  if (diff === null || repo === null) return false;
  if (diff.featureId !== featureId || diff.repo !== repo) return false;
  return new Set(diff.files.map((file) => file.path)).size >= 2;
}

/** How a changed file reads in a compact list: its name and the folder that tells it apart. */
export interface FileListLabel {
  name: string;
  /** The parent folders; for a shared name, the shortest tail that differs. Empty at the root. */
  folder: string;
}

/**
 * Names files by basename, with enough of the parent path to tell equal
 * names apart before any is selected: a shared basename shows the shortest
 * trailing run of folders that is unique among the files sharing it.
 */
export function fileListLabels(paths: readonly string[]): Map<string, FileListLabel> {
  const split = (path: string) => {
    const parts = path.split('/');
    return { name: parts.at(-1) ?? path, folders: parts.slice(0, -1) };
  };
  const byName = new Map<string, string[]>();
  for (const path of paths) {
    const { name } = split(path);
    byName.set(name, [...(byName.get(name) ?? []), path]);
  }
  const labels = new Map<string, FileListLabel>();
  for (const [name, group] of byName) {
    const unique = [...new Set(group)];
    if (unique.length === 1) {
      labels.set(unique[0]!, { name, folder: split(unique[0]!).folders.join('/') });
      continue;
    }
    const deepest = Math.max(...unique.map((path) => split(path).folders.length));
    for (const path of unique) {
      const folders = split(path).folders;
      let depth = 1;
      for (; depth < deepest; depth += 1) {
        const tail = folders.slice(-depth).join('/');
        const clash = unique.some(
          (other) => other !== path && split(other).folders.slice(-depth).join('/') === tail,
        );
        if (!clash) break;
      }
      const tail = folders.slice(-depth);
      labels.set(path, {
        name,
        folder: (tail.length < folders.length ? '…/' : '') + tail.join('/'),
      });
    }
  }
  return labels;
}
