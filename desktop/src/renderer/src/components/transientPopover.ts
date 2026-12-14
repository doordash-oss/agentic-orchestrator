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
 * One transient popover at a time across the window: the inbox, the update
 * notice, the server switcher, row details and menus. Opening one closes
 * whichever other is showing; opening a sheet or dialog closes it too
 * (`closeTransientPopover`). Each owner keeps its own open state and only
 * hands this module the function that closes it.
 */
import { useEffect, useRef } from 'react';

interface Claim {
  token: symbol;
  close: () => void;
}

let current: Claim | null = null;

/**
 * Claims the single transient slot, closing any other holder. Returns the
 * function that gives the slot back without closing anything.
 */
export function claimTransientPopover(close: () => void): () => void {
  const token = Symbol('transient-popover');
  const previous = current;
  current = { token, close };
  if (previous !== null) previous.close();
  return () => {
    if (current?.token === token) current = null;
  };
}

/** Closes the open transient popover, if any (a sheet or modal is opening). */
export function closeTransientPopover(): void {
  const previous = current;
  current = null;
  previous?.close();
}

/**
 * Holds the transient slot while `open` is true. `close` runs when another
 * popover claims the slot or a sheet opens; the slot is given back on close
 * or unmount without calling it.
 */
export function useTransientPopover(open: boolean, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    return claimTransientPopover(() => closeRef.current());
  }, [open]);
}
