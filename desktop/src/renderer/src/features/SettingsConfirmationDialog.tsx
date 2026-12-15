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

/** Focus-trapped modal shell shared by the Settings confirmations. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { BLOCKED_IN_DIALOG_TEXT } from './attention/NotificationLandingNotice';

/**
 * Open confirmations in this window, innermost last. While any is open the
 * main process keeps a notification click from taking focus away, and only
 * the innermost one acknowledges such a click.
 */
const openConfirmations: symbol[] = [];

function publishBlocking(blocking: boolean): void {
  void window.agentico?.publishSettingsBlocking?.({ blocking })?.catch(() => {
    // Main treats a missing update as no confirmation; nothing to surface.
  });
}

export function SettingsConfirmationDialog({
  ariaLabel,
  onCancel,
  children,
}: {
  ariaLabel: string;
  onCancel(): void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const [requestWaiting, setRequestWaiting] = useState(false);

  useEffect(() => {
    const self = Symbol('confirmation');
    openConfirmations.push(self);
    if (openConfirmations.length === 1) publishBlocking(true);
    const unsubscribe = window.agentico?.onAttentionClick?.((event) => {
      if (event.type === 'blocked' && openConfirmations.at(-1) === self) setRequestWaiting(true);
    });
    return () => {
      unsubscribe?.();
      openConfirmations.splice(openConfirmations.indexOf(self), 1);
      if (openConfirmations.length === 0) publishBlocking(false);
    };
  }, []);

  useLayoutEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // A control marked `data-autofocus` (a safe Cancel) takes focus first;
    // otherwise the first enabled control does.
    const firstControl =
      dialogRef.current?.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ??
      dialogRef.current?.querySelector<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)',
      );
    firstControl?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancelRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [
        ...(dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)',
        ) ?? []),
      ];
      const first = controls[0];
      const last = controls.at(-1);
      if (first === undefined || last === undefined) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previousFocus?.focus();
    };
  }, []);

  return (
    <div className="restart-prompt__backdrop" role="presentation">
      <div ref={dialogRef} role="dialog" aria-label={ariaLabel} aria-modal="true">
        {children}
        {requestWaiting ? (
          <p className="dialog-request-note" role="status">
            {BLOCKED_IN_DIALOG_TEXT}
          </p>
        ) : null}
      </div>
    </div>
  );
}
