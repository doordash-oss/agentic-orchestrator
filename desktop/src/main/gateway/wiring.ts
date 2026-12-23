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
 * Production wiring for the RuntimeGateway: real filesystem, process, and
 * network dependencies. Everything behavioural lives in the pure modules —
 * this file only binds them to Node/Electron primitives.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildCanonicalError,
  CanonicalErrorException,
  redactText,
  requestTimeoutError,
} from '../../shared/errors';
import type { KnownServer, ServersPrefs } from '../../shared/ipc';
import {
  assertNoPrototypePollution,
  assertWithinByteSize,
  MAX_PAYLOAD_BYTES,
} from '../../shared/sanitize';
import type { DiscoveryDeps } from './discovery';
import type { SseStream } from './events';
import { RedactedLogBuffer } from './logBuffer';
import { RemoteTokenStore, type SafeStorageLike } from './remoteTokenStore';
import { scanRegistry, type RegistryDeps, type RegistryScan } from './registry';
import { fileIsExecutable, resolveServerBinary } from './resources';
import { RuntimeGateway, type GatewayDeps, type SelectedRuntime } from './runtimeGateway';
import { ManagedServerProcess } from './serverProcess';
import { defined } from '../../shared/defined';

/** Mirrors the Go launcher's default runtime parent (cmd/agentico/main.go). */
const DEFAULT_RUNTIME_PARENT = '~/.agentic-orchestrator';
const STATE_BASENAME = 'features';
const CONFIG_BASENAME = 'config.yaml';
/** Bounded name memory: the registry itself holds at most a few dozen servers. */
const SEEN_NAMES_LIMIT = 64;

/**
 * Upper bound a caller may opt into for health/readiness probes, which are
 * tiny. It is deliberately NOT the default: domain responses are governed by
 * the boundary-wide MAX_PAYLOAD_BYTES, so this transport gate can never become
 * a stricter accidental limit than the documented one.
 */
export const MAX_PROBE_RESPONSE_BYTES = 1024 * 1024;

interface RuntimeGatewayWiringOptions {
  /** Reads the persisted runtime selection (a runtime parent directory). */
  getRuntimeSelection(): string | null;
  /** Reads the persisted known-servers prefs (bounded list + last-used pointer). */
  getServersPrefs(): ServersPrefs;
  /** Persists a successful attach (upsert + last-used pointer). */
  recordAttachedServer(entry: KnownServer): void;
  isPackaged: boolean;
  resourcesPath: string;
  /** Repository root in development (…/desktop/out/main → repo). */
  appRoot: string;
  /** Electron safeStorage primitive backing the encrypted remote token store. */
  safeStorage: SafeStorageLike;
  /** App userData directory; the token store file lives directly inside it. */
  userDataDir: string;
  /** Redacted warning sink (defaults to console.warn). */
  warn?: (line: string) => void;
}

interface WiredRuntimeGateway {
  gateway: RuntimeGateway;
  /** Local redacted diagnostics (child stdio + gateway notes). */
  logBuffer: RedactedLogBuffer;
  /** Fresh central-registry scan against the same deps the gateway uses. */
  scanRegistry(): RegistryScan;
  /** Encrypted remote-server token store shared with the gateway. */
  remoteTokens: RemoteTokenStore;
}

export function createRuntimeGateway(options: RuntimeGatewayWiringOptions): WiredRuntimeGateway {
  const logBuffer = new RedactedLogBuffer(400);
  const warn = options.warn ?? ((line: string) => console.warn(line));

  // Mirrors the settings-store placement: one file directly in userData.
  const remoteTokens = new RemoteTokenStore(path.join(options.userDataDir, 'remote-tokens.json'), {
    safeStorage: options.safeStorage,
    registerSecret: (secret) => logBuffer.addSecret(secret),
  });

  const discovery: DiscoveryDeps = {
    readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
    statFile: (filePath) => {
      try {
        const stat = fs.statSync(filePath);
        return { mode: stat.mode, uid: stat.uid };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return null;
        }
        throw err;
      }
    },
    euid: typeof process.geteuid === 'function' ? process.geteuid() : null,
    isProcessAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        // EPERM means the process exists but belongs to someone else.
        return (err as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
  };

  const registry: RegistryDeps = {
    ...discovery,
    listDir: (dirPath) => {
      try {
        return fs.readdirSync(dirPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return null;
        }
        throw err;
      }
    },
    removeFile: (filePath) => fs.unlinkSync(filePath),
    homeDir: os.homedir(),
    dirExists: (dirPath) => {
      try {
        return fs.statSync(dirPath).isDirectory();
      } catch {
        return false;
      }
    },
  };

  // Every scan, the gateway's own and the switcher list's, remembers the
  // names servers reported, so a server that stops between the list and
  // the switch is still named as the user saw it. Bounded; names only.
  const seenNames = new Map<string, string>();
  const recordingScan = (): RegistryScan => {
    const scan = scanRegistry(registry);
    for (const candidate of scan.candidates) {
      const name = candidate.record.name;
      if (name === undefined || name === null || name === '') continue;
      seenNames.delete(candidate.serverKey);
      seenNames.set(candidate.serverKey, name);
      if (seenNames.size > SEEN_NAMES_LIMIT) {
        const oldest = seenNames.keys().next().value;
        if (oldest !== undefined) seenNames.delete(oldest);
      }
    }
    return scan;
  };

  const deps: GatewayDeps = {
    selectRuntime: () => selectRuntime(options.getRuntimeSelection()),
    discovery,
    fetchJson,
    openSse,
    resolveServerBinary: () =>
      resolveServerBinary(
        {
          platform: process.platform,
          isPackaged: options.isPackaged,
          resourcesPath: options.resourcesPath,
          appRoot: options.appRoot,
          env: process.env,
        },
        { isExecutableFile: fileIsExecutable },
      ),
    spawnServer: (binaryPath, args) =>
      ManagedServerProcess.launch({
        binaryPath,
        args,
        spawn: (file, argv, spawnOptions) => spawn(file, [...argv], spawnOptions),
        log: logBuffer,
      }),
    registerSecret: (secret) => logBuffer.addSecret(secret),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => {
      const redacted = redactText(line);
      logBuffer.append(`[gateway] ${redacted}\n`);
      warn(`[agentico-gateway] ${redacted}`);
    },
    readDiagnosticLines: () => logBuffer.snapshot(),
    scanRegistry: recordingScan,
    lastSeenServerName: (serverKey) => seenNames.get(serverKey) ?? null,
    knownServers: () => options.getServersPrefs(),
    recordAttachedServer: (entry) => options.recordAttachedServer(entry),
    remoteTokens,
  };

  return {
    gateway: new RuntimeGateway(deps),
    logBuffer,
    scanRegistry: recordingScan,
    remoteTokens,
  };
}

/**
 * Resolves the selected runtime parent to the concrete directories the Go
 * CLI uses, canonicalizing symlinks so the state-dir identity comparison
 * matches the server's symlink-free view (Go canonicalizeStateDir).
 */
export function selectRuntime(selection: string | null, homeDir = os.homedir()): SelectedRuntime {
  let parent: string;
  const trimmed = selection?.trim() ?? '';
  if (trimmed !== '') {
    parent = expandHome(trimmed, homeDir);
  } else {
    parent = expandHome(DEFAULT_RUNTIME_PARENT, homeDir);
  }
  const stateDir = canonicalize(path.join(canonicalize(parent), STATE_BASENAME));
  const runtimeDir = path.dirname(stateDir);
  return { runtimeDir, stateDir, configPath: path.join(runtimeDir, CONFIG_BASENAME) };
}

function expandHome(candidate: string, homeDir: string): string {
  if (candidate === '~') {
    return homeDir;
  }
  if (candidate.startsWith('~/')) {
    return path.join(homeDir, candidate.slice(2));
  }
  return candidate;
}

function canonicalize(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

/**
 * Bounded, sanitized JSON request (GET unless a mutating method is given).
 * The Authorization header is attached here in the main process only; tokens
 * never appear in URLs. Mutations carry the server's CSRF defense header.
 * Exceeding the bound raises the typed timeout error, never the raw DOM abort
 * message — a mutation that outran its bound may still be running server-side.
 */
export async function fetchJson(
  url: string,
  requestOptions: {
    token?: string;
    signal?: AbortSignal;
    timeoutMs: number;
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    /** Tighter response bound for probe endpoints; defaults to the boundary cap. */
    maxResponseBytes?: number;
    /** Remote reads can recover from a dropped connection within the same deadline. */
    retryTransient?: boolean;
    /** Expect this media type: a success body is its bytes; a failure is still JSON. */
    accept?: string;
  },
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, requestOptions.timeoutMs);
  try {
    const method = requestOptions.method ?? 'GET';
    const headers: Record<string, string> = {
      Accept: requestOptions.accept ?? 'application/json',
    };
    if (requestOptions.token !== undefined) {
      headers['Authorization'] = `Bearer ${requestOptions.token}`;
    }
    let payload: string | Uint8Array | undefined;
    if (method !== 'GET') {
      const octets = requestOptions.body instanceof Uint8Array;
      headers['Content-Type'] = octets ? 'application/octet-stream' : 'application/json';
      headers['X-Agentico-Client'] = 'local';
      payload = octets
        ? (requestOptions.body as Uint8Array)
        : JSON.stringify(requestOptions.body ?? {});
    }
    const signal =
      requestOptions.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, requestOptions.signal]);
    const request = () =>
      fetch(url, {
        method,
        signal,
        headers,
        redirect: 'error',
        ...defined('body', payload as string),
      });
    const maxBytes = requestOptions.maxResponseBytes ?? MAX_PAYLOAD_BYTES;
    const { status, payload: received } = await readResponse<string | Uint8Array>(
      request,
      signal,
      method === 'GET' && requestOptions.retryTransient === true,
      (response) =>
        requestOptions.accept !== undefined && response.ok
          ? readBoundedBytes(response, maxBytes)
          : response.text(),
    );
    if (typeof received !== 'string') return { status, body: received };
    const text = received;
    assertWithinByteSize(text, maxBytes);
    let body: unknown;
    if (text !== '') {
      body = JSON.parse(text);
      assertNoPrototypePollution(body);
    }
    return { status, body };
  } catch (err) {
    if (timedOut) {
      throw new CanonicalErrorException(requestTimeoutError());
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** One retry shares the original deadline and server-switch signal. Keep
 * decoding and payload validation outside this transport-only retry loop. */
async function readResponse<T>(
  request: () => Promise<Response>,
  signal: AbortSignal,
  retry: boolean,
  read: (response: Response) => Promise<T>,
): Promise<{ status: number; payload: T }> {
  for (;;) {
    try {
      const response = await request();
      if (
        !retry ||
        (response.status !== 502 && response.status !== 504) ||
        response.headers.has('retry-after')
      ) {
        return { status: response.status, payload: await read(response) };
      }
      await response.body?.cancel();
    } catch (error) {
      if (!retry || signal.aborted || !isTransientNetworkError(error)) throw error;
    }
    retry = false;
    await delay(150, undefined, { signal });
  }
}

/** Reads a binary body, giving up as soon as it passes `maxBytes`. */
async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new CanonicalErrorException(
        buildCanonicalError('E_PAYLOAD_TOO_LARGE', {
          params: { bytes: `more than ${String(maxBytes)}`, limit: String(maxBytes) },
        }),
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Node fetch wraps socket failures (including interrupted body reads) in a TypeError. */
function isTransientNetworkError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return false;
  return [
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
  ].includes(String(cause.code));
}

/** Upper bound for one buffered SSE line (invalidation events are tiny). */
const MAX_SSE_LINE_BYTES = 1024 * 1024;

/**
 * Opens a long-lived SSE response. The Authorization header is attached here
 * in the main process only — the token never appears in the URL, so it can
 * never reach server request logs or proxies.
 */
async function openSse(url: string, options: { token: string }): Promise<SseStream> {
  const controller = new AbortController();
  const response = await fetch(url, {
    method: 'GET',
    signal: controller.signal,
    redirect: 'error',
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${options.token}`,
    },
  });
  const body = response.body;
  return {
    status: response.status,
    lines: body === null ? emptyLines() : streamLines(body, controller),
    close: () => controller.abort(),
  };
}

async function* emptyLines(): AsyncIterable<string> {
  // No body — the caller sees an immediately-ended stream.
}

/** Decodes a byte stream into newline-separated lines with a size bound. */
async function* streamLines(
  body: ReadableStream<Uint8Array>,
  controller: AbortController,
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_LINE_BYTES) {
        throw new Error('event stream line exceeded the size bound');
      }
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        yield line.endsWith('\r') ? line.slice(0, -1) : line;
        newline = buffer.indexOf('\n');
      }
    }
  } finally {
    controller.abort();
    reader.releaseLock();
  }
}
