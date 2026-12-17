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
 * The main process's single owner of window instances, keyed by purpose.
 *
 * Everything Electron-shaped is injected, so the registry (and the route
 * dispatch below it) carries direct unit coverage without an Electron
 * runtime — the same dependency-injected pattern the gateway, theme, and
 * quit coordinator use.
 *
 * The registry also owns the set of trusted webContents ids: a window joins
 * on creation and leaves on close, and the `TrustedSender` object handed to
 * every IPC handler holds that same set by reference, so the per-call guard
 * always sees the live membership.
 */
import type { AppRouteEvent, SettingsSection, WindowPurpose } from '../shared/ipc';

interface WindowRegistryDeps<W> {
  /** Builds a brand-new window for a purpose. Called only when none is open. */
  create(purpose: WindowPurpose): W;
  /** Raises an already-open window (restore + show + focus). */
  focus(window: W): void;
  /** True when the native window or its webContents has been destroyed. */
  isDestroyed(window: W): boolean;
  /** True when the window's renderer has crashed and shows a blank page. */
  isCrashed(window: W): boolean;
  /** Reloads a crashed window's renderer so raising it never shows a blank page. */
  reload(window: W): void;
  /**
   * The window's webContents id — its membership token in the trust set.
   * Read exactly once, at registration: eviction runs from Electron's
   * `closed` event, by which point the window's webContents is destroyed and
   * reading anything off it throws.
   */
  webContentsId(window: W): number;
}

export class WindowRegistry<W> {
  private readonly windows = new Map<WindowPurpose, W>();
  /**
   * Each registered window's id, remembered from registration so `evict` can
   * revoke trust without touching the window it is being told is gone.
   */
  private readonly registeredIds = new Map<W, number>();

  /**
   * `trustedWebContentsIds` may be supplied by the caller so the
   * `TrustedSender` handed to the IPC handlers — which has to exist before
   * any window does — shares this exact set rather than a copy of it.
   */
  constructor(
    private readonly deps: WindowRegistryDeps<W>,
    private readonly trustedWebContentsIds: Set<number> = new Set(),
  ) {}

  /**
   * The single entry point every open path goes through: creates the window
   * for `purpose` if none is open, otherwise focuses the existing one.
   * Never opens a second window for a purpose.
   */
  openOrFocus(purpose: WindowPurpose): W {
    const existing = this.windows.get(purpose);
    // Electron can destroy webContents before emitting the native window's
    // `closed` event. Reopening in that interval must revoke the old trust
    // and create a fresh window without touching the dead renderer.
    if (existing !== undefined && this.deps.isDestroyed(existing)) {
      this.evict(existing);
    } else if (existing !== undefined) {
      // Focusing a dead renderer would raise a permanently blank window.
      if (this.deps.isCrashed(existing)) {
        this.deps.reload(existing);
      }
      this.deps.focus(existing);
      return existing;
    }
    const created = this.deps.create(purpose);
    const webContentsId = this.deps.webContentsId(created);
    this.windows.set(purpose, created);
    this.registeredIds.set(created, webContentsId);
    this.trustedWebContentsIds.add(webContentsId);
    return created;
  }

  /** The open window for a purpose, or null. Never creates one. */
  peek(purpose: WindowPurpose): W | null {
    return this.windows.get(purpose) ?? null;
  }

  /** Every open window, in insertion order — the event fan-out's audience. */
  all(): W[] {
    return [...this.windows.values()];
  }

  /**
   * Evicts a closed window. Called from the window's own `closed` event, so it
   * must never read anything off the window itself — the id it revokes is the
   * one remembered at registration. Idempotent, and a no-op when a replacement
   * has already registered under the same purpose, so a create-during-close
   * never drops the new window or its trust.
   */
  evict(window: W): void {
    const purpose = this.purposeOf(window);
    if (purpose !== null) {
      this.windows.delete(purpose);
    }
    const webContentsId = this.registeredIds.get(window);
    if (webContentsId !== undefined) {
      this.registeredIds.delete(window);
      this.trustedWebContentsIds.delete(webContentsId);
    }
  }

  /**
   * The registered window whose renderer is `webContentsId`, or null. Lets a
   * service act for the window that invoked it — a native dialog is parented
   * to the asking window, not whichever happens to hold focus.
   */
  windowFor(webContentsId: number): W | null {
    for (const [window, id] of this.registeredIds) {
      if (id === webContentsId) return window;
    }
    return null;
  }

  purposeOf(window: W): WindowPurpose | null {
    for (const [purpose, candidate] of this.windows) {
      if (candidate === window) {
        return purpose;
      }
    }
    return null;
  }

  /**
   * The live trust membership, shared by reference with the `TrustedSender`
   * every IPC handler closes over.
   */
  trustedIds(): ReadonlySet<number> {
    return this.trustedWebContentsIds;
  }
}

// --- Renderer crash recovery --------------------------------------------------

interface CrashRecoveryDeps {
  /** Reloads the window's renderer in place. */
  reload(): void;
  /** Destroys the window so eviction runs and the next open rebuilds fresh. */
  destroy(): void;
}

/**
 * The bounded reload policy behind `render-process-gone`: a non-clean renderer
 * exit is answered with a reload, up to `maxReloads` times per load attempt.
 * A finished load resets the budget; exhausting it destroys the window
 * instead, so the registry evicts it and the next open starts over. Same
 * dependency-injected posture as the registry above.
 */
export class RendererCrashRecovery {
  private reloads = 0;

  constructor(
    private readonly deps: CrashRecoveryDeps,
    private readonly maxReloads = 2,
  ) {}

  /** Wire to `did-finish-load`: a renderer that came back earns a fresh budget. */
  loadFinished(): void {
    this.reloads = 0;
  }

  /** Wire to `render-process-gone` with the exit reason Electron reports. */
  crashed(reason: string): void {
    if (reason === 'clean-exit') {
      return;
    }
    if (this.reloads < this.maxReloads) {
      this.reloads += 1;
      this.deps.reload();
    } else {
      this.deps.destroy();
    }
  }
}

// --- Route dispatch ----------------------------------------------------------

/** Which window a route targets: Settings routes go to the Settings window. */
export function routeWindowPurpose(event: AppRouteEvent): WindowPurpose {
  return event.target === 'settings' ? 'settings' : 'main';
}

/**
 * Whether a route may be delivered given which window owns focus. Back and
 * Forward step the main window's history in place, so they act only while
 * the main window is focused: from Settings, a hidden main window or another
 * app they are unavailable rather than raising the window and moving it.
 */
export function routeAllowedWithFocus(
  event: AppRouteEvent,
  focused: WindowPurpose | null,
): boolean {
  if (event.target === 'back' || event.target === 'forward') return focused === 'main';
  return true;
}

/**
 * Whether a route must be held back because a native dialog (a file or
 * folder picker, a quit or stop confirmation) is open. A route would move a
 * window's content beneath the dialog — or answer for the person — so while
 * one is open no route is delivered to either window. Like a blocked
 * notification click, a held route is dropped, never replayed later: the
 * person finishes the dialog and chooses again.
 */
export function routeHeldByNativeModal(_event: AppRouteEvent, nativeModalOpen: boolean): boolean {
  return nativeModalOpen;
}

/**
 * The pane a settings-targeted route lands on, or null to keep whichever pane
 * was last viewed. The deep-link section names are pane ids by construction.
 */
export function routeSettingsPane(event: AppRouteEvent): SettingsSection | null {
  if (event.target !== 'settings') {
    return null;
  }
  return event.settingsSection ?? null;
}
