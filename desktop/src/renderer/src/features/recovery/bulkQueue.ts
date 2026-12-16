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
 * The bulk queue: the frozen selection, run strictly in preview order, one
 * row settled before the next begins.
 *
 * Every row is rechecked against fresh reads right before it is sent — the
 * same server and connection, the same owner and run, the exact action still
 * enabled, and no live orphan session — and a row that no longer qualifies is
 * skipped as ineligible with its reason. Nothing is ever substituted: not
 * another action, not another feature.
 *
 * Stopping is conservative. A failed orphan check, saved operation checks
 * that cannot be read, a lost connection or a mutation whose outcome cannot
 * be confirmed stops the queue before anything else is sent, and every unsent row counts as not started. Cancellation is
 * honoured at every await before a send; once a request is out, its outcome is
 * awaited and nothing after it starts.
 */
import type { CanonicalError, FeatureSnapshot, RecoverySnapshot } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import { classifyOperationError } from '../operations/operationLedger';
import { liveOrphanReason, type BulkCandidate } from './recoveryModel';

export type QueueRowResult =
  | { kind: 'succeeded'; message?: string }
  | { kind: 'failed'; error: CanonicalError; unconfirmed: boolean }
  | { kind: 'ineligible'; reason: string }
  | { kind: 'not-started' };

export type QueueStage = 'checking' | 'sending';

export type QueueStopCause =
  'completed' | 'cancelled' | 'scan-failed' | 'checks-unread' | 'connection-lost' | 'unconfirmed';

/** The row's admission against other operations and saved checks. */
export type QueueAdmission =
  | { kind: 'admitted'; release(): void }
  /** Another operation holds the feature now. */
  | { kind: 'busy' }
  /** An earlier operation on the feature has an unresolved saved check. */
  | { kind: 'unresolved' }
  /** The saved operation checks could not be read; nothing may be sent. */
  | { kind: 'unread'; error?: CanonicalError };

export interface QueueRun {
  results: QueueRowResult[];
  cause: QueueStopCause;
  /** The canonical error behind a scan or connection stop, when there was one. */
  stopError?: CanonicalError;
}

export interface QueueDeps {
  getFeature(featureId: string): Promise<FeatureSnapshot>;
  /** A fresh orphan scan of the same server. */
  scanOrphans(): Promise<RecoverySnapshot>;
  dispatch(request: { featureId: string; action: 'resume' | 'retry' }): Promise<{ result: string }>;
  /** False once the server or its connection generation changed, or the sheet went away. */
  connected(): boolean;
  cancelled(): boolean;
  /**
   * Holds the feature against other operations, after the server's saved
   * operation checks have been read successfully.
   */
  admit(featureId: string): Promise<QueueAdmission>;
  onStage(index: number, stage: QueueStage): void;
  onSettled(index: number, result: QueueRowResult): void;
}

/** Errors that mean the connection itself went away rather than the feature refusing. */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'E_NOT_CONNECTED',
  'E_SERVER_SWITCHED',
  'E_SERVER_EXITED',
  'E_IPC_UNREACHABLE',
  'E_REMOTE_SERVER_LOST_REPROBING',
  'E_REMOTE_SERVER_LOST',
  'E_REMOTE_UNREACHABLE',
  'E_EXTERNAL_RUNTIME_UNRESPONSIVE',
]);

export function isConnectionError(error: CanonicalError): boolean {
  return CONNECTION_CODES.has(error.code);
}

export async function runBulkQueue(
  rows: readonly BulkCandidate[],
  deps: QueueDeps,
): Promise<QueueRun> {
  const results: QueueRowResult[] = rows.map(() => ({ kind: 'not-started' }));
  const settle = (index: number, result: QueueRowResult) => {
    results[index] = result;
    deps.onSettled(index, result);
  };
  // Every row from `index` on stays not started; they already are.
  const stop = (cause: QueueStopCause, stopError?: CanonicalError): QueueRun => ({
    results,
    cause,
    ...(stopError === undefined ? {} : { stopError }),
  });
  const interrupted = (): QueueStopCause | null => {
    if (!deps.connected()) return 'connection-lost';
    if (deps.cancelled()) return 'cancelled';
    return null;
  };

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const before = interrupted();
    if (before !== null) return stop(before);
    deps.onStage(index, 'checking');

    let fresh: FeatureSnapshot;
    try {
      fresh = await deps.getFeature(row.featureId);
    } catch (raw) {
      const error = parseIpcError(raw);
      if (!deps.connected() || isConnectionError(error)) return stop('connection-lost', error);
      // An ordinary read failure settles this row only; the queue moves on
      // unless the user asked it to stop.
      settle(index, { kind: 'failed', error, unconfirmed: false });
      continue;
    }
    const afterRead = interrupted();
    if (afterRead !== null) return stop(afterRead);

    if (fresh.id !== row.featureId) {
      settle(index, { kind: 'ineligible', reason: 'The server returned a different feature.' });
      continue;
    }
    if (row.run !== undefined && fresh.activeRun !== row.run) {
      settle(index, {
        kind: 'ineligible',
        reason: `The feature moved from run ${row.run} to run ${fresh.activeRun} after the preview.`,
      });
      continue;
    }
    const action = fresh.actions.find((candidate) => candidate.id === row.action);
    if (action?.enabled !== true) {
      settle(index, {
        kind: 'ineligible',
        reason:
          action?.disabledReasons?.[0]?.message ??
          `${row.action === 'resume' ? 'Resume' : 'Retry'} is no longer offered for this feature.`,
      });
      continue;
    }

    let scan: RecoverySnapshot;
    try {
      scan = await deps.scanOrphans();
    } catch (raw) {
      const error = parseIpcError(raw);
      if (!deps.connected() || isConnectionError(error)) return stop('connection-lost', error);
      return stop('scan-failed', error);
    }
    const afterScan = interrupted();
    if (afterScan !== null) return stop(afterScan);

    const orphan = scan.items.find((item) => item.featureId === row.featureId && item.processAlive);
    if (orphan !== undefined) {
      settle(index, { kind: 'ineligible', reason: liveOrphanReason(orphan) });
      continue;
    }

    const admission = await deps.admit(row.featureId);
    if (admission.kind === 'unread') {
      return stop('checks-unread', admission.error);
    }
    if (admission.kind !== 'admitted') {
      settle(index, {
        kind: 'ineligible',
        reason:
          admission.kind === 'unresolved'
            ? 'An earlier action on this feature has an unconfirmed outcome. Check it on the feature first.'
            : 'Another operation on this feature is still in progress.',
      });
      continue;
    }
    // The last moment a cancel can still keep this row from being sent.
    const beforeSend = interrupted();
    if (beforeSend !== null) {
      admission.release();
      return stop(beforeSend);
    }
    deps.onStage(index, 'sending');
    try {
      const reply = await deps.dispatch({ featureId: row.featureId, action: row.action });
      settle(index, {
        kind: 'succeeded',
        ...(reply.result === '' ? {} : { message: reply.result }),
      });
    } catch (raw) {
      const error = parseIpcError(raw);
      if (classifyOperationError(error) === 'uncertain') {
        // The request may have taken effect. Never guess and never retry:
        // stop here so the user decides from a fresh preview.
        settle(index, { kind: 'failed', error, unconfirmed: true });
        return stop('unconfirmed', error);
      }
      settle(index, { kind: 'failed', error, unconfirmed: false });
    } finally {
      admission.release();
    }
  }
  const after = interrupted();
  // Cancelling during the last send still reads as cancelled: the user asked,
  // and nothing more was going to start anyway.
  return stop(after === 'cancelled' ? 'cancelled' : 'completed');
}

export interface QueueTally {
  succeeded: number;
  failed: number;
  ineligible: number;
  notStarted: number;
  unconfirmed: number;
}

export function tallyQueue(results: readonly QueueRowResult[]): QueueTally {
  const tally: QueueTally = {
    succeeded: 0,
    failed: 0,
    ineligible: 0,
    notStarted: 0,
    unconfirmed: 0,
  };
  for (const result of results) {
    if (result.kind === 'succeeded') tally.succeeded += 1;
    else if (result.kind === 'failed') {
      tally.failed += 1;
      if (result.unconfirmed) tally.unconfirmed += 1;
    } else if (result.kind === 'ineligible') tally.ineligible += 1;
    else tally.notStarted += 1;
  }
  return tally;
}
