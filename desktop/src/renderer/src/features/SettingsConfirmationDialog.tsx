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
 * The one modal focus boundary every Settings confirmation (and the main
 * window's Supervisor confirmations) renders inside.
 *
 *  - Initial focus goes to a control marked `data-autofocus` (a safe Cancel
 *    for destructive choices), else the first enabled control.
 *  - Only the innermost open confirmation reacts to keys: Escape dismisses it
 *    alone, Tab and Shift+Tab cycle within it, and focus that leaves it is
 *    pulled back. Keys pressed while an IME composes, or an Escape a control
 *    inside already handled, are left alone.
 *  - Dismissal restores focus to `returnFocus`, else the invoker, else the
 *    first control in the invoker's nearest surviving ancestor, scrolled into
 *    view within its pane rather than under a pinned bar.
 *  - While any is open, main holds notification clicks back and Settings
 *    holds pane links back (`settingsConfirmationOpen`).
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { BLOCKED_IN_DIALOG_TEXT } from './attention/NotificationLandingNotice';

const FOCUSABLE = [
  'button:not(:disabled)',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

interface OpenConfirmation {
  id: symbol;
  element(): HTMLElement | null;
  cancel(): void;
  /** The last control inside that held focus, for pulling escaped focus back. */
  lastFocused: HTMLElement | null;
}

/** Open confirmations in this window, innermost last. */
const stack: OpenConfirmation[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** True while any confirmation is open in this window. */
export function settingsConfirmationOpen(): boolean {
  return stack.length > 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders when the first confirmation opens or the last one closes. */
export function useSettingsConfirmationOpen(): boolean {
  return useSyncExternalStore(subscribe, settingsConfirmationOpen, settingsConfirmationOpen);
}

function publishBlocking(blocking: boolean): void {
  void window.agentico?.publishSettingsBlocking?.({ blocking })?.catch(() => {
    // Main treats a missing update as no confirmation; nothing to surface.
  });
}

function controlsOf(root: HTMLElement | null): HTMLElement[] {
  return root === null ? [] : [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
}

function composing(event: KeyboardEvent): boolean {
  // 229 is the keyCode browsers report for keys an IME consumes.
  return event.isComposing || event.keyCode === 229;
}

function handleKeyDown(event: KeyboardEvent): void {
  const top = stack.at(-1);
  if (top === undefined || composing(event)) return;
  if (event.key === 'Escape') {
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    top.cancel();
    return;
  }
  if (event.key !== 'Tab') return;
  const controls = controlsOf(top.element());
  const first = controls[0];
  const last = controls.at(-1);
  if (first === undefined || last === undefined) {
    event.preventDefault();
    return;
  }
  const active = document.activeElement;
  const inside = active instanceof HTMLElement && controls.includes(active);
  if (event.shiftKey && (active === first || !inside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !inside)) {
    event.preventDefault();
    first.focus();
  }
}

function handleFocusIn(event: FocusEvent): void {
  const top = stack.at(-1);
  const root = top?.element() ?? null;
  if (top === undefined || root === null) return;
  const target = event.target;
  if (target instanceof Node && root.contains(target)) {
    if (target instanceof HTMLElement) top.lastFocused = target;
    return;
  }
  const back =
    top.lastFocused !== null && root.contains(top.lastFocused)
      ? top.lastFocused
      : (controlsOf(root)[0] ?? root);
  back.focus();
}

function push(entry: OpenConfirmation): void {
  stack.push(entry);
  if (stack.length === 1) {
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);
    notify();
  }
}

function remove(entry: OpenConfirmation): void {
  const index = stack.indexOf(entry);
  if (index >= 0) stack.splice(index, 1);
  if (stack.length === 0) {
    window.removeEventListener('keydown', handleKeyDown);
    document.removeEventListener('focusin', handleFocusIn);
    notify();
  }
}

function focusable(element: HTMLElement | null): element is HTMLElement {
  if (element === null || !element.isConnected) return false;
  if ((element as HTMLButtonElement).disabled === true) return false;
  return element.matches(FOCUSABLE) || element.tabIndex >= 0;
}

/** The invoker, else the first control under its nearest surviving ancestor. */
function survivor(invoker: HTMLElement | null, ancestors: readonly HTMLElement[]) {
  if (focusable(invoker)) return invoker;
  for (const ancestor of ancestors) {
    if (!ancestor.isConnected) continue;
    if (ancestor === document.body || ancestor === document.documentElement) break;
    const control = controlsOf(ancestor).find((candidate) => focusable(candidate));
    if (control !== undefined) return control;
    if (focusable(ancestor)) return ancestor;
  }
  return null;
}

function restoreFocus(target: HTMLElement | null): void {
  if (target === null) return;
  target.focus({ preventScroll: true });
  // `nearest` keeps it within its own scroller, clear of pinned bars.
  target.scrollIntoView?.({ block: 'nearest' });
}

export interface SettingsConfirmationDialogProps {
  ariaLabel: string;
  /** Escape and other dismissals; the confirmation's owner unmounts it. */
  onCancel(): void;
  children: ReactNode;
  /** Where focus goes on dismissal when not the invoker (read at dismissal). */
  returnFocus?: () => HTMLElement | null;
  /** Id of the text that explains the consequence. */
  ariaDescribedBy?: string;
}

export function SettingsConfirmationDialog({
  ariaLabel,
  onCancel,
  children,
  returnFocus,
  ariaDescribedBy,
}: SettingsConfirmationDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const returnFocusRef = useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  const entryRef = useRef<OpenConfirmation | null>(null);
  const [requestWaiting, setRequestWaiting] = useState(false);

  useLayoutEffect(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ancestors: HTMLElement[] = [];
    for (let node = invoker?.parentElement ?? null; node !== null; node = node.parentElement) {
      ancestors.push(node);
    }
    const entry: OpenConfirmation = {
      id: Symbol('confirmation'),
      element: () => dialogRef.current,
      cancel: () => onCancelRef.current(),
      lastFocused: null,
    };
    entryRef.current = entry;
    push(entry);
    const root = dialogRef.current;
    const initial =
      root?.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ??
      controlsOf(root)[0] ??
      root;
    initial?.focus();
    return () => {
      remove(entry);
      entryRef.current = null;
      const explicit = returnFocusRef.current?.() ?? null;
      const resolve = () => (focusable(explicit) ? explicit : survivor(invoker, ancestors));
      restoreFocus(resolve());
      // The invoker may leave the document in the same commit that closes the
      // confirmation; settle on whatever survived once the commit is done.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active === null || active === document.body || !active.isConnected) {
          restoreFocus(resolve());
        }
      });
    };
  }, []);

  useEffect(() => {
    const isFirst = stack.length > 0 && stack[0] === entryRef.current;
    if (isFirst) publishBlocking(true);
    const unsubscribe = window.agentico?.onAttentionClick?.((event) => {
      if (
        event.type === 'blocked' &&
        entryRef.current !== null &&
        stack.at(-1) === entryRef.current
      )
        setRequestWaiting(true);
    });
    return () => {
      unsubscribe?.();
      if (stack.length === 0) publishBlocking(false);
    };
  }, []);

  return (
    <div className="restart-prompt__backdrop" role="presentation">
      <div
        ref={dialogRef}
        role="dialog"
        aria-label={ariaLabel}
        aria-modal="true"
        tabIndex={-1}
        {...(ariaDescribedBy === undefined ? {} : { 'aria-describedby': ariaDescribedBy })}
      >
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
