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
 * The local folder initialization sequence shared by Describe and Settings.
 * The server only initializes a folder strictly inside a configured root;
 * when none exists the parent is configured for the call and removed
 * afterwards. Only a parent this operation proved it added (absent before,
 * present after its own save) is ever removed. Initialization itself is
 * never repeated: an unclear outcome is settled by reading current state.
 */
import type { CanonicalError, ReadinessSnapshot, RepositoryState } from '../../../shared/ipc';
import { buildCanonicalError } from '../../../shared/errors';
import { parseIpcError } from '../wizard/ipcError';
import { isUncertainCreationError } from './creationSubmission';
import { planInitialization, withoutTrailingSeparators } from './folderPreparation';

export type CleanupStatus =
  /** No temporary parent was involved. */
  | { kind: 'none' }
  /** The temporary parent was removed (or proved absent). */
  | { kind: 'removed'; parent: string }
  /** Removal could not be verified; the parent may still be configured. */
  | { kind: 'unverified'; parent: string; error: CanonicalError | null };

export interface InitializationOutcome {
  /** `initialized`: current state shows the target as a repository. */
  result: 'initialized' | 'failed' | 'unclear';
  target: string;
  snapshot: ReadinessSnapshot | null;
  error: CanonicalError | null;
  cleanup: CleanupStatus;
}

function hasRoot(snapshot: ReadinessSnapshot, path: string): boolean {
  const wanted = withoutTrailingSeparators(path);
  return snapshot.workspaceRoots.some((root) => withoutTrailingSeparators(root.path) === wanted);
}

/** The repository at exactly the target path, if current state shows one. */
export function repositoryAt(
  repositories: readonly RepositoryState[],
  target: string,
): RepositoryState | undefined {
  const wanted = withoutTrailingSeparators(target);
  return repositories.find(
    (repository) => withoutTrailingSeparators(repository.path) === wanted && repository.valid,
  );
}

/** Errors after which the request may or may not have reached the server. */
const isUnclear = isUncertainCreationError;

/**
 * Removes a temporary parent this operation added, then proves its absence.
 * Exported so a later Check again / Remove action reuses the same rule.
 */
export async function removeTemporaryParent(parent: string): Promise<CleanupStatus> {
  try {
    const snapshot = await window.agentico.removeWorkspaceRoot(parent);
    if (!hasRoot(snapshot, parent)) return { kind: 'removed', parent };
    return { kind: 'unverified', parent, error: null };
  } catch (err) {
    const error = parseIpcError(err);
    return recheckTemporaryParent(parent, error);
  }
}

/** Reads current roots to learn whether the temporary parent is gone. */
export async function recheckTemporaryParent(
  parent: string,
  previous: CanonicalError | null = null,
): Promise<CleanupStatus> {
  try {
    const snapshot = await window.agentico.getReadiness();
    return hasRoot(snapshot, parent)
      ? { kind: 'unverified', parent, error: previous }
      : { kind: 'removed', parent };
  } catch (err) {
    return { kind: 'unverified', parent, error: previous ?? parseIpcError(err) };
  }
}

/**
 * Runs one initialization. `roots` are the configured roots the
 * confirmation was planned against; the plan is recomputed from fresh roots
 * before anything is written so a concurrently added ancestor is reused.
 */
export async function initializeLocalFolder(target: string): Promise<InitializationOutcome> {
  const folder = withoutTrailingSeparators(target);
  let before: ReadinessSnapshot;
  try {
    before = await window.agentico.getReadiness();
  } catch (err) {
    return {
      result: 'failed',
      target: folder,
      snapshot: null,
      error: parseIpcError(err),
      cleanup: { kind: 'none' },
    };
  }
  const plan = planInitialization(
    folder,
    before.workspaceRoots.map((root) => root.path),
  );
  if (plan.kind === 'refused') {
    return {
      result: 'failed',
      target: folder,
      snapshot: before,
      error: buildCanonicalError('E_INVALID_PATH', { remediationHint: plan.message }),
      cleanup: { kind: 'none' },
    };
  }
  let addedParent: string | null = null;
  if (plan.kind === 'temporary-parent') {
    try {
      const added = await window.agentico.addWorkspaceRoot(plan.parent);
      // Ours only if it was absent before and present after our own save.
      if (!hasRoot(before, plan.parent) && hasRoot(added, plan.parent)) {
        addedParent = plan.parent;
      }
    } catch (err) {
      const error = parseIpcError(err);
      // The parent save itself may have landed: prove absence or flag it.
      const cleanup = hasRoot(before, plan.parent)
        ? ({ kind: 'none' } as const)
        : await recheckTemporaryParent(plan.parent, null).then((status) =>
            status.kind === 'removed' ? ({ kind: 'none' } as const) : status,
          );
      return { result: 'failed', target: folder, snapshot: null, error, cleanup };
    }
  }

  let snapshot: ReadinessSnapshot | null = null;
  let error: CanonicalError | null = null;
  let result: InitializationOutcome['result'];
  try {
    snapshot = await window.agentico.initRepository({ path: folder, consent: true });
    result = 'initialized';
  } catch (err) {
    error = parseIpcError(err);
    result = isUnclear(error) ? 'unclear' : 'failed';
  }

  let cleanup: CleanupStatus = { kind: 'none' };
  if (addedParent !== null) {
    cleanup = await removeTemporaryParent(addedParent);
  }

  // Refresh the actual result: what discovery shows is the truth.
  try {
    snapshot = await window.agentico.getReadiness();
    if (result !== 'initialized' && repositoryAt(snapshot.repositories, folder) !== undefined) {
      // A lost reply after the server finished: current state proves it.
      result = 'initialized';
      error = null;
    } else if (result === 'unclear') {
      result = 'failed';
    }
  } catch (err) {
    if (snapshot === null) {
      error = error ?? parseIpcError(err);
      if (result === 'initialized') result = 'unclear';
    }
  }
  return { result, target: folder, snapshot, error, cleanup };
}
