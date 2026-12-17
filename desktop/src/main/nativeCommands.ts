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

import {
  BrowserWindow,
  Menu,
  Tray,
  type App,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron';
import { commandById } from '../shared/commands';
import {
  disabledMainWindowUiState,
  sameMainWindowUiState,
  type AppRouteEvent,
  type MainWindowUiState,
} from '../shared/ipc';
import { buildApplicationMenuTemplate } from './menuTemplate';
import type { SupervisorGrade } from './quitCoordinator';
import { defaultLocation, trayIconDir } from './appIcon';
import {
  loadTrayImage,
  trayIconDescriptor,
  type TrayDot,
  type TrayIconDescriptor,
} from './trayIcon';

interface NativeCommandControllerDeps {
  app: App;
  showWindow(): void;
  route(event: AppRouteEvent): void;
  quit(): void;
  /** Starts (or attaches to) the bundled runtime and switches to it. */
  startLocalRuntime(): void;
  /** Loads tray artwork; throws when it is unavailable. Defaults to the packaged PNGs. */
  trayImage?: (descriptor: TrayIconDescriptor) => NativeImage;
  platform?: NodeJS.Platform;
}

/**
 * How far the tray's attention count can be trusted: 'current' is the latest
 * successful read, 'stale' the last known count after a failed read, and
 * 'unknown' means no read for this server has succeeded yet.
 */
export type AttentionCountState = 'current' | 'stale' | 'unknown';

export interface BackgroundStatus {
  attentionCount: number;
  attentionState: AttentionCountState;
  /** The supervisor lifecycle in three grades: working, waiting on the user, or idle. */
  supervisorGrade: SupervisorGrade;
}

export interface NativeCommandSnapshot extends BackgroundStatus {
  trayInstalled: boolean;
  trayFallbackActive: boolean;
  /** The attention dot the tray artwork shows (none when no tray is installed). */
  trayDot: TrayDot;
  platform: NodeJS.Platform;
  /** The summary the menu bar is currently built from. */
  uiState: MainWindowUiState;
  /** Bumped on every menu rebuild, so churn is observable from a test. */
  menuRevision: number;
}

export class NativeCommandController {
  private tray: Tray | null = null;
  private trayFallbackActive = false;
  private status: BackgroundStatus = {
    attentionCount: 0,
    attentionState: 'unknown',
    supervisorGrade: 'idle',
  };
  /** Everything-disabled until the main window's renderer pushes its first summary. */
  private uiState: MainWindowUiState = disabledMainWindowUiState();
  private menuRevision = 0;
  /** The artwork the tray currently shows, so arrivals only swap it on change. */
  private trayArt: TrayIconDescriptor | null = null;

  constructor(private readonly deps: NativeCommandControllerDeps) {}

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private loadTrayImage(descriptor: TrayIconDescriptor): NativeImage {
    if (this.deps.trayImage !== undefined) return this.deps.trayImage(descriptor);
    return loadTrayImage(descriptor, trayIconDir(defaultLocation(this.deps.app.isPackaged)));
  }

  /**
   * Installs the application menu first, so its commands and keyboard routes
   * stay available even when the tray cannot be created (no status area,
   * missing artwork): that leaves trayFallbackActive set.
   */
  install(): void {
    this.applyApplicationMenu();
    try {
      const art = trayIconDescriptor(this.status, this.platform);
      this.tray = new Tray(this.loadTrayImage(art));
      this.trayArt = art;
      this.tray.on('click', () => this.deps.showWindow());
      this.trayFallbackActive = false;
    } catch {
      this.tray?.destroy();
      this.tray = null;
      this.trayArt = null;
      this.trayFallbackActive = true;
    }
    this.refreshTray();
  }

  update(status: BackgroundStatus): void {
    this.status = status;
    this.refreshTray();
  }

  /**
   * Accepts the main window's coarse UI-state summary. Identical consecutive
   * summaries are dropped, so nothing rebuilds the menu per poll or per frame.
   * Returns whether the menu was rebuilt.
   */
  updateUiState(next: MainWindowUiState): boolean {
    if (sameMainWindowUiState(this.uiState, next)) {
      return false;
    }
    this.uiState = next;
    this.applyApplicationMenu();
    return true;
  }

  /** The main window is gone: every window- and feature-scoped verb goes dark. */
  resetUiState(): void {
    this.updateUiState(disabledMainWindowUiState());
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  snapshot(): NativeCommandSnapshot {
    return {
      ...this.status,
      trayInstalled: this.tray !== null,
      trayFallbackActive: this.trayFallbackActive,
      trayDot: this.trayArt?.dot ?? 'none',
      platform: process.platform,
      uiState: this.uiState,
      menuRevision: this.menuRevision,
    };
  }

  /**
   * Every menu and tray navigation goes straight to the injected dispatcher:
   * raising the right window is that dispatcher's job now, because a
   * settings-targeted route must raise the Settings window rather than the
   * main one.
   */
  private routeEvent(event: AppRouteEvent): void {
    this.deps.route(event);
  }

  /** Rebuilds and installs the menu bar from the current summary. */
  private applyApplicationMenu(): void {
    this.menuRevision += 1;
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildApplicationMenuTemplate({
          appName: this.deps.app.name,
          uiState: this.uiState,
          showWindow: () => this.deps.showWindow(),
          quit: () => this.deps.quit(),
          route: (event) => this.routeEvent(event),
          startLocalRuntime: () => this.deps.startLocalRuntime(),
          adjustZoom: adjustFocusedZoom,
          setZoom: setFocusedZoom,
        }),
      ),
    );
  }

  /**
   * Arrivals change the indicators quietly: artwork, tooltip and menu only,
   * never a window raise or a notification from here.
   */
  private refreshTray(): void {
    if (this.tray === null) return;
    const art = trayIconDescriptor(this.status, this.platform);
    if (this.trayArt === null || art.files[0]!.file !== this.trayArt.files[0]!.file) {
      try {
        this.tray.setImage(this.loadTrayImage(art));
        this.trayArt = art;
      } catch {
        // Keep the previous artwork; the tooltip and menu still carry the count.
      }
    }
    this.tray.setToolTip(trayToolTip(this.status));
    this.tray.setContextMenu(
      Menu.buildFromTemplate(
        buildTrayMenuTemplate(this.status, {
          showWindow: () => this.deps.showWindow(),
          route: (event) => this.routeEvent(event),
          quit: () => this.deps.quit(),
        }),
      ),
    );
  }
}

export function trayToolTip(status: BackgroundStatus): string {
  return [
    'Agentico',
    attentionToolTipSegment(status),
    supervisorGradeLabel(status.supervisorGrade),
  ].join(' - ');
}

/** The tooltip's attention segment: a failed read never reads as a confident count. */
export function attentionToolTipSegment(
  status: Pick<BackgroundStatus, 'attentionCount' | 'attentionState'>,
): string {
  if (status.attentionState === 'unknown') return 'attention unknown';
  if (status.attentionState === 'stale') return `${status.attentionCount} attention (out of date)`;
  return `${status.attentionCount} attention`;
}

/** The tray's Attention item label for a count and its trust state. */
export function attentionTrayLabel(
  status: Pick<BackgroundStatus, 'attentionCount' | 'attentionState'>,
): string {
  if (status.attentionState === 'unknown') return 'Attention (unknown)';
  if (status.attentionState === 'stale') return `Attention (${status.attentionCount}, out of date)`;
  return `Attention (${status.attentionCount})`;
}

/** The tooltip segment and tray item label for a supervisor grade. */
export function supervisorGradeLabel(grade: SupervisorGrade): string {
  if (grade === 'working') return 'Supervisor working';
  if (grade === 'waiting') return 'Supervisor waiting for you';
  return 'Supervisor idle';
}

interface TrayMenuHandlers {
  showWindow(): void;
  route(event: AppRouteEvent): void;
  quit(): void;
}

/**
 * The tray's context menu as a pure template. The Supervisor item goes home:
 * the Supervisor page is what the main window shows with no feature selected.
 */
export function buildTrayMenuTemplate(
  status: BackgroundStatus,
  handlers: TrayMenuHandlers,
): MenuItemConstructorOptions[] {
  const show = commandById('global.show');
  const quit = commandById('global.quit');
  return [
    {
      id: show.id,
      label: show.label,
      accelerator: show.accelerator,
      click: () => handlers.showWindow(),
    },
    {
      label: attentionTrayLabel(status),
      click: () => handlers.route({ target: 'attention' }),
    },
    {
      label: supervisorGradeLabel(status.supervisorGrade),
      click: () => handlers.route({ target: 'home' }),
    },
    {
      label: 'Updates',
      click: () => handlers.route({ target: 'settings', settingsSection: 'updates' }),
    },
    { type: 'separator' },
    {
      id: quit.id,
      label: quit.label,
      accelerator: quit.accelerator,
      click: () => handlers.quit(),
    },
  ];
}

function adjustFocusedZoom(delta: number): void {
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (window === undefined || window.isDestroyed()) return;
  const next = Math.min(Math.max(window.webContents.getZoomFactor() + delta, 0.25), 5);
  window.webContents.setZoomFactor(next);
}

function setFocusedZoom(factor: number): void {
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (window === undefined || window.isDestroyed()) return;
  window.webContents.setZoomFactor(factor);
}
