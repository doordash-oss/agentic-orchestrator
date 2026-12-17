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
 * Unsent review edits a Restart, Delete or Rewind would strand: named in the
 * confirmation with where they can be recovered, captured and flushed to the
 * local recovery copy before the command is sent, and never sent, discarded
 * or applied to another run automatically.
 */
import { useCallback, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { useReviewEdits, useReviewEditsVersion } from '../reviewDraft/reviewEditSession';
import type { ReviewEdit } from '../reviewDraft/reviewEditStore';
import { ConsequenceGroup } from './OperationSheet';

export type UnsentEditsOperation = 'restart' | 'delete' | 'rewind';

const RECOVERY_COPY: Readonly<Record<UnsentEditsOperation, string>> = {
  restart:
    'They are not sent. They stay recoverable from this review on this computer, read-only if the review closes.',
  delete:
    'They are not sent. After deletion they stay readable from Supervisor on this server, on this computer.',
  rewind:
    'They are not sent or moved to the new run. They stay readable on this computer as a preserved copy on this feature.',
};

export interface UnsentReviewEditsState {
  edits: readonly ReviewEdit[];
  /** The last capture's write failure, if any. */
  failure: CanonicalError | null;
  /**
   * Captures the last keystroke and flushes every recovery copy. Resolves
   * true only when each copy is on disk; false surfaces `failure` with Retry.
   */
  secure(): Promise<boolean>;
}

export function useUnsentReviewEdits(
  serverKey: string,
  featureIds: readonly string[],
): UnsentReviewEditsState {
  const store = useReviewEdits();
  useReviewEditsVersion(store);
  const [failure, setFailure] = useState<CanonicalError | null>(null);
  const idsKey = featureIds.join('\u0000');
  const edits = store.editsAtRisk(serverKey, featureIds);
  const secure = useCallback(async () => {
    const problems = await store.secureEdits(serverKey, idsKey.split('\u0000'));
    const first = problems[0];
    setFailure(first === undefined ? null : first.error);
    return first === undefined;
  }, [idsKey, serverKey, store]);
  return { edits, failure, secure };
}

/** The confirmation's ledger group for unsent review edits; absent when there are none. */
export function UnsentReviewEditsGroup({
  state,
  operation,
  onRetry,
}: {
  state: UnsentReviewEditsState;
  operation: UnsentEditsOperation;
  onRetry(): void;
}) {
  if (state.edits.length === 0) return null;
  return (
    <ConsequenceGroup
      heading={`Unsent review edits (${state.edits.length})`}
      rail="warning"
      entries={state.edits.map((edit) => ({
        key: edit.id,
        primary: edit.label,
        secondary: `${edit.text.length.toLocaleString()} characters`,
      }))}
    >
      <p className="operation-ledger__empty">{RECOVERY_COPY[operation]}</p>
      {state.failure !== null ? (
        <p className="operation-sheet__notice" role="status">
          {state.failure.title}. The latest text is only in memory.{' '}
          <button type="button" className="operation-sheet__button" onClick={onRetry}>
            Retry saving edits
          </button>
        </p>
      ) : null}
    </ConsequenceGroup>
  );
}
