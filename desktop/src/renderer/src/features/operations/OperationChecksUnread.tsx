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
 * The refusal shown where an operation could not be admitted because this
 * server's saved operation checks could not be read. Retry re-reads them in
 * place; it never sends anything. `onReady` hands control back to the
 * surface, which asks for confirmation again.
 */
import { useEffect, useRef, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { parseIpcError } from '../../wizard/ipcError';
import { ensureOperationChecks } from './operationLedger';

export const CHECKS_UNREAD_CAPTION =
  "This server's saved operation checks could not be read, so nothing was sent";

export function OperationChecksUnread({
  serverKey,
  error,
  onReady,
}: {
  serverKey: string;
  error?: CanonicalError;
  /** The checks are now read; the surface may offer its action again. */
  onReady(): void;
}) {
  const [current, setCurrent] = useState(error);
  const [retrying, setRetrying] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await ensureOperationChecks(serverKey);
      if (live.current) onReady();
    } catch (raw) {
      if (live.current) setCurrent(parseIpcError(raw));
    } finally {
      if (live.current) setRetrying(false);
    }
  };

  const action = retrying
    ? { label: 'Retry', disabledReason: 'Reading the saved checks…' }
    : { label: 'Retry', onAction: () => void retry() };

  return current === undefined ? (
    <p className="operation-sheet__notice" role="status">
      {CHECKS_UNREAD_CAPTION}.{' '}
      <button
        type="button"
        className="operation-sheet__button"
        onClick={() => void retry()}
        disabled={retrying}
      >
        Retry
      </button>
    </p>
  ) : (
    <ErrorSurface
      error={current}
      variant="compact"
      caption={CHECKS_UNREAD_CAPTION}
      localAction={action}
    />
  );
}
