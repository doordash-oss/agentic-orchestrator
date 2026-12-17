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

import { useEffect, useRef, useState } from 'react';
import {
  COMMAND_CATALOGUE,
  commandAccelerator,
  displayAccelerator,
  isMacPlatform,
} from '../../../shared/commands';
import type { RoutedRequest } from '../../../shared/ipc';
import { openDismissLayer, ownsEscape } from './dismissLayers';
import { closeTransientPopover } from './transientPopover';

export function HelpOverlay({ routeRequest }: { routeRequest: RoutedRequest | null }) {
  const [open, setOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLElement>(null);
  // Back to the invoker, unless something else claimed focus meanwhile.
  const restoreFocus = (): void => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      const unclaimed =
        active === null ||
        active === document.body ||
        (dialogRef.current?.contains(active) ?? false) ||
        !(active instanceof HTMLElement) ||
        !active.isConnected;
      if (unclaimed) returnFocus.current?.focus();
    });
  };
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  useEffect(() => {
    if (routeRequest?.event.target !== 'help') return;
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  }, [routeRequest]);
  useEffect(() => {
    if (!open) return;
    closeTransientPopover();
    closeRef.current?.focus();
    const layer = openDismissLayer(() => dialogRef.current);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && ownsEscape(layer.token, event)) {
        event.preventDefault();
        setOpen(false);
        restoreFocusRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      layer.close();
    };
  }, [open]);
  if (!open) return null;
  const close = () => {
    setOpen(false);
    restoreFocus();
  };
  return (
    <div className="help-overlay__backdrop" onMouseDown={close}>
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        className="help-overlay"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <p className="eyebrow-label">Command catalogue</p>
            <h2>Keyboard shortcuts</h2>
          </div>
          <button ref={closeRef} type="button" className="help-overlay__close" onClick={close}>
            Close
          </button>
        </header>
        <dl>
          {COMMAND_CATALOGUE.flatMap((command) => {
            const accelerator = commandAccelerator(command, isMacPlatform(navigator.platform));
            return accelerator === undefined
              ? []
              : [
                  <div key={command.id}>
                    <dt>{command.label}</dt>
                    <dd>
                      <kbd>{displayAccelerator(accelerator)}</kbd>
                    </dd>
                  </div>,
                ];
          })}
        </dl>
      </section>
    </div>
  );
}
