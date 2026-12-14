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
 * The Bench toolbar popover: a transient surface anchored under the toolbar
 * button that opened it, on the raised material with a hairline ring and the
 * panel shadow — the macOS popover presentation, not a web modal. It takes no
 * scrim, traps no focus, and carries no close button: an outside pointer,
 * Escape, or a second click on its own trigger dismisses it, exactly like the
 * cockpit's disclosure menus (`useDetailsDismiss`).
 *
 * Callers own the trigger and the open state, so the toolbar can enforce the
 * one-popover-at-a-time rule across the attention bell and the update button.
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { defined } from '../../../shared/defined';
import { openDismissLayer, ownsEscape } from './dismissLayers';
import { useTransientPopover } from './transientPopover';

interface ToolbarPopoverProps {
  open: boolean;
  /** Accessible name for the surface, and the handle tests address it by. */
  label: string;
  id?: string;
  /** Extra class on the surface, for per-popover width and content rules. */
  className?: string;
  /**
   * `aside` renders a complementary landmark (the attention inbox, which stays
   * a browsable list); `section` renders a region (the update notice).
   */
  as?: 'aside' | 'section';
  /** The trigger: pointer events inside it are the trigger's own toggle, and
   * Escape returns focus here. */
  anchorRef: RefObject<HTMLButtonElement | null>;
  onDismiss(): void;
  /** Where Escape sends focus after dismissing; the trigger when omitted. */
  onEscape?(): void;
  children: ReactNode;
}

export function ToolbarPopover({
  open,
  label,
  id,
  className,
  as = 'section',
  anchorRef,
  onDismiss,
  onEscape,
  children,
}: ToolbarPopoverProps) {
  const surface = useRef<HTMLElement>(null);
  // One transient surface per window: opening this closes the inbox, update
  // notice, server switcher, row details or menu that was showing.
  useTransientPopover(open, onDismiss);

  // The layer follows the open state alone: a re-render handing a new
  // onDismiss must not re-stack this popover above a sheet opened later.
  const layerRef = useRef<ReturnType<typeof openDismissLayer> | null>(null);
  useEffect(() => {
    if (!open) return;
    const layer = openDismissLayer(() => surface.current);
    layerRef.current = layer;
    return () => {
      layer.close();
      layerRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (surface.current?.contains(target) === true) return;
      // The trigger toggles itself on click; dismissing here too would make
      // the click reopen what the pointerdown just closed.
      if (anchorRef.current?.contains(target) === true) return;
      onDismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const layer = layerRef.current;
      if (layer === null || !ownsEscape(layer.token, event)) return;
      // Claimed here, so a page's own Escape (the Supervisor's Stop) stays out.
      event.preventDefault();
      onDismiss();
      if (onEscape !== undefined) onEscape();
      else anchorRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [anchorRef, onDismiss, onEscape, open]);

  if (!open) return null;
  const surfaceProps = {
    ref: surface,
    ...defined('id', id),
    className: className === undefined ? 'toolbar-popover' : `toolbar-popover ${className}`,
    'aria-label': label,
    tabIndex: -1,
  };
  return as === 'aside' ? (
    <aside {...surfaceProps}>{children}</aside>
  ) : (
    <section {...surfaceProps}>{children}</section>
  );
}

/** The `position: relative` hull a trigger and its popover share. */
export function ToolbarPopoverAnchor({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={
        className === undefined ? 'toolbar-popover-anchor' : `toolbar-popover-anchor ${className}`
      }
    >
      {children}
    </div>
  );
}
