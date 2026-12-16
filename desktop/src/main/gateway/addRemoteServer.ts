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
 * The "Add Server" and "Renew credential" flows: paste a connection string,
 * probe the server, guard against adding a known LOCAL runtime by its remote
 * address, verify the pasted token, and persist the remote known-server entry
 * plus its encrypted token.
 *
 * Invariants enforced here:
 *  - NOTHING is persisted on any failure — no settings entry, no token blob.
 *    Persistence happens exactly once, after probe + auth succeed. An
 *    unavailable OS keychain is a failure too: nothing is saved and the
 *    caller never switches, so no server exists only "for this session".
 *  - Renewal is bound to one saved remote: a string naming a different
 *    server address is rejected before anything is probed or stored, and
 *    the entry keeps its nickname.
 *  - The pasted string and the token never cross into results, log lines, or
 *    events. Every failure is a CanonicalErrorException with a distinct,
 *    actionable catalog code; messages never echo the raw input.
 *  - The duplicate guard matches on runtime identity (the health payload's
 *    runtime.state_dir), never on host:port — a remote alias for a known
 *    local server steers the user to the existing entry instead of creating
 *    a shadow entry; a test server outside the registry never collides.
 */
import path from 'node:path';

import { buildCanonicalError, CanonicalErrorException, stripSecrets } from '../../shared/errors';
import type { CanonicalError, ProbeHealth } from '../../shared/api/parse';
import type {
  KnownServer,
  RemoteServerAddRequest,
  RemoteServerAddResult,
  RemoteServerRenewRequest,
  RemoteServerRenewResult,
  ServersPrefs,
} from '../../shared/ipc';
import { parseConnectionString, serverKeyForBaseUrl } from '../connectionString';
import { probeAuthExemptHealth, REMOTE_HEALTH_PROBE_MS } from './attachProfiles';
import { evaluateCompatibility } from './compatibility';
import type { RegistryScan } from './registry';
import type { SaveResult as TokenSaveResult } from './remoteTokenStore';
import type { HttpResult } from './runtimeGateway';

export const E_REMOTE_UNREACHABLE = 'E_REMOTE_UNREACHABLE';
export const E_REMOTE_INCOMPATIBLE = 'E_REMOTE_INCOMPATIBLE';
export const E_REMOTE_AUTH_REJECTED = 'E_REMOTE_AUTH_REJECTED';
export const E_REMOTE_KEYCHAIN_UNAVAILABLE = 'E_REMOTE_KEYCHAIN_UNAVAILABLE';
export const E_REMOTE_RENEW_MISMATCH = 'E_REMOTE_RENEW_MISMATCH';

/** State-dir basename under a runtime dir (mirrors gateway/wiring.ts). */
const STATE_BASENAME = 'features';

export interface AddRemoteServerDeps {
  /** Bounded JSON request; throws on network failure. GET when no method. */
  fetchJson(
    url: string,
    options: { token?: string; timeoutMs: number; maxResponseBytes?: number },
  ): Promise<HttpResult>;
  /** Live registry scan: candidates are KNOWN LOCAL servers. */
  scanRegistry(): RegistryScan;
  /** Reads the persisted known-servers view (local entries drive the guard). */
  knownServers(): ServersPrefs;
  /** Persists one remote known-server entry (never carries a token). */
  upsertRemoteEntry(entry: KnownServer): void;
  /** Encrypted remote-token store; save() registers the secret on receipt. */
  remoteTokens: {
    save(serverKey: string, token: string): TokenSaveResult;
  };
  /** Registers the token with the log-redaction secret registry. */
  registerSecret(secret: string): void;
  /** Redacted diagnostics sink (never receives token material). */
  log(line: string): void;
  /** Injectable clock for deterministic tests. */
  now?(): number;
  timeouts?: { healthProbeMs?: number };
}

function fail(
  code:
    | 'E_REMOTE_UNREACHABLE'
    | 'E_REMOTE_AUTH_REJECTED'
    | 'E_REMOTE_KEYCHAIN_UNAVAILABLE'
    | 'E_REMOTE_RENEW_MISMATCH',
): never {
  throw new CanonicalErrorException(buildCanonicalError(code));
}

function failIncompatible(error: CanonicalError): never {
  throw new CanonicalErrorException(error);
}

/**
 * Finds a known LOCAL server with the same runtime identity as the probed
 * server. Registry candidates carry the canonical state dir directly;
 * persisted local entries derive it from runtimeDir. Pure host:port matching
 * is deliberately absent: the e2e loopback path runs a test server outside
 * the registry that must never collide.
 */
function findLocalDuplicate(
  stateDir: string,
  deps: AddRemoteServerDeps,
): { serverKey: string } | null {
  for (const candidate of deps.scanRegistry().candidates) {
    if (candidate.record.runtime.state_dir === stateDir) {
      return { serverKey: candidate.serverKey };
    }
  }
  for (const entry of deps.knownServers().known) {
    if (entry.kind === 'local' && entry.runtimeDir !== undefined) {
      if (path.join(entry.runtimeDir, STATE_BASENAME) === stateDir) {
        return { serverKey: entry.serverKey };
      }
    }
  }
  return null;
}

/** Host-derived display-name fallback, e.g. "10.1.2.3:8080", bounded to the schema cap. */
function fallbackName(baseUrl: string): string {
  try {
    return new URL(baseUrl).host.slice(0, 64);
  } catch {
    return 'remote server';
  }
}

type ParsedConnection = ReturnType<typeof parseConnectionString>;

/**
 * Compatibility (auth-exempt health) first, then one authenticated readiness
 * call with the pasted token. Throws a distinct catalog error per failure;
 * nothing is persisted here. `beforeAuth` runs between the two, so the
 * duplicate-local guard can steer before any credential is presented.
 */
async function verifyRemote(
  flow: 'add-remote-server' | 'renew-remote-server',
  parsed: ParsedConnection,
  deps: AddRemoteServerDeps,
  probeMs: number,
  beforeAuth?: (probe: ProbeHealth) => RemoteServerAddResult | null,
): Promise<{ probe: ProbeHealth } | { steered: RemoteServerAddResult }> {
  const baseUrl = parsed.baseUrl;
  const health = await probeAuthExemptHealth(deps.fetchJson, baseUrl, probeMs);
  if (health.kind === 'unreachable') {
    deps.log(`${flow} failed: ${E_REMOTE_UNREACHABLE} (health probe)`);
    fail(E_REMOTE_UNREACHABLE);
  }
  if (health.kind === 'bad-status') {
    deps.log(`${flow} failed: ${E_REMOTE_UNREACHABLE} (health status)`);
    fail(E_REMOTE_UNREACHABLE);
  }
  if (health.kind === 'bad-payload') {
    deps.log(`${flow} failed: ${E_REMOTE_INCOMPATIBLE} (unusable health payload)`);
    failIncompatible(
      buildCanonicalError('E_REMOTE_INCOMPATIBLE', {
        params: { compatible: false, code: 'unrecognized_contract' },
      }),
    );
  }
  const probe = health.probe;
  const verdict = evaluateCompatibility(probe.compatibility);
  if (!verdict.compatible) {
    const error = buildCanonicalError('E_REMOTE_INCOMPATIBLE', { params: verdict });
    deps.log(`${flow} failed: ${E_REMOTE_INCOMPATIBLE} (${error.summary})`);
    failIncompatible(error);
  }

  const steered = beforeAuth?.(probe) ?? null;
  if (steered !== null) return { steered };

  deps.registerSecret(parsed.token);
  const readiness: HttpResult = await deps
    .fetchJson(`${baseUrl}/api/v1/readiness/runtime`, {
      token: parsed.token,
      timeoutMs: probeMs,
    })
    .catch(() => {
      deps.log(`${flow} failed: ${E_REMOTE_UNREACHABLE} (readiness probe)`);
      fail(E_REMOTE_UNREACHABLE);
    });
  if (readiness.status === 401 || readiness.status === 403) {
    deps.log(`${flow} failed: ${E_REMOTE_AUTH_REJECTED}`);
    fail(E_REMOTE_AUTH_REJECTED);
  }
  if (readiness.status !== 200) {
    deps.log(`${flow} failed: ${E_REMOTE_UNREACHABLE} (readiness status)`);
    fail(E_REMOTE_UNREACHABLE);
  }
  return { probe };
}

/**
 * Writes the verified token to the OS keychain. The blob goes first: when
 * the keychain is unavailable no entry is created or touched, and the
 * caller must not switch.
 */
function storeToken(
  flow: 'add-remote-server' | 'renew-remote-server',
  serverKey: string,
  token: string,
  deps: AddRemoteServerDeps,
): void {
  const saved = deps.remoteTokens.save(serverKey, token);
  if (saved.status === 'unavailable') {
    deps.log(`${flow} failed: ${E_REMOTE_KEYCHAIN_UNAVAILABLE}; nothing was saved`);
    fail(E_REMOTE_KEYCHAIN_UNAVAILABLE);
  }
}

export async function addRemoteServer(
  request: RemoteServerAddRequest,
  deps: AddRemoteServerDeps,
): Promise<RemoteServerAddResult> {
  const now = deps.now ?? (() => Date.now());
  const probeMs = deps.timeouts?.healthProbeMs ?? REMOTE_HEALTH_PROBE_MS;

  // Parse errors surface as-is: each carries a distinct actionable code.
  const parsed = parseConnectionString(request.connectionString);
  const baseUrl = parsed.baseUrl;

  // Paste-duplication guard: a remote alias for a known LOCAL server is not
  // an error — steer the user to the existing entry. Nothing persisted, and
  // the token is never presented to that server.
  const verified = await verifyRemote('add-remote-server', parsed, deps, probeMs, (probe) => {
    const stateDir = probe.runtime?.state_dir;
    if (stateDir === undefined || stateDir === '') return null;
    const duplicate = findLocalDuplicate(stateDir, deps);
    if (duplicate === null) return null;
    deps.log('add-remote-server: probed server matches a known local server; steering');
    return { status: 'duplicate-local', serverKey: duplicate.serverKey };
  });
  if ('steered' in verified) return verified.steered;
  const probe = verified.probe;

  // The persisted display name is scrubbed: a ?name= crafted to echo the
  // token, or a hostile server reporting it as its name, must never land in
  // settings.json.
  const serverKey = serverKeyForBaseUrl(baseUrl);
  const name = stripSecrets(
    parsed.name !== undefined ? parsed.name : (probe.name ?? fallbackName(baseUrl)),
    [parsed.token],
  ).slice(0, 64);
  storeToken('add-remote-server', serverKey, parsed.token, deps);
  // A re-add of a saved remote keeps the nickname the person gave it.
  const existing = deps
    .knownServers()
    .known.find((entry) => entry.serverKey === serverKey && entry.kind === 'remote');
  deps.upsertRemoteEntry({
    serverKey,
    kind: 'remote',
    name,
    ...(existing?.nickname === undefined ? {} : { nickname: existing.nickname }),
    baseUrl,
    lastSeenAt: new Date(now()).toISOString(),
  });
  return { status: 'added', serverKey };
}

/**
 * Replaces the saved credential of one known remote. The pasted string must
 * address the same server (its key derives from the canonical address);
 * anything else is rejected before a probe or a write. On success the
 * entry keeps its nickname and name, and the connection is left alone: the
 * active workspace does not change.
 */
export async function renewRemoteServer(
  request: RemoteServerRenewRequest,
  deps: AddRemoteServerDeps,
): Promise<RemoteServerRenewResult> {
  const now = deps.now ?? (() => Date.now());
  const probeMs = deps.timeouts?.healthProbeMs ?? REMOTE_HEALTH_PROBE_MS;

  function savedRemote(): KnownServer {
    const entry = deps
      .knownServers()
      .known.find((item) => item.serverKey === request.serverKey && item.kind === 'remote');
    if (entry === undefined) {
      throw new CanonicalErrorException(buildCanonicalError('E_SERVER_UNKNOWN'));
    }
    return entry;
  }
  const { serverKey } = savedRemote();
  const parsed = parseConnectionString(request.connectionString);
  if (serverKeyForBaseUrl(parsed.baseUrl) !== serverKey) {
    deps.log(`renew-remote-server failed: ${E_REMOTE_RENEW_MISMATCH}`);
    fail(E_REMOTE_RENEW_MISMATCH);
  }
  await verifyRemote('renew-remote-server', parsed, deps, probeMs);
  // The saved server may have been renamed or removed during verification.
  const entry = savedRemote();
  storeToken('renew-remote-server', serverKey, parsed.token, deps);
  deps.upsertRemoteEntry({ ...entry, lastSeenAt: new Date(now()).toISOString() });
  return { status: 'renewed', serverKey };
}
