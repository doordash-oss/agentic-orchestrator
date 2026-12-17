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
 * Orphan sessions: one foreground scan per Recovery opening, then rows the
 * user can inspect and act on one at a time.
 *
 * What is shown is always one specific scan, and the section says whether it
 * is still the server's latest. Scans from anywhere (a quiet resync, the bulk
 * preview, the bulk queue) are published through the scan coordinator and
 * adopted here while nothing has been acted on, so the rows stay current
 * without a refresh loop. Once Resume or Kill is sent the whole list freezes,
 * marked stale — cleanup can touch other stopped records too — and only an
 * explicit Fresh scan clears the outcome. A failed refresh keeps the previous
 * rows and the outcome, visibly stale, with a local retry.
 *
 * Every action is single-flight and revalidated at the moment of use against
 * the scan it will be sent with; a missing, ambiguous or changed target asks
 * for a new choice instead of guessing. Logs are bound to the scan and row
 * they were read for, so a late reply never lands under a replacement row.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import type { CanonicalError, RecoveryItemView } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { KillConfirmation, type KillStage } from './KillConfirmation';
import { OrphanRow, orphanRowId, type OrphanLogEntry, type OrphanOutcome } from './OrphanRow';
import { checkTarget, countLiveness, featureLabel, targetRefusal } from './recoveryModel';
import {
  invalidateRecoveryScan,
  invalidateRecoveryScanAt,
  isCurrentScan,
  latestRecoveryScan,
  scanRecovery,
  ScanServerChangedError,
  useRecoveryScanHead,
  type PublishedScan,
  type ScanHead,
} from './recoveryScans';

type ReadState =
  { kind: 'idle' } | { kind: 'scanning' } | { kind: 'failed'; error: CanonicalError };

function logKey(scan: PublishedScan, key: string): string {
  return `${scan.seq}\u0000${key}`;
}

/**
 * Puts focus somewhere useful when the control that had it went away. A
 * result the user has to read (`reveal`) is scrolled into view; anything else
 * keeps the reading position.
 */
export function rescueFocus(
  target: () => HTMLElement | null | undefined,
  options: { reveal?: boolean } = {},
): void {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const active = document.activeElement;
      const lost =
        active === null ||
        active === document.body ||
        !active.isConnected ||
        (active instanceof HTMLButtonElement && active.disabled);
      if (!lost) return;
      const node = target();
      if (node === null || node === undefined) return;
      node.focus({ preventScroll: true });
      if (options.reveal === true)
        (node.closest('section') ?? node).scrollIntoView?.({ block: 'nearest' });
    }),
  );
}

function staleReason(head: ScanHead, held: PublishedScan, acted: boolean): string | null {
  if (acted) {
    return 'Recovery acted on this scan. Cleanup can also remove other stopped session records, so these rows may be out of date. Run Fresh scan before another orphan action.';
  }
  if (head.seq !== held.seq) return 'A newer scan replaced this one. Run Fresh scan to act.';
  switch (head.invalidation) {
    case 'resync':
      return 'The connection to the server was re-established, so this scan may no longer match. Run Fresh scan to act.';
    case 'expired':
      return 'The server no longer recognises this scan. Run Fresh scan to act.';
    case 'dispatched':
      return 'A recovery action changed the server since this scan. Run Fresh scan to act.';
    default:
      return null;
  }
}

export function OrphanSessions({
  serverKey,
  queueActive,
  initialFocus,
  onBusyChange,
  onNavigateToFeature,
}: {
  serverKey: string;
  /** While the bulk queue runs, no orphan action, link or Explain can start. */
  queueActive: boolean;
  /** Marks the heading as the sheet's starting point. */
  initialFocus: boolean;
  onBusyChange(busy: boolean): void;
  onNavigateToFeature?: (featureId: string) => void;
}) {
  const head = useRecoveryScanHead(serverKey);
  const [held, setHeld] = useState<PublishedScan | null>(null);
  const [read, setRead] = useState<ReadState>({ kind: 'idle' });
  const [outcome, setOutcome] = useState<OrphanOutcome | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [logs, setLogs] = useState<ReadonlyMap<string, OrphanLogEntry>>(new Map());
  const [kill, setKill] = useState<{ target: RecoveryItemView; stage: KillStage } | null>(null);
  const [busy, setBusyState] = useState(false);
  const live = useRef(true);
  const inFlight = useRef(false);
  const scanRequest = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const scanButtonRef = useRef<HTMLButtonElement>(null);
  const onBusyRef = useRef(onBusyChange);
  onBusyRef.current = onBusyChange;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const setBusy = (next: boolean) => {
    inFlight.current = next;
    setBusyState(next);
    onBusyRef.current(next);
  };

  const scan = useCallback(
    async (fresh: boolean) => {
      const request = ++scanRequest.current;
      setRead({ kind: 'scanning' });
      try {
        const published = await scanRecovery(serverKey, { fresh });
        if (!live.current || request !== scanRequest.current) return;
        setHeld(published);
        setOutcome(null);
        setNotice(null);
        setRead({ kind: 'idle' });
        const { live: running } = countLiveness(published.snapshot.items);
        setAnnouncement(
          published.snapshot.items.length === 0
            ? 'Scan complete. No orphan sessions.'
            : `Scan complete. ${published.snapshot.items.length} orphan sessions, ${running} running.`,
        );
        rescueFocus(() => scanButtonRef.current);
      } catch (error) {
        if (!live.current || request !== scanRequest.current) return;
        if (error instanceof ScanServerChangedError) return;
        const canonical = parseIpcError(error);
        setRead({ kind: 'failed', error: canonical });
        setAnnouncement(`Scan failed: ${canonical.title}`);
      }
    },
    [serverKey],
  );

  // One foreground scan per opening; a scan already in flight is joined.
  useEffect(() => {
    void scan(false);
  }, [scan]);

  // Adopt any newer published scan while nothing has been acted on.
  useEffect(() => {
    const latest = latestRecoveryScan(serverKey);
    if (latest === null || outcome !== null || kill?.stage.kind === 'sending') return;
    setHeld((current) => (current === null || latest.seq > current.seq ? latest : current));
  }, [head, serverKey, outcome, kill]);

  const loadLog = useCallback(
    async (scanToRead: PublishedScan, key: string) => {
      const entryKey = logKey(scanToRead, key);
      setLogs((prev) => new Map(prev).set(entryKey, { state: 'loading' }));
      try {
        const result = await window.agentico.readRecoveryLog({
          snapshotId: scanToRead.snapshot.snapshotId,
          key,
        });
        if (!live.current) return;
        setLogs((prev) =>
          new Map(prev).set(entryKey, {
            state: 'loaded',
            text: result.text,
            truncated: result.truncated,
          }),
        );
      } catch (error) {
        if (!live.current) return;
        const canonical = parseIpcError(error);
        // The server forgot this scan: nothing bound to it can be acted on.
        if (canonical.code === 'not_found') {
          invalidateRecoveryScanAt(serverKey, scanToRead.seq, 'expired');
        }
        setLogs((prev) => new Map(prev).set(entryKey, { state: 'failed', error: canonical }));
      }
    },
    [serverKey],
  );

  // An expanded row reads its log for each newly adopted current scan.
  useEffect(() => {
    if (held === null || !isCurrentScan(held)) return;
    for (const key of expanded) {
      if (!held.snapshot.items.some((item) => item.key === key)) continue;
      if (!logs.has(logKey(held, key))) void loadLog(held, key);
    }
  }, [held, expanded, logs, loadLog, head]);

  const current = held !== null && outcome === null && isCurrentScan(held);
  const scanning = read.kind === 'scanning';
  const blockedReason = queueActive
    ? 'Wait for the bulk queue to finish.'
    : scanning
      ? 'Wait for the scan to finish.'
      : outcome !== null
        ? 'Run Fresh scan before another orphan action.'
        : !current
          ? 'This scan is out of date. Run Fresh scan.'
          : busy
            ? 'Another recovery action is in progress.'
            : null;

  /** Revalidates against the scan the request will carry; never guesses. */
  const verify = (item: RecoveryItemView, action: 'resume' | 'kill'): PublishedScan | null => {
    if (inFlight.current || queueActive || outcome !== null) return null;
    if (held === null || !isCurrentScan(held)) {
      setNotice('This scan is out of date. Run Fresh scan and choose again.');
      return null;
    }
    const check = checkTarget(item, held.snapshot, action);
    if (check.kind !== 'same') {
      setNotice(targetRefusal(check, action === 'resume' ? 'Resume' : 'Kill'));
      return null;
    }
    return held;
  };

  const finishDispatch = (key: string) => {
    // Whatever the reply, the server may have changed: earlier previews and
    // scans stop being actionable until fresh evidence arrives.
    invalidateRecoveryScan(serverKey, 'dispatched');
    setBusy(false);
    rescueFocus(
      () =>
        document.getElementById(`${orphanRowId(key)}-outcome`) ??
        scanButtonRef.current ??
        headingRef.current,
    );
  };

  const send = async (item: RecoveryItemView, action: 'resume' | 'kill', using: PublishedScan) => {
    setOutcome({ key: item.key, action, state: 'sending' });
    const verb = action === 'resume' ? 'Resume' : 'Kill';
    try {
      const reply = await window.agentico.executeRecovery({
        snapshotId: using.snapshot.snapshotId,
        actions: { [item.key]: action },
      });
      if (!live.current) return;
      setOutcome({ key: item.key, action, state: 'accepted', message: reply.result });
      setAnnouncement(`${verb} accepted for ${featureLabel(item)}.`);
    } catch (error) {
      if (!live.current) return;
      const canonical = parseIpcError(error);
      setOutcome({ key: item.key, action, state: 'failed', error: canonical });
      setAnnouncement(`${verb} failed for ${featureLabel(item)}: ${canonical.title}`);
    }
  };

  const resume = async (item: RecoveryItemView) => {
    const using = verify(item, 'resume');
    if (using === null) return;
    setNotice(null);
    setBusy(true);
    await send(item, 'resume', using);
    if (live.current) finishDispatch(item.key);
  };

  const openKill = (item: RecoveryItemView, event: MouseEvent<HTMLButtonElement>) => {
    if (verify(item, 'kill') === null) return;
    // The opener the confirmation hands focus back to on Cancel.
    event.currentTarget.focus({ preventScroll: true });
    setNotice(null);
    setKill({ target: item, stage: { kind: 'review' } });
  };

  const confirmKill = async () => {
    if (kill === null || inFlight.current) return;
    const chosen = kill.target;
    setBusy(true);
    setKill({ target: chosen, stage: { kind: 'checking' } });
    let fresh: PublishedScan;
    try {
      // Evidence gathered after the click, not before it.
      fresh = await scanRecovery(serverKey, { fresh: true });
    } catch (error) {
      if (!live.current) return;
      setBusy(false);
      setKill({ target: chosen, stage: { kind: 'check-failed', error: parseIpcError(error) } });
      return;
    }
    if (!live.current) return;
    setHeld(fresh);
    const check = checkTarget(chosen, fresh.snapshot, 'kill');
    if (check.kind !== 'same') {
      setBusy(false);
      const reason = targetRefusal(check, 'Kill');
      setKill(
        check.kind === 'changed'
          ? { target: check.item, stage: { kind: 'revised', reason } }
          : { target: chosen, stage: { kind: 'refused', reason } },
      );
      // A changed target is a new decision: start again from Cancel.
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(
            '[role="dialog"][aria-label="Confirm Kill"] [data-initial-focus]',
          )
          ?.focus(),
      );
      return;
    }
    setKill({ target: check.item, stage: { kind: 'sending' } });
    await send(check.item, 'kill', fresh);
    if (!live.current) return;
    setKill(null);
    finishDispatch(check.item.key);
  };

  const cancelKill = () => {
    if (kill === null || kill.stage.kind === 'checking' || kill.stage.kind === 'sending') return;
    setKill(null);
    rescueFocus(() => scanButtonRef.current ?? headingRef.current);
  };

  const items = held?.snapshot.items ?? [];
  const { live: liveCount, dead: deadCount } = countLiveness(items);
  const acted = outcome !== null && outcome.state !== 'sending';
  const stale = held === null ? null : staleReason(head, held, acted);
  const status = scanning
    ? held === null
      ? 'Scanning…'
      : 'Refreshing · showing the previous scan'
    : read.kind === 'failed' && held === null
      ? 'Scan failed'
      : held === null
        ? 'Not scanned yet'
        : stale !== null || read.kind === 'failed'
          ? 'Stale scan'
          : items.length === 0
            ? 'Current · no orphan sessions'
            : `Current · scanned ${new Date(held.receivedAt).toLocaleTimeString()}`;
  const statusTone = scanning
    ? 'busy'
    : read.kind === 'failed' || stale !== null
      ? 'stale'
      : held === null
        ? 'idle'
        : 'current';

  return (
    <section className="recovery-section" aria-labelledby="recovery-orphans-heading">
      <header className="recovery-section__head">
        <div className="recovery-section__titles">
          <h3
            ref={headingRef}
            id="recovery-orphans-heading"
            className="recovery-section__title"
            tabIndex={-1}
            {...(initialFocus ? { 'data-initial-focus': true } : {})}
          >
            Orphan sessions
          </h3>
          <p className="recovery-section__status" data-tone={statusTone}>
            <span className="recovery-section__status-mark" aria-hidden="true" />
            <span>{status}</span>
            {held !== null && items.length > 0 ? (
              <span className="recovery-section__counts">
                {liveCount} running · {deadCount} stopped
              </span>
            ) : null}
          </p>
        </div>
        <button
          ref={scanButtonRef}
          type="button"
          className="recovery-section__button"
          onClick={() => void scan(true)}
          disabled={scanning || busy || kill !== null || queueActive}
          aria-busy={scanning}
        >
          {scanning ? 'Scanning…' : 'Fresh scan'}
        </button>
      </header>

      {read.kind === 'failed' ? (
        <ErrorSurface
          error={read.error}
          variant="compact"
          caption={
            held === null
              ? "Couldn't scan for orphan sessions."
              : "Couldn't refresh. The rows below are from the previous scan."
          }
          localAction={
            queueActive
              ? { label: 'Fresh scan', disabledReason: 'Wait for the bulk queue to finish.' }
              : { label: 'Fresh scan', onAction: () => void scan(true) }
          }
        />
      ) : null}

      {held !== null && stale !== null ? (
        <div className="recovery-section__stale" role="note">
          <p>{stale}</p>
        </div>
      ) : null}

      {notice !== null ? (
        <p className="recovery-section__notice" role="status">
          {notice}
        </p>
      ) : null}

      {held !== null && items.length === 0 && stale === null && read.kind !== 'failed' ? (
        <p className="recovery-section__empty">
          No orphan sessions. Every recorded session is supervised by the server.
        </p>
      ) : null}

      {items.length > 0 ? (
        <ul className="orphan-list" aria-label="Orphan session rows" data-stale={stale !== null}>
          {items.map((item) => (
            <OrphanRow
              key={`${held!.seq}:${item.key}`}
              item={item}
              scan={held!}
              current={current}
              outcome={outcome?.key === item.key ? outcome : undefined}
              blockedReason={blockedReason}
              queueActive={queueActive}
              expanded={expanded.has(item.key)}
              log={logs.get(logKey(held!, item.key))}
              onToggleLog={() =>
                setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(item.key)) next.delete(item.key);
                  else next.add(item.key);
                  return next;
                })
              }
              onRetryLog={() => void loadLog(held!, item.key)}
              onResume={() => void resume(item)}
              onKill={(event) => openKill(item, event)}
              {...(onNavigateToFeature === undefined || queueActive
                ? {}
                : { onNavigate: () => onNavigateToFeature(item.featureId) })}
            />
          ))}
        </ul>
      ) : null}

      <p className="recovery-section__live" role="status" aria-live="polite">
        {announcement}
      </p>

      {kill !== null ? (
        <KillConfirmation
          target={kill.target}
          stage={kill.stage}
          onCancel={cancelKill}
          onConfirm={() => void confirmKill()}
        />
      ) : null}
    </section>
  );
}
