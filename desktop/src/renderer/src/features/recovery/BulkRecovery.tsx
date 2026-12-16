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
 * Bulk resume / retry: a fresh preview, an explicit selection, one queue.
 *
 * A preview combines the server's current action catalogue with a successful
 * orphan scan; a feature with a live orphan is excluded and points to its
 * session above. Every preview starts unchecked, and a preview request never
 * runs anything. Run stays off until something is selected and the preview
 * is loaded, current and backed by a successful scan.
 *
 * Run freezes the selected rows in preview order and hands them to the queue
 * runner. While the queue is active the sheet cannot be dismissed and nothing
 * else in it can start; Cancel after current stays reachable. When the queue
 * settles every selected row is accounted for exactly once, and only a fresh,
 * unchecked preview can start more work.
 *
 * Run also needs this server's saved operation checks read successfully,
 * whichever screen opened first: a feature with an unresolved check is never
 * resumed or retried, and an unread or failed read is never taken as none.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BulkPreview, CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import {
  admitOperationAfterRead,
  loadOperationChecks,
  operationChecksRead,
  useOperationChecks,
} from '../operations/operationLedger';
import {
  runBulkQueue,
  tallyQueue,
  type QueueAdmission,
  type QueueRowResult,
  type QueueStage,
  type QueueStopCause,
} from './bulkQueue';
import {
  EligibleRow,
  ExcludedRow,
  QueueProgress,
  QueueSummary,
  type RowProgress,
} from './BulkRows';
import { rescueFocus } from './OrphanSessions';
import {
  bulkName,
  humanAction,
  liveFeatureSignature,
  mergeBulkPreview,
  type BulkCandidate,
  type MergedBulkPreview,
} from './recoveryModel';
import {
  activeRecoveryServer,
  latestRecoveryScan,
  recoveryConnectionGeneration,
  scanRecovery,
  ScanServerChangedError,
  useRecoveryScanHead,
} from './recoveryScans';

interface ReadyPreview {
  preview: BulkPreview;
  merged: MergedBulkPreview;
  /** The orphan scan this preview was checked against; null when it failed. */
  scanSeq: number | null;
  scanError: CanonicalError | null;
  liveSignature: string;
  /** The coordinator epoch when the preview was requested. */
  epoch: number;
}

type PreviewState =
  | { kind: 'none' }
  | { kind: 'loading' }
  | { kind: 'failed'; error: CanonicalError }
  | { kind: 'ready'; ready: ReadyPreview };

interface QueueState {
  rows: BulkCandidate[];
  active: { index: number; stage: QueueStage } | null;
  results: (QueueRowResult | null)[];
  cancelRequested: boolean;
  cause: QueueStopCause | null;
  stopError?: CanonicalError;
  unselected: number;
}

export function BulkRecovery({
  serverKey,
  autoPreviewKey,
  orphanBusy,
  initialFocus,
  onActiveChange,
  onShowOrphan,
}: {
  serverKey: string;
  /** A new value asks for a preview (⌘⇧B, the bulk command); null for an ordinary open. */
  autoPreviewKey: number | null;
  /** An orphan action is in flight: incompatible with starting the queue. */
  orphanBusy: boolean;
  initialFocus: boolean;
  onActiveChange(active: boolean): void;
  onShowOrphan(key: string): void;
}) {
  const head = useRecoveryScanHead(serverKey);
  // Reads the saved operation checks even when Recovery is the first screen.
  useOperationChecks(serverKey);
  const checksRead = operationChecksRead(serverKey);
  const [preview, setPreview] = useState<PreviewState>({ kind: 'none' });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const live = useRef(true);
  const previewRequest = useRef(0);
  const running = useRef(false);
  const cancelRef = useRef(false);
  const summaryRef = useRef<HTMLHeadingElement>(null);
  const onActiveRef = useRef(onActiveChange);
  onActiveRef.current = onActiveChange;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // Unmounting (server switch, lost readiness) ends the queue for good.
      cancelRef.current = true;
    };
  }, []);

  const loadPreview = useCallback(async () => {
    if (running.current) return;
    const request = ++previewRequest.current;
    const epoch = head.epoch;
    setPreview({ kind: 'loading' });
    setSelected(new Set());
    setQueue(null);
    // The orphan check joins a scan already in flight (the same opening's
    // foreground scan), so one opening never races two snapshots.
    const [catalogue, scan] = await Promise.allSettled([
      window.agentico.bulkPreview(),
      scanRecovery(serverKey),
    ]);
    // An obsolete reply never restores an earlier preview or its selection.
    if (!live.current || request !== previewRequest.current) return;
    if (scan.status === 'rejected' && scan.reason instanceof ScanServerChangedError) return;
    if (catalogue.status === 'rejected') {
      const error = parseIpcError(catalogue.reason);
      setPreview({ kind: 'failed', error });
      setAnnouncement(`Preview failed: ${error.title}`);
      return;
    }
    const snapshot = scan.status === 'fulfilled' ? scan.value.snapshot : null;
    const merged = mergeBulkPreview(catalogue.value, snapshot);
    setPreview({
      kind: 'ready',
      ready: {
        preview: catalogue.value,
        merged,
        scanSeq: scan.status === 'fulfilled' ? scan.value.seq : null,
        scanError: scan.status === 'rejected' ? parseIpcError(scan.reason) : null,
        liveSignature: liveFeatureSignature(snapshot),
        epoch,
      },
    });
    setAnnouncement(
      `Preview ready: ${merged.eligible.length} can run, ${merged.excluded.length} excluded. Nothing is selected.`,
    );
  }, [head.epoch, serverKey]);

  const loadRef = useRef(loadPreview);
  loadRef.current = loadPreview;
  // A preview asked for by the opening route (or a repeat of it); an active
  // queue ignores it.
  useEffect(() => {
    if (autoPreviewKey === null) return;
    void loadRef.current();
  }, [autoPreviewKey]);

  const ready = preview.kind === 'ready' ? preview.ready : null;
  const latest = latestRecoveryScan(serverKey);
  const staleReason =
    ready === null || queue !== null
      ? null
      : head.epoch !== ready.epoch
        ? head.invalidation === 'resync'
          ? 'The connection was re-established after this preview.'
          : 'An orphan action ran after this preview.'
        : ready.scanSeq !== null &&
            latest !== null &&
            latest.seq > ready.scanSeq &&
            liveFeatureSignature(latest.snapshot) !== ready.liveSignature
          ? 'Running orphan sessions changed after this preview.'
          : null;

  const eligible = ready?.merged.eligible ?? [];
  const excluded = ready?.merged.excluded ?? [];
  const checkedRows = eligible.filter((row) => selected.has(row.featureId));
  const queueActive = queue !== null && queue.cause === null;

  const runBlockedReason =
    preview.kind === 'loading'
      ? 'Wait for the preview to load.'
      : ready === null
        ? 'Load a preview first.'
        : staleReason !== null
          ? 'This preview is out of date. Run Fresh preview.'
          : ready.scanError !== null
            ? 'Run needs a successful orphan scan. Run Fresh preview.'
            : orphanBusy
              ? 'Wait for the orphan action to finish.'
              : checksRead.status === 'failed'
                ? 'Run needs the saved operation checks. Retry reading them.'
                : checksRead.status !== 'ready'
                  ? 'Wait for the saved operation checks to load.'
                  : checkedRows.length === 0
                    ? 'Select at least one feature.'
                    : null;

  const toggle = (featureId: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(featureId)) next.delete(featureId);
      else next.add(featureId);
      return next;
    });

  const run = async () => {
    if (running.current || runBlockedReason !== null || ready === null) return;
    const rows = eligible.filter((row) => selected.has(row.featureId));
    running.current = true;
    cancelRef.current = false;
    const generation = recoveryConnectionGeneration(serverKey);
    setQueue({
      rows,
      active: null,
      results: rows.map(() => null),
      cancelRequested: false,
      cause: null,
      unselected: eligible.length - rows.length,
    });
    onActiveRef.current(true);
    setAnnouncement(`Running ${rows.length} ${rows.length === 1 ? 'action' : 'actions'}.`);
    const outcome = await runBulkQueue(rows, {
      getFeature: (featureId) => window.agentico.getFeature(featureId),
      scanOrphans: async () => (await scanRecovery(serverKey, { fresh: true })).snapshot,
      dispatch: (request) => window.agentico.dispatchFeatureAction(request),
      connected: () =>
        live.current &&
        activeRecoveryServer() === serverKey &&
        recoveryConnectionGeneration(serverKey) === generation,
      cancelled: () => cancelRef.current,
      admit: async (featureId): Promise<QueueAdmission> => {
        const decision = await admitOperationAfterRead({ serverKey, featureId });
        if (decision.kind === 'admitted') {
          return { kind: 'admitted', release: () => decision.admission.release() };
        }
        if (decision.kind === 'unread') {
          return decision.error === undefined
            ? { kind: 'unread' }
            : { kind: 'unread', error: decision.error };
        }
        return { kind: decision.kind };
      },
      onStage: (index, stage) => {
        if (live.current) setQueue((q) => (q === null ? q : { ...q, active: { index, stage } }));
      },
      onSettled: (index, result) => {
        if (!live.current) return;
        setQueue((q) => {
          if (q === null) return q;
          const results = [...q.results];
          results[index] = result;
          return { ...q, results, active: null };
        });
        const row = rows[index]!;
        const word = result.kind === 'not-started' ? 'not started' : result.kind;
        setAnnouncement(`${bulkName(row)}: ${humanAction(row.action)} ${word}.`);
      },
    });
    running.current = false;
    if (!live.current) return;
    setQueue((q) =>
      q === null
        ? q
        : {
            ...q,
            results: outcome.results,
            active: null,
            cause: outcome.cause,
            ...(outcome.stopError === undefined ? {} : { stopError: outcome.stopError }),
          },
    );
    onActiveRef.current(false);
    const tally = tallyQueue(outcome.results);
    setAnnouncement(
      `Bulk run ended. ${tally.succeeded} succeeded, ${tally.failed} failed, ${tally.ineligible} ineligible, ${tally.notStarted} not started.`,
    );
    // Cancel after current disappears on settlement: land on the outcome.
    rescueFocus(() => summaryRef.current, { reveal: true });
  };

  const cancel = () => {
    if (!running.current || cancelRef.current) return;
    cancelRef.current = true;
    setQueue((q) => (q === null ? q : { ...q, cancelRequested: true }));
    setAnnouncement('Cancel requested. The current feature finishes; nothing after it starts.');
  };

  const progressFor = (row: BulkCandidate): RowProgress | null => {
    if (queue === null) return null;
    const index = queue.rows.findIndex((candidate) => candidate.featureId === row.featureId);
    if (index < 0) return { kind: 'unselected' };
    const result = queue.results[index];
    if (result !== null && result !== undefined) return { kind: 'settled', result };
    if (queue.active?.index === index) return { kind: 'active', stage: queue.active.stage };
    return queue.cause === null
      ? { kind: 'waiting' }
      : { kind: 'settled', result: { kind: 'not-started' } };
  };

  const status =
    preview.kind === 'none'
      ? 'No preview yet'
      : preview.kind === 'loading'
        ? 'Loading preview…'
        : preview.kind === 'failed'
          ? 'Preview failed'
          : queueActive
            ? queue.cancelRequested
              ? 'Stopping after the current feature'
              : 'Running'
            : queue !== null
              ? 'Finished · Fresh preview to start again'
              : staleReason !== null
                ? 'Stale preview'
                : 'Preview ready';
  const tone =
    preview.kind === 'loading' || queueActive
      ? 'busy'
      : preview.kind === 'failed' || staleReason !== null
        ? 'stale'
        : preview.kind === 'ready'
          ? 'current'
          : 'idle';

  return (
    <section className="recovery-section" aria-labelledby="recovery-bulk-heading">
      <header className="recovery-section__head">
        <div className="recovery-section__titles">
          <h3
            id="recovery-bulk-heading"
            className="recovery-section__title"
            tabIndex={-1}
            {...(initialFocus ? { 'data-initial-focus': true } : {})}
          >
            Bulk resume / retry
          </h3>
          <p className="recovery-section__status" data-tone={tone}>
            <span className="recovery-section__status-mark" aria-hidden="true" />
            <span>{status}</span>
          </p>
        </div>
        <button
          type="button"
          className="recovery-section__button"
          onClick={() => void loadPreview()}
          disabled={preview.kind === 'loading' || queueActive}
          aria-busy={preview.kind === 'loading'}
        >
          {preview.kind === 'loading' ? 'Loading…' : 'Fresh preview'}
        </button>
      </header>

      {preview.kind === 'none' ? (
        <p className="recovery-section__empty">
          Resume or retry several stalled features in one pass. Fresh preview lists what can run;
          nothing runs until you choose features and press Run.
        </p>
      ) : null}

      {preview.kind === 'failed' ? (
        <ErrorSurface
          error={preview.error}
          variant="compact"
          caption="Couldn't build the preview."
          localAction={{ label: 'Fresh preview', onAction: () => void loadPreview() }}
        />
      ) : null}

      {ready !== null && ready.scanError !== null && queue === null ? (
        <ErrorSurface
          error={ready.scanError}
          variant="compact"
          caption="Couldn't check for live orphan sessions, so Run stays off. The rows below still reflect the server's actions."
          localAction={{ label: 'Fresh preview', onAction: () => void loadPreview() }}
        />
      ) : null}

      {checksRead.status === 'failed' && !queueActive ? (
        <ErrorSurface
          error={checksRead.error}
          variant="compact"
          caption="Couldn't read this server's saved operation checks, so Run stays off."
          localAction={{
            label: 'Retry',
            onAction: () => void loadOperationChecks(serverKey).catch(() => {}),
          }}
        />
      ) : null}

      {staleReason !== null ? (
        <div className="recovery-section__stale" role="note">
          <p>{staleReason} Run Fresh preview to choose again.</p>
        </div>
      ) : null}

      {ready !== null && eligible.length === 0 ? (
        <p className="recovery-section__empty">
          {excluded.length === 0
            ? 'No features to resume or retry. Nothing is stalled right now.'
            : "None of these features can run now. Each one's reason is listed below."}
        </p>
      ) : null}

      {eligible.length > 0 ? (
        <div className="bulk-group" role="group" aria-labelledby="bulk-eligible-heading">
          <div className="bulk-group__head">
            <h4 id="bulk-eligible-heading" className="bulk-group__title">
              Can run ({eligible.length})
            </h4>
            {queue === null ? (
              <div className="bulk-group__tools">
                <span className="bulk-group__count">
                  {checkedRows.length} of {eligible.length} selected
                </span>
                <button
                  type="button"
                  className="recovery-section__button recovery-section__button--quiet"
                  onClick={() => setSelected(new Set(eligible.map((row) => row.featureId)))}
                  disabled={checkedRows.length === eligible.length || staleReason !== null}
                >
                  Select all eligible
                </button>
                <button
                  type="button"
                  className="recovery-section__button recovery-section__button--quiet"
                  onClick={() => setSelected(new Set())}
                  disabled={checkedRows.length === 0}
                >
                  Clear selection
                </button>
              </div>
            ) : null}
          </div>
          <ul className="bulk-list" aria-label="Features that can run">
            {eligible.map((row) => (
              <EligibleRow
                key={row.featureId}
                row={row}
                checked={selected.has(row.featureId)}
                selectable={queue === null && staleReason === null}
                progress={progressFor(row)}
                onToggle={() => toggle(row.featureId)}
              />
            ))}
          </ul>
        </div>
      ) : null}

      {excluded.length > 0 ? (
        <div className="bulk-group" role="group" aria-labelledby="bulk-excluded-heading">
          <div className="bulk-group__head">
            <h4 id="bulk-excluded-heading" className="bulk-group__title">
              Excluded ({excluded.length})
            </h4>
          </div>
          <ul className="bulk-list" aria-label="Excluded features">
            {excluded.map((row) => (
              <ExcludedRow
                key={row.featureId}
                row={row}
                {...(queueActive ? {} : { onShowOrphan })}
              />
            ))}
          </ul>
        </div>
      ) : null}

      {ready !== null && queue === null && eligible.length > 0 ? (
        <div className="bulk-run">
          <p className="bulk-run__explain" id="bulk-run-explain">
            Runs one feature at a time, in this order. Each is checked again just before it is sent;
            anything that changed is skipped, never swapped for another action. Cancel after current
            stops before the next one.
          </p>
          <div className="bulk-run__actions">
            {runBlockedReason !== null ? (
              <span className="bulk-run__reason" id="bulk-run-reason">
                {runBlockedReason}
              </span>
            ) : null}
            <button
              type="button"
              className="recovery-section__button recovery-section__button--primary"
              onClick={() => void run()}
              disabled={runBlockedReason !== null}
              aria-describedby={runBlockedReason !== null ? 'bulk-run-reason' : 'bulk-run-explain'}
            >
              Run {checkedRows.length} {checkedRows.length === 1 ? 'action' : 'actions'}
            </button>
          </div>
        </div>
      ) : null}

      {queueActive ? (
        <QueueProgress
          total={queue.rows.length}
          active={queue.active}
          activeRow={queue.active === null ? undefined : queue.rows[queue.active.index]}
          cancelRequested={queue.cancelRequested}
          onCancel={cancel}
        />
      ) : null}

      {queue !== null && queue.cause !== null ? (
        <QueueSummary
          headingRef={summaryRef}
          tally={tallyQueue(queue.results.map((result) => result ?? { kind: 'not-started' }))}
          selected={queue.rows.length}
          unselected={queue.unselected}
          excluded={excluded.length}
          cause={queue.cause}
          {...(queue.stopError === undefined ? {} : { stopError: queue.stopError })}
        />
      ) : null}

      <p className="recovery-section__live" role="status" aria-live="polite">
        {announcement}
      </p>
    </section>
  );
}
