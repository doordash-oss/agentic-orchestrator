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
 * The Recovery sheet: one named modal over whatever page is showing, with a
 * stable header and a scrolling body holding Orphan sessions above Bulk
 * resume / retry.
 *
 * Each entry route has its own starting point. The toolbar, Navigate, the
 * palette and the inbox's recovery link land on Orphan sessions; the bulk
 * command and ⌘⇧B / Ctrl+Shift+B land on the bulk section and ask it for a
 * preview (`bulkPreviewKey`), which belongs to this opening alone — a later
 * ordinary open starts without one. Opening never submits anything.
 *
 * The shell mounts one sheet per open, so Orphan sessions scans once per
 * open. While the bulk queue is active the sheet cannot be dismissed by
 * Close, Escape or the backdrop, its feature links and Explain in chat are
 * withheld, and a repeated bulk command only brings the section back into
 * view. The Kill confirmation is a nested modal the shared dismiss hook
 * defers to, so Escape closes it first.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useModalDismiss } from '../components/useModalDismiss';
import { ExplainChatProvider, useExplainChat } from '../explainChat';
import { BulkRecovery } from './recovery/BulkRecovery';
import { orphanRowId } from './recovery/OrphanRow';
import { OrphanSessions } from './recovery/OrphanSessions';
import { defined } from '../../../shared/defined';

interface RecoverySheetProps {
  serverKey: string;
  /** Non-null when the opening route asked for a bulk preview (⌘⇧B, the bulk command). */
  bulkPreviewKey: number | null;
  onClose(): void;
  /** A row's feature link; the shell closes the sheet and opens the feature. */
  onNavigateToFeature?(featureId: string): void;
}

function reveal(id: string): void {
  const node = document.getElementById(id);
  if (node === null) return;
  node.scrollIntoView?.({ block: 'start' });
  node.focus({ preventScroll: true });
}

export function RecoverySheet({
  serverKey,
  bulkPreviewKey,
  onClose,
  onNavigateToFeature,
}: RecoverySheetProps) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const [queueActive, setQueueActive] = useState(false);
  const [orphanBusy, setOrphanBusy] = useState(false);
  const lockedRef = useRef(false);
  lockedRef.current = queueActive;
  const explain = useExplainChat();
  // The route this sheet was opened by decides where it starts; later bulk
  // requests only bring the bulk section back into view.
  const [openedForBulk] = useState(bulkPreviewKey !== null);
  const firstKey = useRef(bulkPreviewKey);

  const dismiss = useCallback(() => {
    if (!lockedRef.current) onClose();
  }, [onClose]);
  useModalDismiss(sheetRef, dismiss);

  useEffect(() => {
    if (bulkPreviewKey === null || bulkPreviewKey === firstKey.current) return;
    reveal('recovery-bulk-heading');
  }, [bulkPreviewKey]);

  useEffect(() => {
    if (openedForBulk) {
      requestAnimationFrame(() =>
        document.getElementById('recovery-bulk-heading')?.scrollIntoView?.({ block: 'start' }),
      );
    }
  }, [openedForBulk]);

  const showOrphan = useCallback((key: string) => {
    const row = document.getElementById(orphanRowId(key));
    if (row === null) {
      reveal('recovery-orphans-heading');
      return;
    }
    row.scrollIntoView?.({ block: 'nearest' });
    row.focus({ preventScroll: true });
  }, []);

  return (
    <div className="sheet-scrim" onMouseDown={dismiss}>
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="sheet recovery-sheet"
        data-locked={queueActive}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="recovery-sheet__header">
          <div>
            <h2 id={titleId} className="recovery-sheet__title">
              Recovery
            </h2>
            <p className="recovery-sheet__lede">
              Clean up sessions the server lost track of, then resume or retry stalled features.
            </p>
          </div>
          <div className="recovery-sheet__close">
            {queueActive ? (
              <span className="recovery-sheet__close-reason" id={`${titleId}-lock`}>
                Available when the queue settles
              </span>
            ) : null}
            <button
              type="button"
              className="recovery-section__button"
              onClick={dismiss}
              disabled={queueActive}
              {...(queueActive ? { 'aria-describedby': `${titleId}-lock` } : {})}
            >
              Close
            </button>
          </div>
        </header>
        <div className="sheet__body recovery-sheet__body">
          <ExplainChatProvider requestRoute={queueActive ? null : explain}>
            <OrphanSessions
              serverKey={serverKey}
              queueActive={queueActive}
              initialFocus={!openedForBulk}
              onBusyChange={setOrphanBusy}
              {...defined('onNavigateToFeature', onNavigateToFeature)}
            />
            <BulkRecovery
              serverKey={serverKey}
              autoPreviewKey={bulkPreviewKey}
              orphanBusy={orphanBusy}
              initialFocus={openedForBulk}
              onActiveChange={setQueueActive}
              onShowOrphan={showOrphan}
            />
          </ExplainChatProvider>
        </div>
      </div>
    </div>
  );
}
