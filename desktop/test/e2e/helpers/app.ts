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
 * Launch/teardown plumbing for the packaged app under Playwright. Every
 * launch records a trace; teardown stops the trace, closes the app through
 * the normal quit path, and asserts the app process actually exited. On
 * evidence runs (AGENTICO_E2E_EVIDENCE_DIR set) the trace is full
 * (screenshots + DOM snapshots), always saved, and copied to the evidence
 * directory; otherwise it is snapshot-only and saved only when the test
 * failed.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { _electron as electron, expect } from '@playwright/test';
import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test';
import { packagedAppAsar, packagedExecutable, packagedResourcesDir } from './packaged';
import { captureProcessDiagnostics, killProcessTree, worldProcessPIDs } from './processes';
import { minimalEnv, waitFor, type JourneyWorld } from './world';

export interface AppHandle {
  app: ElectronApplication;
  appProcess: ChildProcess;
  page: Page;
  /**
   * The main window's webContents id, recorded while it was the only window.
   * `BrowserWindow.getAllWindows()` is not in creation order, so this is how
   * main-process helpers tell the main window from the Settings window.
   */
  mainWebContentsId: number;
  /** Combined stdout+stderr of the app process (redacted logs, gateway notes). */
  logs: string[];
  world: JourneyWorld;
  traceName: string;
  testInfo: TestInfo;
  closed: boolean;
}

export interface LaunchOptions {
  /** Launch a different executable (e.g. a copy in a read-only root). */
  executablePath?: string;
  /** Trace zip base name; defaults to the journey file name. */
  traceName?: string;
  /** Narrow per-journey environment additions, merged onto the hermetic base. */
  env?: Record<string, string>;
  /**
   * Extra argv after the app entry — e.g. an `agentico://` URL, which is how
   * the OS hands a protocol launch to the app on Windows and Linux.
   */
  args?: string[];
}

export interface CreateFeatureOptions {
  name: string;
  description?: string;
  repoPatterns: RegExp[];
  waitForReady?: boolean;
  /** Runs on the opened Describe step, before any repository is selected. */
  beforeRepoSelect?(): void | Promise<void>;
  beforeSubmit?(): void | Promise<void>;
}

export interface ListRowOptions {
  exact?: boolean;
  timeout?: number;
}

/**
 * A feature list row, made reachable first. A document review or multi-file
 * comparison tucks the list away when the window lacks room for both (review
 * space: the default 1080 px window does), so when the row is hidden the
 * toolbar's list toggle opens it — the temporary drawer during a review,
 * which closes once a row is chosen.
 */
export async function reachListRow(
  page: Page,
  name: string | RegExp,
  { exact, timeout = 30_000 }: ListRowOptions = {},
): Promise<Locator> {
  const row = page
    .locator('#feature-sidebar')
    .getByRole('option', { name, ...(exact === undefined ? {} : { exact }) });
  const toggle = page.locator('.toolbar').getByRole('button', { name: 'Show sidebar' });
  const drawer = page.getByRole('dialog', { name: 'Feature list' });
  await expect(async () => {
    if (await row.isVisible()) return;
    if ((await drawer.count()) === 0 && (await toggle.isVisible())) {
      await toggle.click({ timeout: 2_000 });
    }
    await expect(row).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout });
  return row;
}

/** Clicks a feature list row, reopening a tucked list first (see `reachListRow`). */
export async function clickListRow(
  page: Page,
  name: string | RegExp,
  options: ListRowOptions = {},
): Promise<void> {
  await (await reachListRow(page, name, options)).click();
}

/** Creates a feature through the focused form and returns its opened cockpit. */
export async function createFeatureViaForm(
  handle: AppHandle,
  {
    name,
    description = '',
    repoPatterns,
    waitForReady = false,
    beforeRepoSelect,
    beforeSubmit,
  }: CreateFeatureOptions,
): Promise<Locator> {
  await handle.page.getByRole('button', { name: 'New feature' }).click();
  await expect(handle.page.getByRole('form', { name: 'Create a feature' })).toBeVisible();
  await beforeRepoSelect?.();
  for (const repoPattern of repoPatterns) {
    await handle.page.getByRole('checkbox', { name: repoPattern }).check();
  }
  await handle.page.getByRole('button', { name: 'Next: Describe' }).click();
  await handle.page.locator('#feature-name').fill(name);
  if (description !== '') await handle.page.locator('#feature-description').fill(description);
  await handle.page.getByRole('button', { name: 'Next: Depth' }).click();
  await handle.page.getByRole('button', { name: 'Next: Contract' }).click();
  await expect(handle.page.getByRole('heading', { name: 'Review the run contract' })).toBeVisible();
  // Journeys own lifecycle explicitly: opt out of the default auto-start so
  // the cockpit lands in the deterministic pre-start state.
  await handle.page.getByRole('checkbox', { name: /Start immediately/ }).uncheck();
  await beforeSubmit?.();
  const cockpit = handle.page.getByLabel(`Feature ${name}`);
  // Creation immediately closes the sheet and mounts a cockpit. Some Electron
  // builds keep Playwright's click action pending after that intentional
  // detach, so bound the dispatch and use the authoritative cockpit as the
  // success condition.
  await handle.page
    .getByRole('button', { name: 'Create feature', exact: true })
    .click({ timeout: 2_000 })
    .catch(() => undefined);
  await expect(cockpit).toBeVisible({ timeout: 30_000 });
  if (waitForReady)
    await expect(cockpit.getByText('Ready to start')).toBeVisible({ timeout: 60_000 });
  return cockpit;
}

export async function launchApp(
  world: JourneyWorld,
  testInfo: TestInfo,
  options: LaunchOptions = {},
): Promise<AppHandle> {
  const installExecutablePath = options.executablePath ?? packagedExecutable();
  const resourcesPath = packagedResourcesDir(installExecutablePath);
  const args: string[] = [];
  if (process.platform === 'linux' && process.env['CI'] !== undefined) {
    // GitHub runners have no setuid chrome-sandbox helper for the unpacked
    // app; xvfb provides the display, this provides a runnable renderer.
    args.push('--no-sandbox');
  }
  if (process.env['AGENTICO_E2E_NO_SANDBOX'] === '1') {
    // Harness sandboxed runs (macOS sandbox-exec, restricted CI containers)
    // can fail at electron.launch with "sandbox initialization failed:
    // Operation not permitted" before any test logic runs. An explicit env
    // flag lets the harness environment opt out of the chromium sandbox
    // without relying on platform detection.
    args.push('--no-sandbox');
  }
  args.push(...(options.args ?? []));
  args.unshift(packagedAppAsar(installExecutablePath));
  // Concurrent workers exec the same binary; Linux can transiently report
  // ETXTBSY when a spawn races a fork that briefly inherits a write fd
  // (nodejs/node#22811-style), so that one error is retried briefly.
  const app = await retryingEtxtbsy(() =>
    electron.launch({
      args,
      env: {
        ...minimalEnv(world),
        AGENTICO_E2E_RESOURCES_PATH: resourcesPath,
        AGENTICO_E2E_INSTALL_EXECUTABLE: installExecutablePath,
        ...(options.env ?? {}),
      },
      timeout: 60_000,
    }),
  );
  const logs: string[] = [];
  const appProcess = app.process();
  appProcess.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  appProcess.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  // Screenshots multiply the trace's cost and are only consumed by evidence
  // runs; snapshots stay on so a saved failure trace still explains itself.
  await app.context().tracing.start({ screenshots: evidenceDir() !== null, snapshots: true });
  const page = await app.firstWindow({ timeout: 30_000 });
  // Actions (click/check/fill) otherwise inherit the whole test budget, so a
  // control that never becomes actionable — disabled while work is in flight,
  // or never stable while the surface repaints — burns the full 240s and
  // reports a bare "test timeout" with no page snapshot and no saved trace.
  // Bounding them names the stuck action and leaves budget for the evidence.
  page.setDefaultTimeout(Number(process.env['AGENTICO_E2E_ACTION_TIMEOUT'] ?? 60_000));
  // Recorded now, while the main window is provably the only one open.
  const mainWebContentsId = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window === undefined) throw new Error('the main window vanished during launch');
    return window.webContents.id;
  });
  // OS-level activation steals focus from whoever is using the machine and no
  // journey needs it: CDP input and assertions work without it. Opt back in
  // for one-off debugging with AGENTICO_E2E_ACTIVATE=1.
  if (process.env['AGENTICO_E2E_ACTIVATE'] === '1') {
    await page.bringToFront();
  }
  return {
    app,
    appProcess,
    page,
    mainWebContentsId,
    logs,
    world,
    traceName: options.traceName ?? path.basename(testInfo.file, '.spec.ts'),
    testInfo,
    closed: false,
  };
}

/**
 * The app bounds its own quit: a 30s shutdown bound and a 10s exit watchdog
 * on the main thread, then a 45s hard exit guard on a worker thread (see
 * src/main/quitCoordinator.ts and src/main/exitGuard.ts). A close() still
 * pending past the shutdown bound means the main thread stopped running
 * callbacks or native teardown is stuck, and the guard is about to end the
 * process: the only moment its state can still be captured.
 */
const QUIT_STALL_PROBE_MS = 32_000;
/** The guard's stderr line (HARD_EXIT_MARKER in src/main/exitGuard.ts). */
const HARD_EXIT_MARKER = 'forcing exit off the main thread';
/**
 * The main process logs every uncaught exception and unhandled rejection
 * under this prefix (FAULT_LOG_PREFIX in src/main/faults.ts) instead of
 * opening Electron's default error modal, whose nested loop is what stalled
 * quits headless. A fault is a bug in its own right, so a journey that
 * provoked one fails with the stack even when the quit itself completed.
 */
const MAIN_FAULT_PREFIX = '[agentico-main]';

/**
 * Stops tracing (saving the zip when it will be consumed: evidence runs
 * always, other runs only on failure) and quits the app through the regular
 * quit path, asserting the process really exited so a hung shutdown can
 * never pass silently.
 */
export async function closeApp(handle: AppHandle): Promise<void> {
  if (handle.closed) {
    return;
  }
  handle.closed = true;
  try {
    // Bounded: against a wedged app these calls never settle, and an unbounded
    // await here costs the worker its whole teardown budget and loses the trace
    // — the one artifact that would explain the wedge.
    if (evidenceDir() !== null || testLooksFailed(handle.testInfo)) {
      const tracePath = handle.testInfo.outputPath(`${handle.traceName}-trace.zip`);
      await bounded(handle.app.context().tracing.stop({ path: tracePath }), 60_000, 'tracing.stop');
      copyTraceToEvidence(tracePath, `${handle.traceName}-trace.zip`);
      // The trace shows what the page did; only the app's own stdout/stderr
      // shows why it did it (a renderer crash, a server that never became
      // healthy, a main-process fault). Keep both for a failed journey.
      persistAppLogs(handle, `${handle.traceName}-app`);
    } else {
      await bounded(handle.app.context().tracing.stop(), 60_000, 'tracing.stop');
    }
  } catch {
    // Tracing is evidence, not correctness — never fail teardown on it.
  }
  const appProcess = handle.appProcess;
  // Generous on purpose: without this stub a quit-confirmation dialog blocks the
  // quit outright, so giving up early would *cause* the hang it guards against.
  const stubFailure = await bounded(
    installTeardownQuitDialogAnswer(handle),
    60_000,
    'quit dialog answer',
  ).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  // Generous, because the heaviest journeys quit a server that is still winding
  // down real sessions: only a genuine wedge should trip this, never a loaded
  // runner. The reason is reported rather than swallowed, so the failure below
  // distinguishes "close() never returned" from "the process outlived a
  // returned close()".
  const closeWork = (async () => {
    // Playwright close() disconnects the Node inspector immediately after
    // app.quit() returns. Keep it attached through our asynchronous before-quit
    // cleanup, then let close() release it once Electron is ready to exit.
    await handle.app.evaluate(({ app }) => {
      return new Promise<void>((resolve) => {
        app.once('will-quit', (event) => {
          // Hold the final exit until this evaluation's reply reaches
          // Playwright. Otherwise Electron can stop servicing the inspector
          // before the reply is delivered, leaving both sides waiting forever.
          // The one-shot listener is gone when close() calls app.quit() again.
          event.preventDefault();
          resolve();
        });
        app.quit();
      });
    });
    await handle.app.close();
  })();
  const stallProbe = probeStalledQuit(handle, closeWork);
  const closeFailure = await bounded(closeWork, 90_000, 'app.close').then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  await stallProbe;
  const deadline = Date.now() + 15_000;
  while (appProcess.exitCode === null && appProcess.signalCode === null) {
    if (Date.now() > deadline) {
      // The app's own logs are the only record of what its quit was waiting on.
      persistAppLogs(handle, `${handle.traceName}-hung-quit`);
      killProcessTree(appProcess.pid);
      const causes = [stubFailure, closeFailure].filter((cause) => cause !== null);
      throw new Error(
        causes.length === 0
          ? 'the app process did not exit within 15s of close()'
          : `the app process did not exit within 15s of close(); teardown steps failed first: ${causes.join('; ')}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Exiting is necessary, not sufficient: the app's off-thread guard ends a
  // quit whose main thread stopped responding, which is a hang with a safety
  // net, not a clean quit. A SIGKILL before this harness's own kill can only
  // be that guard or something external; neither is a pass.
  const forcedByGuard = handle.logs.join('').includes(HARD_EXIT_MARKER);
  if (forcedByGuard || appProcess.signalCode === 'SIGKILL') {
    persistAppLogs(handle, `${handle.traceName}-forced-exit`);
    const causes = [stubFailure, closeFailure].filter((cause) => cause !== null);
    const how = forcedByGuard
      ? 'the app quit only through its hard exit guard: the main thread stopped responding during shutdown'
      : `the app process was killed (${String(appProcess.signalCode)}) by something other than this harness`;
    throw new Error(
      `${how}; see ${handle.traceName}-forced-exit.log and ${handle.traceName}-stalled-quit-process.txt in the test output${
        causes.length === 0 ? '' : `; teardown steps failed first: ${causes.join('; ')}`
      }`,
    );
  }
  const faults = mainProcessFaults(handle.logs);
  if (faults.length > 0) {
    persistAppLogs(handle, `${handle.traceName}-main-fault`);
    throw new Error(
      `the main process logged ${String(faults.length)} fault(s) during the journey; first:\n${faults[0]}\n(full log: ${handle.traceName}-main-fault.log in the test output)`,
    );
  }
}

/** Each main-process fault with the stack lines that follow it. */
function mainProcessFaults(logs: readonly string[]): string[] {
  const lines = logs.join('').split('\n');
  const faults: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index]!.startsWith(MAIN_FAULT_PREFIX)) continue;
    let end = index + 1;
    while (end < lines.length && /^\s+at /.test(lines[end]!)) end += 1;
    faults.push(lines.slice(index, end).join('\n'));
  }
  return faults;
}

/**
 * Snapshots the app process if close() is still pending once the app's own
 * shutdown bound should have quit it: process tree, thread states, a native
 * stack of the main thread, and whether the main thread still answers the
 * inspector (its live handle list when it does). Written only on a stall;
 * diagnostic only, so it never throws.
 */
async function probeStalledQuit(handle: AppHandle, closeWork: Promise<void>): Promise<void> {
  const stalled = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), QUIT_STALL_PROBE_MS);
    const settle = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    closeWork.then(settle, settle);
  });
  const appProcess = handle.appProcess;
  if (!stalled || appProcess.exitCode !== null || appProcess.signalCode !== null) {
    return;
  }
  try {
    const sections = [
      `# stalled quit: close() still pending ${String(QUIT_STALL_PROBE_MS)}ms after quit began\n`,
    ];
    if (appProcess.pid !== undefined) {
      sections.push(captureProcessDiagnostics(appProcess.pid));
    }
    sections.push(
      await bounded(
        handle.app.evaluate(() => process.getActiveResourcesInfo()),
        5_000,
        'main thread handle list',
      ).then(
        (resources) => `## main thread answered; active resources\n${resources.join(', ')}\n`,
        (error: unknown) =>
          `## main thread did not answer the inspector\n${error instanceof Error ? error.message : String(error)}\n`,
      ),
    );
    fs.writeFileSync(
      handle.testInfo.outputPath(`${handle.traceName}-stalled-quit-process.txt`),
      sections.join('\n'),
    );
    persistAppLogs(handle, `${handle.traceName}-stalled-quit`);
  } catch {
    // Evidence, not correctness.
  }
}

export async function installRelaunchProbe(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ app }) => {
    const global = globalThis as typeof globalThis & {
      __agenticoOriginalQuit?: typeof app.quit;
      __agenticoOriginalRelaunch?: typeof app.relaunch;
      __agenticoRelaunchCount?: number;
    };
    global.__agenticoOriginalQuit = global.__agenticoOriginalQuit ?? app.quit.bind(app);
    global.__agenticoOriginalRelaunch = global.__agenticoOriginalRelaunch ?? app.relaunch.bind(app);
    global.__agenticoRelaunchCount = 0;
    app.relaunch = () => {
      global.__agenticoRelaunchCount = (global.__agenticoRelaunchCount ?? 0) + 1;
    };
    app.quit = (() => undefined) as typeof app.quit;
  });
}

export async function restoreRelaunchProbe(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ app }) => {
    const global = globalThis as typeof globalThis & {
      __agenticoOriginalQuit?: typeof app.quit;
      __agenticoOriginalRelaunch?: typeof app.relaunch;
    };
    if (global.__agenticoOriginalQuit !== undefined) {
      app.quit = global.__agenticoOriginalQuit;
      global.__agenticoOriginalQuit = undefined;
    }
    if (global.__agenticoOriginalRelaunch !== undefined) {
      app.relaunch = global.__agenticoOriginalRelaunch;
      global.__agenticoOriginalRelaunch = undefined;
    }
  });
}

export function relaunchCount(handle: AppHandle): Promise<number> {
  return handle.app.evaluate(() => {
    const global = globalThis as typeof globalThis & { __agenticoRelaunchCount?: number };
    return global.__agenticoRelaunchCount ?? 0;
  });
}

async function installTeardownQuitDialogAnswer(handle: AppHandle): Promise<void> {
  await handle.app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args[args.length - 1] as { buttons?: string[] } | undefined;
      const buttons = Array.isArray(options?.buttons) ? options.buttons : [];
      const stopWork = buttons.indexOf('Stop Work and Quit');
      if (stopWork >= 0) {
        return { response: stopWork, checkboxChecked: false };
      }
      const quitAnyway = buttons.indexOf('Quit Anyway');
      if (quitAnyway >= 0) {
        return { response: quitAnyway, checkboxChecked: false };
      }
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
}

/**
 * Whether the test has already failed by teardown time. closeApp runs inside
 * the journey's own finally block, before the runner records the in-flight
 * error onto testInfo — a hard expect failure still reads status "passed"
 * here. Its error is already on the failed step, though, so the (private)
 * step tree is scanned as the in-flight failure signal.
 */
function testLooksFailed(testInfo: TestInfo): boolean {
  if (testInfo.status !== testInfo.expectedStatus || testInfo.errors.length > 0) return true;
  type Step = { error?: unknown; steps: Step[] };
  const steps = (testInfo as unknown as { _steps?: Step[] })._steps ?? [];
  const hasError = (list: Step[]): boolean =>
    list.some((step) => step.error !== undefined || hasError(step.steps));
  return hasError(steps);
}

async function retryingEtxtbsy<T>(launch: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await launch();
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Error) || !error.message.includes('ETXTBSY')) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/** Rejects if `work` has not settled within `ms`, naming the step that stuck. */
async function bounded<T>(work: Promise<T>, ms: number, step: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`teardown step "${step}" exceeded ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Writes app logs alongside the test output (and returns the joined text). */
export function persistAppLogs(handle: AppHandle, name: string): string {
  const emitted = handle.logs.join('');
  const joined =
    emitted === ''
      ? '[evidence] The packaged app and bundled server emitted no stdout/stderr lines.\n'
      : emitted;
  const fileName = `${name}.log`;
  fs.writeFileSync(handle.testInfo.outputPath(fileName), joined);
  const dir = evidenceDir();
  if (dir !== null) {
    const target = path.join(dir, 'behaviors');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, fileName), joined);
  }
  return joined;
}

// --- evidence -----------------------------------------------------------------

export function evidenceDir(): string | null {
  const dir = process.env['AGENTICO_E2E_EVIDENCE_DIR'];
  return dir !== undefined && dir !== '' ? dir : null;
}

function copyTraceToEvidence(tracePath: string, name: string): void {
  const dir = evidenceDir();
  if (dir === null) {
    return;
  }
  const target = path.join(dir, 'behaviors');
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(tracePath, path.join(target, name));
}

/**
 * Named evidence screenshot: always captured (so the flow is exercised in
 * CI too); copied into the evidence screenshots/ directory on evidence runs.
 *
 * `page` targets a window other than the main one (the Settings window), so
 * evidence of a settings surface shows the window that actually renders it.
 */
export async function evidenceShot(handle: AppHandle, name: string, page?: Page): Promise<void> {
  const local = handle.testInfo.outputPath(`${name}.png`);
  // Playwright's screenshot pipeline can stall indefinitely on a packaged
  // Electron window when the suite shares a machine with other heavy work: it
  // reports "fonts loaded" and then never returns, which used to fail a random
  // journey per full run. A stalled capture is not a product failure, so fall
  // back to the main process's own compositor capture — same real window, a
  // different code path — and only fail if that cannot produce bytes either.
  await captureWindow(handle, local, page ?? handle.page);
  const dir = evidenceDir();
  if (dir !== null) {
    const target = path.join(dir, 'screenshots');
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(local, path.join(target, `${name}.png`));
  }
}

/**
 * The pre-fallback budget has to be small enough that a whole journey's worth
 * of stalls still fits the 240s test timeout: the heaviest journey takes ten
 * evidence shots, so anything above ~20s each can blow the test budget even
 * though every capture eventually succeeds. A healthy Playwright capture of
 * this window lands in well under a second, and `capturePage()` is accepted as
 * equivalent evidence — so spend as little as possible waiting on the stall.
 */
const PLAYWRIGHT_SHOT_BUDGET_MS = 5_000;

async function captureWindow(handle: AppHandle, target: string, page: Page): Promise<void> {
  try {
    await page.screenshot({ path: target, timeout: PLAYWRIGHT_SHOT_BUDGET_MS });
    return;
  } catch {
    // Fall through to the main-process capture below.
  }
  // getAllWindows() is not in creation order (macOS returns the frontmost
  // window first), so windows are addressed by the main window's recorded
  // webContents id: that id for the main page, anything else for the other.
  const encoded = await handle.app.evaluate(
    async ({ BrowserWindow }, { mainId, wantMain }) => {
      const window = BrowserWindow.getAllWindows().find(
        (candidate) => (candidate.webContents.id === mainId) === wantMain,
      );
      if (window === undefined) throw new Error('window to capture missing');
      const image = await window.webContents.capturePage();
      return image.toPNG().toString('base64');
    },
    { mainId: handle.mainWebContentsId, wantMain: page === handle.page },
  );
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.byteLength === 0) throw new Error(`capturePage produced no bytes for ${target}`);
  fs.writeFileSync(target, bytes);
}

/**
 * Final evidence screenshots are deliberately opt-in: normal packaged
 * journeys do not mutate the phase evidence directory or spend time laying
 * out screenshot-only viewports.
 */
export async function contractEvidenceShot(
  handle: AppHandle,
  name: string,
  width: number,
  height: number,
  theme: 'light' | 'dark',
): Promise<void> {
  const dir = process.env['AGENTICO_EVIDENCE_DIR'];
  if (dir === undefined || dir === '') return;
  await setWindowSize(handle, width, height);
  await setTheme(handle, theme);
  const target = path.join(dir, 'screenshots', `${name}.png`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await handle.page.screenshot({ path: target, fullPage: false, scale: 'css' });
}

// --- window/theme helpers -------------------------------------------------------

export async function setWindowSize(
  handle: AppHandle,
  width: number,
  height: number,
): Promise<void> {
  const applied = await handle.app.evaluate(
    ({ BrowserWindow }, size) => {
      // By id, not by index: an open Settings window can come first.
      const window = BrowserWindow.getAllWindows().find(
        (candidate) => candidate.webContents.id === size.mainId,
      );
      window?.setContentSize(size.width, size.height);
      // The size the window actually took: a minimum size can clamp the request.
      return window?.getContentSize() ?? null;
    },
    { width, height, mainId: handle.mainWebContentsId },
  );
  if (applied === null) throw new Error('main window missing');
  // X11 applies resize requests asynchronously, so getContentSize() can
  // still report the previous viewport. The Linux harness allows windows
  // larger than the screen and all journey sizes meet the window minimum.
  const [appliedWidth, appliedHeight] = process.platform === 'linux' ? [width, height] : applied;
  // The renderer has re-laid out once its viewport reports the new size and a
  // frame has rendered at it (media queries, narrow-mode attributes).
  await handle.page.waitForFunction(
    ([w, h]) => window.innerWidth === w && window.innerHeight === h,
    [appliedWidth, appliedHeight] as const,
  );
  await handle.page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/**
 * Flips the resolved theme via the same IPC channel the real Settings ▸
 * Appearance radiogroup uses, and waits for the CSS to settle.
 *
 * This deliberately does not drive the real switcher: the Appearance
 * radiogroup lives in the separate Settings window, and almost every caller
 * only wants a themed screenshot of the *main* window mid-flow. Making them
 * open (and then close) a second window to get one would add a window to
 * every themed capture and leave the main window's own state — sizing,
 * focus, whatever view is on screen — at the mercy of that detour.
 *
 * Going straight through `setThemePreference` avoids all of that. But
 * `useTheme()` (renderer/src/hooks.ts) only
 * mirrors a change onto `<html data-theme>` when its own `setPreference`
 * runs, or via the `agentico-theme-sync` window CustomEvent it dispatches
 * for sibling instances — calling the IPC method directly never reaches
 * either path, so the mounted hook never re-renders. Dispatching that same
 * sync event ourselves with the IPC response is what the real switcher does
 * internally, just triggered from test code instead of another `useTheme()`
 * instance. The real Settings ▸ Appearance radiogroup is still exercised
 * directly by `window-chrome.spec.ts`, which is the one place that cares
 * about the UI mechanism itself.
 */
export async function setTheme(handle: AppHandle, theme: 'light' | 'dark'): Promise<void> {
  await handle.page.evaluate(async (preference) => {
    const info = await window.agentico.setThemePreference(preference);
    window.dispatchEvent(new CustomEvent('agentico-theme-sync', { detail: info }));
  }, theme);
  await expect(handle.page.locator(`html[data-theme="${theme}"]`)).toBeAttached();
  // Colours have settled once no theme-driven CSS transition is still running.
  // `getAnimations()` flushes style first, so transitions the flip starts count.
  await expect
    .poll(() =>
      handle.page.evaluate(
        () =>
          document
            .getAnimations()
            .filter((animation) => animation instanceof CSSTransition)
            .filter((animation) => animation.playState === 'running').length,
      ),
    )
    .toBe(0);
}

// --- the Settings window --------------------------------------------------------

/** The pane labels, in source-list order (see features/settingsPanes). */
export type SettingsPaneLabel =
  | 'Workspace roots'
  | 'Servers'
  | 'Providers'
  | 'Appearance'
  | 'Updates'
  | 'Notifications'
  | 'Diagnostics'
  | 'Advanced'
  | 'Workspace defaults';

/**
 * Opens Settings through the native "Settings" menu item (⌘,'s own dispatch
 * path: native menu → route target 'settings' → the Settings window) and
 * returns that window's page.
 *
 * The menu item creates the window on the first call and focuses the existing
 * one afterwards, so this waits for a *new* window only when none is open yet.
 */
export async function openSettings(handle: AppHandle): Promise<Page> {
  const alreadyOpen = settingsPageOrNull(handle);
  const appeared =
    alreadyOpen === null ? handle.app.waitForEvent('window', { timeout: 30_000 }) : null;
  await handle.app.evaluate(({ BrowserWindow, Menu }, mainId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('global.settings');
    if (item == null) throw new Error('menu item global.settings missing');
    const main = BrowserWindow.getAllWindows().find(
      (candidate) => candidate.webContents.id === mainId,
    );
    item.click(undefined, main, undefined);
  }, handle.mainWebContentsId);
  const page = appeared === null ? alreadyOpen! : await appeared;
  return waitForSettingsWindow(page);
}

/**
 * The open Settings window's page, or null. The main window is the launch
 * window; the app opens no other kind, so anything else is Settings — and
 * `waitForSettingsWindow` confirms it by what only that window renders (both
 * windows share an origin, so a URL cannot tell them apart).
 */
export function settingsPageOrNull(handle: AppHandle): Page | null {
  return handle.app.windows().find((page) => page !== handle.page) ?? null;
}

/**
 * Waits for a Settings window opened by something other than this helper (the
 * command palette entry, a deep link, an update popover action) and returns
 * its page.
 */
export async function awaitSettingsWindow(handle: AppHandle): Promise<Page> {
  await waitFor(
    () => settingsPageOrNull(handle) !== null,
    'the Settings window to open',
    30_000,
    100,
  );
  const page = settingsPageOrNull(handle);
  if (page === null) throw new Error('the Settings window disappeared while opening');
  return waitForSettingsWindow(page);
}

/** Waits for the Settings window to finish restoring its persisted pane. */
export async function waitForSettingsWindow(page: Page): Promise<Page> {
  await expect(page.locator('.settings-window')).toBeVisible({ timeout: 30_000 });
  // The window paints a "Restoring settings…" status until the stored pane is
  // read back; the source list only exists once a pane is selected.
  await expect(page.getByRole('listbox', { name: 'Settings panes' })).toBeVisible({
    timeout: 30_000,
  });
  return page;
}

/** Selects a pane in the source list and waits for the selection to land. */
export async function selectSettingsPane(page: Page, label: SettingsPaneLabel): Promise<void> {
  const row = page.getByRole('option', { name: label, exact: true });
  await row.click();
  await expect(row).toHaveAttribute('aria-selected', 'true');
  await expect(
    page.locator('.settings-window__pane').getByRole('heading', { name: label }),
  ).toBeVisible();
}

/**
 * Closes Settings the way ⌘W does: File ▸ Close Window is asserted to exist
 * with the platform `close` role and the ⌘W accelerator, and then the window is
 * closed exactly as that role closes it.
 *
 * The item cannot be *clicked* from a test: on macOS the standard roles are
 * NSMenuItem selectors (`close` → `performClose:`) that act on the key window,
 * so `MenuItem.click()` has no JavaScript body to run and returns having done
 * nothing. Measured against the packaged app, with and without focusing the
 * Settings window first: the window count never changed. So the menu wiring
 * (the item exists, carries `role: 'close'`, and is bound to ⌘W) and the close
 * semantics are both asserted here, while the OS accelerator dispatch between
 * them is simply not drivable from the harness. `window.close()` is what the
 * selector performs, so this still runs the app's real close handler —
 * geometry persistence, no quit decision — not a test-only shortcut.
 */
export async function closeSettings(handle: AppHandle): Promise<void> {
  const accelerator = await handle.app.evaluate(({ BrowserWindow, Menu }, mainId) => {
    const target = BrowserWindow.getAllWindows().find((window) => window.webContents.id !== mainId);
    if (target === undefined) throw new Error('no Settings window is open');
    const close = flatten(Menu.getApplicationMenu()).find((item) => item.role === 'close');
    if (close === undefined) throw new Error('File ▸ Close Window is missing from the menu');
    target.close();
    return close.accelerator ?? null;

    function flatten(menu: Electron.Menu | null): Electron.MenuItem[] {
      if (menu === null) return [];
      return menu.items.flatMap((item) => [item, ...flatten(item.submenu ?? null)]);
    }
  }, handle.mainWebContentsId);
  expect(accelerator).toBe('CommandOrControl+W');
  await waitFor(() => settingsPageOrNull(handle) === null, 'the Settings window to close', 15_000);
}

/** Captures the same named moment in both themes (light last, restoring it). */
export async function evidenceShotBothThemes(handle: AppHandle, baseName: string): Promise<void> {
  await setTheme(handle, 'dark');
  await evidenceShot(handle, `${baseName}-dark`);
  await setTheme(handle, 'light');
  await evidenceShot(handle, `${baseName}-light`);
}

/**
 * Replaces the native directory picker inside the RUNNING main process with
 * a deterministic answer. This is Playwright's main-process evaluation — no
 * app code path is modified or added for it; the packaged binary under test
 * is byte-identical to the shipped one.
 */
export async function mockDirectoryPicker(handle: AppHandle, directory: string): Promise<void> {
  await handle.app.evaluate(({ dialog }, dir) => {
    const answer = { canceled: false, filePaths: [dir], bookmarks: [] };
    // Both overloads (with and without a parent window) route here.
    dialog.showOpenDialog = (async () => answer) as typeof dialog.showOpenDialog;
  }, directory);
}

// --- leak detection ---------------------------------------------------------------

/**
 * Asserts nothing is still running against this journey's world (server
 * children, stub servers, stray helpers). Uses the world root path as the
 * process-table needle: every journey process carries it in argv or env.
 */
export function assertNoLeakedProcesses(world: JourneyWorld): void {
  const pids = worldProcessPIDs(world.root);
  expect(pids, `leaked processes still reference ${world.root}`).toEqual([]);
}
