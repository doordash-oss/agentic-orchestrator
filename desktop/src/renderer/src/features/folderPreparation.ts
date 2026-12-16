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
 * Pure rules shared by every repository-preparation surface (Describe in the
 * creation sheet, the Settings workspace pane and both destination pickers):
 * server-path validation, directory-boundary matching against the server's
 * authoritative catalog, discovery classification and initialization
 * planning. Nothing here talks to the server.
 */
import {
  sameRepositoryIdentity,
  type ConnectionState,
  type RepositoryIdentity,
  type RepositoryState,
  type WorkspaceRootState,
} from '../../../shared/ipc';

/** The most repositories one feature may select. */
export const REPOSITORY_SELECTION_LIMIT = 32;

/** Folder-specific lists show at most this many rows before scrolling. */
export const FOLDER_MATCH_VISIBLE_ROWS = 6;

export function withoutTrailingSeparators(folder: string): string {
  const trimmed = folder.replace(/[\\/]+$/, '');
  return trimmed === '' && folder.startsWith('/') ? '/' : trimmed;
}

/** Null when the folder has no usable parent to configure as a root. */
export function parentDirectory(folder: string): string | null {
  const trimmed = withoutTrailingSeparators(folder);
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut <= 0 ? null : trimmed.slice(0, cut);
}

/** True when `path` is `folder` itself or lies below it at a directory boundary. */
export function isAtOrBelow(path: string, folder: string): boolean {
  const base = withoutTrailingSeparators(folder);
  const candidate = withoutTrailingSeparators(path);
  if (base === '/') return candidate.startsWith('/');
  return (
    candidate === base || candidate.startsWith(`${base}/`) || candidate.startsWith(`${base}\\`)
  );
}

/** Every catalog entry at or below a folder, valid or not, in catalog order. */
export function repositoriesUnder(
  repositories: readonly RepositoryState[],
  folder: string,
): RepositoryState[] {
  return repositories.filter((repository) => isAtOrBelow(repository.path, folder));
}

export type ServerPathCheck = { ok: true; path: string } | { ok: false; message: string };

/**
 * A remote folder is typed exactly as the server sees it: absolute, with
 * no relative or traversal segments. The value is only ever matched against
 * the server's authorized catalog; it is never sent as a mutation.
 */
export function checkServerPath(input: string): ServerPathCheck {
  const value = input.trim();
  if (value === '') return { ok: false, message: 'Enter a folder path on the server.' };
  if (!value.startsWith('/')) {
    return {
      ok: false,
      message: 'Enter the path exactly as the server sees it, starting with /.',
    };
  }
  if (value.includes('\\') || value.includes('\0')) {
    return { ok: false, message: 'Use forward slashes only, as the server writes paths.' };
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return {
      ok: false,
      message: 'Remove “.” and “..” segments; enter the folder’s full path.',
    };
  }
  return { ok: true, path: withoutTrailingSeparators(value.replace(/\/{2,}/g, '/')) };
}

/** Why a catalog entry cannot be selected right now, or null when it can. */
export function repositoryBlocker(repository: RepositoryState): string | null {
  if (!repository.valid) return repository.issue?.summary ?? 'This repository is unavailable.';
  if (repository.issue !== undefined) return repository.issue.summary;
  if (!repository.featureReady) {
    return 'No commits yet — an initial commit is required before feature work can start.';
  }
  if (repository.identity === undefined) {
    return "The server could not resolve this repository's identity, so it cannot be selected.";
  }
  return null;
}

export type FolderDiscovery =
  /** Nothing at or below the folder in the current catalog. */
  | { kind: 'none' }
  /** The only result is usable now. */
  | { kind: 'single-ready'; repository: RepositoryState }
  /** The only result exists but has no commits yet. */
  | { kind: 'single-unborn'; repository: RepositoryState }
  /** The only result cannot be used; `reason` says why. */
  | { kind: 'single-blocked'; repository: RepositoryState; reason: string }
  /** Several results: the person chooses; nothing is selected for them. */
  | { kind: 'several'; repositories: RepositoryState[]; ready: number };

/** Classifies what fresh discovery found at or below a folder. */
export function classifyFolderDiscovery(
  repositories: readonly RepositoryState[],
  folder: string,
): FolderDiscovery {
  const matches = repositoriesUnder(repositories, folder);
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) {
    return {
      kind: 'several',
      repositories: matches,
      ready: matches.filter((repository) => repositoryBlocker(repository) === null).length,
    };
  }
  const repository = matches[0] as RepositoryState;
  if (repository.valid && repository.issue === undefined && !repository.featureReady) {
    return repository.identity === undefined
      ? {
          kind: 'single-blocked',
          repository,
          reason: repositoryBlocker({ ...repository, featureReady: true }) ?? '',
        }
      : { kind: 'single-unborn', repository };
  }
  const reason = repositoryBlocker(repository);
  return reason === null
    ? { kind: 'single-ready', repository }
    : { kind: 'single-blocked', repository, reason };
}

export type InitializationPlan =
  | { kind: 'refused'; message: string }
  /** A configured root strictly above the target already authorizes it. */
  | { kind: 'covered'; target: string; ancestor: string }
  /** The parent must be configured temporarily and removed afterwards. */
  | { kind: 'temporary-parent'; target: string; parent: string };

/**
 * The server initializes only folders strictly inside a configured root.
 * When no configured ancestor exists, the parent is configured for the call
 * and removed again afterwards: the confirmation names it.
 */
export function planInitialization(folder: string, roots: readonly string[]): InitializationPlan {
  const target = withoutTrailingSeparators(folder);
  const ancestor = roots
    .map(withoutTrailingSeparators)
    .filter((root) => root !== target && isAtOrBelow(target, root))
    .sort((a, b) => b.length - a.length)[0];
  if (ancestor !== undefined) return { kind: 'covered', target, ancestor };
  const parent = parentDirectory(target);
  if (parent === null) {
    return {
      kind: 'refused',
      message: 'Choose a folder inside another directory to initialize it as a repository.',
    };
  }
  return { kind: 'temporary-parent', target, parent };
}

/** Where a change will happen, in words a person recognizes. */
export function computerLabel(connection: ConnectionState): string {
  if (connection.status !== 'ready') return 'the connected server';
  const name = connection.serverName ?? '';
  if (connection.kind === 'remote') return name === '' ? 'the remote server' : name;
  return name === '' ? 'this computer' : `this computer (${name})`;
}

/** The server key a sequence is bound to, or null when no server is ready. */
export function readyServerKey(connection: ConnectionState): string | null {
  return connection.status === 'ready' ? (connection.serverKey ?? null) : null;
}

/**
 * The root order after moving `path` one place up or down, or null when the
 * move would cross a boundary or the path is not configured.
 */
export function moveWorkspaceRoot(
  paths: readonly string[],
  path: string,
  direction: 'up' | 'down',
): string[] | null {
  const index = paths.indexOf(path);
  const swap = direction === 'up' ? index - 1 : index + 1;
  if (index === -1 || swap < 0 || swap >= paths.length) return null;
  const next = [...paths];
  next[index] = paths[swap] as string;
  next[swap] = path;
  return next;
}

/** True when both lists name the same roots in the same order. */
export function samePathOrder(a: readonly string[], b: readonly string[]): boolean {
  return (
    a.length === b.length &&
    a.every((path, i) => withoutTrailingSeparators(path) === withoutTrailingSeparators(b[i] ?? ''))
  );
}

/**
 * Whether a fresh catalogue shows the repository an operation reported:
 * `confirmed` only for the same server-resolved identity at that path;
 * `different` when another repository now sits there; `unverified` when an
 * identity is missing on either side, so key or path alone never confirm.
 */
export function catalogueConfirmation(
  repositories: readonly RepositoryState[],
  path: string,
  identity: RepositoryIdentity | undefined,
): 'confirmed' | 'missing' | 'different' | 'unverified' {
  const wanted = withoutTrailingSeparators(path);
  const entry = repositories.find((repo) => withoutTrailingSeparators(repo.path) === wanted);
  if (entry === undefined) return 'missing';
  if (identity === undefined || entry.identity === undefined) return 'unverified';
  return sameRepositoryIdentity(entry.identity, identity) ? 'confirmed' : 'different';
}

/** What the refreshed catalogue proved about a repository an operation reported. */
export function catalogueNote(
  confirmation: ReturnType<typeof catalogueConfirmation>,
  path: string,
): string {
  switch (confirmation) {
    case 'confirmed':
      return 'The workspace list now shows it.';
    case 'missing':
      return 'The workspace list doesn’t show it yet; it appears after the next refresh.';
    case 'different':
      return `The workspace list shows a different repository is now at ${path}; check it before using it.`;
    case 'unverified':
      return 'Agentico couldn’t confirm it is the same repository in the workspace list.';
  }
}

/** Usable destination roots in the server's configured order. */
export function eligibleDestinationRoots(
  roots: readonly WorkspaceRootState[],
): WorkspaceRootState[] {
  return roots.filter((root) => root.valid && root.cloneEligible);
}

/**
 * The destination a form should show after the root list changes: an
 * explicit choice that is still eligible survives; a fresh form takes the
 * first usable root; a choice that stopped being eligible is kept visible
 * as `invalid` so it must be reviewed rather than silently replaced.
 */
export function reconcileDestinationRoot(
  current: string,
  explicit: boolean,
  roots: readonly WorkspaceRootState[],
): { value: string; invalid: string | null } {
  const eligible = eligibleDestinationRoots(roots);
  if (current !== '' && eligible.some((root) => root.path === current)) {
    return { value: current, invalid: null };
  }
  if (current !== '' && explicit) {
    const entry = roots.find((root) => root.path === current);
    return {
      value: '',
      invalid:
        entry?.cloneIssue?.summary ??
        entry?.issue?.summary ??
        `${current} is no longer a usable destination. Choose another root.`,
    };
  }
  return { value: eligible[0]?.path ?? '', invalid: null };
}
