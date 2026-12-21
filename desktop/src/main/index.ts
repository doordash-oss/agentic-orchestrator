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
 * Electron main entry point. All privileged state (settings, theme, the
 * runtime gateway with its bearer token and child-server supervision) lives
 * here; the renderer only ever sees the narrow preload API.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BrowserWindow,
  Menu,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  session,
  shell,
  systemPreferences,
  type Event as ElectronEvent,
  type MessageBoxReturnValue,
} from 'electron';
import { registryEntryKey } from './gateway/registry';
import { defined } from '../shared/defined';
import {
  createRuntimeGateway,
  fetchJson,
  MAX_PROBE_RESPONSE_BYTES,
  selectRuntime,
} from './gateway/wiring';
import { RuntimeFolderCoordinator } from './gateway/runtimeFolder';
import { ServerListService } from './gateway/serverListService';
import {
  addRemoteServer,
  renewRemoteServer,
  type AddRemoteServerDeps,
} from './gateway/addRemoteServer';
import { removeKnownServer, serverTokenStatus } from './gateway/removeServer';
import {
  addServerFromLink,
  initialExternalRoute,
  routeFromArgv,
  routeFromUrl,
  type AddServerLinkOutcome,
  type ExternalRoute,
} from './externalRoutes';
import { StartupLinkCoordinator } from './startupLink';
import { AccentController, type AccentColorSource } from './accent';
import { WindowFocusSignal } from './windowFocus';
import {
  resolveTestOutputFile,
  resolveTestPackagedResourcesDir,
  resolveTestUserDataDir,
} from './testHooks';
import { EventStreamSupervisor } from './gateway/events';
import { FeatureService } from './features';
import { CloneService } from './cloneService';
import { CreateService } from './createService';
import { InitializeService } from './initializeService';
import { CompletionService } from './completion';
import { editContextMenuTemplate } from './contextMenu';
import { RecoveryService } from './recovery';
import { BulkService } from './bulk';
import { AttentionService } from './attention';
import { SessionService } from './serverClient';
import { SupervisorService } from './supervisor';
import { SupervisorStreamRunner } from './supervisorStream';
import { ServerUpdateService } from './serverUpdates';
import { withServerUpdateFixture } from './serverUpdateFixture';
import { UploadService } from './uploads';
import { randomUUID } from 'node:crypto';
import { registerIpcHandlers, type IpcServices } from './ipcHandlers';
import { SessionHandoffStore } from './sessionHandoff';
import {
  installSecurityPolicies,
  mainWindowWebPreferences,
  originOf,
  type TrustedSender,
} from './security';
import { SettingsStore } from './settings';
import {
  createSettingsWindowOpener,
  settingsWindowChrome,
  settingsWindowCloseHandler,
} from './settingsWindow';
import { LocalDraftStore } from './localDraftStore';
import { OperationCheckStore } from './operationChecks';
import { LookService } from './look';
import { ReviewService } from './reviews';
import { ConfigService } from './configService';
import { RunHistoryService } from './runHistory';
import { SetupService } from './setup';
import { CreationFilesService } from './creationFiles';
import { ThemeController, themeBackground } from './theme';
import { IPC_EVENTS } from '../shared/ipcChannels';
import {
  actionableAttentionCount,
  DEFAULT_RUNTIME_ID,
  disabledMainWindowUiState,
  CREATION_IMAGE_FORMATS,
  WINDOW_PURPOSE_ARGUMENT_PREFIX,
  type AppEvent,
  type AppRouteEvent,
  type UpdateDraftHoldActionRequest,
  type UpdateHoldResolution,
  type ConnectionState,
  type FeaturesListResult,
  type RemoteServerAddRequest,
  type RemoteServerAddResult,
  type ThemeInfo,
  type WindowPurpose,
} from '../shared/ipc';
import {
  RendererCrashRecovery,
  WindowRegistry,
  routeSettingsPane,
  routeAllowedWithFocus,
  routeHeldByNativeModal,
  routeWindowPurpose,
} from './windowRegistry';
import { redactText, toCanonicalError } from '../shared/errors';
import {
  RENDERER_ENTRY_URL,
  RENDERER_ORIGIN,
  RENDERER_SCHEME,
  installRendererProtocol,
} from './rendererProtocol';
import { AttentionNotificationCoordinator, electronNotificationSink } from './notifications';
import { AttentionClickRouter } from './attentionClicks';
import {
  forwardSupervisorEvent,
  SupervisorNotificationCoordinator,
} from './supervisorNotifications';
import { NativeCommandController, type NativeCommandSnapshot } from './nativeCommands';
import { AttentionCountTracker } from './attentionCount';
import { appIconPath, followAppearanceInDock } from './appIcon';
import { DraftCaptureCoordinator, exitLosses, type DraftLossItem } from './draftCapture';
import {
  discardRetainedDraft,
  holdFromLoss,
  retainedCopyText,
  type HoldContext,
} from './updateHoldActions';
import { DiagnosticsService, revealDiagnosticsFolder } from './diagnostics';
import { armHardExitGuard } from './exitGuard';
import { installMainProcessFaultHandlers } from './faults';
import { applyLoginShellPath } from './shellEnv';
import {
  FIXTURE_RELEASE_PUBLIC_KEY,
  UNREAD_DESKTOP_ACTIVITY,
  UpdateCoordinator,
  UpdateRestartPostponedError,
  createUpdateFixtureFetch,
  detectCanInstallInApp,
  detectPackageFormat,
} from './updates';
import {
  applyVerifiedUpdate,
  cleanupAppliedUpdate,
  relaunchUpdatedApplication,
} from './updateInstaller';
import {
  QuitCoordinator,
  SUPERVISOR_UNRESOLVED_ID,
  SUPERVISOR_UNRESOLVED_LABEL,
  activeWorkDialog,
  assessRuntime,
  backgroundBundledDecision,
  backgroundBundledDialog,
  bundledQuitAnywayDialog,
  draftLossDecision,
  draftLossDialog,
  interruptionDecision,
  interruptionDialog,
  windowCloseDecision,
  windowCloseDialog,
  detectActiveWork as detectActiveWorkFrom,
  endWaitingSupervisor as endWaitingSupervisorWith,
  quitAnywayDialog,
  shouldRequestQuitOnMainWindowClose,
  stopActiveWork as stopActiveWorkWith,
  stopFailureDialog,
  supervisorGrade,
  type ActiveWorkCheck,
  type ActiveWorkDecision,
  type QuitDialogOptions,
  type StopFailureDecision,
  type StopWorkResult,
  type UnresolvedWorkItem,
} from './quitCoordinator';

// GUI launches (Spotlight/Finder/Dock/`open`) inherit launchd's minimal PATH,
// which hides provider CLIs from the bundled server's discovery. Start the
// login-shell PATH resolution immediately so it runs concurrently with
// Electron's own startup; whenReady awaits the result before wiring the
// gateway, ahead of the first server spawn.
// First, before any callback can run: a fault that reached Electron's default
// handler would open a modal that stops the event loop (see faults.ts).
const faultHandlers = installMainProcessFaultHandlers({
  process,
  log: (line) => console.error(line),
});

const loginShellPathOutcome = applyLoginShellPath({ env: process.env });

// Packaged-E2E isolation hook: relocate the app-local data directory
// (settings.json) only when the target provably lives inside the OS temp
// directory — see testHooks.ts for the guard rationale. Inert otherwise.
const testUserData = resolveTestUserDataDir(process.env['AGENTICO_E2E_USER_DATA'], {
  realpath: (candidate) => fs.realpathSync(candidate),
  tmpdir: () => os.tmpdir(),
  isAbsolute: (candidate) => path.isAbsolute(candidate),
  sep: path.sep,
});
if (testUserData !== null) {
  app.setPath('userData', testUserData);
}
const forceQuitDialogsInE2E =
  testUserData !== null && process.env['AGENTICO_E2E_FORCE_QUIT_DIALOGS'] === '1';

const testPackagedResources = resolveTestPackagedResourcesDir(
  process.env['AGENTICO_E2E_RESOURCES_PATH'],
  testUserData,
  {
    realpath: (candidate) => fs.realpathSync(candidate),
    isAbsolute: (candidate) => path.isAbsolute(candidate),
    exists: (candidate) => fs.existsSync(candidate),
    join: (...parts) => path.join(...parts),
  },
);
const testReadyFile = resolveTestOutputFile(process.env['AGENTICO_E2E_READY_FILE'], testUserData, {
  realpath: (candidate) => fs.realpathSync(candidate),
  dirname: (candidate) => path.dirname(candidate),
  tmpdir: () => os.tmpdir(),
  isAbsolute: (candidate) => path.isAbsolute(candidate),
  sep: path.sep,
});
const isPackagedRuntime = app.isPackaged || testPackagedResources !== null;
const runtimeResourcesPath = testPackagedResources ?? process.resourcesPath;
const runtimeExecPath =
  testPackagedResources !== null && process.env['AGENTICO_E2E_INSTALL_EXECUTABLE'] !== undefined
    ? process.env['AGENTICO_E2E_INSTALL_EXECUTABLE']
    : process.execPath;

const devRendererUrl = process.env['ELECTRON_RENDERER_URL'];
const appOrigins = new Set<string>([RENDERER_ORIGIN]);
if (devRendererUrl !== undefined) {
  const devOrigin = originOf(devRendererUrl);
  if (devOrigin !== null) {
    appOrigins.add(devOrigin);
  }
}

/**
 * The window registry owns the trust membership; this object hands it to
 * every IPC handler by reference, so a window joining or leaving is visible
 * to the per-call guard without re-registering anything. Until the registry
 * exists (and after every window closes) the set is empty and nothing is
 * trusted.
 */
const trustedWindowIds = new Set<number>();
const trusted: TrustedSender = {
  webContentsIds: trustedWindowIds,
  allowedOrigins: appOrigins,
};

// Only a real install may own the `agentico:` scheme. Hermetic E2E launches
// and dev shells would otherwise register their throwaway bundle with the OS
// and could later receive a user's connection-string link.
if (app.isPackaged && testUserData === null) {
  app.setAsDefaultProtocolClient('agentico');
}

// macOS hands a protocol click that launches the app to `open-url` before
// `ready`, and Electron does not replay it for listeners added later. Buffer
// the raw URLs here; the ready handler drains them once the gateway exists.
// A connection-string link is a bearer token: this array is the only place
// it rests, and it is never logged.
const bufferedOpenUrls: string[] = [];
const bufferOpenUrl = (event: ElectronEvent, url: string): void => {
  event.preventDefault();
  bufferedOpenUrls.push(url);
};
app.on('open-url', bufferOpenUrl);

// Must be registered before app readiness. The private standard/secure origin
// lets Chromium resolve relative renderer assets without file:// privileges.
protocol.registerSchemesAsPrivileged([
  {
    scheme: RENDERER_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false },
  },
]);

// The resolved appearance's `--content` canvas, so first paint never flashes:
// the window shows the right background before the renderer's CSS loads.
function firstPaintBackground(): string {
  return themeBackground(nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
}

/**
 * The webPreferences every window shares, plus the one thing that differs:
 * the constructor-supplied purpose the sandboxed preload reads out of
 * `process.argv` to pick its renderer root. The hardened preferences, the
 * CSP, the origin allowlist, and the window-open denial are identical for
 * both window kinds — the second window changes nothing about the posture.
 */
function windowWebPreferences(purpose: WindowPurpose) {
  return {
    ...mainWindowWebPreferences(path.join(import.meta.dirname, '../preload/index.cjs')),
    additionalArguments: [`${WINDOW_PURPOSE_ARGUMENT_PREFIX}${purpose}`],
  };
}

/**
 * Linux shows a window's own icon in the taskbar, switcher and title bar;
 * both windows carry the default Agentico artwork. macOS takes the bundle
 * and Dock icon instead. A missing file leaves the desktop's default.
 */
function linuxWindowIcon(): { icon?: string } {
  if (process.platform !== 'linux') return {};
  return defined('icon', appIconPath(app.isPackaged));
}

/** Repaints the window background so a theme change never flashes the old one. */
function followThemeBackground(window: BrowserWindow): void {
  const onNativeThemeUpdated = (): void => {
    if (!window.isDestroyed()) {
      window.setBackgroundColor(firstPaintBackground());
    }
  };
  nativeTheme.on('updated', onNativeThemeUpdated);
  window.on('closed', () => nativeTheme.off('updated', onNativeThemeUpdated));
}

/**
 * Delivers the already-known accent on every load so the renderer's mirror
 * never races the main-process subscription: a fresh load gets the current
 * value even though it missed any change published before now.
 */
function replayAccentOnLoad(window: BrowserWindow, getCurrentAccent: () => string | null): void {
  window.webContents.on('did-finish-load', () => {
    const color = getCurrentAccent();
    if (color !== null && !window.isDestroyed()) {
      window.webContents.send(IPC_EVENTS.appEvent, { type: 'accent', color });
    }
  });
}

function loadRenderer(window: BrowserWindow): void {
  if (devRendererUrl !== undefined) {
    void window.loadURL(devRendererUrl);
  } else {
    void window.loadURL(RENDERER_ENTRY_URL);
  }
}

function createMainWindow(
  settings: SettingsStore,
  startConnection: () => void,
  onClose: (event: ElectronEvent, window: BrowserWindow) => void,
  getCurrentAccent: () => string | null,
): BrowserWindow {
  const bounds = settings.get().window.bounds;
  const window = new BrowserWindow({
    title: 'Agentico',
    width: bounds?.width ?? 1080,
    height: bounds?.height ?? 720,
    ...defined('x', bounds?.x),
    ...defined('y', bounds?.y),
    minWidth: 400,
    minHeight: 480,
    ...(process.env['AGENTICO_E2E_ALLOW_LARGE_WINDOW'] === '1'
      ? { enableLargerThanScreen: true }
      : {}),
    show: false,
    backgroundColor: firstPaintBackground(),
    ...linuxWindowIcon(),
    // macOS gets the Bench chrome: an inset hidden title bar with the
    // traffic lights repositioned over the header, sidebar vibrancy, and the
    // visual-effect state forced active (the mock's deliberate deviation
    // from the default inactive-window material drop) so the header
    // material always renders at full strength. Every other platform keeps
    // the native frame untouched.
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 18, y: 20 },
          vibrancy: 'sidebar',
          visualEffectState: 'active',
        }
      : {}),
    webPreferences: windowWebPreferences('main'),
  });

  followThemeBackground(window);
  replayAccentOnLoad(window, getCurrentAccent);

  window.on('ready-to-show', () => {
    window.show();
    if (testReadyFile !== null) {
      fs.writeFileSync(
        testReadyFile,
        `${JSON.stringify({ readyAt: new Date().toISOString(), title: 'Agentico' })}\n`,
        { mode: 0o600 },
      );
    }
    startConnection();
  });

  window.on('close', (event) => {
    const { x, y, width, height } = window.getBounds();
    try {
      settings.update({ window: { bounds: { x, y, width, height } } });
    } catch {
      // Never block shutdown on settings persistence.
    }
    onClose(event, window);
  });

  loadRenderer(window);
  return window;
}

/**
 * The Settings window: a resizable, bounds-persisting utility window whose
 * pane list wears the same sidebar vibrancy as the main window's source
 * list. Minimize and zoom are dimmed (it is neither minimizable,
 * maximizable, nor full-screenable, matching System Settings); close stays
 * live and closes only this window — the quit-decision flow belongs to the
 * main window alone. It is never auto-reopened at launch.
 */
function createSettingsWindow(
  settings: SettingsStore,
  getCurrentAccent: () => string | null,
  isQuitting: () => boolean = () => false,
): BrowserWindow {
  const window = new BrowserWindow({
    ...settingsWindowChrome(process.platform, settings.get().settingsWindow.bounds),
    backgroundColor: firstPaintBackground(),
    ...linuxWindowIcon(),
    webPreferences: windowWebPreferences('settings'),
  });

  followThemeBackground(window);
  replayAccentOnLoad(window, getCurrentAccent);

  window.on('ready-to-show', () => window.show());

  // Closing Settings saves its geometry and nothing else: it never enters the
  // quit-decision flow and never disturbs the main window or the app.
  window.on(
    'close',
    settingsWindowCloseHandler(settings, () => window.getBounds()),
  );

  // The renderer's `beforeunload` holds a close while configuration drafts
  // are unsaved. Quitting is never held here (quit coordination stays the
  // main window's); any other close asks the renderer to account for them.
  window.webContents.on('will-prevent-unload', (event) => {
    if (isQuitting()) {
      event.preventDefault();
      return;
    }
    window.webContents.send(IPC_EVENTS.settingsCloseRequested, { reason: 'close' });
  });

  loadRenderer(window);
  return window;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  void app.whenReady().then(async () => {
    installRendererProtocol(
      session.defaultSession.protocol,
      path.join(import.meta.dirname, '../renderer'),
      (fileUrl) => net.fetch(fileUrl),
    );
    installSecurityPolicies({ app, session: session.defaultSession, appOrigins });
    app.on('web-contents-created', (_event, contents) => {
      contents.on('context-menu', (_menuEvent, params) => {
        const template = editContextMenuTemplate(params);
        if (template.length === 0) return;
        Menu.buildFromTemplate(template).popup({
          ...defined('window', BrowserWindow.fromWebContents(contents) ?? undefined),
        });
      });
    });

    // The gateway (and therefore the server's inherited PATH) must not exist
    // before the login-shell merge lands; the resolution itself started at
    // module load and is time-bounded.
    const shellPath = await loginShellPathOutcome;

    const settings = new SettingsStore(app.getPath('userData'));
    const localDrafts = new LocalDraftStore(app.getPath('userData'));
    // Assigned once the gateway exists; a record is fenced to the connected server.
    let operationCheckServerKey: () => string | null = () => null;
    const operationChecks = new OperationCheckStore(app.getPath('userData'), {
      currentServerKey: () => operationCheckServerKey(),
    });
    const { gateway, logBuffer, scanRegistry, remoteTokens } = createRuntimeGateway({
      getRuntimeSelection: () => settings.get().runtime.selection,
      getServersPrefs: () => settings.get().servers,
      recordAttachedServer: (entry) => {
        settings.update({ servers: { upsertKnown: entry, lastUsed: entry.serverKey } });
      },
      isPackaged: isPackagedRuntime,
      resourcesPath: runtimeResourcesPath,
      // out/main → out → desktop → repository root (development layout).
      appRoot: path.resolve(import.meta.dirname, '../../..'),
      safeStorage,
      userDataDir: app.getPath('userData'),
    });
    // The renderer scopes work by `serverKey ?? DEFAULT_RUNTIME_ID`; only a
    // ready connection can accept a record for that scope.
    operationCheckServerKey = () => {
      const state = gateway.getState();
      return state.status === 'ready' ? (state.serverKey ?? DEFAULT_RUNTIME_ID) : null;
    };
    const diagnostics = new DiagnosticsService({
      userDataDir: app.getPath('userData'),
      version: app.getVersion(),
      revision: process.env['AGENTICO_REVISION'],
      readServerLines: () => logBuffer.snapshot(),
    });
    faultHandlers.setRecorder(diagnostics);
    diagnostics.record('electron', 'info', 'Agentico desktop process started.');
    if (shellPath.applied) {
      diagnostics.record(
        'electron',
        'info',
        `Merged ${shellPath.added.length} login-shell PATH entries for provider discovery.`,
      );
    } else {
      diagnostics.record(
        'electron',
        'info',
        'Login-shell PATH not merged; provider discovery uses the launch PATH.',
        shellPath.reason,
      );
    }

    const theme = new ThemeController(
      nativeTheme,
      () => settings.get().theme,
      (preference) => settings.setTheme(preference),
    );
    theme.applyStored();

    // Dock icon follows the effective theme: nativeTheme resolves the user
    // preference (via themeSource) or the system appearance. A missing
    // variant falls back to the default artwork (src/main/appIcon.ts).
    if (process.platform === 'darwin') {
      followAppearanceInDock({
        isPackaged: app.isPackaged,
        shouldUseDarkColors: () => nativeTheme.shouldUseDarkColors,
        onAppearanceChange: (listener) => nativeTheme.on('updated', listener),
        setIcon: (file) => {
          const image = nativeImage.createFromPath(file);
          if (image.isEmpty()) return false;
          app.dock?.setIcon(image);
          return true;
        },
      });
    }

    // A native dialog belongs to the window whose renderer asked for it, so it
    // opens as that window's sheet and focus returns there on Cancel. Focus is
    // only the fallback for a caller that has no window of its own.
    const dialogOwner = (ownerId: number | undefined): BrowserWindow | undefined => {
      const owner = ownerId === undefined ? null : windows.windowFor(ownerId);
      if (owner !== null && !owner.isDestroyed()) return owner;
      return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    };
    const pickCreationFiles = async (
      kind: 'image' | 'attachment',
      ownerId?: number,
    ): Promise<string[]> => {
      const focused = dialogOwner(ownerId);
      const options = {
        title: kind === 'image' ? 'Choose images' : 'Choose attachments',
        properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
        ...(kind === 'image'
          ? {
              filters: [
                {
                  name: 'Images',
                  extensions: CREATION_IMAGE_FORMATS.map((format) => format.extension),
                },
              ],
            }
          : {}),
      };
      const result = await withNativeModal(() =>
        focused ? dialog.showOpenDialog(focused, options) : dialog.showOpenDialog(options),
      );
      return result.canceled ? [] : result.filePaths;
    };
    const readClipboardImage = async (): Promise<{ paths: string[] }> => {
      // Clipboard capture writes the same local temp file under every
      // connection kind: locally the path is submitted as-is; remotely the
      // renderer stages it through the upload channel.
      const image = clipboard.readImage();
      if (image.isEmpty()) return { paths: [] };
      const directory = path.join(app.getPath('temp'), 'agentico-clipboard');
      await fs.promises.mkdir(directory, { recursive: true });
      const imagePath = path.join(directory, `clipboard-${crypto.randomUUID()}.png`);
      await fs.promises.writeFile(imagePath, image.toPNG());
      return { paths: [imagePath] };
    };
    const setup = new SetupService({
      transport: gateway,
      dialogs: {
        pickDirectory: async (ownerId) => {
          const focused = dialogOwner(ownerId);
          const options = {
            title: 'Choose a folder',
            properties: ['openDirectory', 'createDirectory'] as Array<
              'openDirectory' | 'createDirectory'
            >,
          };
          const result = await withNativeModal(() =>
            focused !== undefined
              ? dialog.showOpenDialog(focused, options)
              : dialog.showOpenDialog(options),
          );
          const picked = result.filePaths[0];
          return result.canceled || picked === undefined ? null : picked;
        },
      },
      locality: () => gateway.connectedLocality,
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
    });
    const creationFiles = new CreationFilesService({
      pickFiles: pickCreationFiles,
      readReadiness: () => setup.getReadiness(),
      locality: () => gateway.connectedLocality,
    });

    // Upload staging for remote connections: the bearer and server identity
    // are gateway-owned; this service only reads local files and posts bytes.
    const uploads = new UploadService({
      transport: gateway,
      readFile: (filePath) => fs.promises.readFile(filePath),
      statFile: (filePath) => fs.promises.stat(filePath),
      serverKey: () => {
        const state = gateway.getState();
        return state.status === 'ready' ? (state.serverKey ?? null) : null;
      },
    });

    const features = new FeatureService({
      transport: gateway,
      readReadiness: () => setup.getReadiness(),
      resolveRepositoryFiles: (refs) => creationFiles.resolve(refs),
      locality: () => gateway.connectedLocality,
      // Source updates and their reconciliation are fenced by the connected
      // server's identity and connection generation: a result crossing a
      // switch is discarded (an unknown outcome the renderer reconciles)
      // instead of applied to the new server.
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
    });
    // Clone lifecycle: every call is fenced by the connected server's
    // identity and connection generation so a server switch discards stale
    // responses instead of applying them to the new server.
    const clones = new CloneService({
      transport: gateway,
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
    });
    // Repository creation shares the same fencing contract: a creation
    // result from a previous server is never applied to the new one.
    const creates = new CreateService({
      transport: gateway,
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
    });
    // Explicit initialization shares the same fencing contract: an
    // initialization result from a previous server is never applied to
    // the new one.
    const initializes = new InitializeService({
      transport: gateway,
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
    });
    const completion = new CompletionService({
      transport: gateway,
      locality: () => gateway.connectedLocality,
    });
    const recovery = new RecoveryService(gateway);
    const bulk = new BulkService(features);
    const sessions = new SessionService(gateway);
    // The supervisor conversation is fenced by server identity and connection
    // generation like the other per-server services: a reply crossing a
    // switch is discarded rather than shown against the new server.
    const supervisor = new SupervisorService({
      transport: gateway,
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
      makeClientMessageId: randomUUID,
      locality: () => gateway.connectedLocality,
    });
    const reviews = new ReviewService(gateway);
    const look = new LookService(gateway);
    // Verified configuration saves are bound to the connected server and
    // connection generation the editor read from.
    const configService = new ConfigService(gateway, {
      identity: () => ({
        serverKey: gateway.connectedServerKey,
        generation: gateway.connectionGeneration,
      }),
    });
    const attention = new AttentionService(gateway);
    const runHistory = new RunHistoryService(gateway);
    let nativeCommands: NativeCommandController | null = null;
    let featureLabels = new Map<string, string>();
    // Per-server last known tray attention count and read sequencing.
    const attentionCounts = new AttentionCountTracker();
    let stopStreams = (): void => {};

    // The main window's ready-to-show normally enters the gateway's standard
    // selection (last-used → registry → discovery → spawn the bundled
    // server). A connection-string deep link that launched the app replaces
    // that step: the linked server is added and attached directly and no
    // local child is spawned, so the app runs against the remote alone. If
    // the link cannot be used, startup fails visibly with the pipeline's
    // error — the bundled runtime is never substituted for the server the
    // user asked for — and Retry re-attempts the same link.
    // Retry re-attempts the same link until an explicit choice of another
    // target retires it (see StartupLinkCoordinator).
    const startupLink = new StartupLinkCoordinator({
      gateway,
      connectFromLink: (link) => connectFromLink(link),
    });
    const startConnection = (): void => startupLink.start();
    const retryConnection = (): Promise<ConnectionState> => startupLink.retry();
    // The explicit escape hatch from a remote connection or a failed link
    // launch back to the bundled runtime.
    const startLocalRuntime = (): Promise<ConnectionState> => startupLink.startLocal();

    /**
     * The registry is the only thing that creates a window: every entry path
     * (⌘,, the menu, the tray, a deep link, a second instance, a renderer
     * ask) goes through `openOrFocus`, so a purpose can never end up with two
     * windows. Registration also joins the trust set, and `closed` evicts.
     */
    const windows = new WindowRegistry<BrowserWindow>(
      {
        create: (purpose) => {
          const created =
            purpose === 'settings'
              ? createSettingsWindow(
                  settings,
                  () => accent.getCurrent(),
                  () => quitCoordinator.shouldAllowClose(),
                )
              : createMainWindow(settings, startConnection, handleWindowClose, () =>
                  accent.getCurrent(),
                );
          // Eviction is registered at creation so it is impossible to open a
          // window that outlives its own trust-set membership.
          created.on('closed', () => windows.evict(created));
          if (purpose === 'settings') {
            // A closed or reloaded Settings window holds no confirmation.
            created.on('closed', () => {
              settingsBlocking = false;
              openSettingsWindow.windowClosed();
            });
            created.webContents.on('did-start-navigation', (details) => {
              if (details.isMainFrame && !details.isSameDocument) settingsBlocking = false;
            });
          }
          return created;
        },
        focus: (window) => {
          if (window.isMinimized()) {
            window.restore();
          }
          window.show();
          app.focus({ steal: true });
          window.focus();
        },
        isDestroyed: (window) => window.isDestroyed() || window.webContents.isDestroyed(),
        isCrashed: (window) => window.webContents.isCrashed(),
        reload: (window) => window.webContents.reload(),
        webContentsId: (window) => window.webContents.id,
      },
      trustedWindowIds,
    );

    const mainWindowOrNull = (): BrowserWindow | null => {
      const window = windows.peek('main');
      return window !== null && !window.isDestroyed() ? window : null;
    };

    // The main window's effective focus — visible and focused, with the
    // packaged-test override applied. The notification gate reads it and
    // every change is pushed to the main window, so one hook drives both
    // notifications and the renderer's supervisor unread rules.
    const mainWindowFocus = new WindowFocusSignal({
      isVisible: () => mainWindowOrNull()?.isVisible() ?? false,
      publish: (focused) => {
        const window = mainWindowOrNull();
        if (window !== null) {
          window.webContents.send(IPC_EVENTS.windowFocusChanged, { focused });
        }
      },
    });
    const setMainWindowFocused = (focused: boolean): void => {
      mainWindowFocus.setFocused(focused);
      publishMainWindowFocusTestState(focused);
    };

    // The switcher popover's server list: union of registry scan and
    // persisted known-servers, health probed only while the popover signals
    // open. Rows are renderer-safe — no token or base URL crosses.
    // Hermetic packaged journeys may answer update endpoints from a fixture.
    const serverUpdateTransport =
      testUserData === null ? gateway : withServerUpdateFixture(gateway);
    const serverUpdates = new ServerUpdateService(serverUpdateTransport, {
      serverKey: () => gateway.connectedServerKey,
      generation: () => gateway.connectionGeneration,
    });
    const serverList = new ServerListService({
      scanRegistry,
      knownServers: () => settings.get().servers,
      currentServerKey: () => gateway.getState().serverKey ?? null,
      currentServerUpdate: () => serverUpdates.switcherBadge(),
      bundledRuntime: () => {
        const selected = gateway.getBundledRuntime();
        return {
          serverKey: registryEntryKey(selected.runtimeDir),
          runtimeDir: selected.runtimeDir,
        };
      },
      fetchJson: (url, options) =>
        fetchJson(url, { ...options, maxResponseBytes: MAX_PROBE_RESPONSE_BYTES }),
      // Locked name rule after successful liveness probes: the service only
      // ever asks for a real change, so a no-op patch is dropped here too.
      recordProbedServer: (serverKey, patch) => {
        const entry = settings.get().servers.known.find((item) => item.serverKey === serverKey);
        if (entry === undefined) {
          return;
        }
        const name = patch.name ?? entry.name;
        const lastSeenAt = patch.lastSeenAt ?? entry.lastSeenAt;
        if (name === entry.name && lastSeenAt === entry.lastSeenAt) {
          return;
        }
        settings.update({ servers: { upsertKnown: { ...entry, name, lastSeenAt } } });
      },
      log: (line) => console.warn(`[agentico-servers] ${redactText(line)}`),
      // Server-controlled probe names ride the same secret registry as the
      // log buffer, so a replayed bearer cannot be persisted into settings.
      scrubProbeText: (text) => logBuffer.scrub(text),
    });

    // Connection state is fanned out to every open window rather than wired
    // per-window at creation, so the Settings window's panes see the same
    // runtime state the main window does.
    gateway.subscribe((state) => {
      for (const window of windows.all()) {
        if (!window.isDestroyed()) {
          window.webContents.send(IPC_EVENTS.connectionChanged, state);
        }
      }
      serverList.notifyConnectionChanged();
    });

    serverList.subscribe((snapshot) => {
      for (const window of windows.all()) {
        if (!window.isDestroyed()) {
          window.webContents.send(IPC_EVENTS.serversChanged, snapshot);
        }
      }
    });

    const broadcastAppEvent = (event: AppEvent): void => {
      for (const window of windows.all()) {
        if (!window.isDestroyed()) {
          window.webContents.send(IPC_EVENTS.appEvent, event);
        }
      }
    };

    /**
     * Raises the Settings window on `pane`, gated on runtime readiness
     * exactly as the in-shell surface was: before the connection is ready
     * every settings route is a no-op. A drop after the window is open leaves
     * it open — the panes' own degraded states handle it.
     *
     * The pane (and any within-pane focus intent) is persisted before the
     * window is raised so a cold open reads them back, and pushed as a
     * route event so an already open window switches; both paths land on
     * the same pane and intent. The window clears a consumed focus intent.
     */
    const openSettingsWindow = createSettingsWindowOpener<BrowserWindow>({
      isReady: () => gateway.getState().status === 'ready',
      store: settings,
      windows,
      isDestroyed: (window) => window.isDestroyed(),
      sendRoute: (window, event) => window.webContents.send(IPC_EVENTS.routeRequested, event),
    });

    /**
     * Window-aware dispatch: settings-targeted routes are delivered by
     * raising the Settings window (a hidden main window stays hidden);
     * everything else shows the main window and delivers there.
     */
    const route = (event: AppRouteEvent): void => {
      const focusedWindow = BrowserWindow.getFocusedWindow();
      const focusedPurpose = focusedWindow === null ? null : windows.purposeOf(focusedWindow);
      // Rechecked at dispatch: a history step never moves a window the
      // person is not looking at.
      if (!routeAllowedWithFocus(event, focusedPurpose)) return;
      // An open native dialog keeps its window and focus: the route is
      // dropped (never replayed later) and the app is only brought forward
      // so the person sees the dialog that is waiting for them.
      if (routeHeldByNativeModal(event, openNativeModals > 0)) {
        app.focus({ steal: true });
        return;
      }
      if (routeWindowPurpose(event) === 'settings') {
        openSettingsWindow(routeSettingsPane(event), event.settingsFocus ?? null);
        return;
      }
      const window = showMainWindow();
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_EVENTS.routeRequested, event);
      }
    };

    // macOS-only dynamic accent: the renderer mirrors this onto a root
    // custom property the Bench surfaces read. Off macOS, and on any read
    // failure, this never publishes and the static per-appearance blue
    // tokens hold.
    const accent = new AccentController(
      process.platform,
      systemPreferences as unknown as AccentColorSource,
      (color) => broadcastAppEvent({ type: 'accent', color }),
    );
    accent.start();

    const showMainWindow = (): BrowserWindow => {
      const existed = windows.peek('main') !== null;
      const window = windows.openOrFocus('main');
      if (!existed) {
        const crashRecovery = new RendererCrashRecovery({
          reload: () => {
            if (!window.isDestroyed()) {
              window.webContents.reload();
            }
          },
          destroy: () => {
            if (!window.isDestroyed()) {
              window.destroy();
            }
          },
        });
        window.webContents.on('did-finish-load', () => crashRecovery.loadFinished());
        window.webContents.on('render-process-gone', (_event, details) => {
          diagnostics.recordCrash({
            processRole: 'renderer',
            category: details.reason,
            context: `exitCode=${details.exitCode}`,
          });
          crashRecovery.crashed(details.reason);
        });
        window.webContents.on('did-finish-load', () => mainWindowFocus.emit());
        // A page load alone never makes a renderer ready for a click: a
        // reload or navigation ends this renderer's readiness until the new
        // page mounts its workspace or gate and says so again.
        const webContentsId = window.webContents.id;
        window.webContents.on('did-start-navigation', (details) => {
          // Only a new top-level document replaces the renderer that
          // registered; in-page and subframe navigations keep it.
          if (details.isMainFrame && !details.isSameDocument) {
            attentionClicks.rendererGone(webContentsId);
          }
        });
        window.webContents.on('render-process-gone', () =>
          attentionClicks.rendererGone(webContentsId),
        );
        window.on('closed', () => {
          attentionClicks.rendererGone(webContentsId);
          setMainWindowFocused(false);
          // No main window, no renderer to own the menu's state: every
          // window- and feature-scoped verb goes back to disabled.
          nativeCommands?.resetUiState();
          publishNativeCommandTestState(nativeCommands);
        });
        window.on('focus', () => setMainWindowFocused(true));
        window.on('blur', () => setMainWindowFocused(false));
        window.on('hide', () => {
          setMainWindowFocused(false);
          // Hiding the window on purpose abandons a click still in progress.
          attentionClicks.cancel();
        });
        window.on('show', () => mainWindowFocus.emit());
      }
      setMainWindowFocused(true);
      return window;
    };

    // Whether the Settings window has a confirmation in front; only that
    // window may say so, and closing or reloading it clears the flag.
    let settingsBlocking = false;
    const isMainWindowSender = (senderId: number): boolean => {
      const main = mainWindowOrNull();
      return main !== null && main.webContents.id === senderId;
    };
    const isSettingsWindowSender = (senderId: number): boolean => {
      const settingsWindow = windows.peek('settings');
      return (
        settingsWindow !== null &&
        !settingsWindow.isDestroyed() &&
        settingsWindow.webContents.id === senderId
      );
    };
    const attentionClicks = new AttentionClickRouter({
      connection: () => {
        const state = gateway.getState();
        return {
          ready: state.status === 'ready',
          serverKey: state.serverKey ?? DEFAULT_RUNTIME_ID,
          generation: gateway.connectionGeneration,
        };
      },
      isNoticeCurrent: (notice) => notifications.isCurrent(notice),
      nativeModalOpen: () => openNativeModals > 0,
      settingsBlocking: () => settingsBlocking && windows.peek('settings') !== null,
      raiseMain: () => {
        showMainWindow();
      },
      focusNativeModal: () => {
        const main = mainWindowOrNull();
        if (main === null) return;
        if (main.isMinimized()) main.restore();
        main.show();
      },
      revealMainBehindSettings: () => {
        const existing = mainWindowOrNull();
        if (existing === null) {
          showMainWindow();
        } else {
          if (existing.isMinimized()) existing.restore();
          existing.showInactive();
        }
        // The confirmation keeps focus; Settings learns only that a click
        // waited, never which request.
        const settingsWindow = windows.openOrFocus('settings');
        if (!settingsWindow.isDestroyed()) {
          settingsWindow.webContents.send(IPC_EVENTS.attentionClick, { type: 'blocked' });
        }
      },
      makeClickId: randomUUID,
      deliver: (receiverId, event) => {
        const main = mainWindowOrNull();
        if (main === null || main.webContents.id !== receiverId) return false;
        main.webContents.send(IPC_EVENTS.attentionClick, event);
        return true;
      },
    });
    const notifications = new AttentionNotificationCoordinator({
      sink: electronNotificationSink,
      shouldNotify: () => !mainWindowFocus.effective(),
      activate: (notice) => attentionClicks.activate(notice),
      makeNoticeId: randomUUID,
    });
    // Turn-end notifications share the attention sink, focus gate and preview
    // setting; focusing the main window drops a pending settle.
    const supervisorNotifications = new SupervisorNotificationCoordinator({
      sink: electronNotificationSink,
      shouldNotify: () => !mainWindowFocus.effective(),
      previewEnabled: () => settings.get().notifications.previewEnabled,
      show: () => {
        showMainWindow();
      },
      route,
    });
    mainWindowFocus.subscribe((focused) => supervisorNotifications.focusChanged(focused));

    const quitLog = (line: string): void => {
      console.warn(`[agentico-quit] ${line}`);
    };
    // Asks each open window for its last edit and unsent work (kinds and
    // workspaces only); while no main window exists its work is the
    // retained session a recreated window resumes.
    const draftCapture: DraftCaptureCoordinator = new DraftCaptureCoordinator({
      targets: () =>
        (['main', 'settings'] as const).flatMap((purpose) => {
          const window = windows.peek(purpose);
          if (window === null || window.isDestroyed() || window.webContents.isCrashed()) {
            return [];
          }
          return [
            {
              window: purpose,
              senderId: window.webContents.id,
              send: (request) => window.webContents.send(IPC_EVENTS.draftCaptureRequested, request),
            },
          ];
        }),
      retainedHandoff: () => sessionHandoff.peek(),
      readReviewCopy: (key) => localDrafts.load(key)?.text ?? null,
      workspaceLabel: (serverKey) => workspaceLabel(serverKey),
      makeRequestId: randomUUID,
    });

    // The window a quit came from (menu, shortcut, tray or close): Go Back
    // returns there, and a dialog is only a sheet on a window that is shown.
    const quitInvoker = (): BrowserWindow | null => {
      const focused = BrowserWindow.getFocusedWindow();
      if (focused !== null && windows.purposeOf(focused) !== null) return focused;
      return mainWindowOrNull();
    };
    const raise = (window: BrowserWindow): void => {
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      app.focus({ steal: true });
      window.focus();
    };

    const quitCoordinator: QuitCoordinator<BrowserWindow> = new QuitCoordinator<BrowserWindow>(
      {
        detectActiveWork: detectQuitWork,
        stopWork: stopActiveWork,
        showActiveWorkDialog: async (active, parent) => {
          const result = await showMessageBox(parent, activeWorkDialog(active));
          return activeWorkDecision(result.response);
        },
        showStopFailureDialog: async (result, ownership, parent) => {
          const response = await showMessageBox(parent, stopFailureDialog(result, ownership));
          return stopFailureDecision(response.response);
        },
        confirmQuitAnyway: async (result, ownership, parent) => {
          const response = await showMessageBox(parent, quitAnywayDialog(result, ownership));
          return response.response === 0;
        },
        hide: () => {
          // Keep Running puts the main window away with its work attached.
          // Linux without a tray has no way back from a hidden window, so it
          // minimizes to the taskbar instead.
          const main = mainWindowOrNull();
          if (main === null) return;
          const trayless =
            process.platform !== 'darwin' &&
            (nativeCommands?.snapshot().trayFallbackActive ?? true);
          if (trayless) main.minimize();
          else main.hide();
        },
        focusMainWindow: () => {
          showMainWindow();
        },
        runtimeOwnership: () => gateway.getState().ownership,
        assessRuntime: () => {
          const state = gateway.getState();
          return assessRuntime({
            ready: state.status === 'ready',
            ownership: state.ownership,
            ownsChild: gateway.hasOwnedChild(),
            serverKey: gateway.connectedServerKey,
            generation: gateway.connectionGeneration,
          });
        },
        captureDrafts: () => draftCapture.capture(),
        showDraftLossDialog: async (report, parent) => {
          const result = await showMessageBox(parent, draftLossDialog(report));
          return draftLossDecision(report, result.response);
        },
        showWindowCloseDialog: async (report, parent) => {
          const result = await showMessageBox(parent, windowCloseDialog(report));
          return windowCloseDecision(report, result.response);
        },
        restoreInvoker: (parent) => {
          if (parent !== null && !parent.isDestroyed()) raise(parent);
          else showMainWindow();
        },
        showBackgroundBundledDialog: async (connectedExternal, parent) => {
          const result = await showMessageBox(parent, backgroundBundledDialog(connectedExternal));
          return backgroundBundledDecision(result.response);
        },
        confirmBundledQuitAnyway: async (parent) => {
          const result = await showMessageBox(parent, bundledQuitAnywayDialog());
          return result.response === 0;
        },
        showServerSwitcher: () => route({ target: 'switch-server' }),
        showInterruptionDialog: async (active, parent) => {
          const result = await showMessageBox(parent, interruptionDialog(active));
          return interruptionDecision(result.response);
        },
        shutdown: async () => {
          // Aborting a fetch destroys its socket while the server may still be
          // writing to it, and Node's read callback throws (from inside libuv,
          // so as an uncaught exception) when bytes land on a destroyed
          // socket. An app-owned runtime is stopped first: the server closes
          // its side, every stream ends with EOF, and the abort afterwards
          // finds nothing in flight. Only a runtime this app does not own
          // still has its streams cut while live. The ordering narrows the
          // window without closing it: the server's final bytes can still
          // land on a socket destroyed in the same poll pass, and faults.ts
          // tolerates that one Node-internal signature instead of recording
          // it as a crash.
          const ownsRuntime = gateway.getState().ownership === 'app-owned';
          if (ownsRuntime) {
            quitLog('stopping app-owned runtime');
            await gateway.shutdown();
            quitLog('runtime stopped; stopping streams');
          }
          stopStreams();
          accent.stop();
          // No update check or scheduled install may start during teardown.
          updates.stopAutomaticChecks();
          if (!ownsRuntime) {
            quitLog('streams stopped; releasing runtime');
            await gateway.shutdown();
          }
          quitLog('runtime shutdown complete');
        },
        quitApplication: () => {
          nativeCommands?.destroy();
          publishNativeCommandTestState(nativeCommands);
          app.quit();
        },
        exitApplication: () => {
          app.exit(0);
        },
        armHardExit: (deadlineMs) => {
          const childPid = gateway.ownedChildPid();
          armHardExitGuard({
            timeoutMs: deadlineMs,
            childPids: childPid === null ? [] : [childPid],
            log: quitLog,
          });
        },
        log: quitLog,
      },
      { testMode: testUserData !== null && !forceQuitDialogsInE2E },
    );

    nativeCommands = new NativeCommandController({
      app,
      showWindow: () => {
        showMainWindow();
      },
      route,
      quit: () => {
        void quitCoordinator.requestQuitDecision(quitInvoker());
      },
      startLocalRuntime: () => {
        showMainWindow();
        void startLocalRuntime();
      },
    });
    nativeCommands.install();
    publishNativeCommandTestState(nativeCommands);

    // The single add pipeline (probe → compat gate → token verify → persist),
    // shared verbatim by the Settings add-server IPC and connection-string
    // deep links.
    const remoteServerDeps: AddRemoteServerDeps = {
      fetchJson: (url, options) =>
        fetchJson(url, { ...options, maxResponseBytes: MAX_PROBE_RESPONSE_BYTES }),
      scanRegistry,
      knownServers: () => settings.get().servers,
      upsertRemoteEntry: (entry) => {
        settings.update({ servers: { upsertKnown: entry } });
        void refreshBackgroundState();
      },
      remoteTokens,
      registerSecret: (secret) => logBuffer.addSecret(secret),
      log: (line) => console.warn(`[agentico-servers] ${redactText(line)}`),
    };
    const performRemoteServerAdd = (
      request: RemoteServerAddRequest,
    ): Promise<RemoteServerAddResult> => addRemoteServer(request, remoteServerDeps);

    // A settings-targeted relaunch or deep link raises only the Settings
    // window — a hidden main window stays hidden. Anything else (including an
    // argv with no route at all) shows the main window as before. A
    // connection-string link carries the server's bearer token: it is consumed
    // here by the add pipeline and never logged or forwarded as a route event.
    const connectFromLink = (connectionString: string): Promise<AddServerLinkOutcome> =>
      addServerFromLink(connectionString, {
        addServer: performRemoteServerAdd,
        switchServer: (request) => gateway.switchServer(request),
        route,
        notify: (body) => {
          if (electronNotificationSink.isSupported()) {
            electronNotificationSink
              .create({ title: 'Agentico', body: redactText(body).slice(0, 180) })
              .show();
          }
        },
        log: (line) => console.warn(`[agentico-servers] ${redactText(line)}`),
      });

    const dispatchExternalRoute = (requestedRoute: ExternalRoute | null): void => {
      if (requestedRoute === null) {
        showMainWindow();
        return;
      }
      if (requestedRoute.kind === 'add-server') {
        void connectFromLink(requestedRoute.connectionString);
        return;
      }
      route(requestedRoute.event);
    };

    app.on('second-instance', (_event, argv) => {
      dispatchExternalRoute(routeFromArgv(argv));
    });

    // From here on links are dispatched live; the pre-ready buffer is drained
    // once below, at cold start.
    app.removeListener('open-url', bufferOpenUrl);
    app.on('open-url', (event, url) => {
      event.preventDefault();
      dispatchExternalRoute(routeFromUrl(url));
    });

    async function detectActiveWork(): Promise<ActiveWorkCheck> {
      const forced = forcedActiveWorkForE2E(featureLabels);
      if (forced !== null) {
        return forced;
      }
      return detectActiveWorkFrom({
        listFeatures: async () => {
          const list = await features.listFeatures();
          featureLabels = new Map(list.features.map((feature) => [feature.id, feature.name]));
          return list;
        },
        getFeature: (featureId) => features.getFeature(featureId),
        getSupervisorState: () => supervisor.getState(),
      });
    }

    // A main window whose close was already decided (nothing at risk, or
    // the listed edits explicitly discarded) closes on the next attempt.
    const approvedCloses = new WeakSet<BrowserWindow>();
    function handleWindowClose(event: ElectronEvent, window: BrowserWindow): void {
      if (quitCoordinator.shouldAllowClose() || approvedCloses.has(window)) return;
      event.preventDefault();
      if (shouldRequestQuitOnMainWindowClose(process.platform)) {
        // Linux: closing the main window is a full quit, through one decision.
        void quitCoordinator.requestQuitDecision(window);
        return;
      }
      // macOS: the app keeps running; only edits a recreated window would
      // not have are worth a question.
      void quitCoordinator.requestMainWindowClose(window).then((allowed) => {
        if (!allowed || window.isDestroyed()) return;
        approvedCloses.add(window);
        window.close();
      });
    }

    /**
     * The owned server's work for a quit decision: runs and Supervisor, plus
     * what Stop Work cannot stop — repository operations the server reports
     * (clones, uploads, origin checks) and uploads this process is sending.
     * An unreadable server activity count is an unknown, never zero.
     */
    async function detectQuitWork(): Promise<ActiveWorkCheck> {
      const uploading = uploads.inFlight;
      const forced = forcedActiveWorkForE2E(featureLabels);
      if (forced !== null) {
        return {
          ...forced,
          repositoryOperations: forcedRepositoryOperationsForE2E(),
          transfers: { clones: 0, uploads: uploading },
        };
      }
      const [work, repository] = await Promise.all([
        detectActiveWork(),
        serverUpdates.get().then(
          (state) =>
            state.activity === undefined || state.activity.detectionFailed
              ? null
              : state.activity.repository,
          () => null,
        ),
      ]);
      return {
        ...work,
        detectionFailed: work.detectionFailed || repository === null,
        repositoryOperations: repository ?? 0,
        transfers: { clones: 0, uploads: uploading },
      };
    }

    async function stopActiveWork(active: ActiveWorkCheck): Promise<StopWorkResult> {
      const forcedFailure = consumeForcedStopFailure(active, featureLabels);
      if (forcedFailure !== null) {
        return forcedFailure;
      }
      return stopActiveWorkWith(active, {
        stopFeature: async (featureId) => {
          await features.dispatchAction({ featureId, action: 'pause-stop' });
        },
        endSupervisor: async () => {
          await supervisor.end();
        },
        detectActiveWork,
        featureLabel: (featureId) => featureLabels.get(featureId) ?? `Feature ${featureId}`,
        describeStopFailure: safeStopReason,
      });
    }

    const updatePackageFormat = detectPackageFormat(process.platform, process.env, runtimeExecPath);
    const updateCleanupMarkerPath = path.join(
      app.getPath('userData'),
      'updates',
      'install-cleanup.json',
    );
    cleanupAppliedUpdate({
      currentVersion: app.getVersion(),
      execPath: runtimeExecPath,
      appImagePath: process.env.APPIMAGE ?? runtimeExecPath,
      cleanupMarkerPath: updateCleanupMarkerPath,
    });
    const updateFixturePath =
      testPackagedResources === null ? undefined : process.env.AGENTICO_UPDATE_FIXTURE;
    // Holds name the workspace the person knows, never a key or address.
    const workspaceLabel = (serverKey: string): string => {
      const known = settings.get().servers.known.find((item) => item.serverKey === serverKey);
      if (known?.name !== undefined && known.name !== null && known.name !== '') return known.name;
      return serverKey === DEFAULT_RUNTIME_ID ? 'Local runtime' : 'Another server';
    };
    // Whether a hold's owner can show it now, and whether Copy has text.
    const holdContext = (): HoldContext => {
      const settingsWindow = windows.peek('settings');
      return {
        mainWindowOpen: mainWindowOrNull() !== null,
        settingsWindowOpen: settingsWindow !== null && !settingsWindow.isDestroyed(),
        connectedServerKey: operationCheckServerKey(),
        copyText: (itemId) => retainedCopyText(sessionHandoff.peek(), itemId),
      };
    };
    // Return brings the owner forward on the draft's own destination.
    const returnToOwner = (item: DraftLossItem): void => {
      if (item.window === 'settings') {
        const settingsWindow = windows.peek('settings');
        if (settingsWindow !== null) raise(settingsWindow);
        return;
      }
      switch (item.kind) {
        case 'attention-answer':
          route({ target: 'attention' });
          return;
        case 'creation-form':
          route({ target: 'new-feature' });
          return;
        case 'review-edit':
          route(
            item.destinationFeatureId === undefined
              ? { target: 'home' }
              : { target: 'select-feature', featureId: item.destinationFeatureId },
          );
          return;
        default:
          route({ target: 'supervisor' });
      }
    };
    /**
     * One action on one listed hold, against a fresh capture: the draft must
     * still exist at the revision the person saw. Never installs; the state
     * returned lists whatever still holds the restart.
     */
    async function resolveUpdateDraftHold(
      request: UpdateDraftHoldActionRequest,
    ): Promise<UpdateHoldResolution> {
      const finish = async (
        outcome: UpdateHoldResolution['outcome'],
      ): Promise<UpdateHoldResolution> => ({ outcome, state: await updates.refreshDraftHolds() });
      let losses;
      try {
        losses = exitLosses(await draftCapture.capture());
      } catch {
        return finish('unavailable');
      }
      const item = losses.items.find((candidate) => candidate.id === request.holdId);
      if (item === undefined) return finish('gone');
      if (request.revision !== undefined && request.revision !== item.revision) {
        return finish('changed');
      }
      if (request.action === 'return') {
        if (holdFromLoss(item, holdContext()).reachable !== true) return finish('unavailable');
        returnToOwner(item);
        return finish('returned');
      }
      if (request.action === 'copy') {
        const text =
          item.window === 'main' ? retainedCopyText(sessionHandoff.peek(), item.id) : null;
        if (text === null) return finish('unavailable');
        try {
          clipboard.writeText(text);
          // Never claim a copy that did not land; the draft stays either way.
          if (clipboard.readText() !== text) return finish('copy-failed');
        } catch {
          return finish('copy-failed');
        }
        return finish('copied');
      }
      // Discard: individually confirmed in the pane, and only at its revision.
      if (request.revision === undefined || item.window !== 'main') return finish('unavailable');
      if (mainWindowOrNull() !== null) {
        const dropped = await draftCapture.discard(item.id, request.revision);
        return finish(dropped === null ? 'unavailable' : dropped ? 'discarded' : 'changed');
      }
      const result = await discardRetainedDraft(sessionHandoff.peek(), item.id, request.revision);
      if (result.outcome === 'discarded') sessionHandoff.replaceRetained(result.handoff);
      return finish(result.outcome);
    }
    const updates = new UpdateCoordinator({
      currentVersion: app.getVersion(),
      isPackaged: isPackagedRuntime,
      packageFormat: updatePackageFormat,
      canInstallInApp: detectCanInstallInApp(updatePackageFormat, process.env, runtimeExecPath),
      userDataDir: app.getPath('userData'),
      diagnostics,
      ...(updateFixturePath === undefined
        ? {}
        : {
            fetch: createUpdateFixtureFetch(updateFixturePath),
            releasePublicKey: FIXTURE_RELEASE_PUBLIC_KEY,
          }),
      onStateChanged: () => broadcastAppEvent({ type: 'invalidated', kind: 'updates.changed' }),
      // A desktop restart only touches the app-owned runtime: an external
      // server's work is never read, waited for or stopped from here.
      detectActiveWork: async () => {
        const connection = gateway.getState();
        if (connection.status !== 'ready') {
          return { ...UNREAD_DESKTOP_ACTIVITY, runtime: 'unknown' as const };
        }
        if (connection.ownership === 'external') {
          return gateway.hasOwnedChild()
            ? {
                ...UNREAD_DESKTOP_ACTIVITY,
                detectionFailed: false,
                runtime: 'background-bundled' as const,
              }
            : { ...UNREAD_DESKTOP_ACTIVITY, detectionFailed: false, runtime: 'external' as const };
        }
        const active = await detectActiveWork();
        const protectedOperations = await serverUpdates.get().then(
          (state) =>
            state.activity === undefined || state.activity.detectionFailed
              ? null
              : // Held admissions include stoppable feature work; the server
                // itself refuses those in protected categories.
                state.activity.repository,
          () => null,
        );
        return {
          featureCount: active.featureIds.length,
          supervisorActive: active.supervisorActive,
          supervisorWaiting: active.supervisorWaiting,
          detectionFailed: active.detectionFailed || protectedOperations === null,
          runtime: 'app-owned' as const,
          protectedOperations: protectedOperations ?? 0,
        };
      },
      // The same capture as quit: each window's last edit, both windows and
      // retained workspaces. A window that did not answer is an incomplete
      // check (a rejection), which holds the restart.
      detectDraftHolds: async () => {
        const losses = exitLosses(await draftCapture.capture());
        if (losses.unchecked.length > 0) {
          throw new Error(`unchecked windows: ${losses.unchecked.join(', ')}`);
        }
        const context = holdContext();
        return losses.items.map((item) => holdFromLoss(item, context));
      },
      stopActiveWork: async () => {
        const result = await stopActiveWork(await detectActiveWork());
        return {
          stopped: result.unresolved.length === 0,
          ...(result.unresolved.length === 0
            ? {}
            : {
                message: result.unresolved
                  .slice(0, 3)
                  .map((item) => `${item.label}: ${item.reason}`)
                  .join('\n'),
              }),
        };
      },
      endWaitingSupervisor: async () => {
        const result = await endWaitingSupervisorWith({
          endSupervisor: async () => {
            await supervisor.end();
          },
          detectActiveWork,
          describeStopFailure: safeStopReason,
        });
        return result.ended ? { ended: true } : { ended: false, message: result.reason };
      },
      restart: async (update) => {
        // The update's own exit, never the ordinary quit: no dialog or
        // override can approve it, and it is refused (bundle untouched, no
        // relaunch queued) for unsent work, unknown or running owned work, a
        // bundled server behind another connection, or an ordinary quit
        // already deciding. Once approved, shutdown has run; the swap below
        // is safe to run synchronously because the installer's execFileSync
        // calls block this process's only event loop, so Electron's own quit
        // machinery cannot tear the process down mid-swap.
        const exit = await quitCoordinator.requestUpdateExit();
        if (!exit.approved) {
          throw new UpdateRestartPostponedError(exit.reason);
        }
        // Packaged journeys normally use a tiny signed fixture instead of a
        // native DMG/AppImage. The installer itself is covered against real
        // filesystem swaps; opt into the native path for the dedicated
        // end-to-end install journey only.
        if (updateFixturePath === undefined || process.env.AGENTICO_E2E_APPLY_UPDATE === '1') {
          await applyVerifiedUpdate(update, {
            execPath: runtimeExecPath,
            appImagePath: process.env.APPIMAGE ?? runtimeExecPath,
            cleanupMarkerPath: updateCleanupMarkerPath,
          });
        }
        relaunchUpdatedApplication(
          update,
          (options) => app.relaunch(options),
          process.env.APPIMAGE ?? runtimeExecPath,
        );
      },
    });

    async function refreshBackgroundState(): Promise<void> {
      const state = gateway.getState();
      const serverKey = state.serverKey ?? DEFAULT_RUNTIME_ID;
      if (state.status !== 'ready') {
        nativeCommands?.update({
          ...attentionCounts.notReady(serverKey),
          supervisorGrade: 'idle',
        });
        publishNativeCommandTestState(nativeCommands);
        return;
      }
      const operation = attentionCounts.begin(serverKey);
      // Notifications are judged against the connection this read began on.
      const generation = gateway.connectionGeneration;
      // Only the attention read decides the count's trust: the feature list
      // and supervisor reads degrade on their own.
      const [read, list, supervisorStatusGrade] = await Promise.all([
        attention.getSnapshot().then(
          (snapshot) => ({ ok: true as const, snapshot }),
          () => ({ ok: false as const }),
        ),
        features.listFeatures().catch(() => ({ features: [], warnings: [] }) as FeaturesListResult),
        supervisor
          .getState()
          .then((state) => supervisorGrade(state.lifecycle))
          .catch(() => 'idle' as const),
      ]);
      const currentServerKey = gateway.getState().serverKey ?? DEFAULT_RUNTIME_ID;
      const attentionStatus = read.ok
        ? attentionCounts.succeed(
            operation,
            actionableAttentionCount(read.snapshot.items),
            currentServerKey,
          )
        : attentionCounts.fail(operation, currentServerKey);
      // A newer read already landed, or the server changed underneath.
      if (attentionStatus === null) return;
      if (read.ok) {
        featureLabels = new Map(list.features.map((feature) => [feature.id, feature.name]));
        // A read that outlived its connection (a reconnect or switch, even
        // to the same server) never alerts or clears history.
        if (gateway.connectionGeneration === generation && currentServerKey === serverKey) {
          const labels = featureLabels;
          notifications.update(read.snapshot, {
            serverKey,
            generation,
            previewEnabled: settings.get().notifications.previewEnabled,
            featureLabel: (featureId) => labels.get(featureId) ?? 'Untitled feature',
          });
        }
      }
      nativeCommands?.update({ ...attentionStatus, supervisorGrade: supervisorStatusGrade });
      publishNativeCommandTestState(nativeCommands);
      if (read.ok) {
        await updates.reconcileScheduledInstall().catch(() => undefined);
      }
    }
    if (testUserData !== null) {
      const global = globalThis as typeof globalThis & {
        __agenticoRefreshBackgroundState?: () => void;
        __agenticoResetAttentionNotificationDelivery?: () => void;
        __agenticoSetMainWindowAttentionFocusOverride?: (focused: boolean) => void;
      };
      global.__agenticoRefreshBackgroundState = () => {
        mainWindowFocus.setFocused(false);
        void refreshBackgroundState();
      };
      // Packaged journeys share one Linux display across workers. Let tests
      // pin the notification-facing focus signal so another app window's
      // ambient focus event cannot rewrite the scenario under assertion.
      global.__agenticoSetMainWindowAttentionFocusOverride = (focused) => {
        mainWindowFocus.setOverride(focused);
      };
      // A seeded item may be observed before a journey installs its capture
      // sink. Clearing the snapshot resets delivery memory without exposing
      // mutable coordinator internals or affecting production startup.
      global.__agenticoResetAttentionNotificationDelivery = () => {
        supervisorNotifications.reset();
        notifications.reset();
      };
    }

    // Main-process SSE consumption: runs only while the gateway is ready and
    // forwards schema-validated invalidation metadata to the app window.
    const eventSupervisor = new EventStreamSupervisor({
      source: gateway,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => console.warn(`[agentico-events] ${line}`),
      onStale: () => gateway.handleGlobalStreamStale(),
      onPush: (event) => {
        broadcastAppEvent(event);
        void refreshBackgroundState();
        if (event.type === 'invalidated' && event.kind === 'update.updated') {
          void serverUpdates.refresh().then(() => serverList.notifyConnectionChanged());
        }
      },
    });
    // The supervisor conversation stream runs beside the global stream while
    // the gateway is ready, pushing validated records, deltas, state, and
    // pending requests to every window.
    const supervisorStream = new SupervisorStreamRunner({
      source: gateway,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => console.warn(`[agentico-supervisor-events] ${line}`),
      onPush: (event) => {
        for (const window of windows.all()) {
          if (!window.isDestroyed()) {
            window.webContents.send(IPC_EVENTS.supervisorEvent, event);
          }
        }
        // A new supervisor permission or question changes the badge counts
        // (and notifies at once through the attention path), a lifecycle
        // change moves the tray and a waiting install, and a completed turn
        // arms the turn-end settle.
        forwardSupervisorEvent(event, {
          turnEnd: supervisorNotifications,
          refreshAttention: () => void refreshBackgroundState(),
        });
      },
    });
    stopStreams = () => {
      attentionClicks.cancel();
      eventSupervisor.stop();
      supervisorStream.stop();
      sessions.cancelAll();
      serverList.dispose();
    };
    // The stream cursor is scoped to the attached server's identity: a server
    // switch starts a fresh (seq, epoch) space, while same-server reconnects
    // keep replaying only missed events.
    let streamServerKey: string | null = null;
    // Review drafts saved before the serverKey identity existed carry the
    // global runtime.selection as their runtimeId; the first ready connection
    // re-keys them to the connecting server's identity. Drafts belonging to a
    // different identity are never touched.
    let legacyDraftsRekeyed = false;
    // The renderer's focus flag is re-sent once per entry into ready, so a
    // shell mounting against a freshly attached server starts from the
    // current value rather than whatever it last heard.
    let focusPublishedForReady = false;
    gateway.subscribe((state) => {
      attentionClicks.connectionChanged();
      if (state.status === 'ready') {
        if (!focusPublishedForReady) {
          focusPublishedForReady = true;
          mainWindowFocus.emit();
        }
        const key = state.serverKey ?? null;
        if (key !== streamServerKey) {
          eventSupervisor.resetCursor();
          supervisorStream.resetCursor();
          supervisorNotifications.reset();
          streamServerKey = key;
        }
        if (!legacyDraftsRekeyed && key !== null) {
          legacyDraftsRekeyed = true;
          const selection = settings.get().runtime.selection;
          const legacyIds = [
            ...new Set([selection ?? DEFAULT_RUNTIME_ID, DEFAULT_RUNTIME_ID]),
          ].filter((id) => id !== key);
          if (legacyIds.length > 0) {
            localDrafts.rekeyRuntimeIds(key, legacyIds);
          }
        }
        eventSupervisor.start();
        supervisorStream.start();
        updates.startAutomaticChecks();
        void refreshBackgroundState();
      } else {
        focusPublishedForReady = false;
        supervisorNotifications.reset();
        eventSupervisor.stop();
        supervisorStream.stop();
        sessions.cancelAll();
        nativeCommands?.update({
          ...attentionCounts.notReady(state.serverKey ?? DEFAULT_RUNTIME_ID),
          supervisorGrade: 'idle',
        });
        publishNativeCommandTestState(nativeCommands);
      }
      if (state.status === 'launch-failed' || state.status === 'crashed') {
        // The gateway folds the launch command context and bounded log tail
        // into the canonical error's diagnostics string.
        diagnostics.record('server', 'error', state.detail, state.error.diagnostics);
        if (state.status === 'crashed') {
          diagnostics.recordCrash({
            processRole: 'server',
            category: state.detail,
            context: state.error.diagnostics,
          });
        }
      }
    });
    app.on('before-quit', (event) => {
      if (quitCoordinator.shouldAllowClose()) {
        return;
      }
      event.preventDefault();
      void quitCoordinator.requestQuitDecision(quitInvoker());
    });

    // The main window's session history and view positions, handed across
    // reloads and window recreation; in memory only, main window only.
    const sessionHandoff = new SessionHandoffStore({
      isMainWindowSender: (senderId) => {
        const main = windows.peek('main');
        return main !== null && !main.isDestroyed() && main.webContents.id === senderId;
      },
    });
    // Settings › Advanced: canonical folder comparison, the activation-time
    // idle recheck and the single restart cycle all live here in main.
    const runtimeFolder = new RuntimeFolderCoordinator({
      getSelection: () => settings.get().runtime.selection,
      setSelection: (selection) => {
        settings.update({ runtime: { selection } });
      },
      resolve: (selection) => selectRuntime(selection),
      connection: () => gateway.getState(),
      ownedRuntimeDir: () =>
        gateway.hasOwnedChild() ? gateway.getBundledRuntime().runtimeDir : null,
      listSessions: () => sessions.list(),
      detectActiveWork,
      connectionGeneration: () => gateway.connectionGeneration,
      listClones: () => clones.listCloneOperations(),
      restart: () => gateway.restart(),
      log: (line) => console.warn(`[agentico-runtime] ${redactText(line)}`),
    });
    const services: IpcServices = {
      getConnectionStatus: () => gateway.getState(),
      retryConnection,
      restartConnection: () => gateway.restart(),
      chooseConnectionServer: (request) => startupLink.chooseServer(request),
      switchConnectionServer: (request) => startupLink.switchServer(request),
      startLocalRuntime,
      listServers: () => serverList.list(),
      probeServers: (request) => serverList.setOpen(request.open),
      addRemoteServer: performRemoteServerAdd,
      removeServer: (request) =>
        removeKnownServer(request, {
          knownServers: () => settings.get().servers,
          removeRemoteToken: (serverKey) => remoteTokens.remove(serverKey),
          removeKnownEntry: (serverKey) => {
            const lastUsed = settings.get().servers.lastUsed;
            settings.update({
              servers: {
                removeKnown: serverKey,
                // A last-used pointer at the removed server must die with it
                // before the teardown re-runs the startup selection flow.
                ...(lastUsed === serverKey ? { lastUsed: null } : {}),
              },
            });
            void refreshBackgroundState();
          },
          disconnectServer: (disconnectRequest) => gateway.disconnectServer(disconnectRequest),
          log: (line) => console.warn(`[agentico-servers] ${redactText(line)}`),
        }),
      getServerTokenStatus: (request) =>
        serverTokenStatus(request, {
          knownServers: () => settings.get().servers,
          loadRemoteToken: (serverKey) => remoteTokens.load(serverKey),
        }),
      renewRemoteServer: (request) => renewRemoteServer(request, remoteServerDeps),
      getRuntimeFolderStatus: () => runtimeFolder.status(),
      setRuntimeFolder: (request) => {
        const result = runtimeFolder.set(request.path);
        if (result.changed) void refreshBackgroundState();
        return result;
      },
      checkRuntimeRestart: (request) => runtimeFolder.check(request),
      applyRuntimeRestart: (request) => runtimeFolder.apply(request),
      getSettings: () => settings.get(),
      updateSettings: (patch) => {
        const next = settings.update(patch);
        void refreshBackgroundState();
        if (patch.notifications !== undefined) {
          // The producer reads the stored flag on each alert; this keeps
          // every window's copy of it in step.
          broadcastAppEvent({
            type: 'notifications',
            previewEnabled: next.notifications.previewEnabled,
          });
        }
        return next;
      },
      openSettingsWindow: (request) => ({
        opened: openSettingsWindow(request.section ?? null, request.focus ?? null),
      }),
      getThemePreference: () => theme.getInfo(),
      setThemePreference: (preference) => {
        let info: ThemeInfo;
        try {
          info = theme.setPreference(preference);
        } catch (err) {
          // Nothing was applied; every window settles on the stored choice.
          broadcastAppEvent({ type: 'theme', ...theme.getInfo() });
          throw err;
        }
        // The renderer's own sync event cannot cross a window boundary, so
        // the resolved theme is fanned out here: a theme picked in Settings
        // restyles the main window live, and vice versa.
        broadcastAppEvent({ type: 'theme', ...info });
        return info;
      },
      getRuntimeReadiness: () => setup.getRuntimeReadiness(),
      refreshRuntimeReadiness: () => setup.refreshRuntimeReadiness(),
      getReadiness: () => setup.getReadiness(),
      refreshReadiness: () => setup.refreshReadiness(),
      pickWorkspaceDirectory: (senderId) => setup.pickWorkspaceDirectory(senderId),
      addWorkspaceRoot: (rootPath) => setup.addWorkspaceRoot(rootPath),
      removeWorkspaceRoot: (rootPath) => setup.removeWorkspaceRoot(rootPath),
      reorderWorkspaceRoots: (paths) => setup.reorderWorkspaceRoots(paths),
      initRepository: (request) => setup.initRepository(request),
      startClone: (request) => clones.startClone(request),
      getCloneOperation: (operationId) => clones.getCloneOperation(operationId),
      listCloneOperations: () => clones.listCloneOperations(),
      cancelCloneOperation: (operationId) => clones.cancelCloneOperation(operationId),
      retryCloneCleanup: (operationId) => clones.retryCloneCleanup(operationId),
      retryCloneOperation: (operationId) => clones.retryCloneOperation(operationId),
      createRepository: (request) => creates.createRepository(request),
      initializeRepository: (request) => initializes.initializeRepository(request),
      listRepositories: () => setup.listRepositories(),
      listFeatures: () => features.listFeatures(),
      getFeature: (featureId) => features.getFeature(featureId),
      createFeature: (input) => features.createFeature(input),
      dispatchFeatureSetup: (featureId) => features.dispatchSetup(featureId),
      dispatchFeatureAction: async (request) => {
        const result = await features.dispatchAction(request);
        void updates.reconcileScheduledInstall();
        return result;
      },
      getAttention: () => attention.getSnapshot(),
      answerPermission: (request) => attention.answerPermission(request),
      answerQuestions: (request) => attention.answerQuestions(request),
      sendHelp: (request) => attention.sendHelp(request),
      listSessions: () => sessions.list(),
      getSession: (sessionId) => sessions.get(sessionId),
      getSessionTranscript: (request) => sessions.transcript(request),
      openSessionOutput: (request, emit) => sessions.subscribe(request, emit),
      cancelSessionOutput: (subscriptionId) => sessions.cancel(subscriptionId),
      getSupervisorState: () => supervisor.getState(),
      updateSupervisorSettings: (request) => supervisor.updateSettings(request),
      cancelSupervisorPendingChange: (request) => supervisor.cancelPendingChange(request),
      dismissSupervisorPersistFailure: () => supervisor.dismissPersistFailure(),
      getSupervisorTranscript: (request) => supervisor.getTranscript(request),
      sendSupervisorMessage: async (request) => {
        const result = await supervisor.sendMessage(request);
        void updates.refreshActiveWorkSummary();
        return result;
      },
      interruptSupervisor: () => supervisor.interrupt(),
      endSupervisor: async () => {
        const result = await supervisor.end();
        void updates.reconcileScheduledInstall();
        return result;
      },
      resetSupervisor: async () => {
        const result = await supervisor.reset();
        void updates.reconcileScheduledInstall();
        return result;
      },
      getCreationDefaults: () => features.creationDefaults(),
      inspectRepositorySources: (request) => features.inspectRepositorySources(request),
      checkRepositoryOriginStatus: (request) => features.checkRepositoryOriginStatus(request),
      updateRepositorySource: (request) => features.updateRepositorySource(request),
      reconcileSourceUpdate: (request) => features.reconcileSourceUpdate(request),
      pickCreationFiles: (senderId, kind) => creationFiles.pickFiles(kind, senderId),
      uploadCreationFiles: (kind, paths) => uploads.stageFiles(kind, paths),
      readClipboardImage,
      searchCreationFiles: (request) => creationFiles.search(request),
      cancelCreationFileSearch: (requestId) => creationFiles.cancelSearch(requestId),
      loadLocalReviewDraft: (request) => localDrafts.load(request),
      saveLocalReviewDraft: (request) => localDrafts.save(request),
      discardLocalReviewDraft: (request) => localDrafts.discard(request),
      listOperationChecks: (serverKey) => operationChecks.list(serverKey),
      recordOperationCheck: (request) => operationChecks.record(request),
      updateOperationCheck: (request) => operationChecks.update(request),
      clearOperationCheck: (request) => operationChecks.clear(request),
      listPublishLocks: (serverKey) => operationChecks.listPublishLocks(serverKey),
      lockPublish: (request) => operationChecks.lockPublish(request),
      readReview: async (request) => toReviewSession(await reviews.read(request.featureId)),
      openReview: async (request) => toReviewSession(await reviews.open(request.featureId)),
      saveReview: async (request) => {
        const result = await reviews.save(request);
        return result.type === 'conflict'
          ? result
          : { type: 'saved' as const, session: toReviewSession(result.session) };
      },
      validateReview: async (request) => {
        const result = await reviews.validate(request);
        return {
          applicable: result.applicable,
          valid: result.valid,
          revision: result.revision,
          findings: result.findings.map((finding) => ({
            code: finding.code,
            message: finding.message,
          })),
        };
      },
      decideReview: async (request) => {
        const result = await reviews.decide(request);
        return result.type === 'conflict'
          ? result
          : { type: 'saved' as const, result: result.session.result };
      },
      readLook: (request) => look.read(request),
      readLookImage: (request) => look.readImage(request),
      decideLook: (request) => look.decide(request),
      getFeatureConfig: (featureId) => configService.getFeatureConfig(featureId),
      updateFeatureConfig: (request) => configService.updateFeatureConfig(request),
      getWorkspaceDefaults: () => configService.getWorkspaceDefaults(),
      updateWorkspaceDefaults: (defaults) => configService.updateWorkspaceDefaults(defaults),
      getModelCatalogue: () => configService.getModelCatalogue(),
      readFeatureConfigTarget: (request) => configService.readFeatureConfigTarget(request),
      saveFeatureConfigTarget: async (request) => {
        const outcome = await configService.saveFeatureConfigTarget(request);
        // Other windows' editors and creation reviews revalidate on this.
        if (outcome.outcome === 'saved' || outcome.outcome === 'mismatch') {
          broadcastAppEvent({
            type: 'invalidated',
            kind: 'config.updated',
            resourceType: 'feature',
            featureId: request.featureId,
          });
        }
        return outcome;
      },
      readWorkspaceDefaultsTarget: () => configService.readWorkspaceDefaultsTarget(),
      saveWorkspaceDefaultsTarget: async (request) => {
        const outcome = await configService.saveWorkspaceDefaultsTarget(request);
        if (outcome.outcome === 'saved' || outcome.outcome === 'mismatch') {
          broadcastAppEvent({
            type: 'invalidated',
            kind: 'config.updated',
            resourceType: 'runtime',
          });
        }
        return outcome;
      },
      refreshProviderModels: async (provider) => {
        const result = await setup.recheckProvider(provider, (name) =>
          configService.refreshProviderModels(name),
        );
        // The server emits no event for a recheck; this one lets every
        // window re-read readiness and model options for the same server.
        broadcastAppEvent({ type: 'invalidated', kind: 'config.providers.rechecked' });
        return result;
      },
      listRuns: (request) => runHistory.listRuns(request),
      getRun: (request) => runHistory.getRun(request),
      listRunSessions: (request) => runHistory.listRunSessions(request),
      getLivePreview: (featureId) => runHistory.getLivePreview(featureId),
      listRunArtifacts: (request) => runHistory.listRunArtifacts(request),
      listRunLogs: (request) => runHistory.listRunLogs(request),
      getRunArtifactContent: (request) => runHistory.getRunArtifactContent(request),
      getRunLogContent: (request) => runHistory.getRunLogContent(request),
      getRewindPreview: (request) => runHistory.getRewindPreview(request),
      executeRewind: (request) => runHistory.executeRewind(request),
      launchRebaseChild: (request) => features.launchRebaseChild(request),
      launchRefactorChild: (request) => features.launchRefactorChild(request),
      discardRefactorChild: (request) => features.discardRefactorChild(request),
      fetchReviewFeedback: (request) => features.fetchReviewFeedback(request),
      updateReviewFeedbackSelection: (request) => features.updateReviewFeedbackSelection(request),
      launchReviewFeedbackChild: (request) => features.launchReviewFeedbackChild(request),
      deleteFeatureCascade: (request) => features.deleteFeatureCascade(request),
      scanRecovery: () => recovery.scan(),
      executeRecovery: (request) => recovery.execute(request),
      readRecoveryLog: (request) => recovery.readLog(request),
      bulkPreview: () => bulk.preview(),
      getUpdates: () => updates.refreshActiveWorkSummary(),
      checkForUpdates: () => updates.checkNow(),
      installUpdateWhenIdle: () => updates.installWhenIdle(),
      installUpdateNow: (request) => updates.installNow(request),
      restartToUpdate: () => updates.restartToUpdate(),
      cancelScheduledUpdate: () => updates.cancelScheduledInstall(),
      getServerUpdate: () => serverUpdates.get(),
      checkServerUpdate: () => serverUpdates.check(),
      installServerUpdate: (request) =>
        serverUpdates.install(request).finally(() => serverList.notifyConnectionChanged()),
      cancelServerUpdate: (request) =>
        serverUpdates.cancel(request).finally(() => serverList.notifyConnectionChanged()),
      getDiagnostics: () => diagnostics.snapshot(),
      revealDiagnostics: () =>
        revealDiagnosticsFolder(diagnostics, (folder) => shell.openPath(folder)),
      clearDiagnostics: () => diagnostics.clear(),
      preflightCompletion: (request) => completion.preflightCompletion(request),
      getRepositoryDiff: (request) => completion.getRepositoryDiff(request),
      generatePublishDescription: (request) =>
        features.generatePublishDescription(request.featureId, request.repos ?? []),
      openExternal: (request) => completion.openExternal(request),
      revealPath: (request) => completion.revealPath(request),
      writeClipboardText: (text) => completion.writeClipboardText(text),
      // The native menu bar's only source of renderer-owned state. Coarse and
      // push-on-change: the controller itself drops an unchanged summary.
      publishUiState: (state) => {
        const changed = nativeCommands?.updateUiState(state) ?? false;
        if (changed) {
          publishNativeCommandTestState(nativeCommands);
        }
        return { accepted: true };
      },
      getSessionHandoff: (senderId) => sessionHandoff.read(senderId),
      replaceSessionHandoff: (senderId, handoff) => sessionHandoff.replace(senderId, handoff),
      setAttentionClickReadiness: (senderId, request) => {
        if (!isMainWindowSender(senderId)) return { accepted: false };
        attentionClicks.setReady(senderId, request.ready);
        return { accepted: true };
      },
      acknowledgeAttentionClick: (senderId, request) =>
        isMainWindowSender(senderId)
          ? attentionClicks.acknowledge(senderId, request.clickId)
          : { accepted: false },
      checkAttentionClick: (senderId, request) =>
        isMainWindowSender(senderId)
          ? attentionClicks.check(senderId, request.clickId)
          : { status: 'expired' as const },
      // Settings says its unsaved forms changed: a waiting install or a
      // listed hold reads them again through a fresh capture.
      reportDraftHolds: (senderId) => {
        if (!isSettingsWindowSender(senderId)) return { accepted: false };
        void updates.reconcileScheduledInstall();
        void updates.refreshDraftHolds();
        return { accepted: true };
      },
      completeDraftCapture: (senderId, report) => draftCapture.complete(senderId, report),
      resolveUpdateDraftHold: (request) => resolveUpdateDraftHold(request),
      publishSettingsBlocking: (senderId, request) => {
        if (!isSettingsWindowSender(senderId)) return { accepted: false };
        settingsBlocking = request.blocking;
        return { accepted: true };
      },
      takeSettingsWindowRequest: (senderId) => ({
        request: isSettingsWindowSender(senderId) ? openSettingsWindow.takeRequest() : null,
      }),
    };
    registerIpcHandlers(ipcMain, trusted, services);

    // Resolved before the window exists so ready-to-show already knows
    // whether this launch attaches to a linked server instead of starting
    // the standard selection.
    const initialRoute = initialExternalRoute(process.argv, bufferedOpenUrls.splice(0));
    if (initialRoute?.kind === 'add-server') {
      startupLink.setColdStartLink(initialRoute.connectionString);
    }
    showMainWindow();
    if (initialRoute !== null && initialRoute.kind !== 'add-server') {
      dispatchExternalRoute(initialRoute);
    }

    app.on('activate', () => {
      showMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

function publishNativeCommandTestState(nativeCommands: NativeCommandController | null): void {
  if (testUserData === null) {
    return;
  }
  const global = globalThis as typeof globalThis & {
    __agenticoNativeCommandState?: NativeCommandSnapshot;
  };
  global.__agenticoNativeCommandState = nativeCommands?.snapshot() ?? {
    attentionCount: 0,
    attentionState: 'unknown',
    supervisorGrade: 'idle',
    trayInstalled: false,
    trayFallbackActive: true,
    trayDot: 'none',
    platform: process.platform,
    uiState: disabledMainWindowUiState(),
    menuRevision: 0,
  };
}

function publishMainWindowFocusTestState(focused: boolean): void {
  if (testUserData === null) {
    return;
  }
  const global = globalThis as typeof globalThis & {
    __agenticoMainWindowFocusState?: { focused: boolean };
  };
  global.__agenticoMainWindowFocusState = { focused };
}

function consumeForcedStopFailure(
  active: ActiveWorkCheck,
  featureLabels: ReadonlyMap<string, string>,
): StopWorkResult | null {
  if (testUserData === null) {
    return null;
  }
  const global = globalThis as typeof globalThis & {
    __agenticoForceStopFailureCount?: number;
  };
  const remaining = global.__agenticoForceStopFailureCount ?? 0;
  if (remaining <= 0) {
    return null;
  }
  global.__agenticoForceStopFailureCount = remaining - 1;
  const unresolved: UnresolvedWorkItem[] = active.featureIds.map((featureId) => ({
    kind: 'feature',
    id: featureId,
    label: featureLabels.get(featureId) ?? `Feature ${featureId}`,
    reason: 'Packaged E2E forced one unresolved stop outcome.',
  }));
  if (active.supervisorActive) {
    unresolved.push({
      kind: 'supervisor',
      id: SUPERVISOR_UNRESOLVED_ID,
      label: SUPERVISOR_UNRESOLVED_LABEL,
      reason: 'Packaged E2E forced one unresolved stop outcome.',
    });
  }
  if (active.detectionFailed || unresolved.length === 0) {
    unresolved.push({
      kind: 'detection',
      id: 'active-work-detection',
      label: 'Active work check',
      reason: 'Packaged E2E forced one unresolved stop outcome.',
    });
  }
  return { unresolved };
}

function forcedActiveWorkForE2E(featureLabels: Map<string, string>): ActiveWorkCheck | null {
  if (testUserData === null) {
    return null;
  }
  const global = globalThis as typeof globalThis & {
    __agenticoForcedActiveWork?: {
      featureIds?: string[];
      featureLabels?: Record<string, string>;
      supervisorActive?: boolean;
      supervisorWaiting?: boolean;
      detectionFailed?: boolean;
    };
  };
  const forced = global.__agenticoForcedActiveWork;
  if (forced === undefined) {
    return null;
  }
  for (const [id, label] of Object.entries(forced.featureLabels ?? {})) {
    featureLabels.set(id, label);
  }
  return {
    featureIds: forced.featureIds ?? [],
    supervisorActive: (forced.supervisorActive ?? false) || (forced.supervisorWaiting ?? false),
    supervisorWaiting: forced.supervisorWaiting ?? false,
    detectionFailed: forced.detectionFailed ?? false,
  };
}

/** Packaged journeys: repository operations a forced quit check reports. */
function forcedRepositoryOperationsForE2E(): number {
  const global = globalThis as typeof globalThis & {
    __agenticoForcedActiveWork?: { repositoryOperations?: number };
  };
  return global.__agenticoForcedActiveWork?.repositoryOperations ?? 0;
}

function safeStopReason(error: unknown): string {
  const canonical = toCanonicalError(error, 'E_STOP_FAILED');
  const hint = canonical.remediation?.hint;
  return hint === undefined ? canonical.summary : `${canonical.summary} ${hint}`;
}

function activeWorkDecision(response: number): ActiveWorkDecision {
  if (response === 0) return 'keep-running';
  if (response === 1) return 'stop-and-quit';
  return 'cancel';
}

function stopFailureDecision(response: number): StopFailureDecision {
  if (response === 0) return 'retry';
  if (response === 1) return 'quit-anyway';
  return 'cancel';
}

/**
 * Native dialogs the app has open. A notification click never moves the
 * main window or its renderer while one owns it.
 */
let openNativeModals = 0;

async function withNativeModal<T>(show: () => Promise<T>): Promise<T> {
  openNativeModals += 1;
  try {
    return await show();
  } finally {
    openNativeModals -= 1;
  }
}

async function showMessageBox(
  parent: BrowserWindow | null,
  options: QuitDialogOptions,
): Promise<MessageBoxReturnValue> {
  // A sheet on a hidden or minimized window would be invisible; such a
  // decision (from the tray or Dock) opens as a free-standing dialog.
  const sheet =
    parent !== null && !parent.isDestroyed() && parent.isVisible() && !parent.isMinimized();
  return withNativeModal(() =>
    sheet ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
  );
}

function toReviewSession(session: {
  feature_id: string;
  review_id: string;
  review_mode: string;
  target_phase: string;
  run_number: number;
  artifact_id: string;
  text: string;
  draft_revision: string;
  source_revision: string;
  can_iterate: boolean;
}) {
  return {
    featureId: session.feature_id,
    reviewId: session.review_id,
    reviewMode: session.review_mode,
    targetPhase: session.target_phase,
    runNumber: session.run_number,
    artifactId: session.artifact_id,
    text: session.text,
    draftRevision: session.draft_revision,
    sourceRevision: session.source_revision,
    canIterate: session.can_iterate,
  };
}
