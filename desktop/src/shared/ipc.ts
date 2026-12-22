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
 * The complete IPC surface between renderer and main. Each renderer method
 * has a zod request/response contract here and a fixed channel name in
 * ipcChannels.ts; there is no generic invoke passthrough.
 */
import {
  AttentionClickCheckSchema,
  AttentionClickReadinessSchema,
  AttentionClickRefSchema,
  SettingsBlockingSchema,
  type AttentionClickCheck,
  type AttentionClickEvent,
} from './attentionClick';
import { z } from 'zod';
import { CanonicalErrorSchema, type CanonicalError } from './api/parse';
import type { IpcMethod } from './ipcChannels';
import { defined } from './defined';

export type { CanonicalError } from './api/parse';

export const ATTENTION_ALREADY_RESOLVED_NOTICE =
  'This item was already resolved. The inbox has been refreshed.';
export const ATTENTION_SUBMITTED_NOTICE = 'Submitted. Waiting for the server snapshot...';

/**
 * The two window kinds the app ever opens. The main process keys its window
 * registry by this value and hands it to each renderer as a constructor
 * argument; no other window is detachable.
 */
export const WINDOW_PURPOSES = ['main', 'settings'] as const;

const WindowPurposeSchema = z.enum(WINDOW_PURPOSES);
export type WindowPurpose = z.output<typeof WindowPurposeSchema>;

/**
 * The renderer-argument flag carrying the window purpose across the sandbox
 * boundary (`webPreferences.additionalArguments` → preload `process.argv`).
 */
export const WINDOW_PURPOSE_ARGUMENT_PREFIX = '--agentico-window-purpose=';

/** Reads the purpose out of a renderer's argv, defaulting to the main window. */
export function windowPurposeFromArgv(argv: readonly string[]): WindowPurpose {
  const flag = argv.find((argument) => argument.startsWith(WINDOW_PURPOSE_ARGUMENT_PREFIX));
  if (flag === undefined) {
    return 'main';
  }
  const parsed = WindowPurposeSchema.safeParse(flag.slice(WINDOW_PURPOSE_ARGUMENT_PREFIX.length));
  return parsed.success ? parsed.data : 'main';
}

// --- Error shapes crossing the boundary -------------------------------------

/**
 * Every invoke resolves to this envelope so failures stay typed. The error
 * branch carries exactly one shape: the canonical error. Server-emitted
 * canonical errors cross unchanged (the server catalog owns their text);
 * main-process failures are built from the desktop-local E_ catalog.
 */
export const IpcEnvelopeSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: CanonicalErrorSchema }),
]);

export type IpcEnvelope = z.output<typeof IpcEnvelopeSchema>;

// --- Connection state (drives the connection shell) ------------------------

export const CONNECTION_STAGES = [
  'resolve-runtime',
  'discover',
  'connect',
  'wait-health',
  'authenticate',
  'ready',
] as const;

export type ConnectionStage = (typeof CONNECTION_STAGES)[number];

/** Terminal states that surface the error panel and a manual retry path. */
const CONNECTION_ERROR_STATUSES = [
  'incompatible',
  'resources-missing',
  'launch-failed',
  'crashed',
  'error',
] as const;

type ConnectionStatus =
  | 'idle'
  | 'resolving-runtime'
  | 'discovering'
  | 'attaching'
  | 'launching'
  | (typeof CONNECTION_ERROR_STATUSES)[number]
  | 'waiting-health'
  | 'connecting'
  | 'awaiting-server-choice'
  | 'ready';

type ConnectionErrorStatus = (typeof CONNECTION_ERROR_STATUSES)[number];

function isConnectionErrorStatus(status: ConnectionStatus): status is ConnectionErrorStatus {
  return (CONNECTION_ERROR_STATUSES as readonly ConnectionStatus[]).includes(status);
}

/**
 * Who owns the server process: `app-owned` children may be stopped by the
 * app on quit; `external` servers are never signalled or terminated.
 */
const ServerOwnershipSchema = z.enum(['none', 'external', 'app-owned']);
export type ServerOwnership = z.output<typeof ServerOwnershipSchema>;

/** Server build identity (informational; never gates compatibility). */
const ServerBuildInfoSchema = z.strictObject({
  version: z.string(),
  revision: z.string().optional(),
});

/**
 * Whether a server is a locally spawned or registry-discovered runtime
 * (`local`, identified by its runtime dir) or a remotely reachable plain-http
 * endpoint (`remote`, identified by URL). Persisted local entries must carry
 * `runtimeDir`; remote entries must not.
 */
const ServerKindSchema = z.enum(['local', 'remote']);

const SERVER_ROW_HEALTH = ['healthy', 'unreachable', 'probing'] as const;
const ServerRowHealthSchema = z.enum(SERVER_ROW_HEALTH);

/**
 * A registry candidate offered in the picker. Strictly renderer-safe: the
 * opaque identity key, the display name, and the runtime dir that
 * disambiguates duplicate names — never a token. Remote candidates resolve
 * from the persisted known-servers list instead of the registry: they have
 * no runtime dir, and they carry the health verdict of the bounded
 * auth-exempt probe run while the picker snapshot was assembled.
 */
const ServerChoiceCandidateSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
  kind: ServerKindSchema,
  name: z.string().max(64).nullable(),
  /** Absent on remote candidates (no co-located runtime exists). */
  runtimeDir: z.string().max(4096).optional(),
  /** Present on remote candidates: the one-shot verdict of the picker's probe. */
  health: ServerRowHealthSchema.optional(),
});
export type ServerChoiceCandidate = z.output<typeof ServerChoiceCandidateSchema>;

/** Fields every connection-state variant shares apart from its lifecycle stage. */
const connectionStateBase = {
  /**
   * The server the current attempt is reaching, as soon as main knows it:
   * the registry candidate, discovery record, remote entry or bundled
   * runtime being attached or launched. Renderer-safe identity only.
   * Absent before discovery decides and on ready states, which carry the
   * connected identity instead.
   */
  target: ServerChoiceCandidateSchema.optional(),
  detail: z.string(),
  serverBuild: ServerBuildInfoSchema.optional(),
  /**
   * The connected server's display name, when it reports one (server-side
   * cap: MaxServerNameLength = 64). Purely informational — never gates
   * compatibility; absent/null for older servers and before connect.
   */
  serverName: z.string().max(64).nullable().optional(),
  /**
   * The runtime directory the gateway actually resolved and connected with.
   * Absent until the connect cycle resolves the selected runtime; null when
   * no runtime has been resolved yet. The renderer compares this against
   * `settings.runtime.selection` to derive restart-pending state
   * authoritatively, without transient component state.
   */
  connectedRuntimeDir: z.string().max(4096).nullable().optional(),
  /**
   * The connected server's stable identity (the known-servers key:
   * a sha256 prefix of the canonical runtime dir). Renderer-safe and
   * credential-free; the renderer keys per-server UI state on it. Absent until
   * an attach target is known.
   */
  serverKey: z.string().min(1).max(64).nullable().optional(),
} as const;

const connectionStage = <T extends ConnectionStage>(stage: T) => z.literal(stage);

/** Startup progress before any server exists to own or attach to. */
const ConnectionIdleStateSchema = z.strictObject({
  status: z.literal('idle'),
  stage: connectionStage('resolve-runtime'),
  ...connectionStateBase,
  ownership: z.literal('none'),
});
const ConnectionResolvingRuntimeStateSchema = z.strictObject({
  status: z.literal('resolving-runtime'),
  stage: connectionStage('resolve-runtime'),
  ...connectionStateBase,
  ownership: z.literal('none'),
});
const ConnectionDiscoveringStateSchema = z.strictObject({
  status: z.literal('discovering'),
  stage: connectionStage('discover'),
  ...connectionStateBase,
  ownership: z.literal('none'),
});
const ConnectionAttachingStateSchema = z.strictObject({
  status: z.literal('attaching'),
  stage: connectionStage('connect'),
  ...connectionStateBase,
  ownership: z.literal('none'),
});
const ConnectionLaunchingStateSchema = z.strictObject({
  status: z.literal('launching'),
  stage: connectionStage('connect'),
  ...connectionStateBase,
  ownership: z.literal('none'),
});

/** Supervising the freshly spawned child, which is always app-owned. */
const ConnectionSupervisingStateSchema = z.strictObject({
  status: z.literal('waiting-health'),
  stage: connectionStage('wait-health'),
  ...connectionStateBase,
  ownership: z.literal('app-owned'),
});

/** Authenticating against a concrete server, so ownership is decided. */
const ConnectionAuthenticatingStateSchema = z.strictObject({
  status: z.literal('connecting'),
  stage: connectionStage('authenticate'),
  ...connectionStateBase,
  ownership: z.enum(['external', 'app-owned']),
});

/**
 * Connected: always names who owns the server, never carries an error, and
 * always stamps the connection's locality (`kind`) — the single authoritative
 * signal for whether the app talks to a co-located runtime or a remote
 * endpoint. Main-process-owned: the gateway stamps it from its internal
 * attach bookkeeping; consumers never derive it from the server list.
 */
const ConnectionReadyStateSchema = z.strictObject({
  status: z.literal('ready'),
  stage: connectionStage('ready'),
  ...connectionStateBase,
  ownership: z.enum(['external', 'app-owned']),
  kind: ServerKindSchema,
});

/** Hard bound on the picker snapshot; the registry scanner already sorts. */
export const MAX_SERVER_CHOICE_CANDIDATES = 32;

/**
 * Recovery context carried by a failed server switch: the attempted target
 * (for "Retry") and the previously connected server's identity (for
 * "Back to <name>"). Renderer-safe only — keys, names, runtime dirs; never
 * tokens or URLs. Absent from errors unrelated to switching.
 */
const SwitchContextSchema = z.strictObject({
  attempted: ServerChoiceCandidateSchema,
  previous: ServerChoiceCandidateSchema.nullable(),
  /**
   * Present when the attempted target is the app's own bundled runtime,
   * reached through the start-local action rather than a plain switch. Retry
   * then re-invokes start-local (which may spawn) instead of the attach-only
   * switch, which would fail again against a runtime that is not running.
   */
  startLocal: z.literal(true).optional(),
});
export type SwitchContext = z.output<typeof SwitchContextSchema>;

/**
 * A user-decision state: several live servers compete and nothing else can
 * proceed until the user picks one (attach-only snapshot — retry rescans).
 * It is neither pending nor an error: connecting waits on a human choice.
 */
const ConnectionAwaitingServerChoiceStateSchema = z.strictObject({
  status: z.literal('awaiting-server-choice'),
  stage: connectionStage('connect'),
  ...connectionStateBase,
  ownership: z.literal('none'),
  candidates: z.array(ServerChoiceCandidateSchema).min(2).max(MAX_SERVER_CHOICE_CANDIDATES),
});

/**
 * What a plain Retry of a failure without a switch or link context does:
 * `remote` re-attaches the remembered remote server directly, `discovery`
 * reruns ordinary local discovery, which may attach to another running
 * server or start the bundled runtime. Stamped by main, which alone knows
 * the last-used pointer.
 */
const ConnectionRetryScopeSchema = z.enum(['remote', 'discovery']);
export type ConnectionRetryScope = z.output<typeof ConnectionRetryScopeSchema>;

/**
 * Main's actual automatic recovery for a lost connection: the app-managed
 * child's bounded crash restarts or the bounded background re-probe of a
 * lost remote. `scheduled` means another attempt will run on its own;
 * `exhausted` means the budget ran out; `unavailable` means the attempt
 * could not be scheduled. Only manual recovery remains in the last two.
 */
const ConnectionRecoverySchema = z.strictObject({
  owner: z.enum(['app-managed', 'remote']),
  state: z.enum(['scheduled', 'exhausted', 'unavailable']),
  /** Automatic attempts started so far, including a scheduled one. */
  attempt: z.number().int().min(0).max(1000),
  /** The attempt budget when it is counted in attempts. */
  limit: z.number().int().min(1).max(1000).optional(),
});
export type ConnectionRecovery = z.output<typeof ConnectionRecoverySchema>;

/** Fields every terminal failure shares beside its canonical error. */
const connectionFailureBase = {
  ownership: ServerOwnershipSchema,
  error: CanonicalErrorSchema,
  retryScope: ConnectionRetryScopeSchema.optional(),
  recovery: ConnectionRecoverySchema.optional(),
} as const;

/**
 * Terminal failures always carry a canonical error. For failures of the
 * app-owned child, the canonical error's `diagnostics` string folds the
 * bounded, redacted launch command context and log tail (last 20 lines,
 * 512 chars per line) — assembled by the gateway where it scrubs them today.
 */
const ConnectionIncompatibleStateSchema = z.strictObject({
  status: z.literal('incompatible'),
  stage: connectionStage('connect'),
  ...connectionStateBase,
  ...connectionFailureBase,
});
const ConnectionResourcesMissingStateSchema = z.strictObject({
  status: z.literal('resources-missing'),
  stage: connectionStage('connect'),
  ...connectionStateBase,
  ...connectionFailureBase,
});
const ConnectionLaunchFailedStateSchema = z.strictObject({
  status: z.literal('launch-failed'),
  stage: z.enum(['connect', 'wait-health', 'authenticate']),
  ...connectionStateBase,
  ...connectionFailureBase,
});
const ConnectionCrashedStateSchema = z.strictObject({
  status: z.literal('crashed'),
  stage: connectionStage('connect'),
  ...connectionStateBase,
  ...connectionFailureBase,
});
const ConnectionUnexpectedErrorStateSchema = z.strictObject({
  status: z.literal('error'),
  stage: z.enum(['resolve-runtime', 'discover', 'connect', 'wait-health', 'authenticate']),
  ...connectionStateBase,
  ...connectionFailureBase,
  /** Present when this failure interrupted a server switch. */
  switchContext: SwitchContextSchema.optional(),
  /**
   * Present when a connection-string link that launched the app could not
   * be used: the bundled runtime was deliberately not started in its place.
   * The connection shell offers an explicit start-local escape hatch on it;
   * nothing ever falls back automatically.
   */
  startupLink: z.literal(true).optional(),
});

/**
 * The renderer-visible connection model, discriminated on `status` so
 * impossible combinations — a ready state with no ownership, a terminal
 * failure without error detail, an in-flight state carrying an error —
 * are unrepresentable. Strict by design: any foreign field — in particular
 * anything token-shaped — fails validation at the preload and IPC
 * boundaries. Credentials never appear here.
 */
export const ConnectionStateSchema = z.discriminatedUnion('status', [
  ConnectionIdleStateSchema,
  ConnectionResolvingRuntimeStateSchema,
  ConnectionDiscoveringStateSchema,
  ConnectionAttachingStateSchema,
  ConnectionLaunchingStateSchema,
  ConnectionSupervisingStateSchema,
  ConnectionAuthenticatingStateSchema,
  ConnectionAwaitingServerChoiceStateSchema,
  ConnectionReadyStateSchema,
  ConnectionIncompatibleStateSchema,
  ConnectionResourcesMissingStateSchema,
  ConnectionLaunchFailedStateSchema,
  ConnectionCrashedStateSchema,
  ConnectionUnexpectedErrorStateSchema,
]);

export type ConnectionState = z.output<typeof ConnectionStateSchema>;
type ConnectionErrorState = Extract<ConnectionState, { status: ConnectionErrorStatus }>;

/**
 * The picker choice: the opaque identity key of one candidate from the
 * awaiting-server-choice snapshot. Never a URL or token.
 */
const ChooseServerRequestSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
});
export type ChooseServerRequest = z.output<typeof ChooseServerRequestSchema>;

/**
 * A mid-session server switch request: the identity key of a server from the
 * footer switcher's list (registry scan union persisted known-servers). Unlike
 * chooseServer this is not gated on awaiting-server-choice; it is invokable
 * while ready and from a failed switch's error state.
 */
const SwitchServerRequestSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
});
export type SwitchServerRequest = z.output<typeof SwitchServerRequestSchema>;

/**
 * The bundled runtime as the renderer sees it: the identity key and runtime
 * dir the app's own runtime selection resolves to, and whether a live server
 * for that dir is currently in the registry. Never a base URL or token. The
 * Servers pane folds any known-servers entry with this key into its
 * permanent "This machine" row.
 */
const BundledRuntimeInfoSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
  runtimeDir: z.string().max(4096),
  running: z.boolean(),
});
export type BundledRuntimeInfo = z.output<typeof BundledRuntimeInfoSchema>;

// --- Footer switcher server list (renderer-safe) ----------------------------
// Union of the live registry scan and the persisted known-servers list,
// probed for liveness while the switcher popover is open. Rows NEVER carry
// tokens or other credential material; base URLs stay in the main process.

const ServerListRowSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
  kind: ServerKindSchema,
  name: z.string().max(64).nullable(),
  /** User-assigned label from the persisted entry; wins over `name` for display. */
  nickname: z.string().max(64).optional(),
  runtimeDir: z.string().max(4096).optional(),
  current: z.boolean(),
  health: ServerRowHealthSchema,
  /** Present on the connected server when its own update snapshot is known. */
  serverUpdate: z.strictObject({ available: z.boolean(), latest: z.string().max(80) }).optional(),
});
export type ServerListRow = z.output<typeof ServerListRowSchema>;

export const ServerListSnapshotSchema = z.strictObject({
  rows: z.array(ServerListRowSchema).max(MAX_SERVER_CHOICE_CANDIDATES),
  /** The app's own bundled runtime; absent only when the list has no runtime selection. */
  bundled: BundledRuntimeInfoSchema.optional(),
});
export type ServerListSnapshot = z.output<typeof ServerListSnapshotSchema>;

/**
 * Bounds health probing to the switcher popover's lifetime: `open: true`
 * kicks an immediate probe round and a light interval, `open: false` stops
 * all polling. The response is the freshest snapshot at apply time; further
 * updates stream over IPC_EVENTS.serversChanged.
 */
const ServersProbeRequestSchema = z.strictObject({
  open: z.boolean(),
});
type ServersProbeRequest = z.output<typeof ServersProbeRequestSchema>;

// --- Add-remote-server flow --------------------------------------------------
// The connection string (which embeds the bearer token) crosses renderer →
// main exactly once, inside the request arguments; it is never persisted,
// logged, or echoed. The response is deliberately strict: only a status and
// a serverKey are representable, so token-shaped fields can never leak.

export const RemoteServerAddRequestSchema = z.strictObject({
  connectionString: z.string().min(1).max(2048),
});
export type RemoteServerAddRequest = z.output<typeof RemoteServerAddRequestSchema>;

const RemoteServerAddKeySchema = z.string().regex(/^[0-9a-f]{32}$/);

/**
 * Success outcomes of the add-server flow. All failures travel the standard
 * { ok: false, error: CanonicalError } envelope instead, so no failure
 * variant exists here. `duplicate-local` means the probed server IS a known
 * local server (matched on runtime identity); the UI can offer to switch to
 * `serverKey`. An unavailable OS keychain is a failure
 * (E_REMOTE_KEYCHAIN_UNAVAILABLE): nothing is saved and nothing switches.
 */
export const RemoteServerAddResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('added'), serverKey: RemoteServerAddKeySchema }),
  z.strictObject({ status: z.literal('duplicate-local'), serverKey: RemoteServerAddKeySchema }),
]);
export type RemoteServerAddResult = z.output<typeof RemoteServerAddResultSchema>;

/**
 * Renews the saved credential of one known remote. Like add, the connection
 * string crosses exactly once and is never echoed; the server must be the
 * one `serverKey` names, or nothing is stored.
 */
export const RemoteServerRenewRequestSchema = z.strictObject({
  serverKey: RemoteServerAddKeySchema,
  connectionString: z.string().min(1).max(2048),
});
export type RemoteServerRenewRequest = z.output<typeof RemoteServerRenewRequestSchema>;

export const RemoteServerRenewResultSchema = z.strictObject({
  status: z.literal('renewed'),
  serverKey: RemoteServerAddKeySchema,
});
export type RemoteServerRenewResult = z.output<typeof RemoteServerRenewResultSchema>;

// --- Bundled runtime folder (Settings › Advanced) ----------------------------
// Paths are compared canonically in main (realpath + normalize). A change is
// pending only while the app-owned bundled runtime runs from a folder other
// than the configured one; which server is connected never creates one.

const RuntimeFolderPathSchema = z.string().max(4096);

export const RuntimeFolderStatusSchema = z.strictObject({
  /** The persisted preference (null = default) and the folder it resolves to. */
  configured: z.strictObject({
    selection: z.string().max(200).nullable(),
    runtimeDir: RuntimeFolderPathSchema,
  }),
  /** The bundled runtime: the folder its app-owned process runs from, if any. */
  bundled: z.strictObject({
    serverKey: z.string().min(1).max(64),
    runningRuntimeDir: RuntimeFolderPathSchema.nullable(),
    appOwned: z.boolean(),
  }),
  /** The connected server, when one is ready. */
  connected: z
    .strictObject({
      serverKey: z.string().min(1).max(64).nullable(),
      kind: z.enum(['local', 'remote']),
      runtimeDir: RuntimeFolderPathSchema.nullable(),
      ownership: z.enum(['app-owned', 'external', 'none']),
      isBundled: z.boolean(),
    })
    .nullable(),
  /** The configured folder the next restart of the bundled runtime will use. */
  pendingRuntimeDir: RuntimeFolderPathSchema.nullable(),
  /** A restart cycle started from Advanced is in flight. */
  restarting: z.boolean(),
});
export type RuntimeFolderStatus = z.output<typeof RuntimeFolderStatusSchema>;

export const RuntimeFolderSetRequestSchema = z.strictObject({
  path: z.string().min(1).max(200),
});
export type RuntimeFolderSetRequest = z.output<typeof RuntimeFolderSetRequestSchema>;

export const RuntimeFolderSetResultSchema = z.strictObject({
  /** False when the picked folder is canonically the configured one: nothing was written. */
  changed: z.boolean(),
  status: RuntimeFolderStatusSchema,
});
export type RuntimeFolderSetResult = z.output<typeof RuntimeFolderSetResultSchema>;

/** Binds a check or restart to the pending folder the person was shown. */
export const RuntimeRestartRequestSchema = z.strictObject({
  runtimeDir: RuntimeFolderPathSchema.min(1),
});
export type RuntimeRestartRequest = z.output<typeof RuntimeRestartRequestSchema>;

/**
 * Why a restart cannot run now. `busy`: sessions are working; `waiting`: the
 * Supervisor (or a session) waits for input; `unknown`: work could not be
 * read; `connected-elsewhere`: the bundled runtime is not the connected
 * server; `not-owned`: the runtime was not started by this app;
 * `path-changed`/`not-pending`: the prompt no longer matches the state;
 * `restarting`: a restart is already in flight.
 */
export const RuntimeRestartBlockSchema = z.enum([
  'busy',
  'waiting',
  'unknown',
  'connected-elsewhere',
  'not-connected',
  'not-owned',
  'path-changed',
  'not-pending',
  'restarting',
]);
export type RuntimeRestartBlock = z.output<typeof RuntimeRestartBlockSchema>;

export const RuntimeRestartCheckSchema = z.discriminatedUnion('eligible', [
  z.strictObject({ eligible: z.literal(true), runtimeDir: RuntimeFolderPathSchema }),
  z.strictObject({
    eligible: z.literal(false),
    reason: RuntimeRestartBlockSchema,
    /** Counts behind `busy`/`waiting`, for a specific reason line. */
    activeSessions: z.number().int().nonnegative().optional(),
    supervisor: z.enum(['working', 'waiting']).optional(),
  }),
]);
export type RuntimeRestartCheck = z.output<typeof RuntimeRestartCheckSchema>;

export const RuntimeRestartResultSchema = z.discriminatedUnion('status', [
  /** Reconnected and the connected bundled runtime runs from the requested folder. */
  z.strictObject({ status: z.literal('applied'), runtimeDir: RuntimeFolderPathSchema }),
  /** Not started: the activation-time recheck blocked it. */
  z.strictObject({ status: z.literal('blocked'), check: RuntimeRestartCheckSchema }),
  /** Restarted, but the connection ended up elsewhere (or not at all). */
  z.strictObject({
    status: z.literal('different-destination'),
    connectedRuntimeDir: RuntimeFolderPathSchema.nullable(),
  }),
  /** The restart cycle failed; the connection surface carries the reason. */
  z.strictObject({ status: z.literal('failed') }),
]);
export type RuntimeRestartResult = z.output<typeof RuntimeRestartResultSchema>;

// --- Remove-server flow / stored-token status --------------------------------
// Removal is main-side orchestrated: the dedicated channel deletes the token
// blob (remote only), drops the settings entry via removeKnown, and tears
// down the connection back into the startup selection flow when the removed
// server was the active one. The response is the resulting ConnectionState.

export const ServerRemoveRequestSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
});
export type ServerRemoveRequest = z.output<typeof ServerRemoveRequestSchema>;

export const ServerTokenStatusRequestSchema = z.strictObject({
  serverKey: z.string().min(1).max(64),
});
export type ServerTokenStatusRequest = z.output<typeof ServerTokenStatusRequestSchema>;

/**
 * Stored-credential status for the Servers pane's details affordance. `local`
 * is the answer for any non-remote entry (locals carry no remote token);
 * `session-only` means no readable blob exists so the entry works only while
 * credentials are re-pasted; `re-paste-required` means a blob exists but
 * cannot be decrypted on this machine.
 */
const SERVER_TOKEN_STATUS = ['local', 'saved', 'session-only', 're-paste-required'] as const;
const ServerTokenStatusSchema = z.enum(SERVER_TOKEN_STATUS);
export type ServerTokenStatus = z.output<typeof ServerTokenStatusSchema>;

export const ServerTokenStatusResultSchema = z.strictObject({
  status: ServerTokenStatusSchema,
});
export type ServerTokenStatusResult = z.output<typeof ServerTokenStatusResultSchema>;

/** Narrows to the failure variant, which always carries error detail. */
export function isConnectionErrorState(state: ConnectionState): state is ConnectionErrorState {
  return isConnectionErrorStatus(state.status);
}

// --- Readiness (renderer-facing view of the authoritative server snapshot) ---
// Strict by design: any foreign field — in particular anything token-shaped —
// fails validation at the IPC boundary. The renderer never receives raw
// server payloads; the main process maps them into this shape. Readiness
// issues are the canonical catalog-rendered error for their code: the strict
// canonical schema accepts them and rejects the pre-canonical
// `{code, message, remedy}` shape.

/** The readiness issue codes the server catalog defines, for step mapping. */
export type ReadinessIssueCode =
  | 'missing_executable'
  | 'unsupported_version'
  | 'unauthenticated'
  | 'models_unavailable'
  | 'invalid_configuration'
  | 'invalid_workspace_root'
  | 'invalid_repository';

/** Canonical catalog-rendered readiness issue — the one error shape. */
const ReadinessIssueSchema = CanonicalErrorSchema;
export type ReadinessIssue = CanonicalError;

const ProviderReadinessSchema = z.strictObject({
  name: z.string(),
  installed: z.boolean(),
  version: z.string().optional(),
  ready: z.boolean(),
  issue: ReadinessIssueSchema.optional(),
  /** Bounded reachability probe of the provider's custom API endpoint;
   * absent when none is configured or the check is pending. Advisory only. */
  endpointReachable: z.boolean().optional(),
  /** Non-blocking warning (`provider_endpoint_unreachable`). */
  warning: ReadinessIssueSchema.optional(),
});

export type ProviderReadiness = z.output<typeof ProviderReadinessSchema>;

const ModelsReadinessSchema = z.strictObject({
  available: z.boolean(),
  models: z.array(z.string()).optional(),
  issue: ReadinessIssueSchema.optional(),
});

const ConfigurationReadinessSchema = z.strictObject({
  valid: z.boolean(),
  issue: ReadinessIssueSchema.optional(),
});

const WorkspaceRootStateSchema = z.strictObject({
  path: z.string(),
  valid: z.boolean(),
  issue: ReadinessIssueSchema.optional(),
  cloneEligible: z.boolean(),
  cloneIssue: ReadinessIssueSchema.optional(),
});

export type WorkspaceRootState = z.output<typeof WorkspaceRootStateSchema>;

/**
 * Server-resolved repository identity. Two catalog entries describe the same
 * repository exactly when their identities are equal; reconciliation across
 * discovery refreshes compares identities, never keys or paths alone. The
 * filesystem fields are decimal text so 64-bit values stay exact.
 */
const RepositoryIdentitySchema = z.strictObject({
  /** Canonical checkout path (symlinks resolved). */
  path: z.string().min(1).max(4096),
  /** Resolved Git common directory; linked worktrees share it with the main checkout. */
  commonDir: z.string().min(1).max(4096),
  /** Device id of the Git common directory, as decimal text. */
  device: z.string().regex(/^[0-9]{1,20}$/),
  /** Inode of the Git common directory, as decimal text. */
  inode: z.string().regex(/^[0-9]{1,20}$/),
  /** Directory creation time, when supported, to detect reused inodes. */
  birthTime: z.string().max(64).optional(),
});

export type RepositoryIdentity = z.output<typeof RepositoryIdentitySchema>;

/**
 * Repository identity equality: the whole server-resolved tuple, never a key
 * or path alone. Shared by the renderer reconciliation and the main-process
 * search/resolve boundaries so both agree on what "the same repository" is.
 */
export function sameRepositoryIdentity(a: RepositoryIdentity, b: RepositoryIdentity): boolean {
  return (
    a.path === b.path &&
    a.commonDir === b.commonDir &&
    a.device === b.device &&
    a.inode === b.inode &&
    (a.birthTime ?? '') === (b.birthTime ?? '')
  );
}

const RepositoryStateSchema = z.strictObject({
  name: z.string(),
  path: z.string(),
  valid: z.boolean(),
  issue: ReadinessIssueSchema.optional(),
  /** Whether the repository can start feature work (has commits). */
  featureReady: z.boolean(),
  /**
   * Server-resolved identity. Absent when the server could not resolve it (or
   * the repository is invalid): such repositories cannot be selected because
   * their selection could not be reconciled across discovery changes.
   */
  identity: RepositoryIdentitySchema.optional(),
});

export type RepositoryState = z.output<typeof RepositoryStateSchema>;

export const ReadinessSnapshotSchema = z.strictObject({
  /** Server-declared mandatory readiness (providers + models + configuration). */
  ready: z.boolean(),
  /** When provider probes last ran (RFC 3339), if known. */
  probedAt: z.string().optional(),
  providers: z.array(ProviderReadinessSchema),
  models: ModelsReadinessSchema,
  configuration: ConfigurationReadinessSchema,
  workspaceRoots: z.array(WorkspaceRootStateSchema),
  repositories: z.array(RepositoryStateSchema),
  /** Flattened outstanding issues across all sections. */
  issues: z.array(ReadinessIssueSchema),
});

export type ReadinessSnapshot = z.output<typeof ReadinessSnapshotSchema>;
/** Mandatory runtime truth, independent of the asynchronously loaded catalog. */
export const RuntimeReadinessSnapshotSchema = ReadinessSnapshotSchema.omit({
  workspaceRoots: true,
  repositories: true,
});
export type RuntimeReadinessSnapshot = z.output<typeof RuntimeReadinessSnapshotSchema>;

// --- Theme ------------------------------------------------------------------
// Declared ahead of the pushed app-event union so the cross-window theme
// broadcast reuses exactly the shape the theme channels return.

export const ThemePreferenceSchema = z.enum(['light', 'dark', 'system']);
export type ThemePreference = z.output<typeof ThemePreferenceSchema>;

const ThemeInfoSchema = z.strictObject({
  preference: ThemePreferenceSchema,
  resolved: z.enum(['light', 'dark']),
});

export type ThemeInfo = z.output<typeof ThemeInfoSchema>;

// --- Server event invalidations (pushed main → renderer) --------------------
// Carries ONLY invalidation metadata and stream health — never domain
// payloads, summaries, or credentials. Strict schemas fail closed on any
// foreign field at the preload boundary.

/** Event kinds are dotted lowercase identifiers (e.g. `feature.updated`). */
const InvalidationKindSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9._-]+$/i);

export const AppEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('invalidated'),
    /** Server event kind, or the synthetic `resync` full-refresh signal. */
    kind: InvalidationKindSchema,
    resourceType: z.string().max(64).optional(),
    resourceId: z.string().max(200).optional(),
    featureId: z.string().max(200).optional(),
    parentId: z.string().max(200).optional(),
    childId: z.string().max(200).optional(),
    relationshipDeleted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('status'),
    stream: z.enum(['connecting', 'live', 'stale']),
  }),
  z.strictObject({
    type: z.literal('accent'),
    /** Normalized `#rrggbb`; the system accent color (macOS only). */
    color: z.string().regex(/^#[0-9a-f]{6}$/),
  }),
  /**
   * The resolved theme after any window changed the preference. A
   * same-document CustomEvent cannot reach a second window, so the main
   * process re-broadcasts every theme mutation here and every window's
   * `useTheme()` follows it.
   */
  z.strictObject({
    type: z.literal('theme'),
    preference: ThemePreferenceSchema,
    resolved: z.enum(['light', 'dark']),
  }),
  /**
   * The stored native-notification preview preference after any window
   * changed it, so every window shows the value the notification producer
   * now reads. Carries the flag only, never notification content.
   */
  z.strictObject({
    type: z.literal('notifications'),
    previewEnabled: z.boolean(),
  }),
]);

export type AppEvent = z.output<typeof AppEventSchema>;

/**
 * The main window's effective focus (main → renderer on
 * `IPC_EVENTS.windowFocusChanged`): visible and focused, with the
 * packaged-test override applied — the same value the notification gate
 * reads. Pushed on every focus, blur, show, hide and override change, on
 * load and on gateway ready.
 */
export const WindowFocusEventSchema = z.strictObject({
  focused: z.boolean(),
});
export type WindowFocusEvent = z.output<typeof WindowFocusEventSchema>;

/**
 * The deep-linkable Settings destinations. Every value is also a Settings
 * pane id (`SETTINGS_PANES`), so a section name selects a pane directly.
 */
const SettingsSectionSchema = z.enum(['updates', 'diagnostics', 'servers']);
export type SettingsSection = z.output<typeof SettingsSectionSchema>;

/**
 * A within-pane intent a settings deep link can carry: which affordance to
 * focus once the pane is up. Only the Servers pane's add form consumes one
 * today. Kept separate from `settingsSection` so a pane switch and a focus
 * intent ride one atomic route event.
 */
const SETTINGS_FOCUS = ['add-server'] as const;
const SettingsFocusSchema = z.enum(SETTINGS_FOCUS);
export type SettingsFocus = z.output<typeof SettingsFocusSchema>;

// --- Error references ---------------------------------------------------------
// Mirrors the server's ErrorReference wire schema (camelCase here; the
// main-process client re-serializes to snake_case): the durable home of an
// error, picked by `scope` — the home an explain-in-chat question is about
// and the owner reference an owned-error entry carries. The refine enforces
// the same scope-key discipline the server handler enforces, so a reference
// whose keys are missing for or foreign to its scope never reaches the wire.

/** The keys each scope requires; `transaction` additionally allows repository. */
const ERROR_REFERENCE_REQUIRED_KEYS = {
  run: ['featureId'],
  transaction: ['featureId'],
  repository: ['featureId', 'repository'],
  setup: ['featureId', 'taskKey'],
  recovery: ['snapshotId', 'key'],
} as const;

/** The keys each scope rejects even when present and well-formed. */
const ERROR_REFERENCE_FORBIDDEN_KEYS = {
  run: ['repository', 'taskKey', 'snapshotId', 'key'],
  transaction: ['taskKey', 'snapshotId', 'key'],
  repository: ['taskKey', 'snapshotId', 'key'],
  setup: ['repository', 'snapshotId', 'key'],
  recovery: ['featureId', 'repository', 'taskKey'],
} as const;

const ErrorReferenceSchema = z
  .strictObject({
    scope: z.enum(['run', 'transaction', 'repository', 'setup', 'recovery']),
    code: z.string().min(1).max(128),
    featureId: z.string().min(1).max(200).optional(),
    repository: z.string().min(1).max(200).optional(),
    taskKey: z.string().min(1).max(200).optional(),
    snapshotId: z.string().min(1).max(128).optional(),
    key: z.string().min(1).max(500).optional(),
  })
  .superRefine((reference, ctx) => {
    for (const field of ERROR_REFERENCE_REQUIRED_KEYS[reference.scope]) {
      if (reference[field] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `A "${reference.scope}" error reference requires "${field}".`,
        });
      }
    }
    for (const field of ERROR_REFERENCE_FORBIDDEN_KEYS[reference.scope]) {
      if (reference[field] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `"${field}" does not belong to a "${reference.scope}" error reference.`,
        });
      }
    }
  });
export type ErrorReference = z.output<typeof ErrorReferenceSchema>;

/**
 * One current non-warning error a feature (or its active child) owns, as
 * projected on the feature summary: the catalog-rendered canonical error —
 * which never carries diagnostics on this surface — plus the reference to
 * its durable home. Warning-class entries fail validation: warnings never
 * own a presence surface.
 */
export const OwnedErrorSchema = z
  .strictObject({
    ref: ErrorReferenceSchema,
    error: CanonicalErrorSchema,
  })
  .superRefine((entry, ctx) => {
    if (entry.error.class === 'warning') {
      ctx.addIssue({
        code: 'custom',
        path: ['error', 'class'],
        message: 'An owned error never carries the warning class.',
      });
    }
  });
export type OwnedError = z.output<typeof OwnedErrorSchema>;

/**
 * The single shared class-label constant: the label every surface renders
 * for an error class — the ErrorSurface header, the lane and dashboard state
 * labels, the cockpit status chip, the attention inbox's kind label, and the
 * notification type label all read from here so one class always reads as
 * one word.
 */
export const ERROR_CLASS_LABELS: Readonly<Record<CanonicalError['class'], string>> = {
  blocking: 'Failed',
  needs_action: 'Needs your action',
  warning: 'Warning',
};

export const AppRouteEventSchema = z
  .strictObject({
    target: z.enum([
      'palette',
      'help',
      'home',
      // One step through the current server's session history.
      'back',
      'forward',
      'settings',
      'attention',
      // Selects the Supervisor page and focuses its composer, optionally
      // drafting `draft` (with its `errorReference`) into it unsent.
      'supervisor',
      // Selects the Supervisor page and asks it to start a new conversation;
      // the page applies its own confirmation rule.
      'new-conversation',
      // Opens the Recovery sheet; 'bulk' opens the same sheet with its bulk
      // preview loading.
      'recovery',
      'bulk',
      // Opens the setup wizard sheet while the runtime is partially ready.
      'setup',
      'new-feature',
      'toggle-sidebar',
      'toggle-inspector',
      // Carries a feature command's identity, plus the feature and effect the
      // menu displayed: the renderer runs it only if both still hold, so a
      // click that raced a selection or availability change is a no-op.
      'feature-command',
      // Selects the feature named by `featureId` in the sidebar.
      'select-feature',
      // Focuses and opens the footer server switcher (the single switcher UI).
      'switch-server',
    ]),
    attentionId: z.string().min(1).max(500).optional(),
    featureId: z.string().min(1).max(200).optional(),
    settingsSection: SettingsSectionSchema.optional(),
    /** Within-pane focus intent (e.g. the Servers pane's add-server form). */
    settingsFocus: SettingsFocusSchema.optional(),
    /**
     * Main's number for a Settings request, so the Settings window applies
     * each request once whether it arrives as a route or a cold-open take.
     */
    settingsRequest: z.number().int().positive().optional(),
    /** The `feature.*` command id a 'feature-command' route asks the renderer to run. */
    command: z.string().min(1).max(64).optional(),
    /** The effect the invoking menu item displayed, checked again before dispatch. */
    effect: z.string().min(1).max(64).optional(),
    /** The owner context (server, feature, run, pass, schedule) the item was built for. */
    context: z.string().min(1).max(600).optional(),
    /** Opens the palette at one group (“Why unavailable?” opens it at Feature). */
    paletteGroup: z.literal('feature').optional(),
    /** Text drafted into the Supervisor composer unsent; 'supervisor' routes only. */
    draft: z.string().min(1).max(2000).optional(),
    /** Error-home reference the drafted message carries hidden; 'supervisor' routes only. */
    errorReference: ErrorReferenceSchema.optional(),
  })
  .superRefine((event, ctx) => {
    // The draft fields are supervisor-target-only: any other route smuggling
    // one fails closed at the preload boundary, exactly like a foreign field.
    if (event.target === 'supervisor') return;
    for (const field of ['draft', 'errorReference'] as const) {
      if (event[field] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: 'Draft fields are only valid on a supervisor route.',
        });
      }
    }
  });

export type AppRouteEvent = z.output<typeof AppRouteEventSchema>;

export interface RoutedRequest {
  id: number;
  event: AppRouteEvent;
}

// --- Desktop updates --------------------------------------------------------
// Renderer-visible update state is a redacted state machine. Feed access,
// staged filesystem paths, signatures, native install, and restart control stay
// in the main process.

const UpdatePackageFormatSchema = z.enum(['macos', 'appimage', 'deb', 'unknown']);
export type UpdatePackageFormat = z.output<typeof UpdatePackageFormatSchema>;

const UpdateStatusSchema = z.enum([
  'idle',
  'checking',
  'current',
  'available',
  'downloading',
  'ready',
  'scheduled',
  'installing',
  'failed',
]);

const UpdateSignatureStatusSchema = z.enum(['unknown', 'verified', 'failed']);

const UpdateProgressSchema = z.strictObject({
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().positive().optional(),
});

/**
 * Which runtime a desktop restart would touch. `external`: only an attached
 * or remote server, whose work continues. `background-bundled`: the bundled
 * child still runs behind an external connection, so installing waits for an
 * explicit switch back. `unknown`: ownership could not be established.
 */
const UpdateRuntimeSchema = z.enum(['app-owned', 'external', 'background-bundled', 'unknown']);
export type UpdateRuntime = z.output<typeof UpdateRuntimeSchema>;

/** Main's latest account of what a desktop restart would interrupt. */
const UpdateImpactSchema = z.strictObject({
  runtime: UpdateRuntimeSchema,
  workflows: z.number().int().nonnegative().max(100_000),
  /** `busy`: starting or running; `waiting`: on a permission or question. */
  supervisor: z.enum(['none', 'busy', 'waiting']),
  /** Clones, uploads, origin checks and other operations that must finish. */
  protectedOperations: z.number().int().nonnegative().max(100_000),
  /** False when ownership or activity could not be read; never inferred idle. */
  verified: z.boolean(),
});
export type UpdateImpact = z.output<typeof UpdateImpactSchema>;

const UpdateDraftHoldKindSchema = z.enum([
  'supervisor-message',
  'supervisor-queue',
  'attention-answer',
  'creation-form',
  'configuration-form',
  'review-edit',
]);
export type UpdateDraftHoldKind = z.output<typeof UpdateDraftHoldKindSchema>;

/**
 * One piece of unsent local work holding a desktop restart. Names the
 * workspace and the kind of draft only — never its contents.
 */
const UpdateDraftHoldSchema = z.strictObject({
  id: z.string().min(1).max(300),
  kind: UpdateDraftHoldKindSchema,
  workspace: z.string().min(1).max(200),
  window: z.enum(['main', 'settings']),
  /**
   * Its owner can show it now: the Settings window, or the main window on
   * the connected server. Otherwise only Copy and Discard apply.
   */
  reachable: z.boolean().optional(),
  /** Text exists that Copy can put on the clipboard. */
  copyable: z.boolean().optional(),
  /** Fingerprint of the draft as listed; a newer edit no longer matches. */
  revision: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type UpdateDraftHold = z.output<typeof UpdateDraftHoldSchema>;

/** One action on a listed hold; `revision` is the fingerprint the person saw. */
export const UpdateDraftHoldActionRequestSchema = z.strictObject({
  holdId: z.string().min(1).max(300),
  action: z.enum(['return', 'copy', 'discard']),
  revision: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type UpdateDraftHoldActionRequest = z.output<typeof UpdateDraftHoldActionRequestSchema>;

export type UpdateHoldResolution = {
  outcome: 'returned' | 'copied' | 'copy-failed' | 'discarded' | 'changed' | 'gone' | 'unavailable';
  state: UpdateState;
};

/** The Settings window's own unsaved configuration forms, by workspace. */
export const DraftHoldReportSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(300),
        workspace: z.string().min(1).max(200),
      }),
    )
    .max(64),
});
export type DraftHoldReport = z.output<typeof DraftHoldReportSchema>;

export const UpdateStateSchema = z
  .strictObject({
    status: UpdateStatusSchema,
    currentVersion: z.string().min(1).max(80),
    targetVersion: z.string().min(1).max(80).optional(),
    packageFormat: UpdatePackageFormatSchema,
    signatureStatus: UpdateSignatureStatusSchema,
    checkedAt: z.string().datetime().optional(),
    nextCheckAt: z.string().datetime().optional(),
    releaseNotesUrl: z.string().url().optional(),
    message: z.string().max(500),
    guidance: z.array(z.string().max(240)).max(6).optional(),
    progress: UpdateProgressSchema.optional(),
    activeWorkSummary: z.string().max(240).optional(),
    impact: UpdateImpactSchema.optional(),
    /** Unsent local work that held the last install attempt. */
    holds: z.array(UpdateDraftHoldSchema).max(64).optional(),
    /** Why an Install when idle choice was withdrawn; cleared by a fresh choice. */
    withdrawn: z.string().max(300).optional(),
    // Present exactly when status is 'failed': the canonical error the
    // coordinator authored from the desktop catalog for that failure.
    error: CanonicalErrorSchema.optional(),
  })
  .superRefine((state, ctx) => {
    const failed = state.status === 'failed';
    const carriesError = state.error !== undefined;
    if (failed && !carriesError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: "a 'failed' update state must carry a canonical error",
      });
    }
    if (!failed && carriesError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: "only a 'failed' update state may carry a canonical error",
      });
    }
  });
export type UpdateState = z.output<typeof UpdateStateSchema>;

const UpdateInstallNowRequestSchema = z.strictObject({
  consent: z.literal(true),
  stopActiveWork: z.boolean(),
});
export type UpdateInstallNowRequest = z.output<typeof UpdateInstallNowRequestSchema>;

// --- Connected server self-update -------------------------------------------
// Renderer-safe projection of GET /api/v1/update on the connected server. The
// main process maps the wire snapshot; the renderer only ever sees this.

const ServerUpdateStatusSchema = z.enum([
  'idle',
  'checking',
  'up_to_date',
  'available',
  'downloading',
  'verified',
  'scheduled',
  'draining',
  'restarting',
  'confirmed',
  'failed',
  'unsupported',
  'disabled',
]);

const ServerUpdatePolicySchema = z.enum(['off', 'notify', 'auto']);

/** Structured live-work counts from the same snapshot; advisory, never reservations. */
const ServerUpdateActivitySchema = z.strictObject({
  features: z.number().int().nonnegative(),
  supervisorActive: z.boolean(),
  supervisorWaiting: z.boolean(),
  /** Clones, uploads and origin checks: they block an immediate install. */
  repository: z.number().int().nonnegative(),
  /** Held admission reservations (protected or unknown work). */
  pendingAdmissions: z.number().int().nonnegative(),
  detectionFailed: z.boolean(),
});
export type ServerUpdateActivity = z.output<typeof ServerUpdateActivitySchema>;

/** The server and connection a reading came from; every mutation repeats it. */
const ServerUpdateBindingSchema = z.strictObject({
  serverKey: z.string().min(1).max(200),
  generation: z.number().int().nonnegative(),
});
export type ServerUpdateBinding = z.output<typeof ServerUpdateBindingSchema>;

export const ServerUpdateStateSchema = z.strictObject({
  status: ServerUpdateStatusSchema,
  policy: ServerUpdatePolicySchema,
  binding: ServerUpdateBindingSchema.optional(),
  currentVersion: z.string().min(1).max(80),
  latestVersion: z.string().max(80).optional(),
  targetVersion: z.string().max(80).optional(),
  releaseUrl: z.string().url().optional(),
  installation: z.string().max(32),
  remediation: z.string().max(500).optional(),
  signature: z.enum(['unverified', 'verified']),
  /** Waiting method of the active install operation. */
  method: z.enum(['now', 'idle']).optional(),
  stopActiveWork: z.boolean().optional(),
  /** Next maintenance-window opening an automatic install waits for. */
  scheduledFor: z.string().datetime().optional(),
  lastCheckAt: z.string().datetime().optional(),
  lastSuccessAt: z.string().datetime().optional(),
  nextCheckAt: z.string().datetime().optional(),
  /** Server-imposed floor before another explicit check is accepted. */
  retryNotBefore: z.string().datetime().optional(),
  /** Prose summary of live work on the server; absent when idle. */
  activeWorkSummary: z.string().max(240).optional(),
  activity: ServerUpdateActivitySchema.optional(),
  /** The latest release was rolled back or suppressed; it is not installable. */
  rolledBack: z.boolean().optional(),
  /** The last settled installation, from the server's public receipt. */
  receipt: z
    .strictObject({
      outcome: z.enum(['pending', 'confirmed', 'rolled_back']),
      fromVersion: z.string().max(80),
      toVersion: z.string().max(80),
      completedAt: z.string().datetime().optional(),
    })
    .optional(),
  error: CanonicalErrorSchema.optional(),
});
export type ServerUpdateState = z.output<typeof ServerUpdateStateSchema>;

/** The reading a choice was made from: same server, connection and version. */
const ServerUpdateExpectationSchema = ServerUpdateBindingSchema.extend({
  version: z.string().min(1).max(80),
});
export type ServerUpdateExpectation = z.output<typeof ServerUpdateExpectationSchema>;

const ServerUpdateInstallRequestSchema = z.strictObject({
  when: z.enum(['now', 'idle']),
  stopActiveWork: z.boolean().optional(),
  expected: ServerUpdateExpectationSchema,
});
export type ServerUpdateInstallRequest = z.output<typeof ServerUpdateInstallRequestSchema>;

const ServerUpdateCancelRequestSchema = z.strictObject({
  expected: ServerUpdateExpectationSchema,
});
export type ServerUpdateCancelRequest = z.output<typeof ServerUpdateCancelRequestSchema>;

// --- Local diagnostics ------------------------------------------------------
// Diagnostics payloads contain already-redacted bounded records only. They do
// not expose the app-owned diagnostics root path, file names, transcripts,
// prompts, arguments, environment values, or arbitrary read/delete targets.

const DiagnosticLevelSchema = z.enum(['info', 'warn', 'error']);
export type DiagnosticLevel = z.output<typeof DiagnosticLevelSchema>;

const DiagnosticSourceSchema = z.enum(['electron', 'server', 'update', 'crash']);
export type DiagnosticSource = z.output<typeof DiagnosticSourceSchema>;

const DiagnosticEntrySchema = z.strictObject({
  id: z.string().min(1).max(80),
  time: z.string().datetime(),
  source: DiagnosticSourceSchema,
  level: DiagnosticLevelSchema,
  message: z.string().min(1).max(700),
  detail: z.string().max(1200).optional(),
  /**
   * `local` records are kept on this desktop and removed by Clear; `live`
   * entries are read from the running server's current output and survive it.
   */
  origin: z.enum(['local', 'live']).optional(),
});
export type DiagnosticEntry = z.output<typeof DiagnosticEntrySchema>;

const CrashMetadataSchema = z.strictObject({
  id: z.string().min(1).max(80),
  time: z.string().datetime(),
  version: z.string().max(80),
  revision: z.string().max(80).optional(),
  platform: z.string().max(40),
  architecture: z.string().max(40),
  processRole: z.enum(['main', 'renderer', 'server', 'utility']),
  category: z.string().max(80),
  context: z.string().max(700).optional(),
});
export type CrashMetadata = z.output<typeof CrashMetadataSchema>;

const DiagnosticsRetentionSchema = z.strictObject({
  maxBytes: z.number().int().positive(),
  maxAgeDays: z.number().int().positive(),
  maxCrashRecords: z.number().int().positive(),
  currentBytes: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  crashCount: z.number().int().nonnegative(),
  /** Records kept on this desktop (Clear removes them). */
  localEntryCount: z.number().int().nonnegative().optional(),
  /** Entries read live from the running server's output (Clear leaves them). */
  liveEntryCount: z.number().int().nonnegative().optional(),
});
export type DiagnosticsRetention = z.output<typeof DiagnosticsRetentionSchema>;

const DiagnosticsSnapshotSchema = z.strictObject({
  retention: DiagnosticsRetentionSchema,
  entries: z.array(DiagnosticEntrySchema).max(200),
  crashes: z.array(CrashMetadataSchema).max(10),
});
export type DiagnosticsSnapshot = z.output<typeof DiagnosticsSnapshotSchema>;

/**
 * Reveal Folder's outcome. The OS can refuse without throwing (an empty
 * `openPath` result is success), so a failure is typed rather than thrown and
 * never carries the folder path or the OS message.
 */
const DiagnosticsRevealResultSchema = z.strictObject({
  ok: z.boolean(),
  failure: z.enum(['open-failed', 'unavailable']).optional(),
});
export type DiagnosticsRevealResult = z.output<typeof DiagnosticsRevealResultSchema>;

// --- Workspace/setup operations ----------------------------------------------

/**
 * The only path shape allowed across the IPC boundary: an absolute POSIX
 * path with no NUL/control separators. Relative paths and anything else
 * fail closed at the schema layer.
 */
export const AbsolutePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith('/') && !value.includes('\0') && !value.includes('\n'), {
    message: 'Expected an absolute path.',
  });

/** Native directory-picker result; `path` is null when the user cancelled. */
const PickedDirectorySchema = z.strictObject({
  path: AbsolutePathSchema.nullable(),
});

export type PickedDirectory = z.output<typeof PickedDirectorySchema>;

/**
 * Repository initialization requires explicit consent at the schema layer:
 * a request without `consent: true` never reaches the service.
 */
export const InitRepositoryRequestSchema = z.strictObject({
  path: AbsolutePathSchema,
  consent: z.literal(true),
});
export type InitRepositoryRequest = z.output<typeof InitRepositoryRequestSchema>;

// --- Clone operations --------------------------------------------------------
// Authoritative snapshots of server-owned clone work. Only the server's
// durable record decides state; the renderer never infers outcomes.

const CloneOperationStateSchema = z.enum([
  'accepted',
  'running',
  'finalizing',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
  'cleanup_pending',
]);

const ClonePublicationSchema = z.strictObject({
  repoKey: z.string(),
  path: z.string(),
  hasHead: z.boolean(),
  publishedAt: z.string(),
  identity: RepositoryIdentitySchema.optional(),
});

const CloneOperationSchema = z.strictObject({
  id: z.string(),
  state: CloneOperationStateSchema,
  stage: z.string().optional(),
  progress: z.string().optional(),
  remoteUrl: z.string(),
  rootPath: z.string(),
  destination: z.string(),
  destinationPath: z.string(),
  idempotencyKey: z.string(),
  pendingOutcome: z.enum(['failed', 'cancelled', 'interrupted']).optional(),
  cancelRequested: z.boolean(),
  cancelRequestedAt: z.string().optional(),
  cleanupIssue: z.string().optional(),
  error: ReadinessIssueSchema.optional(),
  published: ClonePublicationSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  terminalAt: z.string().optional(),
  resolvedAt: z.string().optional(),
});
export type CloneOperation = z.output<typeof CloneOperationSchema>;

export const CloneStartRequestSchema = z.strictObject({
  remoteUrl: z.string().min(1).max(2048),
  rootPath: z.string().min(1).max(1024),
  destination: z.string().min(1).max(128),
  idempotencyKey: z.string().min(8).max(128),
});
export type CloneStartRequest = z.output<typeof CloneStartRequestSchema>;

const CloneOperationsListSchema = z.strictObject({
  operations: z.array(CloneOperationSchema),
  nextPageToken: z.string().optional(),
});
export type CloneOperationsList = z.output<typeof CloneOperationsListSchema>;

// --- Repository creation -----------------------------------------------------
// A synchronous server-owned creation: one empty initial commit on main
// with Agentico's identity, no origin, no push. Consent is enforced at the
// schema layer exactly like legacy initialization, and the result carries
// the actual repository key and the server-resolved identity.

export const CreateRepositoryRequestSchema = z.strictObject({
  rootPath: z.string().min(1).max(1024),
  destination: z.string().min(1).max(128),
  idempotencyKey: z.string().min(8).max(128),
  consent: z.literal(true),
});
export type CreateRepositoryRequest = z.output<typeof CreateRepositoryRequestSchema>;

const CreateRepositoryResultSchema = z.strictObject({
  repoKey: z.string(),
  path: z.string(),
  hasHead: z.boolean(),
  root: z.string(),
  // Server-resolved identity of the repository actually published. Absent
  // only for a replayed success whose destination no longer matches the
  // publication marker: such a result is never adopted by key or path.
  identity: RepositoryIdentitySchema.optional(),
});
export type CreateRepositoryResult = z.output<typeof CreateRepositoryResultSchema>;

// --- Repository initialization (explicit initial commit for an unborn clone) --
// A synchronous server-owned operation on an existing repository from the
// server's current catalog: exactly one empty local initial commit with
// Agentico's identity, preserving origin and the existing branch, pushing
// nothing. The selector is compared by the server against its own catalog
// resolution; the renderer's key, path and identity are never filesystem
// authority.

export const InitializeRepositoryRequestSchema = z.strictObject({
  repoKey: z.string().min(1).max(512),
  // Expected server-resolved identity, revalidated server-side before any
  // mutation; a mismatch means the repository was replaced.
  identity: RepositoryIdentitySchema,
  // Optional expected path; a comparison only, never authority.
  path: AbsolutePathSchema.optional(),
  consent: z.literal(true),
});
export type InitializeRepositoryRequest = z.output<typeof InitializeRepositoryRequestSchema>;

const InitializeRepositoryResultSchema = z.strictObject({
  // "initialized" when this request created the commit; "already_initialized"
  // when a competing actor had (refresh-only success, no second commit).
  result: z.enum(['initialized', 'already_initialized']),
  repoKey: z.string(),
  path: z.string(),
  hasHead: z.boolean(),
  root: z.string(),
  // Server-resolved identity of the refreshed repository. Adoption selects
  // by this identity, never by key or path.
  identity: RepositoryIdentitySchema.optional(),
});
export type InitializeRepositoryResult = z.output<typeof InitializeRepositoryResultSchema>;

// --- Features (renderer-facing views of authoritative server snapshots) -----
// The renderer never receives raw server payloads; the main process maps
// them into these strict shapes. Anything foreign — in particular anything
// token- or path-shaped beyond the declared fields — fails validation.

/**
 * Server feature identifiers are short lowercase hex strings; the schema
 * additionally confines them to the character class the gateway's API-path
 * allowlist accepts, so a malicious id can never smuggle path segments.
 */
export const FeatureIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9_-]+$/i);

/** Durable-setup lifecycle states (server SetupStatus). */
const FEATURE_SETUP_STATUSES = ['queued', 'running', 'done', 'failed'] as const;
export const FeatureSetupStatusSchema = z.enum(FEATURE_SETUP_STATUSES);

export const SetupTaskViewSchema = z.strictObject({
  key: z.string().min(1),
  kind: z.string(),
  /** Display label; the main process falls back to the key. */
  label: z.string().min(1),
  repo: z.string().optional(),
  status: FeatureSetupStatusSchema,
  branch: z.string().optional(),
  attempt: z.number().int().nonnegative(),
  /** Canonical error rendering the task's stored failure record, diagnostics redacted. */
  error: CanonicalErrorSchema.optional(),
});

export type SetupTaskView = z.output<typeof SetupTaskViewSchema>;

export const FeatureSetupViewSchema = z.strictObject({
  status: FeatureSetupStatusSchema,
  attempt: z.number().int().nonnegative(),
  /** Tasks in the server-owned execution order. */
  tasks: z.array(SetupTaskViewSchema),
});

export type FeatureSetupView = z.output<typeof FeatureSetupViewSchema>;

const FeatureActionViewSchema = z.strictObject({
  id: z.string().min(1),
  enabled: z.boolean(),
  disabledReasons: z.array(z.strictObject({ code: z.string(), message: z.string() })),
  inputs: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        options: z.array(z.string()).max(50).optional(),
      }),
    )
    .max(20)
    .optional(),
  impactPreview: z
    .strictObject({
      kind: z.enum(['child_discard', 'parent_cascade_delete']),
      subject: z.strictObject({ id: FeatureIdSchema, name: z.string() }),
      categories: z.array(
        z.strictObject({ key: z.string(), label: z.string(), items: z.array(z.string()) }),
      ),
      retained: z.array(z.string()),
    })
    .optional(),
});

export type FeatureActionView = z.output<typeof FeatureActionViewSchema>;

export const RelationshipChildViewSchema = z.strictObject({
  id: FeatureIdSchema,
  name: z.string(),
  kind: z.string(),
  displayToken: z.string(),
  displayState: z.string(),
  pipeline: z.string(),
  status: z.string(),
  setupStatus: z.string().optional(),
  relationshipState: z.string().optional(),
  outcome: z.enum(['completed', 'discarded']).optional(),
  startedAt: z.string(),
  closedAt: z.string().optional(),
  cost: z.strictObject({ totalUsd: z.number(), byPhase: z.record(z.string(), z.number()) }),
  integrationState: z.string(),
  /** Canonical integration-attention error; absent when integration is not parked. */
  attention: CanonicalErrorSchema.optional(),
  /** Canonical warning-class errors for this child's cleanup and review-feedback tails. */
  warnings: z.array(CanonicalErrorSchema).max(100),
  diffSummary: z.string().optional(),
  /** A preserved diff exists even when `diffSummary` is absent from a list projection. */
  hasDiffSummary: z.boolean().optional(),
});
export type RelationshipChildView = z.output<typeof RelationshipChildViewSchema>;

export const RelationshipTransactionViewSchema = z.strictObject({
  phase: z.string().optional(),
  /** Canonical error rendering the journal's single stored attention record. */
  attention: CanonicalErrorSchema.optional(),
  entries: z
    .array(
      z.strictObject({
        repo: z.string().optional(),
        prepState: z.string().optional(),
        applyState: z.string().optional(),
        pendingSync: z.boolean().optional(),
      }),
    )
    .max(100)
    .optional(),
});

export const FeatureSummaryViewSchema = z.strictObject({
  id: FeatureIdSchema,
  name: z.string(),
  status: z.string(),
  currentPhase: z.string(),
  repos: z.array(z.string()),
  createdAt: z.string(),
  activeRun: z.number().int().nonnegative(),
  runCount: z.number().int().nonnegative(),
  phaseStatus: z.string().optional(),
  /** Canonical warning-class errors for this feature, diagnostics redacted. */
  warnings: z.array(CanonicalErrorSchema).max(100),
  /** Current non-warning errors this feature or its active child owns; each entry carries its durable-home reference and never diagnostics. */
  errors: z.array(OwnedErrorSchema).max(100),
  activeChild: RelationshipChildViewSchema.optional(),
  childHistory: z.array(RelationshipChildViewSchema).max(1000).optional(),
  /** Closed-child count before the list projection's cap. */
  childHistoryTotal: z.number().int().nonnegative().optional(),
  childHistoryTruncated: z.boolean().optional(),
});

export type FeatureSummaryView = z.output<typeof FeatureSummaryViewSchema>;

/**
 * The featuresList channel result: per-feature summaries plus list-level
 * canonical warnings for feature files the server could not load.
 */
export const FeaturesListResultSchema = z.strictObject({
  features: z.array(FeatureSummaryViewSchema).max(500),
  warnings: z.array(CanonicalErrorSchema).max(100),
});
export type FeaturesListResult = z.output<typeof FeaturesListResultSchema>;

/** Per-repository operational status from the server feature detail. */
export const RepoStatusViewSchema = z.strictObject({
  name: z.string(),
  publishable: z.boolean(),
  touched: z.boolean().optional(),
  prUrl: z.string().optional(),
  freshness: z.string().optional(),
  /** Canonical error rendering the repository's stored publish-failure record; absent when it has not failed. */
  error: CanonicalErrorSchema.optional(),
  rebaseStatus: z.string().optional(),
  rebaseTarget: z.string().optional(),
  conflictFiles: z.array(z.string()).max(200).optional(),
});
export type RepoStatusView = z.output<typeof RepoStatusViewSchema>;

/** Active plan or implementation/final-review gate state. */
const ReviewGateViewSchema = z.strictObject({
  reviewingGate: z.boolean(),
  reviewFixing: z.boolean(),
  validatingPlan: z.boolean(),
  validatorStatuses: z.record(z.string(), z.string()),
  /** Last error of each failed or retrying validator, keyed like validatorStatuses. */
  validatorErrors: z.record(z.string(), z.string()).optional(),
});
export type ReviewGateView = z.output<typeof ReviewGateViewSchema>;

const AutomaticReviewModeSchema = z.enum([
  'default',
  'enabled',
  'disabled',
  'dangerously_skip_permissions',
]);
export type AutomaticReviewMode = z.output<typeof AutomaticReviewModeSchema>;

const AutomaticReviewStateSchema = z.strictObject({
  mode: AutomaticReviewModeSchema,
  enabled: z.boolean(),
  source: z.enum(['global', 'feature']),
});

const ReviewFeedbackCommentViewSchema = z.strictObject({
  repo: z.string().min(1).max(200),
  id: z.number().int(),
  type: z.enum(['review', 'issue', 'review_body']),
  path: z.string().max(500).optional(),
  line: z.number().int().optional(),
  author: z.string().max(200).optional(),
  // Comments travel server-side via the durable draft; the view only caps
  // at a generous ceiling, not the old request-payload budget.
  body: z
    .string()
    .max(1024 * 1024)
    .optional(),
  diffHunk: z
    .string()
    .max(1024 * 1024)
    .optional(),
  inReplyToId: z.number().int().optional(),
  createdAt: z.string().max(64).optional(),
});
export type ReviewFeedbackCommentView = z.output<typeof ReviewFeedbackCommentViewSchema>;

export const FeatureSnapshotSchema = z.strictObject({
  id: FeatureIdSchema,
  name: z.string(),
  slug: z.string(),
  status: z.string(),
  currentPhase: z.string(),
  pipeline: z.string().optional(),
  description: z.string().optional(),
  /** Run-contract axes surfaced so child launches can seed from the parent. */
  riskLevel: z.string().max(100).optional(),
  exitCriteria: z.string().max(4000).optional(),
  repos: z.array(z.string()),
  createdAt: z.string(),
  activeRun: z.number().int().nonnegative(),
  currentRoadmapPhase: z.number().int().nonnegative().optional(),
  totalRoadmapPhases: z.number().int().nonnegative().optional(),
  /** Implement-loop iteration within the current roadmap phase. */
  currentIteration: z.number().int().nonnegative().optional(),
  /** Mid-flight phase status from the server ("implementing" | "reviewing"). */
  phaseStatus: z.string().optional(),
  setup: FeatureSetupViewSchema.optional(),
  /** Canonical warning-class errors for this feature, diagnostics redacted. */
  warnings: z.array(CanonicalErrorSchema).max(100),
  /** Current non-warning errors this feature or its active child owns; each entry carries its durable-home reference and never diagnostics. */
  errors: z.array(OwnedErrorSchema).max(100),
  /** The authoritative server action catalogue (setup/start/…). */
  actions: z.array(FeatureActionViewSchema),
  activeChild: RelationshipChildViewSchema.optional(),
  childHistory: z.array(RelationshipChildViewSchema).max(1000).optional(),
  /** Closed-child count before the list projection's cap. */
  childHistoryTotal: z.number().int().nonnegative().optional(),
  childHistoryTruncated: z.boolean().optional(),
  parentId: FeatureIdSchema.optional(),
  parentKind: z.string().optional(),
  active: z.boolean().optional(),
  setupComplete: z.boolean().optional(),
  closeOutcome: z.string().optional(),
  closedAt: z.string().optional(),
  transaction: RelationshipTransactionViewSchema.optional(),
  relationship: RelationshipChildViewSchema.optional(),
  /** Persisted selected comments for a review-feedback child; absent otherwise. */
  reviewFeedback: z.array(ReviewFeedbackCommentViewSchema).optional(),
  /** Per-repository operational status from the server. */
  repoStatus: z.array(RepoStatusViewSchema).optional(),
  /** Active plan or implementation/final-review gate from the server. */
  reviewGate: ReviewGateViewSchema,
  /** Effective Automatic Bash review state and the scope that selected it. */
  automaticReview: AutomaticReviewStateSchema,
  /** Aggregate run time across the feature's runs, for the queue readout. */
  timing: z.strictObject({ totalSeconds: z.number().int().nonnegative() }).optional(),
  /** The durable run failure: the canonical catalog-rendered error object, diagnostics redacted. */
  failure: CanonicalErrorSchema.optional(),
  /** Pending usage-limit auto-resume while the feature is Failed on a provider usage limit. */
  autoResume: z
    .strictObject({
      provider: z.enum(['claude', 'codex']),
      resetAt: z.string().max(64),
      resumeAt: z.string().max(64),
      scheduledAt: z.string().max(64),
    })
    .optional(),
});

export type FeatureSnapshot = z.output<typeof FeatureSnapshotSchema>;

/** Renderer-visible feature actions limited to this audited server catalogue subset. */
const FeatureOperationalActionSchema = z.enum([
  'start',
  'pause-stop',
  'rewind',
  'resume',
  'retry',
  'restart',
  'setup',
  'publish',
  'merge',
  'mark-done',
  'cleanup',
  'delete',
]);
type FeatureOperationalAction = z.output<typeof FeatureOperationalActionSchema>;

const CompletionSourceRevisionSchema = z.string().min(1).max(512);
const CompletionRepoNameSchema = z.string().min(1).max(128);

export const FeatureActionRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    featureId: FeatureIdSchema,
    action: z.enum(['start', 'pause-stop', 'rewind', 'resume', 'retry', 'setup']),
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    action: z.literal('restart'),
    body: z
      .strictObject({
        max_iterations_delta: z.number().int().nonnegative(),
        max_plan_iterations_delta: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    action: z.literal('publish'),
    body: z.strictObject({
      source_revision: CompletionSourceRevisionSchema,
      repos: z.array(CompletionRepoNameSchema).min(1).max(200),
      title: z.string().trim().min(1).max(200).optional(),
      body: z.string().max(4000).optional(),
    }),
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    action: z.enum(['merge', 'mark-done']),
    body: z.strictObject({
      source_revision: CompletionSourceRevisionSchema,
    }),
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    // Delete works from any lifecycle state; the guard revision is only
    // supplied when the completion workspace has one.
    action: z.literal('delete'),
    body: z.strictObject({
      source_revision: CompletionSourceRevisionSchema.optional(),
    }),
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    action: z.literal('cleanup'),
    body: z.strictObject({
      source_revision: CompletionSourceRevisionSchema,
      target: z.literal('worktrees').optional(),
    }),
  }),
]);
export type FeatureActionRequest = z.output<typeof FeatureActionRequestSchema>;
export type PublishFeatureActionRequest = Extract<FeatureActionRequest, { action: 'publish' }>;

// Compile-time drift guard: every FeatureOperationalActionSchema member must
// appear as a FeatureActionRequestSchema branch's action literal. If an action
// is added to the enum without a matching request branch, this expression
// fails to typecheck.
const _featureActionCatalogueSubset: {
  [K in FeatureOperationalAction]: z.ZodTypeAny;
} = {
  start: z.never(),
  'pause-stop': z.never(),
  rewind: z.never(),
  resume: z.never(),
  retry: z.never(),
  restart: z.never(),
  setup: z.never(),
  publish: z.never(),
  merge: z.never(),
  'mark-done': z.never(),
  cleanup: z.never(),
  delete: z.never(),
};
void _featureActionCatalogueSubset;

export const FeatureActionResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  action: FeatureOperationalActionSchema,
  result: z.string().max(500),
  sourceRunNumber: z.number().int().nonnegative().optional(),
  newRunNumber: z.number().int().nonnegative().optional(),
  /** Canonical warning-class errors from the action, diagnostics redacted. */
  warnings: z.array(CanonicalErrorSchema).max(100).optional(),
});
export type FeatureActionResult = z.output<typeof FeatureActionResultSchema>;

// --- Rebase and refactor cycle actions -----------------------------------

/**
 * The rebase child-launch contract: zero-input, mirroring the refactor and
 * review-feedback launches. The server accepts and ignores any body; the
 * child id, parent id, and action result come back exactly like the other
 * child kinds.
 */
export const LaunchRebaseChildRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
});
export type LaunchRebaseChildRequest = z.output<typeof LaunchRebaseChildRequestSchema>;

// --- Completion preflight + repository diff ------------------------------

export const CompletionPreflightRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
});
export type CompletionPreflightRequest = z.output<typeof CompletionPreflightRequestSchema>;

export const CompletionPreflightRepoSchema = z.strictObject({
  repo: z.string().max(128),
  publishable: z.boolean(),
  touched: z.boolean(),
  status: z.string().max(50),
  prUrl: z.string().max(2000).optional(),
  blocker: z.string().max(500).optional(),
  freshness: z.string().max(50).optional(),
  /** Canonical error rendering the repository's stored publish-failure record; absent when it has not failed. */
  error: CanonicalErrorSchema.optional(),
  baseBranch: z.string().max(128).optional(),
  branch: z.string().max(128).optional(),
  pendingCommits: z.number().int().min(0).max(100000).optional(),
  pendingDirty: z.boolean().optional(),
  pushMode: z.enum(['fast_forward', 'rewrite']).optional(),
  pendingDirtyFiles: z.array(z.string().max(512)).max(200).optional(),
  pendingDirtyFileTotal: z.number().int().min(0).max(100000).optional(),
});
export type CompletionPreflightRepo = z.output<typeof CompletionPreflightRepoSchema>;

const CompletionPreflightResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  sourceRevision: z.string().max(512),
  canMarkDone: z.boolean(),
  markDoneBlocker: z.string().max(500).optional(),
  repos: z.array(CompletionPreflightRepoSchema).max(200),
});
export type CompletionPreflightResult = z.output<typeof CompletionPreflightResultSchema>;

export const RepositoryDiffRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  repo: z.string().max(128),
  filePath: z.string().max(512).optional(),
});
export type RepositoryDiffRequest = z.output<typeof RepositoryDiffRequestSchema>;

export const RepositoryDiffFileSchema = z.strictObject({
  path: z.string().max(512),
  oldPath: z.string().max(512).optional(),
  operation: z.string().max(20),
  addedLines: z.number().int().nonnegative().optional(),
  removedLines: z.number().int().nonnegative().optional(),
  binary: z.boolean().optional(),
  fingerprint: z.string().max(128).optional(),
});

export const RepositoryDiffResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  repo: z.string().max(128),
  sourceRevision: z.string().max(512).optional(),
  truncated: z.boolean().optional(),
  files: z.array(RepositoryDiffFileSchema).max(500),
  fileDiff: z.string().max(70000).optional(),
  fileTruncated: z.boolean().optional(),
  fileBinary: z.boolean().optional(),
  fileUnavailable: z.boolean().optional(),
  /** Canonical warning-class error for the typed partial inspection failure; absent when fully inspected. */
  error: CanonicalErrorSchema.optional(),
});
export type RepositoryDiffResult = z.output<typeof RepositoryDiffResultSchema>;

export const PublishDescriptionRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  repos: z.array(CompletionRepoNameSchema).max(200).optional(),
});
type PublishDescriptionRequest = z.output<typeof PublishDescriptionRequestSchema>;

const PublishDescriptionResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  title: z.string().max(200),
  body: z.string().max(4000),
});
export type PublishDescriptionResult = z.output<typeof PublishDescriptionResultSchema>;

export const OpenExternalRequestSchema = z.strictObject({
  url: z.string().max(2000),
});
export type OpenExternalRequest = z.output<typeof OpenExternalRequestSchema>;

export const RevealPathRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  repo: z.string().max(128),
});
export type RevealPathRequest = z.output<typeof RevealPathRequestSchema>;

/**
 * Local answer to a reveal: `ok` reports whether the OS file manager opened
 * the worktree. On a remote connection there is no local folder to reveal,
 * so main skips the file manager entirely and instead returns the
 * server-reported worktree `path` verbatim for the renderer to copy to the
 * clipboard (the path is treated as opaque display/copy text, never as a
 * local filesystem target). `path` is present only on that remote copy flow.
 */
const RevealPathResultSchema = z.strictObject({
  ok: z.boolean(),
  path: z.string().min(1).max(4096).optional(),
});
export type RevealPathResult = z.output<typeof RevealPathResultSchema>;

const LaunchRebaseChildResultSchema = z.strictObject({
  childId: FeatureIdSchema,
  parentId: FeatureIdSchema,
  result: z.string().max(500),
});
export type LaunchRebaseChildResult = z.output<typeof LaunchRebaseChildResultSchema>;

// LaunchRefactorChildRequestSchema lives in the feature-creation section
// below: it shares the creation wizard's attachment limits and shapes.

export const DiscardRefactorChildRequestSchema = z.strictObject({ childId: FeatureIdSchema });
export type DiscardRefactorChildRequest = z.output<typeof DiscardRefactorChildRequestSchema>;
const DiscardRefactorChildResultSchema = z.strictObject({
  childId: FeatureIdSchema,
  result: z.string().max(500),
  status: z.enum(['draining', 'attention', 'retry', 'completed']),
});
export type DiscardRefactorChildResult = z.output<typeof DiscardRefactorChildResultSchema>;

/**
 * Review-feedback fetch/selection/launch contract. The comment payloads live
 * in a server-owned, revisioned pending draft; the fetch and selection
 * responses are views over it, and selection updates and the launch carry
 * only stable references plus the draft revision — never comment bodies,
 * hunks, paths, or authors. Free text is redacted at the boundary before
 * any view shape reaches the renderer.
 */
const ReviewFeedbackDraftCommentViewSchema = z.strictObject({
  stableRef: z.string().min(1).max(512),
  selected: z.boolean(),
  repo: z.string().min(1).max(200),
  id: z.number().int(),
  type: z.enum(['review', 'issue', 'review_body']),
  path: z.string().max(500).optional(),
  line: z.number().int().optional(),
  author: z.string().max(200).optional(),
  // Comments travel server-side via the durable draft; the view only caps
  // at a generous ceiling, not the old request-payload budget.
  body: z
    .string()
    .max(1024 * 1024)
    .optional(),
  diffHunk: z
    .string()
    .max(1024 * 1024)
    .optional(),
  inReplyToId: z.number().int().optional(),
  createdAt: z.string().max(64).optional(),
});
export type ReviewFeedbackDraftCommentView = z.output<typeof ReviewFeedbackDraftCommentViewSchema>;

const ReviewFeedbackRepoGroupSchema = z.strictObject({
  repo: z.string().min(1).max(200),
  prUrl: z.string().max(2048),
  comments: z.array(ReviewFeedbackDraftCommentViewSchema).max(2000),
});
export type ReviewFeedbackRepoGroup = z.output<typeof ReviewFeedbackRepoGroupSchema>;

export const FetchReviewFeedbackRequestSchema = z.strictObject({ featureId: FeatureIdSchema });
export type FetchReviewFeedbackRequest = z.output<typeof FetchReviewFeedbackRequestSchema>;
const FetchReviewFeedbackResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  revision: z.number().int().nonnegative(),
  snapshotId: z.string().min(1).max(200),
  repos: z.array(ReviewFeedbackRepoGroupSchema).max(200),
});
export type FetchReviewFeedbackResult = z.output<typeof FetchReviewFeedbackResultSchema>;

/**
 * One committed selection change against the pending draft: reference-only,
 * bounded, and guarded by the revision the renderer based its edit on.
 */
export const UpdateReviewFeedbackSelectionRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  updates: z
    .array(
      z.strictObject({
        stableRef: z.string().min(1).max(512),
        selected: z.boolean(),
      }),
    )
    .min(1)
    .max(2000),
});
export type UpdateReviewFeedbackSelectionRequest = z.output<
  typeof UpdateReviewFeedbackSelectionRequestSchema
>;
const UpdateReviewFeedbackSelectionResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  revision: z.number().int().nonnegative(),
  repos: z.array(ReviewFeedbackRepoGroupSchema).max(200),
});
export type UpdateReviewFeedbackSelectionResult = z.output<
  typeof UpdateReviewFeedbackSelectionResultSchema
>;

export const LaunchReviewFeedbackChildRequestSchema = z.strictObject({
  parentId: FeatureIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  gate: z.boolean().optional(),
});
export type LaunchReviewFeedbackChildRequest = z.output<
  typeof LaunchReviewFeedbackChildRequestSchema
>;
const LaunchReviewFeedbackChildResultSchema = z.strictObject({
  childId: FeatureIdSchema,
  parentId: FeatureIdSchema,
  result: z.string().max(500),
  changed: z.number().int().nonnegative().optional(),
  omitted: z.number().int().nonnegative().optional(),
  deferred: z.number().int().nonnegative().optional(),
});
export type LaunchReviewFeedbackChildResult = z.output<
  typeof LaunchReviewFeedbackChildResultSchema
>;

export const DeleteFeatureCascadeRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  /**
   * The worktree revision the confirmation reviewed (completion preflight
   * `sourceRevision`), sent as the server's `source_revision` guard when
   * known. It covers worktree state only.
   */
  sourceRevision: CompletionSourceRevisionSchema.optional(),
});
export type DeleteFeatureCascadeRequest = z.output<typeof DeleteFeatureCascadeRequestSchema>;
const DeleteFeatureCascadeResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  operationId: z.string(),
  status: z.enum(['completed', 'cleanup_pending', 'attention_required']),
  diagnostics: z.array(
    z.strictObject({ code: z.string().optional(), message: z.string().optional() }),
  ),
});
export type DeleteFeatureCascadeResult = z.output<typeof DeleteFeatureCascadeResultSchema>;

// --- Operation checks ---------------------------------------------------------

/**
 * The consequential feature operations whose outcome the desktop must be
 * able to determine after a lost reply, a reload or a relaunch.
 */
export const OperationCheckEffectSchema = z.enum([
  'stop',
  'restart',
  'restart-extend',
  'delete',
  'rewind',
  'publish',
  'merge',
  'mark-done',
  'cleanup',
  'launch-rebase',
  'launch-refactor',
  'launch-feedback',
  'discard-pass',
]);
export type OperationCheckEffect = z.output<typeof OperationCheckEffectSchema>;

/** The exact rewind choices that were sent, so a later check can match the successor. */
const OperationCheckRewindSchema = z.strictObject({
  targetPhase: z.string().min(1).max(200),
  roadmapPhase: z.number().int().positive().optional(),
  upgradePipeline: z.string().min(1).max(200).optional(),
});

/** The canonical error that made the outcome uncertain, without diagnostics. */
const OperationCheckErrorSchema = z.strictObject({
  code: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  summary: z.string().min(1).max(2000),
});

const OperationCheckIdSchema = z.string().uuid();

/**
 * One repository a delivery command was sent for and what it was asked to
 * do there: open a new pull request, update an existing one, or merge
 * locally. Names only — never paths, text or file lists.
 */
const OperationCheckDeliveryTargetSchema = z.strictObject({
  repo: CompletionRepoNameSchema,
  kind: z.enum(['publish-new', 'publish-update', 'merge']),
});
export type OperationCheckDeliveryTarget = z.output<typeof OperationCheckDeliveryTargetSchema>;

/**
 * Written before a consequential command is sent. Deliberately minimal: the
 * server identity, the feature or pass, the run it acted on, the operation
 * identity and the requested effect. Consent, typed text, session lists,
 * paths, drafts and diagnostics are never part of it.
 */
export const OperationCheckRecordRequestSchema = z.strictObject({
  id: OperationCheckIdSchema,
  serverKey: z.string().min(1).max(500),
  featureId: FeatureIdSchema,
  passId: FeatureIdSchema.optional(),
  sourceRun: z.number().int().nonnegative(),
  effect: OperationCheckEffectSchema,
  rewind: OperationCheckRewindSchema.optional(),
  /** Publish and Merge only: the repositories the command named. */
  targets: z.array(OperationCheckDeliveryTargetSchema).max(200).optional(),
});
export type OperationCheckRecordRequest = z.output<typeof OperationCheckRecordRequestSchema>;

/**
 * `pending` — recorded, the command may be in flight; `uncertain` — the reply
 * was lost or ambiguous and a read-only check is due; `incomplete` — the
 * server reported a known unfinished deletion.
 */
export const OperationCheckStatusSchema = z.enum(['pending', 'uncertain', 'incomplete']);
export type OperationCheckStatus = z.output<typeof OperationCheckStatusSchema>;

export const OperationCheckSchema = OperationCheckRecordRequestSchema.extend({
  recordedAt: z.string().min(1).max(100),
  status: OperationCheckStatusSchema,
  error: OperationCheckErrorSchema.optional(),
  /** The server's own identity for a known unfinished deletion. */
  serverOperationId: z.string().min(1).max(200).optional(),
  deletionStatus: z.enum(['cleanup_pending', 'attention_required']).optional(),
});
export type OperationCheck = z.output<typeof OperationCheckSchema>;

export const OperationCheckUpdateRequestSchema = z.strictObject({
  id: OperationCheckIdSchema,
  serverKey: z.string().min(1).max(500),
  status: OperationCheckStatusSchema,
  error: OperationCheckErrorSchema.optional(),
  serverOperationId: z.string().min(1).max(200).optional(),
  deletionStatus: z.enum(['cleanup_pending', 'attention_required']).optional(),
});
export type OperationCheckUpdateRequest = z.output<typeof OperationCheckUpdateRequestSchema>;

export const OperationCheckClearRequestSchema = z.strictObject({
  id: OperationCheckIdSchema,
  serverKey: z.string().min(1).max(500),
});
export type OperationCheckClearRequest = z.output<typeof OperationCheckClearRequestSchema>;

/** A Publish whose reply timed out: publishing stays locked until the app quits. */
export const PublishLockRequestSchema = z.strictObject({
  serverKey: z.string().min(1).max(500),
  featureId: FeatureIdSchema,
});
export type PublishLockRequest = z.output<typeof PublishLockRequestSchema>;

export const MAX_OPERATION_CHECKS = 50;
export const OperationCheckStoreSchema = z.strictObject({
  schemaVersion: z.literal(1),
  checks: z.array(OperationCheckSchema).max(MAX_OPERATION_CHECKS),
});

// --- Recovery ---------------------------------------------------------------

export const RecoveryItemViewSchema = z.strictObject({
  key: z.string().min(1).max(200),
  featureId: FeatureIdSchema,
  featureName: z.string().optional(),
  repoName: z.string().max(500).optional(),
  phase: z.string().max(200).optional(),
  iteration: z.number().int().nonnegative().optional(),
  pid: z.number().int().optional(),
  processAlive: z.boolean(),
  /** Canonical needs_action error classifying this orphan session by liveness. */
  error: CanonicalErrorSchema,
  logAvailable: z.boolean().optional(),
  allowedActions: z.array(z.string().max(50)).max(20),
  defaultAction: z.string().max(50),
});
export type RecoveryItemView = z.output<typeof RecoveryItemViewSchema>;

export const RecoverySnapshotSchema = z.strictObject({
  snapshotId: z.string().min(1).max(200),
  items: z.array(RecoveryItemViewSchema).max(1000),
});
export type RecoverySnapshot = z.output<typeof RecoverySnapshotSchema>;

export const RecoveryExecuteRequestSchema = z.strictObject({
  snapshotId: z.string().min(1).max(200),
  actions: z.record(z.string().min(1).max(200), z.string().min(1).max(50)),
});
export type RecoveryExecuteRequest = z.output<typeof RecoveryExecuteRequestSchema>;

const RecoveryExecuteResultSchema = z.strictObject({
  result: z.string().max(500),
});
export type RecoveryExecuteResult = z.output<typeof RecoveryExecuteResultSchema>;

export const RecoveryLogReadRequestSchema = z.strictObject({
  snapshotId: z.string().min(1).max(200),
  key: z.string().min(1).max(512),
  offset: z.number().int().nonnegative().optional(),
  limit: z
    .number()
    .int()
    .positive()
    .max(256 * 1024)
    .optional(),
});
export type RecoveryLogReadRequest = z.output<typeof RecoveryLogReadRequestSchema>;

const RecoveryLogReadResultSchema = z.strictObject({
  id: z.string(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  size: z.number().int().nonnegative(),
  text: z.string(),
  truncated: z.boolean(),
});
export type RecoveryLogReadResult = z.output<typeof RecoveryLogReadResultSchema>;

// --- Bulk resume/retry preview ----------------------------------------------

const BulkPreviewRowSchema = z.strictObject({
  featureId: FeatureIdSchema,
  featureName: z.string().optional(),
  action: z.enum(['resume', 'retry']),
  enabled: z.boolean(),
  disabledReason: z.string().optional(),
  repos: z.array(z.string()).optional(),
  /** The feature's active run when previewed; the queue skips a row whose run moved on. */
  run: z.number().int().nonnegative().optional(),
});
export type BulkPreviewRow = z.output<typeof BulkPreviewRowSchema>;

const BulkPreviewSchema = z.strictObject({
  previewId: z.string().min(1).max(200),
  eligible: z.array(BulkPreviewRowSchema).max(500),
  excluded: z.array(BulkPreviewRowSchema).max(500),
});
export type BulkPreview = z.output<typeof BulkPreviewSchema>;

// --- Run listing (GET /runs, GET /runs/{n}, GET /runs/{n}/sessions) ---------

const RunSummaryViewSchema = z.strictObject({
  runNumber: z.number().int().nonnegative(),
  startedAt: z.string().optional(),
  sealedAt: z.string().optional(),
  sealReason: z.string().optional(),
  currentPhase: z.string().optional(),
  phaseStatus: z.string().optional(),
  iteration: z.number().int().nonnegative().optional(),
  roadmapPhase: z.number().int().nonnegative().optional(),
  roadmapTotal: z.number().int().nonnegative().optional(),
  pendingReviewPhase: z.string().optional(),
  isRewind: z.boolean().optional(),
  artifactCount: z.number().int().nonnegative(),
});
export type RunSummaryView = z.output<typeof RunSummaryViewSchema>;

const RunDetailViewSchema = RunSummaryViewSchema.extend({
  rewindTarget: z.string().optional(),
  rewindRoadmapPhase: z.number().int().nonnegative().optional(),
  carriedFromRun: z.number().int().nonnegative().optional(),
  carriedPhases: z.array(z.string()).max(200).optional(),
  backupBranchRepos: z.array(z.string()).max(200).optional(),
  committing: z.boolean().optional(),
  timing: z
    .strictObject({ totalSeconds: z.number().int(), byPhase: z.record(z.string(), z.number()) })
    .optional(),
  cost: z
    .strictObject({ totalUsd: z.number(), byPhase: z.record(z.string(), z.number()) })
    .optional(),
});
export type RunDetailView = z.output<typeof RunDetailViewSchema>;

const RunListResultSchema = z.strictObject({
  runs: z.array(RunSummaryViewSchema).max(10000),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
});
export type RunListResult = z.output<typeof RunListResultSchema>;

export const RunListRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
});
type RunListRequest = z.output<typeof RunListRequestSchema>;

export const RunGetRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  runNumber: z.number().int().positive(),
});
type RunGetRequest = z.output<typeof RunGetRequestSchema>;

// RunSessionsListResultSchema is declared after SessionSummarySchema below.

export const RunArtifactsListRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  runNumber: z.number().int().positive(),
});
type RunArtifactsListRequest = z.output<typeof RunArtifactsListRequestSchema>;

const RunArtifactViewSchema = z.strictObject({
  id: z.string().min(1).max(500),
  type: z.string().max(100).optional(),
  category: z.string().max(100).optional(),
  runNumber: z.number().int().nonnegative(),
  phase: z.string().max(200).optional(),
  size: z.number().int().nonnegative().optional(),
  modifiedAt: z.string().optional(),
  contentAvailable: z.boolean().optional(),
});
export type RunArtifactView = z.output<typeof RunArtifactViewSchema>;

const RunArtifactsListResultSchema = z.strictObject({
  artifacts: z.array(RunArtifactViewSchema).max(10000),
});
export type RunArtifactsListResult = z.output<typeof RunArtifactsListResultSchema>;

const RunLogViewSchema = z.strictObject({
  id: z.string().min(1).max(200),
  path: z.string().min(1).max(1000),
  size: z.number().int().nonnegative(),
  modifiedAt: z.string().max(100),
});
export type RunLogView = z.output<typeof RunLogViewSchema>;

const RunLogsListResultSchema = z.strictObject({
  logs: z.array(RunLogViewSchema).max(10000),
});
export type RunLogsListResult = z.output<typeof RunLogsListResultSchema>;

/** Maximum bounded history text response accepted anywhere in the desktop. */
export const MAX_RUN_CONTENT_BYTES = 256 * 1024;

export const RunArtifactContentRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  runNumber: z.number().int().positive(),
  artifactId: z.string().min(1).max(500),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(MAX_RUN_CONTENT_BYTES).optional(),
});
type RunArtifactContentRequest = z.output<typeof RunArtifactContentRequestSchema>;

const RunTextContentSchema = z.strictObject({
  id: z.string().min(1).max(500),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  size: z.number().int().nonnegative(),
  text: z.string(),
  truncated: z.boolean(),
});
export type RunTextContent = z.output<typeof RunTextContentSchema>;

export const RunLogContentRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  runNumber: z.number().int().positive(),
  logId: z.string().min(1).max(200),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(MAX_RUN_CONTENT_BYTES).optional(),
});
type RunLogContentRequest = z.output<typeof RunLogContentRequestSchema>;

// --- Rewind preview + execution --------------------------------------------

const RewindChoiceViewSchema = z.strictObject({
  phase: z.string().min(1),
  escalatesTo: z.string().optional(),
  overridePhase: z.string().optional(),
});

const RewindPRConsequenceViewSchema = z.strictObject({
  repo: z.string(),
  prUrl: z.string(),
});

const RewindWorktreeConsequenceViewSchema = z.strictObject({
  repo: z.string(),
  resetKind: z.enum(['anchor', 'base', 'base-local', 'none']),
});

const RewindPreviewViewSchema = z.strictObject({
  eligible: z.boolean(),
  sourceRunNumber: z.number().int().nonnegative(),
  sourceRevision: z.string(),
  targetPhase: z.string(),
  effectivePhase: z.string(),
  roadmapPhase: z.number().int().nonnegative().optional(),
  upgradePipeline: z.string().optional(),
  validPhases: z.array(RewindChoiceViewSchema).max(50).optional(),
  validRoadmapPhases: z.array(z.number().int().positive()).max(50).optional(),
  upgradePipelineOptions: z.array(z.string()).max(20).optional(),
  carriedPhases: z.array(z.string()).max(200).optional(),
  carriedFromRun: z.number().int().nonnegative().optional(),
  prConsequences: z.array(RewindPRConsequenceViewSchema).max(200).optional(),
  worktreeConsequences: z.array(RewindWorktreeConsequenceViewSchema).max(200).optional(),
  backupBranchRepos: z.array(z.string()).max(200).optional(),
  validationFindings: z.array(z.string()).max(50).optional(),
});
export type RewindPreviewView = z.output<typeof RewindPreviewViewSchema>;

export const RewindPreviewRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  targetPhase: z.string().min(1).max(200),
  roadmapPhase: z.number().int().positive().optional(),
  upgradePipeline: z.string().max(200).optional(),
});
type RewindPreviewRequest = z.output<typeof RewindPreviewRequestSchema>;

export const RewindExecuteRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  targetPhase: z.string().min(1).max(200),
  roadmapPhase: z.number().int().positive().optional(),
  upgradePipeline: z.string().max(200).optional(),
  sourceRunNumber: z.number().int().nonnegative().optional(),
  sourceRevision: z.string().max(512).optional(),
});
type RewindExecuteRequest = z.output<typeof RewindExecuteRequestSchema>;

// --- Blocking attention ----------------------------------------------------

const AttentionIDSchema = z.string().min(1).max(200);
const AttentionTextSchema = z.string().max(64 * 1024);
/** A one-based question index as a decimal string: the key ask-user and gate answers use. */
const QuestionIndexKeySchema = z.string().regex(/^[1-9][0-9]{0,5}$/);
/**
 * The non-feature navigation target of an attention item. `supervisor`
 * marks a permission or question raised by the supervisor conversation: it
 * carries no feature id, its context label is "Supervisor", and opening it
 * navigates to the Supervisor page instead of a feature tab.
 */
const AttentionTargetSchema = z.enum(['supervisor']);
/** The context label renderer surfaces show for a supervisor-targeted item. */
export const SUPERVISOR_CONTEXT_LABEL = 'Supervisor';
/**
 * Who raised a supervisor permission or question: `root` is the
 * conversation's own agent, `child` one of its sub-agents.
 */
const RequestOriginSchema = z.enum(['root', 'child']);
/** The tag renderer surfaces show on a request a sub-agent raised. */
export const SUBAGENT_ORIGIN_LABEL = 'Sub-agent';
const AttentionOptionSchema = z.strictObject({
  // The server preserves provider-visible option labels up to 1,000 chars.
  label: z.string().max(1000),
  description: AttentionTextSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export const AttentionQuestionSchema = z.strictObject({
  /** The server's one-based question index; answers are keyed by it as a decimal string. */
  index: z.number().int().min(1),
  /** The question text the agent asked. */
  question: AttentionTextSchema,
  /** The display label: the server's header, else the question text. */
  header: z.string().max(500),
  multiSelect: z.boolean(),
  options: z.array(AttentionOptionSchema).max(100),
});
const AttentionPermissionSchema = z.strictObject({
  kind: z.literal('permission'),
  id: AttentionIDSchema,
  featureId: FeatureIdSchema.optional(),
  /** Set when the prompt belongs to a refactor pass: the parent tab owns it. */
  parentFeatureId: FeatureIdSchema.optional(),
  sessionId: AttentionIDSchema.optional(),
  /** Set when the request belongs to the supervisor conversation (no feature owns it). */
  target: AttentionTargetSchema.optional(),
  phase: z.string().max(200).optional(),
  toolName: z.string().max(500),
  summary: AttentionTextSchema.optional(),
  input: z.record(z.string().max(200), z.unknown()).optional(),
  waitingSince: z.string().max(100),
  remember: z
    .strictObject({
      pattern: z.string().max(4096),
      scope: z.string().max(4096),
      scopeDisplay: z.string().max(4096),
    })
    .optional(),
  /** Present when auto-approve commands is off but would have handled this request. */
  autoApprove: z.strictObject({ wouldFastPath: z.boolean() }).optional(),
  automaticReview: z
    .strictObject({
      provider: z.string(),
      model: z.string(),
      outcome: z.string(),
      reason: z.string(),
      paused: z.boolean(),
      retryAt: z.string().optional(),
    })
    .optional(),
  /** Set on supervisor requests: who raised it. */
  origin: RequestOriginSchema.optional(),
  /** The sub-agent's session id; set only when `origin` is `child`. */
  childSessionId: AttentionIDSchema.optional(),
});
const AutoApproveScopeSchema = z.enum(['feature', 'workspace']);
export type AutoApproveScope = z.output<typeof AutoApproveScopeSchema>;
const AttentionQuestionBundleSchema = z.strictObject({
  kind: z.literal('questions'),
  id: AttentionIDSchema,
  featureId: FeatureIdSchema.optional(),
  /** Set when the prompt belongs to a refactor pass: the parent tab owns it. */
  parentFeatureId: FeatureIdSchema.optional(),
  sessionId: AttentionIDSchema.optional(),
  /** Set when the request belongs to the supervisor conversation (no feature owns it). */
  target: AttentionTargetSchema.optional(),
  phase: z.string().max(200).optional(),
  waitingSince: z.string().max(100),
  questions: z.array(AttentionQuestionSchema).min(1).max(100),
  /** Set on supervisor requests: who raised it. */
  origin: RequestOriginSchema.optional(),
  /** The sub-agent's session id; set only when `origin` is `child`. */
  childSessionId: AttentionIDSchema.optional(),
});
const AttentionHelpSchema = z.strictObject({
  kind: z.literal('help'),
  id: AttentionIDSchema,
  featureId: FeatureIdSchema.optional(),
  /** Set when the prompt belongs to a refactor pass: the parent tab owns it. */
  parentFeatureId: FeatureIdSchema.optional(),
  sessionId: AttentionIDSchema.optional(),
  phase: z.string().max(200).optional(),
  waitingSince: z.string().max(100),
  prompt: AttentionTextSchema,
  /** 'coordinating': a phase session parked between turns — a harness wait no human answers. */
  waitingKind: z.enum(['question', 'coordinating']).optional(),
  /** Descriptions of the session's still-running background tasks. */
  runningTasks: z.array(z.string().max(500)).max(100).optional(),
});
/** A review is actionable only in the cockpit; the inbox is a deliberate jump. */
const AttentionReviewSchema = z.strictObject({
  kind: z.literal('review'),
  id: AttentionIDSchema,
  featureId: FeatureIdSchema,
  /** Set for an active child pass's review: the parent tab owns it. */
  parentFeatureId: FeatureIdSchema.optional(),
  /** The active child pass's name, set alongside parentFeatureId. */
  passName: z.string().max(500).optional(),
  waitingSince: z.string().max(100),
  reviewKind: z.string().max(200),
  phase: z.string().max(200),
});
/** Recovery items are renderer-synthesized from the recovery scan and sorted
 * ahead of all other attention so recovery receives contextual priority. */
const AttentionRecoverySchema = z.strictObject({
  kind: z.literal('recovery'),
  id: z.string().min(1).max(1000),
  waitingSince: z.string().max(100),
  liveCount: z.number().int().nonnegative(),
  deadCount: z.number().int().nonnegative(),
});
/**
 * One owned error from the feature summary's projection, as an attention
 * item: the reference resolves back to the durable home, the class drives
 * the row's kind label, and the title is the catalog title. Warning-class
 * errors never become items.
 */
const AttentionErrorSchema = z.strictObject({
  kind: z.literal('error'),
  id: z.string().min(1).max(1000),
  /** The referenced feature — the child for child-scoped entries. */
  featureId: FeatureIdSchema,
  /** Set when the referenced feature is the listed parent's active child: the parent tab owns the row. */
  parentFeatureId: FeatureIdSchema.optional(),
  waitingSince: z.string().max(100),
  /** The owner reference resolving back to the durable home. */
  ref: ErrorReferenceSchema,
  class: z.enum(['blocking', 'needs_action']),
  code: z.string().min(1).max(128),
  title: AttentionTextSchema,
});
export type AttentionError = z.output<typeof AttentionErrorSchema>;
export const AttentionItemSchema = z.discriminatedUnion('kind', [
  AttentionPermissionSchema,
  AttentionQuestionBundleSchema,
  AttentionHelpSchema,
  AttentionReviewSchema,
  AttentionRecoverySchema,
  AttentionErrorSchema,
]);
export type AttentionItem = z.output<typeof AttentionItemSchema>;

/**
 * The feature whose tab owns an attention item. Prompts raised by a refactor
 * pass carry the child's featureId plus the parent's id — children never
 * become tabs, so navigation and badges belong to the parent.
 */
export function attentionOwnerFeatureId(item: AttentionItem): string | undefined {
  if (item.kind === 'recovery') return undefined;
  if ('parentFeatureId' in item && item.parentFeatureId !== undefined) return item.parentFeatureId;
  return item.featureId;
}
/** True for a permission or question raised by the supervisor conversation. */
export function isSupervisorAttentionItem(item: AttentionItem): boolean {
  return (item.kind === 'permission' || item.kind === 'questions') && item.target === 'supervisor';
}
/** A supervisor permission or question one of the conversation's sub-agents raised. */
export function isSubagentAttentionItem(item: AttentionItem): boolean {
  return (
    (item.kind === 'permission' || item.kind === 'questions') &&
    item.target === 'supervisor' &&
    item.origin === 'child'
  );
}
/**
 * A synthetic help item: a phase session parked mid-coordination between
 * turns. It is not blocking input — synthetic items never badge, notify,
 * appear as inbox rows, or hold the phase rail.
 */
export function isSyntheticHelpItem(item: AttentionItem): boolean {
  return item.kind === 'help' && item.waitingKind === 'coordinating';
}

/**
 * The one badge rule, shared by every surface that counts blocking input: the
 * toolbar bell, and the main process's tray icon and "Attention (N)" label.
 * Recovery is contextual priority rather than a request awaiting an answer,
 * and a synthetic help item is inline status rather than a question, so
 * neither contributes to a count — keeping this in one place is what stops the
 * three badges from drifting apart.
 */
export function actionableAttentionCount(items: readonly AttentionItem[]): number {
  return items.filter((item) => item.kind !== 'recovery' && !isSyntheticHelpItem(item)).length;
}

export const AttentionSnapshotSchema = z.strictObject({
  items: z.array(AttentionItemSchema).max(4000),
  /**
   * Active child passes whose review could not be confirmed on this read
   * (their detail read failed): absence of their review is inconclusive,
   * never proof that it resolved.
   */
  unverifiedFeatureIds: z.array(FeatureIdSchema).max(4000).optional(),
});
export type AttentionSnapshot = z.output<typeof AttentionSnapshotSchema>;
export const PermissionDecisionRequestSchema = z.strictObject({
  requestId: AttentionIDSchema,
  sessionId: AttentionIDSchema.optional(),
  decision: z.enum(['allow_once', 'allow_remember', 'deny', 'retry_auto_review']),
  rememberPattern: z.string().max(4096).optional(),
  rememberScope: z.string().max(4096).optional(),
  /** Turn auto-approve commands on for the feature or workspace before allowing. */
  autoApproveScope: AutoApproveScopeSchema.optional(),
});
export type PermissionDecisionRequest = z.output<typeof PermissionDecisionRequestSchema>;
export const AskUserAnswerRequestSchema = z.strictObject({
  requestId: AttentionIDSchema,
  sessionId: AttentionIDSchema.optional(),
  /** Question index -> text answer or one-based option indexes, e.g. {"1": [2]}. */
  answers: z
    .record(
      QuestionIndexKeySchema,
      z.union([
        AttentionTextSchema,
        z
          .array(z.number().int().min(1))
          .min(1)
          .max(100)
          .refine((indexes) => new Set(indexes).size === indexes.length),
      ]),
    )
    .refine((answers) => Object.keys(answers).length > 0),
});
export type AskUserAnswerRequest = z.output<typeof AskUserAnswerRequestSchema>;
export const HelpAnswerRequestSchema = z
  .strictObject({
    featureId: FeatureIdSchema.optional(),
    sessionId: AttentionIDSchema.optional(),
    message: AttentionTextSchema.refine((value) => value.trim() !== ''),
  })
  .refine((request) => request.featureId !== undefined || request.sessionId !== undefined, {
    message: 'A feature or session is required.',
  });
export type HelpAnswerRequest = z.output<typeof HelpAnswerRequestSchema>;
const AttentionActionResultSchema = z.strictObject({
  result: z.string().max(500),
  alreadyResolved: z.boolean().optional(),
  notice: z.string().max(500).optional(),
});
export type AttentionActionResult = z.output<typeof AttentionActionResultSchema>;
// --- Staged uploads ---------------------------------------------------------

/** An opaque, single-use staged-upload handle the server returned. */
const UploadReferenceSchema = z.string().min(1).max(128);

/** Per-submission caps on images and files, local paths and staged refs combined. */
export const CREATION_IMAGE_LIMIT = 12;
export const CREATION_ATTACHMENT_LIMIT = 24;

// --- Sessions and bounded transcript/output operations ---------------------

/** Canonical safe URL-segment syntax for server-owned session identifiers. */
export const SESSION_ID_SEGMENT_PATTERN = '[a-z0-9._-]{1,200}';

export const SessionIdSchema = z.string().regex(new RegExp(`^${SESSION_ID_SEGMENT_PATTERN}$`, 'i'));

const BoundedTextSchema = z.string().max(1024 * 1024);
const OptionalBoundedTextSchema = BoundedTextSchema.optional();

const SessionUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});

const SessionTaskActivitySchema = z.strictObject({
  taskId: z.string().max(500),
  toolUseId: z.string().max(500).optional(),
  childSessionId: z.string().max(500).optional(),
  description: OptionalBoundedTextSchema,
  taskType: z.string().max(200).optional(),
  state: z.enum(['running', 'completed', 'failed', 'cancelled']),
  lastToolName: z.string().max(500).optional(),
  lastPath: OptionalBoundedTextSchema,
  status: z.string().max(200).optional(),
  summary: OptionalBoundedTextSchema,
  outputFile: OptionalBoundedTextSchema,
  totalTokens: z.number().int().nonnegative().optional(),
  toolUses: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  startedAt: z.string().max(100),
  updatedAt: z.string().max(100),
  finishedAt: z.string().max(100).optional(),
});
export type SessionTaskActivity = z.output<typeof SessionTaskActivitySchema>;

export const SessionSummarySchema = z.strictObject({
  id: SessionIdSchema,
  featureId: FeatureIdSchema,
  runNumber: z.number().int().nonnegative(),
  phase: z.string().max(200),
  repo: z.string().max(500).optional(),
  kind: z.string().max(200),
  label: z.string().max(500).optional(),
  provider: z.string().max(200).optional(),
  model: z.string().max(500).optional(),
  status: z.string().max(200),
  turnState: z.string().max(200).optional(),
  startedAt: z.string().max(100),
  iteration: z.number().int().nonnegative().optional(),
  contextPercentage: z.number().int().min(0).max(100).optional(),
  taskActivities: z.array(SessionTaskActivitySchema).max(1000),
  runningTaskCount: z.number().int().nonnegative(),
  usage: SessionUsageSchema,
});
export type SessionSummary = z.output<typeof SessionSummarySchema>;

const RunSessionsListResultSchema = z.strictObject({
  runNumber: z.number().int().positive(),
  sessions: z.array(SessionSummarySchema).max(1000),
});
export type RunSessionsListResult = z.output<typeof RunSessionsListResultSchema>;

const TranscriptCursorSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});

const FileChangeSchema = z.strictObject({
  path: OptionalBoundedTextSchema,
  oldPath: OptionalBoundedTextSchema,
  operation: z.string().max(200).optional(),
  detail: OptionalBoundedTextSchema,
  addedLines: z.number().int().nonnegative().optional(),
  removedLines: z.number().int().nonnegative().optional(),
  hasDiffPatch: z.boolean().optional(),
});

const ToolCallSchema = z.strictObject({
  summary: OptionalBoundedTextSchema,
  prompt: OptionalBoundedTextSchema,
});

const TranscriptTaskSchema = z.strictObject({
  id: z.string().max(500).optional(),
  toolUseId: z.string().max(500).optional(),
  description: OptionalBoundedTextSchema,
  taskType: z.string().max(200).optional(),
  prompt: OptionalBoundedTextSchema,
  lastToolName: z.string().max(500).optional(),
  lastPath: OptionalBoundedTextSchema,
  status: z.string().max(200).optional(),
  summary: OptionalBoundedTextSchema,
  outputFile: OptionalBoundedTextSchema,
  totalTokens: z.number().int().nonnegative().optional(),
  toolUses: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

/** Original validated source record retained for semantic timeline/raw inspection. */
const TranscriptMessageSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  blockIndex: z.number().int().nonnegative().optional(),
  role: z.string().max(200),
  type: z.string().max(200),
  text: OptionalBoundedTextSchema,
  tool: z.string().max(500).optional(),
  status: z.string().max(200).optional(),
  redacted: z.boolean().optional(),
  locallyAppended: z.boolean().optional(),
  autoPicked: z.boolean().optional(),
  autoPickQuestion: OptionalBoundedTextSchema,
  autoPickConfidence: z.number().min(0).max(1).optional(),
  fileChange: FileChangeSchema.optional(),
  toolCall: ToolCallSchema.optional(),
  task: TranscriptTaskSchema.optional(),
});
export type TranscriptMessage = z.output<typeof TranscriptMessageSchema>;

const LivePreviewViewSchema = z.strictObject({
  featureId: FeatureIdSchema,
  activity: z.string().max(1000),
  session: SessionSummarySchema.optional(),
  contextPercentage: z.number().int(),
  totalSeconds: z.number().int().nonnegative(),
  totalUsd: z.number().nonnegative(),
  /** Sanitized transcript tail already returned by the server live-preview endpoint. */
  transcript: z.array(TranscriptMessageSchema).max(500),
});
export type LivePreviewView = z.output<typeof LivePreviewViewSchema>;

export const SessionDetailSchema = SessionSummarySchema.extend({
  transcriptCursor: TranscriptCursorSchema,
  pendingControlCount: z.number().int().nonnegative(),
  initialPrompt: OptionalBoundedTextSchema,
  canAttach: z.boolean(),
  logAvailable: z.boolean(),
});
export type SessionDetail = z.output<typeof SessionDetailSchema>;

export const SessionTranscriptRequestSchema = z
  .strictObject({
    sessionId: SessionIdSchema,
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    /** With runNumber, reads the session as recorded in that run (persisted rows). */
    featureId: FeatureIdSchema.optional(),
    runNumber: z.number().int().positive().optional(),
  })
  .refine((request) => (request.featureId === undefined) === (request.runNumber === undefined), {
    message: 'featureId and runNumber must be provided together',
  });
export type SessionTranscriptRequest = z.output<typeof SessionTranscriptRequestSchema>;

export const SessionTranscriptSchema = z.strictObject({
  sessionId: SessionIdSchema,
  cursor: TranscriptCursorSchema,
  messages: z.array(TranscriptMessageSchema).max(500),
});
export type SessionTranscript = z.output<typeof SessionTranscriptSchema>;

export const SessionOutputOpenRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  /** Transcript row index, deliberately not global epoch/sequence. */
  from: z.number().int().nonnegative().optional(),
});
export type SessionOutputOpenRequest = z.output<typeof SessionOutputOpenRequestSchema>;

const SubscriptionIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9-]+$/i);
const SessionOutputOpenResultSchema = z.strictObject({
  subscriptionId: SubscriptionIdSchema,
});
export type SessionOutputOpenResult = z.output<typeof SessionOutputOpenResultSchema>;

export const SessionOutputEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    subscriptionId: SubscriptionIdSchema,
    type: z.literal('record'),
    sessionId: SessionIdSchema,
    index: z.number().int().nonnegative(),
    message: TranscriptMessageSchema,
  }),
  z.strictObject({
    subscriptionId: SubscriptionIdSchema,
    type: z.literal('done'),
    sessionId: SessionIdSchema,
    nextIndex: z.number().int().nonnegative(),
  }),
  z.strictObject({
    subscriptionId: SubscriptionIdSchema,
    type: z.literal('error'),
    sessionId: SessionIdSchema,
    error: CanonicalErrorSchema,
  }),
]);
export type SessionOutputEvent = z.output<typeof SessionOutputEventSchema>;

// --- Supervisor conversation -------------------------------------------------
//
// Renderer-facing mirrors of the server's `/api/v1/supervisor/*` DTOs. Like
// every other IPC type they are camelCase; the main process maps the
// snake_case wire shapes and re-validates here before anything crosses.

/** The supervisor's reserved feature id on session-manager reads. */
export const SUPERVISOR_FEATURE_ID = '__supervisor__';
/** Supervisor session ids are `__supervisor__.<conversation-uuid>.<generation>`. */
const SUPERVISOR_SESSION_ID_PREFIX = `${SUPERVISOR_FEATURE_ID}.`;
/** The session-manager kind string supervisor sessions report. */
export const SUPERVISOR_SESSION_KIND = 'supervisor';

/** True when a session id belongs to a supervisor generation. */
export function isSupervisorSessionId(sessionId: string | undefined): boolean {
  return sessionId !== undefined && sessionId.startsWith(SUPERVISOR_SESSION_ID_PREFIX);
}

/** Upper bound for one supervisor message's text (the server's maxLength). */
export const SUPERVISOR_MESSAGE_MAX_CHARS = 100_000;
/** Largest transcript page the server returns. */
export const SUPERVISOR_TRANSCRIPT_MAX_LIMIT = 500;
/** Upper bound for one main-process clipboard write (a whole transcript reply fits). */
export const CLIPBOARD_TEXT_MAX_CHARS = 1_000_000;

const SupervisorSeqSchema = z.number().int().nonnegative();
const SupervisorIdentifierSchema = z.string().max(200);
/** Opaque resume epoch; restricted to URL-safe characters so it can never smuggle query syntax. */
export const SupervisorStreamEpochSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9._:~+/=-]*$/);

const SupervisorLifecycleSchema = z.enum([
  'stopped',
  'starting',
  'idle',
  'running',
  'waiting_permission',
  'waiting_question',
  'failed',
]);
export type SupervisorLifecycle = z.output<typeof SupervisorLifecycleSchema>;
const SupervisorStartingStepSchema = z.enum(['rebuilding', 'launching', 'handshake']);
const SupervisorTurnOutcomeSchema = z.enum(['none', 'completed', 'interrupted', 'failed']);
/** Who cut the most recent turn; meaningful when the outcome is `interrupted`. */
const SupervisorInterruptedBySchema = z.enum(['none', 'user', 'shutdown']);

/** Permission mode asked for versus the one the running harness reported. */
const SupervisorPermissionModeSchema = z.strictObject({
  requested: z.string().max(100),
  /** Empty until a process reports its mode. */
  effective: z.string().max(100),
  restrictedByPolicy: z.boolean(),
});

/** Committed harness choice; empty harness or model means unset, empty effort the harness default. */
const SupervisorSettingsSchema = z.strictObject({
  harness: z.string().max(100),
  model: z.string().max(200),
  effort: z.string().max(40),
});
export type SupervisorSettings = z.output<typeof SupervisorSettingsSchema>;

const SupervisorPendingChangeSchema = z.strictObject({
  requestId: z.string().min(1).max(128),
  kind: z.enum(['model', 'effort', 'harness']),
  target: SupervisorSettingsSchema,
  requestedAt: z.string().max(100),
});

/**
 * One pending supervisor permission or question, in exactly the attention
 * item shape the inbox already renders (always `target: 'supervisor'`, no
 * feature id). Answers go through the existing attention submit paths keyed
 * by `sessionId`.
 */
export const SupervisorPendingRequestSchema = z.discriminatedUnion('kind', [
  AttentionPermissionSchema,
  AttentionQuestionBundleSchema,
]);
export type SupervisorPendingRequest = z.output<typeof SupervisorPendingRequestSchema>;

const SupervisorBackgroundTaskSchema = z.strictObject({
  activity: z
    .array(z.strictObject({ at: z.string().max(100), detail: z.string().max(1000) }))
    .max(8)
    .optional(),
  id: z.string().max(500),
  providerId: z.string().max(200),
  generation: z.number().int().nonnegative(),
  kind: z.enum(['scheduled', 'monitor', 'task']),
  title: z.string().max(500),
  state: z.enum(['watching', 'running', 'completed', 'failed', 'stopped', 'interrupted']),
  schedule: z.string().max(500),
  detail: z.string().max(1000),
  startedAt: z.string().max(100),
  updatedAt: z.string().max(100),
  expiresAt: z.string().max(100),
});
export type SupervisorBackgroundTask = z.output<typeof SupervisorBackgroundTaskSchema>;

export const SupervisorStateSchema = z.strictObject({
  backgroundTasks: z.array(SupervisorBackgroundTaskSchema).optional(),
  conversationId: SupervisorIdentifierSchema,
  /** Number of provider process launches; increments on every launch. */
  generation: SupervisorSeqSchema,
  /** Session-manager id of the current generation; empty when no process exists. */
  sessionId: z.string().max(200),
  lifecycle: SupervisorLifecycleSchema,
  /** Present only while the lifecycle is `starting`. */
  startingStep: SupervisorStartingStepSchema.optional(),
  lastTurnOutcome: SupervisorTurnOutcomeSchema,
  /** Who cut the most recent turn; `shutdown` means a server restart cut it. */
  interruptedBy: SupervisorInterruptedBySchema,
  settings: SupervisorSettingsSchema,
  pendingChange: SupervisorPendingChangeSchema.optional(),
  /** Model the running harness reports; empty when no process exists. */
  effectiveModel: z.string().max(200),
  permissionMode: SupervisorPermissionModeSchema,
  /** Canonical error of the most recent launch failure; present only while `failed`. */
  failure: CanonicalErrorSchema.extend({
    attemptedSettings: SupervisorSettingsSchema.optional(),
  }).optional(),
  /**
   * Canonical `supervisor_history_incomplete` error for the latest write
   * that failed, whatever the lifecycle; stays until dismissed or reset.
   */
  persistFailure: CanonicalErrorSchema.optional(),
  pendingRequests: z.array(SupervisorPendingRequestSchema).max(100),
  contextUsage: z
    .strictObject({
      percent: z.number().min(0).max(100),
      usedTokens: z.number().int().nonnegative(),
      windowTokens: z.number().int().positive(),
    })
    .nullable(),
  /** Seq of the newest committed transcript record; 0 when empty. */
  headSeq: SupervisorSeqSchema,
  /** Resume epoch for the supervisor event stream. */
  streamEpoch: SupervisorStreamEpochSchema,
});
export type SupervisorState = z.output<typeof SupervisorStateSchema>;

const SupervisorRecordKindSchema = z.enum([
  'user',
  'assistant',
  'tool_use',
  'tool_result',
  'permission',
  'question',
  'marker',
  'note',
  'checkpoint',
]);
const SupervisorRecordVisibilitySchema = z.enum(['content', 'model_only', 'display_only']);

/** The request or verdict carried by `permission` and `question` records. */
export const SupervisorRequestVerdictSchema = z.strictObject({
  requestId: AttentionIDSchema,
  toolName: z.string().max(500),
  stage: z.enum(['requested', 'resolved']),
  outcome: z.enum(['pending', 'allowed', 'denied', 'answered', 'interrupted']),
  summary: AttentionTextSchema.optional(),
  /** Who raised the request; absent reads as `root`. */
  origin: RequestOriginSchema.optional(),
  /** The sub-agent's session id; set only when `origin` is `child`. */
  childSessionId: AttentionIDSchema.optional(),
});

const SupervisorMarkerKindSchema = z.enum([
  'interrupted',
  'error',
  'history_not_restored',
  'permission_restricted',
  'settings_changed',
  'harness_change',
  'settings_reverted',
  'compacted',
  'transcript_recovered',
]);

/**
 * The display-only notice carried by `marker` records: a turn cut by a
 * server restart, a launch failure, history that could not be restored, or a
 * permission mode restricted by policy. `code` is an error marker's catalog code.
 */
const SupervisorMarkerSchema = z.strictObject({
  marker: SupervisorMarkerKindSchema,
  text: AttentionTextSchema,
  code: z.string().max(200).optional(),
  summary: z
    .string()
    .max(16 * 1024)
    .optional(),
  truncated: z.boolean().optional(),
});
export type SupervisorMarker = z.output<typeof SupervisorMarkerSchema>;

const SupervisorCheckpointSchema = z.strictObject({
  coversThroughSeq: SupervisorSeqSchema,
  reason: z.literal('native_auto'),
  model: z.string().max(200),
  summary: z.string().max(16 * 1024),
  truncated: z.boolean(),
  hasNativeBaseline: z.boolean(),
});

/** Images plus files one supervisor message may carry. */
const SUPERVISOR_ATTACHMENT_MAX = CREATION_IMAGE_LIMIT + CREATION_ATTACHMENT_LIMIT;

/** One attachment of a committed user record: the server's conversation copy. */
const SupervisorAttachmentSchema = z.strictObject({
  /** Absolute server-local path of the copy (display and dedupe only). */
  path: z.string().min(1).max(4096),
  kind: z.enum(['image', 'file']),
  /** Original file name, for display. */
  name: z.string().max(1024),
  size: z.number().int().nonnegative(),
});

/** One committed transcript record; its `messages` rows carry `index = seq`. */
export const SupervisorRecordSchema = z.strictObject({
  seq: z.number().int().positive(),
  id: SupervisorIdentifierSchema,
  conversationId: SupervisorIdentifierSchema,
  generation: SupervisorSeqSchema,
  turnId: SupervisorIdentifierSchema,
  kind: SupervisorRecordKindSchema,
  visibility: SupervisorRecordVisibilitySchema,
  createdAt: z.string().max(100),
  clientMessageId: z.string().max(128).optional(),
  streamMessageId: SupervisorIdentifierSchema.optional(),
  messages: z.array(TranscriptMessageSchema).max(500),
  request: SupervisorRequestVerdictSchema.optional(),
  marker: SupervisorMarkerSchema.optional(),
  checkpoint: SupervisorCheckpointSchema.optional(),
  /** User records only: the conversation copies of the message's attachments. */
  attachments: z.array(SupervisorAttachmentSchema).max(SUPERVISOR_ATTACHMENT_MAX).optional(),
});
export type SupervisorRecord = z.output<typeof SupervisorRecordSchema>;

/** One page of the durable supervisor transcript, ordered by `seq`. */
export const SupervisorTranscriptPageSchema = z.strictObject({
  conversationId: SupervisorIdentifierSchema,
  items: z.array(SupervisorRecordSchema).max(SUPERVISOR_TRANSCRIPT_MAX_LIMIT),
  /** Seq of the first returned record; 0 for an empty page. */
  firstSeq: SupervisorSeqSchema,
  /** Seq of the last returned record; 0 for an empty page. */
  lastSeq: SupervisorSeqSchema,
  hasMoreBefore: z.boolean(),
  hasMoreAfter: z.boolean(),
  headSeq: SupervisorSeqSchema,
});
export type SupervisorTranscriptPage = z.output<typeof SupervisorTranscriptPageSchema>;

/** Neither cursor reads the newest page; `before` and `after` are mutually exclusive. */
export const SupervisorTranscriptRequestSchema = z
  .strictObject({
    before: z.number().int().positive().optional(),
    after: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(SUPERVISOR_TRANSCRIPT_MAX_LIMIT).optional(),
  })
  .refine((request) => request.before === undefined || request.after === undefined, {
    message: 'before and after are mutually exclusive.',
  });
export type SupervisorTranscriptRequest = z.output<typeof SupervisorTranscriptRequestSchema>;

export const SupervisorSettingsRequestSchema = z.strictObject({
  harness: z.string().min(1).max(100),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().max(40).optional(),
  requestId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/),
  expectedGeneration: SupervisorSeqSchema,
});
export type SupervisorSettingsRequest = z.output<typeof SupervisorSettingsRequestSchema>;

export const SupervisorPendingChangeCancelRequestSchema = z.strictObject({
  requestId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/),
});
export type SupervisorPendingChangeCancelRequest = z.output<
  typeof SupervisorPendingChangeCancelRequestSchema
>;

/**
 * The renderer supplies the text and, for an explain draft, the error-home
 * reference whose context reaches the harness hidden; the main process mints
 * `client_message_id` unless the renderer supplies the key of an earlier
 * attempt of the same message, so a retry of a delivery that did land is
 * deduplicated by the server instead of repeated.
 */
export const SupervisorMessageRequestSchema = z
  .strictObject({
    /** The visible text; may be blank when the message carries an attachment. */
    text: z.string().max(SUPERVISOR_MESSAGE_MAX_CHARS),
    errorReference: ErrorReferenceSchema.optional(),
    clientMessageId: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,128}$/)
      .optional(),
    /**
     * Native-picker approved local paths (local connections) and
     * server-staged upload references (remote connections), with the
     * creation schemas and combined caps. The main process refuses local
     * paths while remote, exactly as feature creation does.
     */
    images: z.array(AbsolutePathSchema).max(CREATION_IMAGE_LIMIT).optional(),
    attachments: z.array(AbsolutePathSchema).max(CREATION_ATTACHMENT_LIMIT).optional(),
    imageUploads: z.array(UploadReferenceSchema).max(CREATION_IMAGE_LIMIT).optional(),
    attachmentUploads: z.array(UploadReferenceSchema).max(CREATION_ATTACHMENT_LIMIT).optional(),
  })
  .refine(
    (request) =>
      (request.images?.length ?? 0) + (request.imageUploads?.length ?? 0) <= CREATION_IMAGE_LIMIT,
    { message: `At most ${CREATION_IMAGE_LIMIT} images per message.` },
  )
  .refine(
    (request) =>
      (request.attachments?.length ?? 0) + (request.attachmentUploads?.length ?? 0) <=
      CREATION_ATTACHMENT_LIMIT,
    { message: `At most ${CREATION_ATTACHMENT_LIMIT} files per message.` },
  )
  .refine((request) => request.text.trim() !== '' || supervisorAttachmentCount(request) > 0, {
    message: 'A message needs text or an attachment.',
  });

/** How many images and files a supervisor message request carries. */
function supervisorAttachmentCount(request: {
  images?: readonly string[];
  attachments?: readonly string[];
  imageUploads?: readonly string[];
  attachmentUploads?: readonly string[];
}): number {
  return (
    (request.images?.length ?? 0) +
    (request.attachments?.length ?? 0) +
    (request.imageUploads?.length ?? 0) +
    (request.attachmentUploads?.length ?? 0)
  );
}
export type SupervisorMessageRequest = z.output<typeof SupervisorMessageRequestSchema>;

export const SupervisorMessageResultSchema = z.strictObject({
  record: SupervisorRecordSchema,
  /** True when this send launched the supervisor process. */
  launched: z.boolean(),
  /** True when the send matched an already-committed message; nothing was appended. */
  deduplicated: z.boolean(),
});
export type SupervisorMessageResult = z.output<typeof SupervisorMessageResultSchema>;

export const SupervisorActionResultSchema = z.strictObject({
  result: z.enum(['accepted', 'ended', 'not_active']),
  state: SupervisorStateSchema,
});
export type SupervisorActionResult = z.output<typeof SupervisorActionResultSchema>;

/**
 * New-conversation outcome: `reset` opened a fresh conversation (its id is
 * `state.conversationId`); `noop` left an already-empty idle one in place.
 */
export const SupervisorResetResultSchema = z.strictObject({
  result: z.enum(['reset', 'noop']),
  previousConversationId: SupervisorIdentifierSchema,
  state: SupervisorStateSchema,
});
export type SupervisorResetResult = z.output<typeof SupervisorResetResultSchema>;

/** Non-persisted streaming text for a provisional assistant row. */
const SupervisorDeltaSchema = z.strictObject({
  turnId: SupervisorIdentifierSchema,
  streamMessageId: SupervisorIdentifierSchema,
  chunkIndex: z.number().int().nonnegative(),
  text: BoundedTextSchema,
});

const SupervisorEventEnvelopeShape = {
  conversationId: SupervisorIdentifierSchema,
  generation: SupervisorSeqSchema,
  streamEpoch: SupervisorStreamEpochSchema,
};

/**
 * Supervisor stream pushes (main → renderer on `IPC_EVENTS.supervisorEvent`).
 * `reset` means the stream cursor was dropped and the renderer must
 * re-snapshot state and transcript; `stream-status` mirrors the global
 * stream's live/stale signal for this stream alone.
 */
export const SupervisorEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('record'),
    ...SupervisorEventEnvelopeShape,
    record: SupervisorRecordSchema,
  }),
  z.strictObject({
    type: z.literal('delta'),
    ...SupervisorEventEnvelopeShape,
    delta: SupervisorDeltaSchema,
  }),
  z.strictObject({
    type: z.literal('state'),
    ...SupervisorEventEnvelopeShape,
    state: SupervisorStateSchema,
  }),
  z.strictObject({
    type: z.literal('request'),
    ...SupervisorEventEnvelopeShape,
    request: SupervisorPendingRequestSchema,
  }),
  z.strictObject({ type: z.literal('reset') }),
  z.strictObject({
    type: z.literal('stream-status'),
    status: z.enum(['live', 'stale']),
  }),
]);
export type SupervisorEvent = z.output<typeof SupervisorEventSchema>;

// --- Feature creation ---------------------------------------------------------

export const CREATION_REPOSITORY_FILE_LIMIT = 24;
export const CREATION_FILE_SEARCH_RESULT_LIMIT = 50;
export const CREATION_IMAGE_FORMATS = [
  { extension: 'png', mime: 'image/png' },
  { extension: 'jpg', mime: 'image/jpeg' },
  { extension: 'jpeg', mime: 'image/jpeg' },
  { extension: 'gif', mime: 'image/gif' },
  { extension: 'webp', mime: 'image/webp' },
] as const;

/**
 * A file referenced from a repository via @-mention. `repoKey` is the
 * transmitted catalog key — reconciled by identity whenever discovery
 * refreshes — and `identity` is the server-resolved repository identity the
 * reference was captured from, so a reused key can never redirect the
 * reference to a replacement repository. Identity is absent only for
 * feature-inherited references that predate identity capture.
 */
export const RepositoryFileRefSchema = z.strictObject({
  repoKey: z.string().min(1).max(200),
  path: z.string().min(1).max(1000),
  identity: RepositoryIdentitySchema.optional(),
});
export type RepositoryFileRef = z.output<typeof RepositoryFileRefSchema>;

const EffortLevelSchema = z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export type EffortLevel = z.output<typeof EffortLevelSchema>;

export const RepositorySourceExpectationSchema = z.strictObject({
  repoKey: z.string().min(1).max(512),
  identity: RepositoryIdentitySchema,
  mode: z.enum(['default', 'current']),
  kind: z.enum(['branch', 'detached']),
  branch: z.string().min(1).optional(),
  observedSha: z.string().regex(/^[0-9a-f]{40,64}$/),
});
export type RepositorySourceExpectation = z.output<typeof RepositorySourceExpectationSchema>;

/** The narrow creation input, validated at both IPC boundaries. */
export const CreateFeatureInputSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(200)
    .refine((value) => value.trim() !== '', { message: 'A feature name is required.' }),
  description: z.string().max(10000),
  /** Repository keys from server workspace discovery. */
  repoKeys: z.array(z.string().min(1).max(200)).min(1).max(32),
  /** Branch choice: reuse the current branch instead of a feature branch. */
  useCurrentBranch: z.boolean(),
  repositorySources: z.array(RepositorySourceExpectationSchema).max(32).default([]),
  /** Native-picker approved inputs; main/server revalidate before reading. */
  images: z.array(AbsolutePathSchema).max(CREATION_IMAGE_LIMIT).default([]),
  attachments: z.array(AbsolutePathSchema).max(CREATION_ATTACHMENT_LIMIT).default([]),
  /**
   * Server-staged upload references (remote connections). The main process
   * forwards them as `image_uploads`/`attachment_uploads`; a remote payload
   * carrying raw local paths in `images`/`attachments` is refused instead.
   */
  imageUploads: z.array(UploadReferenceSchema).max(CREATION_IMAGE_LIMIT).default([]),
  attachmentUploads: z.array(UploadReferenceSchema).max(CREATION_ATTACHMENT_LIMIT).default([]),
  repositoryFiles: z.array(RepositoryFileRefSchema).max(CREATION_REPOSITORY_FILE_LIMIT).default([]),
  pipeline: z.enum(['medium', 'large', 'moonshot']).default('medium'),
  riskLevel: z.enum(['low', 'medium', 'high']).default('medium'),
  inquireness: z.enum(['none', 'medium', 'high']).default('medium'),
  exitCriteria: z.string().max(4000).default(''),
  models: z.record(z.string().min(1).max(64), z.string().min(1).max(200)).default({}),
  effort: z.record(z.string().min(1).max(64), EffortLevelSchema).default({}),
  checkpoints: z
    .strictObject({
      inquiryReview: z.boolean(),
      researchReview: z.boolean(),
      pickLook: z.boolean().optional(),
      designReview: z.boolean(),
      roadmapReview: z.boolean(),
      phasePlanReview: z.boolean(),
      manualPublish: z.boolean(),
      draftPublish: z.boolean(),
    })
    .default({
      inquiryReview: false,
      researchReview: false,
      designReview: false,
      roadmapReview: true,
      phasePlanReview: true,
      manualPublish: true,
      draftPublish: false,
    }),
  /** Stable for the lifetime of one draft so a retry cannot duplicate it. */
  idempotencyKey: z
    .string()
    .uuid()
    .default(() => crypto.randomUUID()),
});

export type CreateFeatureInput = z.input<typeof CreateFeatureInputSchema>;

const CreateFeatureResultSchema = z.strictObject({
  featureId: FeatureIdSchema,
  /** Canonical nonblocking warnings from best-effort remote collision probes. */
  warnings: z.array(CanonicalErrorSchema).max(32).optional(),
});

export type CreateFeatureResult = z.output<typeof CreateFeatureResultSchema>;

/**
 * The refactor child launch contract: the creation contract minus "where"
 * (repositories are inherited from the parent) with the same composer
 * attachments and run-contract knobs.
 */
export const LaunchRefactorChildRequestSchema = z.strictObject({
  parentId: FeatureIdSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).optional(),
  images: z.array(AbsolutePathSchema).max(CREATION_IMAGE_LIMIT).optional(),
  attachments: z.array(AbsolutePathSchema).max(CREATION_ATTACHMENT_LIMIT).optional(),
  /** Server-staged upload references (remote connections); see CreateFeatureInputSchema. */
  imageUploads: z.array(UploadReferenceSchema).max(CREATION_IMAGE_LIMIT).optional(),
  attachmentUploads: z.array(UploadReferenceSchema).max(CREATION_ATTACHMENT_LIMIT).optional(),
  repositoryFiles: z.array(RepositoryFileRefSchema).max(CREATION_REPOSITORY_FILE_LIMIT).optional(),
  pipeline: z.enum(['medium', 'large', 'moonshot']).optional(),
  checkpoints: z
    .strictObject({
      inquiryReview: z.boolean(),
      researchReview: z.boolean(),
      pickLook: z.boolean().optional(),
      designReview: z.boolean(),
      roadmapReview: z.boolean(),
      phasePlanReview: z.boolean(),
      manualPublish: z.boolean(),
      draftPublish: z.boolean(),
    })
    .optional(),
  effort: z.record(z.string().min(1).max(64), EffortLevelSchema).optional(),
  models: z.record(z.string().min(1).max(64), z.string().min(1).max(200)).optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).optional(),
  exitCriteria: z.string().max(4000).optional(),
  inquireness: z.enum(['none', 'medium', 'high']).optional(),
});
export type LaunchRefactorChildRequest = z.output<typeof LaunchRefactorChildRequestSchema>;

const LaunchRefactorChildResultSchema = z.strictObject({
  childId: FeatureIdSchema,
  parentId: FeatureIdSchema,
  result: z.string().max(500),
});
export type LaunchRefactorChildResult = z.output<typeof LaunchRefactorChildResultSchema>;

const SetupDispatchResultSchema = z.strictObject({
  result: z.string(),
});

export type SetupDispatchResult = z.output<typeof SetupDispatchResultSchema>;

/**
 * Fresh server-provided creation context: discovered repositories with
 * eligibility, and the defaults the creation contract applies server-side.
 */
const CreationDefaultsSchema = z.strictObject({
  repositories: z.array(RepositoryStateSchema),
  /** Workspace roots from the same readiness snapshot (clone eligibility). */
  workspaceRoots: z.array(WorkspaceRootStateSchema).default([]),
  defaults: z.strictObject({
    pipeline: z.string().optional(),
    inquireness: z.string().optional(),
    /** Per-phase default models, for read-only display. */
    models: z.array(z.strictObject({ phase: z.string(), model: z.string() })),
    /** Per-phase effort defaults, for read-only display. */
    effort: z.array(z.strictObject({ phase: z.string(), effort: EffortLevelSchema })),
    /** Server default branch choice: false ⇒ new feature branch. */
    useCurrentBranch: z.boolean(),
    /**
     * The workspace checkpoint and publishing values the server applies when
     * a request names none, with an omitted flag read as off. Absent when the
     * runtime exposes no checkpoint block; the depth presets stand in then.
     */
    checkpoints: z
      .strictObject({
        inquiryReview: z.boolean(),
        researchReview: z.boolean(),
        pickLook: z.boolean().optional(),
        designReview: z.boolean(),
        roadmapReview: z.boolean(),
        phasePlanReview: z.boolean(),
        manualPublish: z.boolean(),
        draftPublish: z.boolean(),
      })
      .optional(),
  }),
});

export type CreationDefaults = z.output<typeof CreationDefaultsSchema>;

export const RepositorySourcesRequestSchema = z.strictObject({
  mode: z.enum(['default', 'current']),
  repositories: z
    .array(
      z.strictObject({
        repoKey: z.string().min(1).max(512),
        identity: RepositoryIdentitySchema,
      }),
    )
    .min(1)
    .max(32),
});
export type RepositorySourcesRequest = z.output<typeof RepositorySourcesRequestSchema>;

export const RepositorySourcesResultSchema = z.strictObject({
  repositories: z.array(RepositorySourceExpectationSchema).min(1).max(32),
});
export type RepositorySourcesResult = z.output<typeof RepositorySourcesResultSchema>;

export const RepositoryOriginStatusRequestSchema = z.strictObject({
  mode: z.enum(['default', 'current']),
  repositories: z
    .array(
      z.strictObject({
        repoKey: z.string().min(1).max(512),
        identity: RepositoryIdentitySchema,
      }),
    )
    .min(1)
    .max(32),
  refresh: z.array(z.string().min(1).max(512)).max(32).optional(),
});
export type RepositoryOriginStatusRequest = z.output<typeof RepositoryOriginStatusRequestSchema>;

const OriginComparisonSchema = z.strictObject({
  status: z.enum(['up_to_date', 'behind', 'ahead', 'diverged']),
  localSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  fetchedSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  originBranch: z.string().min(1),
  aheadCount: z.number().int().min(0),
  behindCount: z.number().int().min(0),
  checkedAt: z.string().min(1),
});

const RepositoryOriginStatusSnapshotSchema = z.strictObject({
  repoKey: z.string().min(1),
  identity: RepositoryIdentitySchema,
  mode: z.enum(['default', 'current']),
  kind: z.enum(['branch', 'detached']),
  branch: z.string().optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  localSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  originBranch: z.string().optional(),
  fetchedSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  checkedAt: z.string().optional(),
  status: z.enum([
    'checking',
    'up_to_date',
    'behind',
    'ahead',
    'diverged',
    'no_origin',
    'remote_branch_missing',
    'other_upstream',
    'detached',
    'local_base_missing',
    'unknown',
  ]),
  aheadCount: z.number().int().min(0).optional(),
  behindCount: z.number().int().min(0).optional(),
  issue: CanonicalErrorSchema.optional(),
  staleComparison: OriginComparisonSchema.optional(),
  updateEligible: z.boolean().optional(),
  updateBlockers: z
    .array(
      z.enum([
        'local_not_behind',
        'dirty_target_checkout',
        'git_operation_in_progress',
        'branch_checked_out_in_worktree',
        'checkout_operation_in_progress',
        'ignored_path_collision',
        'checkout_uninspectable',
        'comparison_unavailable',
      ]),
    )
    .optional(),
  checkoutHeadRef: z.string().min(1).max(512).optional(),
  checkoutHeadSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
});
export type RepositoryOriginStatusSnapshot = z.output<typeof RepositoryOriginStatusSnapshotSchema>;

export const RepositoryOriginStatusResultSchema = z.strictObject({
  repositories: z.array(RepositoryOriginStatusSnapshotSchema).min(1).max(32),
});
export type RepositoryOriginStatusResult = z.output<typeof RepositoryOriginStatusResultSchema>;

export const RepositoryUpdateSourceRequestSchema = z.strictObject({
  repoKey: z.string().min(1).max(512),
  identity: RepositoryIdentitySchema,
  mode: z.enum(['default', 'current']),
  branch: z.string().min(1).max(512),
  originBranch: z.string().min(1).max(512),
  expectedLocalSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  expectedOriginSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  checkoutHeadRef: z.string().min(1).max(512),
  checkoutHeadSha: z.string().regex(/^[0-9a-f]{40,64}$/),
});
export type RepositoryUpdateSourceRequest = z.output<typeof RepositoryUpdateSourceRequestSchema>;

export const RepositoryUpdateSourceResultSchema = z.strictObject({
  result: z.enum(['updated', 'already_up_to_date', 'stale']),
  reason: z
    .enum([
      'checkout_changed',
      'source_changed',
      'mapping_changed',
      'local_tip_changed',
      'origin_tip_changed',
      'origin_branch_missing',
      'not_fast_forward',
      'branch_checked_out',
      'dirty_checkout',
      'checkout_operation_in_progress',
      'ignored_path_collision',
      'checkout_conflict',
    ])
    .optional(),
  repoKey: z.string().min(1),
  identity: RepositoryIdentitySchema,
  mode: z.enum(['default', 'current']),
  branch: z.string().min(1),
  originBranch: z.string().min(1),
  previousSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  localSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  fetchedSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  status: RepositoryOriginStatusSnapshotSchema.optional(),
});
export type RepositoryUpdateSourceResult = z.output<typeof RepositoryUpdateSourceResultSchema>;

export const RepositorySourceReconcileRequestSchema = z.strictObject({
  repoKey: z.string().min(1).max(512),
  identity: RepositoryIdentitySchema,
  mode: z.enum(['default', 'current']),
  branch: z.string().min(1).max(512),
  originBranch: z.string().min(1).max(512),
  expectedLocalSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  expectedOriginSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  checkoutHeadRef: z.string().min(1).max(512).optional(),
  checkoutHeadSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
});
export type RepositorySourceReconcileRequest = z.output<
  typeof RepositorySourceReconcileRequestSchema
>;

const RepositorySourceReconcileCheckoutSchema = z.strictObject({
  state: z.enum(['clean', 'dirty', 'operation_in_progress', 'unobserved']),
  headRef: z.string().max(512).optional(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
});

export const RepositorySourceReconcileResultSchema = z.strictObject({
  outcome: z.enum([
    'expected_target_present',
    'original_tip_remains',
    'local_state_changed',
    'branch_missing',
  ]),
  repoKey: z.string().min(1),
  identity: RepositoryIdentitySchema,
  mode: z.enum(['default', 'current']),
  branch: z.string().min(1),
  originBranch: z.string().min(1),
  localSha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  selection: RepositorySourceExpectationSchema.optional(),
  checkout: RepositorySourceReconcileCheckoutSchema.optional(),
});
export type RepositorySourceReconcileResult = z.output<
  typeof RepositorySourceReconcileResultSchema
>;

const CreationFileKindSchema = z.enum(['image', 'attachment']);
export type CreationFileKind = z.output<typeof CreationFileKindSchema>;
const PickedCreationFilesSchema = z.strictObject({
  paths: z.array(AbsolutePathSchema).max(CREATION_ATTACHMENT_LIMIT),
});
type PickedCreationFiles = z.output<typeof PickedCreationFilesSchema>;

// --- Main-process upload staging (POST /api/v1/uploads) ---------------------

/**
 * A file the main process staged against the connected server. Renderer-safe:
 * the reference is opaque and unguessable, the serverKey only scopes which
 * connection can consume it. Never carries the local source path — retry
 * bookkeeping (source paths) stays in renderer-local state.
 */
const StagedUploadSchema = z.strictObject({
  reference: UploadReferenceSchema,
  kind: CreationFileKindSchema,
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  /** Identity of the server the upload was staged on. */
  serverKey: z.string().min(1).max(64),
});
export type StagedUpload = z.output<typeof StagedUploadSchema>;

/**
 * Per-file outcome of one batch upload request, in request order: a batch
 * never fails wholesale, so the renderer can keep the chips that staged and
 * mark (and retry) only the ones that did not.
 */
const UploadedCreationFileSchema = z.strictObject({
  ok: z.literal(true),
  name: z.string().max(255),
  upload: StagedUploadSchema,
});
const FailedCreationFileUploadSchema = z.strictObject({
  ok: z.literal(false),
  name: z.string().max(255),
  error: CanonicalErrorSchema,
});
export const CreationFileUploadResultSchema = z.union([
  UploadedCreationFileSchema,
  FailedCreationFileUploadSchema,
]);
export type CreationFileUploadResult = z.output<typeof CreationFileUploadResultSchema>;

const UploadCreationFilesResultSchema = z.strictObject({
  results: z.array(CreationFileUploadResultSchema).max(CREATION_ATTACHMENT_LIMIT),
});
export type UploadCreationFilesResult = z.output<typeof UploadCreationFilesResultSchema>;
/**
 * A repository whose files the mention search covers. Creation drafts always
 * carry the expected identity (captured at selection time), so the search is
 * bound to that repository rather than to whoever currently holds the key;
 * identity is absent only for feature-inherited repositories.
 */
const CreationFileSearchRepositorySchema = z.strictObject({
  key: z.string().min(1).max(200),
  identity: RepositoryIdentitySchema.optional(),
});
export type CreationFileSearchRepository = z.output<typeof CreationFileSearchRepositorySchema>;

export const CreationFileSearchRequestSchema = z.strictObject({
  requestId: z.string().uuid(),
  repositories: z.array(CreationFileSearchRepositorySchema).min(1).max(32),
  query: z.string().max(200),
});
export type CreationFileSearchRequest = z.output<typeof CreationFileSearchRequestSchema>;
const CreationFileSearchResultSchema = z.strictObject({
  requestId: z.string().uuid(),
  files: z.array(RepositoryFileRefSchema).max(CREATION_FILE_SEARCH_RESULT_LIMIT),
  truncated: z.boolean(),
  cancelled: z.boolean(),
});
export type CreationFileSearchResult = z.output<typeof CreationFileSearchResultSchema>;

// --- Settings (app-local presentation/runtime-selection data) ---------------
// Never store features, runs, configuration, credentials, or server-domain
// snapshots here. The `servers` section is the narrow multi-server exception:
// attachment metadata only (identity key, name, base URL, runtime
// dir, last-seen) — never a token.

const SETTINGS_SCHEMA_VERSION = 6;

/**
 * Hard bound on the persisted known-servers list. The list is ordered
 * most-recent-first; upserts move the touched entry to the front and entries
 * beyond the cap evict from the tail, so an attacker/script can never grow
 * settings.json without bound. This cap applies to LOCAL entries only;
 * remote entries have their own cap (MAX_KNOWN_REMOTE_SERVERS) and are
 * exempt from auto-eviction under local pressure (explicit removal only).
 */
export const MAX_KNOWN_SERVERS = 16;

/** Hard bound on persisted REMOTE known-server entries (explicit removal only). */
export const MAX_KNOWN_REMOTE_SERVERS = 16;

/**
 * Plain-http base-URL check for persisted known-server entries. A URL
 * qualifies when it parses, uses plain `http:`, and has a non-empty hostname;
 * loopback and network-bound servers (which advertise their primary
 * interface address) are both persistable. This is deliberately narrower
 * than "reachable": no unvalidated URL can ever be persisted.
 */
export function isPlainHttpBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'http:' && url.hostname !== '';
}

/**
 * A server the desktop app successfully attached to. Persisted entries never
 * carry a token; the `serverKey` is an opaque identity (a sha256 prefix of the
 * canonical runtime dir) treated only as a match key. `kind` splits the model:
 * local entries identify a runtime dir and REQUIRE `runtimeDir`; remote
 * entries identify a remote endpoint and MUST NOT carry `runtimeDir`. The
 * optional `nickname` is a user-facing label that never affects identity.
 */
export const KnownServerSchema = z
  .strictObject({
    serverKey: z.string().min(1).max(64),
    kind: ServerKindSchema,
    name: z.string().max(64),
    nickname: z.string().max(64).optional(),
    baseUrl: z.string().max(256).refine(isPlainHttpBaseUrl, {
      message: 'baseUrl must be a plain http URL',
    }),
    runtimeDir: z.string().max(4096).optional(),
    lastSeenAt: z
      .string()
      .max(64)
      .refine((value) => !Number.isNaN(Date.parse(value)), {
        message: 'lastSeenAt must be an ISO 8601 timestamp',
      }),
  })
  .superRefine((entry, ctx) => {
    if (entry.kind === 'local' && entry.runtimeDir === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['runtimeDir'],
        message: 'local known-server entries require runtimeDir',
      });
    }
    if (entry.kind === 'remote' && entry.runtimeDir !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['runtimeDir'],
        message: 'remote known-server entries must not carry runtimeDir',
      });
    }
  });

export type KnownServer = z.output<typeof KnownServerSchema>;

/**
 * Multi-server persistence: the bounded known-servers list (most-recent-first,
 * capped per kind at MAX_KNOWN_SERVERS local + MAX_KNOWN_REMOTE_SERVERS
 * remote entries) and the identity key of the last successfully attached
 * server. `lastUsed` is only a pointer — it may name a serverKey that is not
 * (or no longer) in `known`.
 */
export const ServersPrefsSchema = z
  .strictObject({
    known: z.array(KnownServerSchema).max(MAX_KNOWN_SERVERS + MAX_KNOWN_REMOTE_SERVERS),
    lastUsed: z.string().max(64).nullable(),
  })
  .superRefine((prefs, ctx) => {
    const locals = prefs.known.filter((entry) => entry.kind === 'local').length;
    const remotes = prefs.known.length - locals;
    if (locals > MAX_KNOWN_SERVERS) {
      ctx.addIssue({
        code: 'custom',
        path: ['known'],
        message: `known must not exceed ${String(MAX_KNOWN_SERVERS)} local entries`,
      });
    }
    if (remotes > MAX_KNOWN_REMOTE_SERVERS) {
      ctx.addIssue({
        code: 'custom',
        path: ['known'],
        message: `known must not exceed ${String(MAX_KNOWN_REMOTE_SERVERS)} remote entries`,
      });
    }
  });

export type ServersPrefs = z.output<typeof ServersPrefsSchema>;

export function defaultServersPrefs(): ServersPrefs {
  return { known: [], lastUsed: null };
}

/**
 * The only servers section the patch surface accepts: upsert one known-server
 * entry and/or move the last-used pointer. Neither field is ever merged
 * wholesale over the persisted list — SettingsStore.update applies the LRU
 * upsert and eviction itself.
 */
export const ServersPatchSchema = z
  .strictObject({
    lastUsed: z.string().max(64).nullable().optional(),
    upsertKnown: KnownServerSchema.optional(),
    removeKnown: z.string().min(1).max(64).optional(),
  })
  .refine(
    (patch) =>
      patch.lastUsed !== undefined ||
      patch.upsertKnown !== undefined ||
      patch.removeKnown !== undefined,
    {
      message: 'servers patch must carry lastUsed, upsertKnown, and/or removeKnown',
    },
  );

type ServersPatch = z.output<typeof ServersPatchSchema>;

/**
 * Applies a servers patch to the persisted section. An `upsertKnown` entry is
 * matched by `serverKey`: it replaces the stored fields in place, moves to the
 * front (most-recent-first order), and entries evict from the tail within
 * their own kind — locals beyond MAX_KNOWN_SERVERS and remotes beyond
 * MAX_KNOWN_REMOTE_SERVERS. Remote entries are exempt from eviction by LOCAL
 * pressure (they leave only via `removeKnown`). `removeKnown` drops the entry
 * with the matching serverKey, for either kind. `lastUsed` is set when the
 * patch carries it (including null to clear); it is a bare pointer and is not
 * validated against `known`. Shared between the real SettingsStore and test
 * doubles so the LRU upsert semantics never drift.
 */
export function applyServersPatch(current: ServersPrefs, patch: ServersPatch): ServersPrefs {
  let known = current.known;
  if (patch.removeKnown !== undefined) {
    known = known.filter((entry) => entry.serverKey !== patch.removeKnown);
  }
  if (patch.upsertKnown !== undefined) {
    const merged = [
      patch.upsertKnown,
      ...known.filter((entry) => entry.serverKey !== patch.upsertKnown?.serverKey),
    ];
    // Per-kind caps, most-recent-first: entries beyond their kind's cap fall
    // off the tail. A local upsert can never evict a remote entry.
    const kept: KnownServer[] = [];
    let locals = 0;
    let remotes = 0;
    for (const entry of merged) {
      if (entry.kind === 'remote') {
        remotes += 1;
        if (remotes > MAX_KNOWN_REMOTE_SERVERS) continue;
      } else {
        locals += 1;
        if (locals > MAX_KNOWN_SERVERS) continue;
      }
      kept.push(entry);
    }
    known = kept;
  }
  return {
    known,
    lastUsed: patch.lastUsed !== undefined ? patch.lastUsed : current.lastUsed,
  };
}

export const WindowBoundsSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
});

/**
 * Wizard presentation preferences ONLY: collapsed-help state. Wizard progress
 * is never stored locally — completed gates always derive from the server
 * snapshot. Unknown keys are stripped rather than rejected so a settings file
 * written by an older version keeps its unrelated preferences.
 */
export const WizardPrefsSchema = z.object({
  collapsedHelp: z.boolean(),
});

type WizardPrefs = z.output<typeof WizardPrefsSchema>;

export function defaultWizardPrefs(): WizardPrefs {
  return { collapsedHelp: false };
}

/**
 * Native notification presentation preference ONLY. Preview is off by default
 * so OS notifications contain no domain content unless explicitly enabled.
 */
export const NotificationPrefsSchema = z.strictObject({
  previewEnabled: z.boolean(),
});

type NotificationPrefs = z.output<typeof NotificationPrefsSchema>;

export function defaultNotificationPrefs(): NotificationPrefs {
  return { previewEnabled: false };
}

/**
 * Shell presentation preferences ONLY: which feature is active per server and
 * whether the sidebar is collapsed. `featureByServer` maps the connected
 * server's identity key (the known-servers key) to the active feature id, so
 * switching servers restores each server's own selection. It is session
 * state: the main process holds it for the life of the app process and never
 * writes it to disk, so a fresh launch opens on Supervisor. The map is ordered
 * most-recent-first and bounded to MAX_KNOWN_SERVERS entries — the same LRU
 * discipline as the known-servers list — via applyShellPatch. The active id
 * is strictly identity — feature state, setup progress, and any other
 * server-domain data are never stored here. v1's settings-tab sentinel
 * ('__settings__') is dropped by the migration chain in settings.ts and must
 * never be stored in this map.
 */
const SidebarWidthSchema = z.number().int().min(200).max(520);

export const ShellPrefsSchema = z.strictObject({
  featureByServer: z
    .record(z.string().min(1).max(64), FeatureIdSchema)
    .refine((map) => Object.keys(map).length <= MAX_KNOWN_SERVERS, {
      message: `featureByServer must not exceed ${String(MAX_KNOWN_SERVERS)} entries`,
    }),
  sidebarCollapsed: z.boolean(),
  sidebarWidth: SidebarWidthSchema.optional(),
});

export type ShellPrefs = z.output<typeof ShellPrefsSchema>;

export function defaultShellPrefs(): ShellPrefs {
  return { featureByServer: {}, sidebarCollapsed: false };
}

/**
 * The only shell section the patch surface accepts: toggle the sidebar and/or
 * set (or clear, with `featureId: null`) the active feature for one server
 * key. The map is never merged wholesale — SettingsStore.update applies the
 * LRU upsert and eviction itself.
 */
export const ShellPatchSchema = z
  .strictObject({
    sidebarCollapsed: z.boolean().optional(),
    sidebarWidth: SidebarWidthSchema.optional(),
    setActiveFeature: z
      .strictObject({
        serverKey: z.string().min(1).max(64),
        featureId: FeatureIdSchema.nullable(),
      })
      .optional(),
  })
  .refine(
    (patch) =>
      patch.sidebarCollapsed !== undefined ||
      patch.sidebarWidth !== undefined ||
      patch.setActiveFeature !== undefined,
    {
      message: 'shell patch must carry sidebarCollapsed, sidebarWidth, or setActiveFeature',
    },
  );

export type ShellPatch = z.output<typeof ShellPatchSchema>;

/**
 * Applies a shell patch to the persisted section. A `setActiveFeature` entry
 * is matched by `serverKey`: it moves to the front (most-recent-first order),
 * `featureId: null` removes the entry, and entries beyond MAX_KNOWN_SERVERS
 * evict from the tail. Shared between the real SettingsStore and test doubles
 * so the eviction semantics never drift.
 */
export function applyShellPatch(current: ShellPrefs, patch: ShellPatch): ShellPrefs {
  let featureByServer = current.featureByServer;
  if (patch.setActiveFeature !== undefined) {
    const { serverKey, featureId } = patch.setActiveFeature;
    const rest = Object.entries(featureByServer).filter(([key]) => key !== serverKey);
    featureByServer = Object.fromEntries(
      featureId === null
        ? rest.slice(0, MAX_KNOWN_SERVERS)
        : [[serverKey, featureId] as const, ...rest].slice(0, MAX_KNOWN_SERVERS),
    );
  }
  return {
    featureByServer,
    sidebarCollapsed: patch.sidebarCollapsed ?? current.sidebarCollapsed,
    ...defined(
      'sidebarWidth',
      (patch.sidebarWidth ?? current.sidebarWidth) === undefined
        ? undefined
        : (patch.sidebarWidth ?? current.sidebarWidth),
    ),
  };
}

// --- The main window's coarse UI-state push ---------------------------------
/**
 * A compact summary of everything the native menu bar needs from the main
 * window's renderer and cannot know on its own: what is selected, which
 * per-feature commands the live action catalogue enables, whether the runtime
 * is ready, and the sidebar and inspector states behind the View menu's
 * Show/Hide labels.
 *
 * Pushed on change only — selection, enablement, a toggle, a readiness
 * transition — never per poll or per frame. It is deliberately identity- and
 * presentation-only: no feature names, statuses, or other server-domain data
 * cross this channel.
 */
/** One session-history stop: the Supervisor page or one feature. */
const SessionDestinationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('supervisor') }),
  z.strictObject({ kind: z.literal('feature'), featureId: FeatureIdSchema }),
]);

/**
 * A destination's last pane focus: an element id and, for a text control,
 * its selection and internal scroll. Positions only — never text.
 */
const PaneFocusSnapshotSchema = z.strictObject({
  key: z.string().min(1).max(200),
  selection: z
    .strictObject({
      start: z.number().int().nonnegative().max(1_000_000),
      end: z.number().int().nonnegative().max(1_000_000),
      direction: z.enum(['forward', 'backward', 'none']),
    })
    .optional(),
  scrollTop: z.number().nonnegative().max(10_000_000).optional(),
});

const EditorPositionSchema = z.number().int().positive().max(10_000_000);

/**
 * Where a review document was being read and edited, for one review of one
 * feature or child at one draft revision: Edit, Preview or Split, the
 * editor's selection (anchor and caret, so its direction survives), the
 * first visible editor line and pixel scroll, and the preview's first
 * visible block and offset. Identities and positions only — never draft text.
 */
export const ReviewViewSnapshotSchema = z.strictObject({
  featureId: FeatureIdSchema,
  reviewId: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-z0-9._-]+$/i),
  draftRevision: z.string().min(1).max(512),
  view: z.enum(['edit', 'preview', 'split']),
  selection: z
    .strictObject({
      anchorLine: EditorPositionSchema,
      anchorColumn: EditorPositionSchema,
      headLine: EditorPositionSchema,
      headColumn: EditorPositionSchema,
    })
    .optional(),
  editorTopLine: EditorPositionSchema.optional(),
  editorScrollTop: z.number().nonnegative().max(100_000_000).optional(),
  previewAnchor: z.number().int().nonnegative().max(100_000).optional(),
  previewOffset: z.number().min(-1_000_000).max(1_000_000).optional(),
  previewScrollTop: z.number().nonnegative().max(100_000_000).optional(),
});
export type ReviewViewSnapshot = z.output<typeof ReviewViewSnapshotSchema>;

/** A transcript row identity: the conversation item key, never its text. */
const TranscriptItemKeySchema = z.string().min(1).max(200);

/**
 * Where the Supervisor transcript was being read, for one conversation and
 * process generation: following the newest row, or the first visible row
 * (its item key, the seq of the record it starts at, whether it was a live
 * streamed row) and its offset from the viewport top, plus the disclosures
 * the reader opened or closed. Identities and positions only.
 */
export const SupervisorReadingViewSchema = z.strictObject({
  conversationId: z.string().min(1).max(200),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  follow: z.boolean(),
  anchor: z
    .strictObject({
      key: TranscriptItemKeySchema,
      seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      live: z.boolean(),
      offset: z.number().min(-1_000_000).max(1_000_000),
      /** The step, task or block inside the row where reading stood, and its offset. */
      part: TranscriptItemKeySchema.optional(),
      partOffset: z.number().min(-1_000_000).max(1_000_000).optional(),
    })
    .optional(),
  disclosures: z.array(z.tuple([TranscriptItemKeySchema, z.boolean()])).max(100),
  /** Scrolled tables, code blocks and diffs: row key, order in the row, offsets. */
  local: z
    .array(
      z.strictObject({
        key: TranscriptItemKeySchema,
        index: z.number().int().nonnegative().max(500),
        left: z.number().nonnegative().max(10_000_000),
        top: z.number().nonnegative().max(10_000_000),
      }),
    )
    .max(20)
    .optional(),
  /** New work had arrived below the paused reader, unseen. */
  newActivity: z.boolean().optional(),
  /** The newest committed record the reader had loaded when they left. */
  seenSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type SupervisorReadingView = z.output<typeof SupervisorReadingViewSchema>;

const ScrollOffsetSchema = z.number().nonnegative().max(10_000_000);

/**
 * One scroll region of a feature's run view: its offset and, when the region
 * renders identified rows, the first visible row's key and its offset from
 * the region's top.
 */
/** A rendered row's identity (e.g. a timeline record), never its text. */
const RunAnchorKeySchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[\w:.-]+$/);

const RunReadingPositionSchema = z.strictObject({
  region: z.enum(['archive', 'surface', 'timeline']),
  top: ScrollOffsetSchema,
  anchor: z
    .strictObject({
      key: RunAnchorKeySchema,
      offset: z.number().min(-1_000_000).max(1_000_000),
    })
    .optional(),
});

/**
 * A feature's last run view: the sealed run deliberately selected (null for
 * the current run), the current run number it was read against, the stage,
 * the docked inspector, the cohort session, the preview's view and expansion,
 * the reading positions and opened details. Identities and positions only.
 */
/** Most sealed runs whose places one feature remembers in a session. */
export const MAX_REMEMBERED_RUN_PLACES = 12;

/**
 * Where the reader was inside one sealed run's evidence: the section, the
 * session and its view and record anchor, or the open file. Identifiers and
 * positions only, never record or file bodies.
 */
export const RunPlaceSchema = z.strictObject({
  run: z.number().int().positive().max(1_000_000),
  section: z.enum(['sessions', 'artifacts', 'logs']).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  view: z.enum(['timeline', 'conversation']).optional(),
  anchorIndex: z.number().int().nonnegative().max(100_000_000).optional(),
  source: z
    .strictObject({
      kind: z.enum(['artifact', 'log']),
      id: z.string().min(1).max(500),
    })
    .optional(),
});
export type RunPlace = z.output<typeof RunPlaceSchema>;

export const FeatureRunViewSchema = z.strictObject({
  run: z.number().int().positive().max(1_000_000).nullable(),
  liveRun: z.number().int().nonnegative().max(1_000_000).optional(),
  surface: z.enum(['live', 'changes', 'document', 'files']).optional(),
  inspectorOpen: z.boolean().optional(),
  sessionId: z.string().min(1).max(200).optional(),
  previewView: z.enum(['conversation', 'trace', 'files']).optional(),
  expanded: z.boolean().optional(),
  reading: z.array(RunReadingPositionSchema).max(4).optional(),
  /** Rows whose details the reader opened. */
  openDetails: z.array(RunAnchorKeySchema).max(50).optional(),
  /** Each sealed run's own place, most recent first. */
  runPlaces: z.array(RunPlaceSchema).max(MAX_REMEMBERED_RUN_PLACES).optional(),
});
export type FeatureRunView = z.output<typeof FeatureRunViewSchema>;

/**
 * A feature's last comparison: the repository, the file's identity (path,
 * rename source and fingerprint) and the revision it was read at, the
 * explicitly chosen diff mode, the file list's and diff's offsets, the hunk
 * at the top of the diff (by ordinal and start lines) and the focused part.
 */
const ChangesFileIdentitySchema = z.strictObject({
  repo: z.string().min(1).max(128),
  path: z.string().min(1).max(512),
  oldPath: z.string().max(512).optional(),
});

const ChangesHunkSchema = z.strictObject({
  ordinal: z.number().int().nonnegative().max(100_000),
  oldStart: z.number().int().nonnegative().max(100_000_000),
  newStart: z.number().int().nonnegative().max(100_000_000),
});

/** The first numbered line in view: which side's number and the number itself. */
const ChangesLineAnchorSchema = z.strictObject({
  side: z.enum(['old', 'new']),
  number: z.number().int().positive().max(100_000_000),
});

const ChangesFocusSchema = z.enum(['repository', 'file', 'layout', 'diff']);

/** Bound on remembered per-file reading positions; mirrors MAX_REMEMBERED_FILES. */
const MAX_CHANGES_FILE_POSITIONS = 20;

/** One visited file's reading position, kept so a revisit lands on its passage. */
const ChangesFilePositionSchema = ChangesFileIdentitySchema.extend({
  fingerprint: z.string().max(128).optional(),
  sourceRevision: z.string().max(512).optional(),
  /** The mode the offsets were measured in. */
  mode: z.enum(['unified', 'side-by-side']).optional(),
  listTop: ScrollOffsetSchema.optional(),
  diffTop: ScrollOffsetSchema.optional(),
  diffLeft: ScrollOffsetSchema.optional(),
  hunk: ChangesHunkSchema.optional(),
  line: ChangesLineAnchorSchema.optional(),
  focus: ChangesFocusSchema.optional(),
});

export const FeatureChangesViewSchema = z.strictObject({
  /** The run the comparison belongs to; another run's memory never applies. */
  runNumber: z.number().int().nonnegative().max(1_000_000).optional(),
  /** The last file read in each repository, most recent first. */
  repoFiles: z.array(ChangesFileIdentitySchema).max(50).optional(),
  /** Visited files' reading positions, most recent first. */
  positions: z.array(ChangesFilePositionSchema).max(MAX_CHANGES_FILE_POSITIONS).optional(),
  /** The mode the current offsets were measured in (layout is the preference). */
  mode: z.enum(['unified', 'side-by-side']).optional(),
  line: ChangesLineAnchorSchema.optional(),
  repo: z.string().min(1).max(128),
  file: z
    .strictObject({
      path: z.string().min(1).max(512),
      oldPath: z.string().max(512).optional(),
      fingerprint: z.string().max(128).optional(),
    })
    .optional(),
  sourceRevision: z.string().max(512).optional(),
  layout: z.enum(['unified', 'side-by-side']).optional(),
  listTop: ScrollOffsetSchema.optional(),
  diffTop: ScrollOffsetSchema.optional(),
  diffLeft: ScrollOffsetSchema.optional(),
  hunk: ChangesHunkSchema.optional(),
  focus: ChangesFocusSchema.optional(),
});
export type ChangesFilePosition = z.output<typeof ChangesFilePositionSchema>;
export type FeatureChangesView = z.output<typeof FeatureChangesViewSchema>;

/** Session history bound per server; mirrors the renderer's MAX_SESSION_HISTORY. */
export const SESSION_HISTORY_LIMIT = 50;

/**
 * The remembered-view slots a reload hands off, one typed, bounded,
 * text-free schema per slot. A surface that remembers part of a destination's
 * view registers its slot here; the renderer's navigation store hands off
 * exactly these keys and drops a value that does not validate. Slots never
 * carry transcript pages, draft text or other content — only identities and
 * positions.
 */
export const SESSION_VIEW_SLOT_SCHEMAS = {
  paneFocus: PaneFocusSnapshotSchema,
  supervisorReading: SupervisorReadingViewSchema,
  featureRun: FeatureRunViewSchema,
  featureChanges: FeatureChangesViewSchema,
  reviewView: ReviewViewSnapshotSchema,
} as const;
export type SessionViewSlot = keyof typeof SESSION_VIEW_SLOT_SCHEMAS;

const SessionViewSchema = z.strictObject({
  destination: SessionDestinationSchema,
  ...(Object.fromEntries(
    Object.entries(SESSION_VIEW_SLOT_SCHEMAS).map(([slot, schema]) => [slot, schema.optional()]),
  ) as {
    [Slot in SessionViewSlot]: z.ZodOptional<(typeof SESSION_VIEW_SLOT_SCHEMAS)[Slot]>;
  }),
});

const SessionServerHistorySchema = z
  .strictObject({
    serverKey: z.string().min(1).max(200),
    entries: z.array(SessionDestinationSchema).min(1).max(SESSION_HISTORY_LIMIT),
    index: z.number().int().nonnegative(),
    views: z.array(SessionViewSchema).max(SESSION_HISTORY_LIMIT * 2),
  })
  .refine((history) => history.index < history.entries.length, {
    message: 'index must point at an entry',
  });

// --- Draft sessions handed off across a reload -------------------------------

/** Generous bounds on unsent text: above every send cap, so no draft is dropped for length. */
const SESSION_DRAFT_TEXT_MAX = 200_000;
const SESSION_DRAFT_NOTE_MAX = 4000;
/** Queued and orphaned messages each server hands off, at most. */
export const SESSION_DRAFT_QUEUE_LIMIT = 50;
/** Each handed-off server's drafts serialize to at most this many characters. */
const SESSION_DRAFT_ENTRY_CHARS_MAX = 1_000_000;

const ClientMessageIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const SessionServerKeySchema = z.string().min(1).max(200);
const DraftPathSchema = z.string().min(1).max(4096);
/** A canonical error kept with a draft (a held failure); bounded as a whole. */
const SessionCheckpointsSchema = z.strictObject({
  inquiryReview: z.boolean(),
  researchReview: z.boolean(),
  pickLook: z.boolean().optional(),
  designReview: z.boolean(),
  roadmapReview: z.boolean(),
  phasePlanReview: z.boolean(),
  manualPublish: z.boolean(),
  draftPublish: z.boolean(),
});

const SessionDraftErrorSchema = CanonicalErrorSchema.refine(
  (error) => JSON.stringify(error).length <= 16_384,
  { message: 'A handed-off error is too large.' },
);

function boundedEntry<T extends z.ZodType>(schema: T) {
  return schema.refine((entry) => JSON.stringify(entry).length <= SESSION_DRAFT_ENTRY_CHARS_MAX, {
    message: 'A handed-off draft is too large.',
  });
}

function uniqueServers<T extends { serverKey: string }>(entries: readonly T[]): boolean {
  return new Set(entries.map((entry) => entry.serverKey)).size === entries.length;
}

/**
 * A composer attachment chip: its renderer identity, the local source path a
 * retry re-reads, and the opaque staged reference once ready. File bytes
 * never travel; a chip that was uploading is restored failed and retryable.
 */
const SessionDraftUploadSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: CreationFileKindSchema,
  name: z.string().max(4096),
  sourcePath: DraftPathSchema,
  state: z.enum(['uploading', 'ready', 'failed']),
  upload: StagedUploadSchema.optional(),
  message: z.string().max(SESSION_DRAFT_NOTE_MAX).optional(),
});

const SessionDraftItemsSchema = z.strictObject({
  images: z.array(DraftPathSchema).max(CREATION_IMAGE_LIMIT * 4),
  attachments: z.array(DraftPathSchema).max(CREATION_ATTACHMENT_LIMIT * 4),
  imageUploads: z.array(SessionDraftUploadSchema).max(CREATION_IMAGE_LIMIT * 4),
  attachmentUploads: z.array(SessionDraftUploadSchema).max(CREATION_ATTACHMENT_LIMIT * 4),
});

/**
 * Why a queued message waits for an explicit action: a stop-first Send now
 * whose stop failed, or a stop request whose background task identity no
 * longer checks out.
 */
const SessionQueueHoldSchema = z.strictObject({
  reason: z.enum(['stop-failed', 'task-review']),
  detail: z.string().max(SESSION_DRAFT_NOTE_MAX).optional(),
});

/** The background task a queued "Ask to stop" request was written for. */
const SessionQueuedTaskSchema = z.strictObject({
  conversationId: SupervisorIdentifierSchema,
  generation: z.number().int().nonnegative(),
  taskId: z.string().max(500),
  providerId: z.string().max(200),
  title: z.string().max(500),
});

const SessionQueuedMessageSchema = z.strictObject({
  id: z.string().min(1).max(128),
  text: z.string().max(SESSION_DRAFT_TEXT_MAX),
  items: SessionDraftItemsSchema,
  errorReference: ErrorReferenceSchema.nullable(),
  next: z.boolean().optional(),
  clientMessageId: ClientMessageIdSchema.optional(),
  failure: SessionDraftErrorSchema.optional(),
  /** The harness the message was queued for; another committed harness holds it. */
  destination: z.string().max(100).optional(),
  hold: SessionQueueHoldSchema.optional(),
  task: SessionQueuedTaskSchema.optional(),
});

const SessionSendFailureSchema = z.strictObject({
  error: SessionDraftErrorSchema,
  uncertain: z.boolean(),
  conversationId: SupervisorIdentifierSchema.nullable(),
  sentText: z.string().max(SESSION_DRAFT_TEXT_MAX),
  clientMessageId: ClientMessageIdSchema.optional(),
});

/**
 * One server's Supervisor composer: both drafts with their error references,
 * attachments and send failures, the queue in order with priority and held
 * failures, the delivery whose outcome is unresolved (restored unconfirmed:
 * a reload never resends it) and the queue of a replaced conversation.
 */
export const SessionSupervisorDraftSchema = boundedEntry(
  z.strictObject({
    serverKey: SessionServerKeySchema,
    conversationId: SupervisorIdentifierSchema.nullable(),
    text: z.string().max(SESSION_DRAFT_TEXT_MAX),
    errorReference: ErrorReferenceSchema.nullable(),
    items: SessionDraftItemsSchema,
    queue: z.array(SessionQueuedMessageSchema).max(SESSION_DRAFT_QUEUE_LIMIT),
    inFlight: z
      .strictObject({
        message: SessionQueuedMessageSchema.extend({ clientMessageId: ClientMessageIdSchema }),
        conversationId: SupervisorIdentifierSchema.nullable(),
        origin: z.enum(['composer', 'queue']),
      })
      .nullable(),
    orphaned: z
      .array(SessionQueuedMessageSchema.extend({ conversationId: SupervisorIdentifierSchema }))
      .max(SESSION_DRAFT_QUEUE_LIMIT),
    failure: SessionSendFailureSchema.nullable(),
    alternate: z
      .strictObject({
        text: z.string().max(SESSION_DRAFT_TEXT_MAX),
        items: SessionDraftItemsSchema,
        errorReference: ErrorReferenceSchema.nullable(),
        failure: SessionSendFailureSchema.nullable(),
      })
      .nullable(),
    handoffConversation: SupervisorIdentifierSchema.nullable(),
  }),
);
export type SessionSupervisorDraft = z.output<typeof SessionSupervisorDraftSchema>;

/** The unsent answers of one server's attention requests, keyed by request. */
export const SessionAttentionDraftsSchema = boundedEntry(
  z.strictObject({
    serverKey: SessionServerKeySchema,
    questions: z
      .array(
        z.strictObject({
          requestKey: z.string().min(1).max(400),
          answers: z
            .array(
              z.strictObject({
                index: z.number().int().positive().max(1000),
                selected: z.array(z.number().int().nonnegative().max(1000)).max(100),
                freeText: z.string().max(SESSION_DRAFT_TEXT_MAX),
              }),
            )
            .max(100),
        }),
      )
      .max(200),
    help: z
      .array(
        z.strictObject({
          requestKey: z.string().min(1).max(400),
          text: z.string().max(SESSION_DRAFT_TEXT_MAX),
        }),
      )
      .max(200),
  }),
);
export type SessionAttentionDrafts = z.output<typeof SessionAttentionDraftsSchema>;

const SessionPhaseKeySchema = z.enum([
  'inquiry',
  'research',
  'planning',
  'implementation',
  'review',
  'utilities',
  'automaticReview',
]);
const SessionRepositoryKeySchema = z.string().min(1).max(512);

/**
 * One server's open creation form with its nested work. The catalog itself
 * stays behind (the restored sheet re-reads it); in-flight submissions,
 * creations and initializations are dropped and clone starts marked settled
 * before handoff, so a restore never replays one.
 */
export const SessionCreationDraftSchema = boundedEntry(
  z.strictObject({
    serverKey: SessionServerKeySchema,
    state: z.strictObject({
      restored: z.boolean(),
      creationKey: z.string().min(1).max(128),
      defaultsState: z.discriminatedUnion('phase', [
        z.strictObject({ phase: z.literal('loading') }),
        z.strictObject({ phase: z.literal('error'), error: SessionDraftErrorSchema }),
        z.strictObject({
          phase: z.literal('loaded'),
          defaults: z.strictObject({
            pipeline: z.string().max(64).optional(),
            inquireness: z.string().max(64).optional(),
            models: z
              .array(z.strictObject({ phase: z.string().max(64), model: z.string().max(200) }))
              .max(32),
            effort: z
              .array(z.strictObject({ phase: z.string().max(64), effort: EffortLevelSchema }))
              .max(32),
            useCurrentBranch: z.boolean(),
            checkpoints: SessionCheckpointsSchema.optional(),
          }),
        }),
      ]),
      stepIndex: z.number().int().nonnegative().max(32),
      name: z.string().max(SESSION_DRAFT_NOTE_MAX),
      description: z.string().max(SESSION_DRAFT_TEXT_MAX),
      repoSelections: z
        .array(
          z.strictObject({ key: SessionRepositoryKeySchema, identity: RepositoryIdentitySchema }),
        )
        .max(100),
      repoQuery: z.string().max(SESSION_DRAFT_NOTE_MAX),
      useCurrentBranch: z.boolean(),
      pipeline: z.enum(['medium', 'large', 'moonshot']),
      /** Explicit checkpoint changes; an absent key inherits. */
      checkpointOverrides: SessionCheckpointsSchema.partial(),
      /** Present in older two-step drafts only. */
      settingsExpanded: z.boolean().optional(),
      modelChoices: z.partialRecord(SessionPhaseKeySchema, z.string().max(200)),
      effortChoices: z.partialRecord(SessionPhaseKeySchema, EffortLevelSchema),
      riskLevel: z.enum(['low', 'medium', 'high']),
      inquireness: z.enum(['none', 'medium', 'high']),
      exitCriteria: z.string().max(SESSION_DRAFT_TEXT_MAX),
      images: z.array(DraftPathSchema).max(CREATION_IMAGE_LIMIT * 4),
      attachments: z.array(DraftPathSchema).max(CREATION_ATTACHMENT_LIMIT * 4),
      imageUploads: z.array(SessionDraftUploadSchema).max(CREATION_IMAGE_LIMIT * 4),
      attachmentUploads: z.array(SessionDraftUploadSchema).max(CREATION_ATTACHMENT_LIMIT * 4),
      repositoryFiles: z.array(RepositoryFileRefSchema).max(CREATION_REPOSITORY_FILE_LIMIT * 4),
      autoStart: z.boolean(),
      folderCandidate: DraftPathSchema.nullable(),
      folderHoldsNoRepository: z.boolean(),
      folderNotice: z.string().max(SESSION_DRAFT_NOTE_MAX),
      folderScope: DraftPathSchema.nullable(),
      cleanupParent: DraftPathSchema.nullable(),
      declinedInitializeOperations: z.array(z.string().min(1).max(128)).max(64),
      workspaceRoots: z.array(DraftPathSchema).max(64),
      consentOpen: z.boolean(),
      discardOpen: z.boolean(),
      folderDraft: z.string().max(4096),
      folderError: z.string().max(SESSION_DRAFT_NOTE_MAX).nullable(),
      nameError: z.string().max(SESSION_DRAFT_NOTE_MAX).nullable(),
      repoError: z.string().max(SESSION_DRAFT_NOTE_MAX).nullable(),
      formError: SessionDraftErrorSchema.nullable(),
      catalogRefreshError: SessionDraftErrorSchema.nullable(),
      cloneOpen: z.boolean(),
      cloneableRoots: z.array(WorkspaceRootStateSchema).max(64),
      cloneAssociation: z
        .strictObject({
          idempotencyKey: z.string().min(1).max(128),
          operationId: z.string().min(1).max(128).nullable(),
          adopted: z.boolean(),
          leftOut: z.boolean().optional(),
          cancelRequested: z.boolean().optional(),
          history: z.array(z.string().min(1).max(128)).max(16).optional(),
          startInFlight: z.literal(false),
        })
        .nullable(),
      createOpen: z.boolean(),
      pendingCreate: z
        .strictObject({
          idempotencyKey: z.string().min(1).max(128),
          identity: RepositoryIdentitySchema,
        })
        .nullable(),
      pendingInitialize: z
        .strictObject({ repoKey: SessionRepositoryKeySchema, identity: RepositoryIdentitySchema })
        .nullable(),
      sourceUpdateUncertainty: z
        .array(
          z.strictObject({
            serverKey: SessionServerKeySchema.nullable(),
            repoKey: SessionRepositoryKeySchema,
            identity: RepositoryIdentitySchema,
            mode: z.enum(['default', 'current']),
            branch: z.string().max(1000),
            originBranch: z.string().max(1000),
            expectedLocalSha: z.string().max(128),
            expectedOriginSha: z.string().max(128),
            checkoutHeadRef: z.string().max(1000),
            checkoutHeadSha: z.string().max(128),
            attempt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          }),
        )
        .max(100),
      /** The sources the user last reviewed on Confirm. */
      reviewedSources: z.array(RepositorySourceExpectationSchema).max(32).nullable(),
      /** Sources that moved since review, shown on their Describe rows. */
      sourceChanges: z
        .array(
          z.strictObject({
            repoKey: SessionRepositoryKeySchema,
            before: z.string().max(128),
            after: z.string().max(128).nullable(),
          }),
        )
        .max(32),
      /** Inherited values that changed while confirming, shown old and new. */
      defaultsChanges: z
        .array(
          z.strictObject({
            label: z.string().max(200),
            before: z.string().max(400),
            after: z.string().max(400),
          }),
        )
        .max(64),
      /** A sent creation whose reply has not definitively arrived. */
      submission: z
        .strictObject({
          status: z.literal('uncertain'),
          submitted: z.strictObject({
            request: CreateFeatureInputSchema,
            autoStart: z.boolean(),
            sentAt: z.string().max(64),
            serverKey: SessionServerKeySchema.nullable(),
          }),
          continuity: z.literal('unknown'),
          error: SessionDraftErrorSchema,
          noneMatch: z.literal(false),
        })
        .nullable(),
      creationKeyUsed: z.boolean(),
      /** Narrow layouts: whether the repository picker is open for editing. */
      repoEditing: z.boolean(),
      scrollTop: z.number().nonnegative().max(1_000_000),
      /** The element id that held focus, restored when it still exists. */
      focusId: z.string().max(200).nullable(),
    }),
  }),
);
export type SessionCreationDraft = z.output<typeof SessionCreationDraftSchema>;

/**
 * The person's unsent work per server: Supervisor composers, attention
 * answers and creation forms. Unlike history and positions this carries
 * draft text, so it lives only in main-process memory beside them and is
 * never logged, written to disk or put in Settings or menu state.
 */
const SessionDraftsSchema = z.strictObject({
  supervisor: z.array(SessionSupervisorDraftSchema).max(32).refine(uniqueServers),
  attention: z.array(SessionAttentionDraftsSchema).max(32).refine(uniqueServers),
  creation: z.array(SessionCreationDraftSchema).max(32).refine(uniqueServers),
  /** Review editors' latest in-memory text; omitted when it would not fit. */
  reviewEdits: z.lazy(() => ReviewEditsHandoffSchema).optional(),
});
export type SessionDrafts = z.output<typeof SessionDraftsSchema>;

/**
 * How one server's feature-list groups were left: the person's own open or
 * closed choices, and whether unfinished work has ever reached Ready & past
 * (which keeps that group open once it has). Session memory only.
 */
const SessionSidebarDisclosureSchema = z.strictObject({
  serverKey: SessionServerKeySchema,
  manual: z
    .array(z.strictObject({ group: z.enum(['needs-you', 'running', 'ready']), open: z.boolean() }))
    .max(3),
  readyUnfinishedSeen: z.boolean(),
});
export type SessionSidebarDisclosure = z.output<typeof SessionSidebarDisclosureSchema>;

/**
 * The main window's session state handed to the main process so a reload or
 * a recreated window resumes it: per server, the history with its position
 * and the destinations' last pane positions, and the draft sessions. In
 * memory only, for the life of the app process. `generation` orders writes:
 * a stale window's late write carrying an older generation is rejected.
 */
export const SessionHandoffSchema = z.strictObject({
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  servers: z.array(SessionServerHistorySchema).max(32),
  drafts: SessionDraftsSchema.optional(),
  sidebar: z.array(SessionSidebarDisclosureSchema).max(32).refine(uniqueServers).optional(),
});
export type SessionHandoff = z.output<typeof SessionHandoffSchema>;

const MainWindowUiStateSchema = z.strictObject({
  activeFeatureId: FeatureIdSchema.nullable(),
  runtimeReady: z.boolean(),
  sidebarCollapsed: z.boolean(),
  inspectorOpen: z.boolean(),
  /** False with Supervisor selected: there is no inspector to show or hide. */
  inspectorAvailable: z.boolean(),
  /**
   * True while the shell is mounted over a runtime with a ready provider but
   * incomplete setup — the only time the Navigate menu's Setup… item is live.
   */
  setupIncomplete: z.boolean(),
  /** Whether the session history has a Back or Forward stop on this server. */
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  /** `feature.*` command id → enabled, from the same catalogue the palette reads. */
  featureCommands: z.record(z.string().min(1).max(64), z.boolean()),
  /**
   * `feature.*` command id → the label the visible owner gives it and the
   * effect that label promises. A menu click carries the effect back, so a
   * verb whose effect changed in between is refused rather than retargeted.
   */
  featureCommandDetails: z
    .record(
      z.string().min(1).max(64),
      z.strictObject({ label: z.string().min(1).max(80), effect: z.string().min(1).max(64) }),
    )
    .optional(),
  /** The visible owner's context; a Feature menu click hands it back unchanged. */
  featureCommandContext: z.string().min(1).max(600).optional(),
});

export type MainWindowUiState = z.output<typeof MainWindowUiStateSchema>;

/**
 * Whether two summaries describe the same menu. Both sides use it: the
 * renderer to drop an unchanged push, the native-command controller to drop an
 * unchanged rebuild — so nothing churns per poll or per frame.
 */
export function sameMainWindowUiState(a: MainWindowUiState, b: MainWindowUiState): boolean {
  if (
    a.activeFeatureId !== b.activeFeatureId ||
    a.runtimeReady !== b.runtimeReady ||
    a.sidebarCollapsed !== b.sidebarCollapsed ||
    a.inspectorOpen !== b.inspectorOpen ||
    a.inspectorAvailable !== b.inspectorAvailable ||
    a.setupIncomplete !== b.setupIncomplete ||
    a.canGoBack !== b.canGoBack ||
    a.canGoForward !== b.canGoForward ||
    a.featureCommandContext !== b.featureCommandContext
  ) {
    return false;
  }
  const keys = new Set([...Object.keys(a.featureCommands), ...Object.keys(b.featureCommands)]);
  for (const key of keys) {
    if (a.featureCommands[key] !== b.featureCommands[key]) return false;
  }
  const details = new Set([
    ...Object.keys(a.featureCommandDetails ?? {}),
    ...Object.keys(b.featureCommandDetails ?? {}),
  ]);
  for (const key of details) {
    const left = a.featureCommandDetails?.[key];
    const right = b.featureCommandDetails?.[key];
    if (left?.label !== right?.label || left?.effect !== right?.effect) return false;
  }
  return true;
}

/**
 * The everything-disabled default the native-command controller holds until
 * the first push, and returns to whenever the main window closes.
 */
export function disabledMainWindowUiState(): MainWindowUiState {
  return {
    activeFeatureId: null,
    runtimeReady: false,
    sidebarCollapsed: false,
    inspectorOpen: false,
    inspectorAvailable: false,
    setupIncomplete: false,
    canGoBack: false,
    canGoForward: false,
    featureCommands: {},
  };
}

/**
 * The Settings window's own pane order. The ids are stable storage values
 * (`settingsWindow.pane`), so renaming a pane's label never invalidates a
 * persisted preference.
 */
export const SETTINGS_PANES = [
  'workspace-roots',
  'servers',
  'providers',
  'appearance',
  'updates',
  'notifications',
  'diagnostics',
  'advanced',
  'workspace-defaults',
] as const;

const SettingsPaneIdSchema = z.enum(SETTINGS_PANES);
export type SettingsPaneId = z.output<typeof SettingsPaneIdSchema>;

/** The Settings window's default footprint and the smallest usable one. */
export const SETTINGS_WINDOW_DEFAULT_WIDTH = 900;
export const SETTINGS_WINDOW_DEFAULT_HEIGHT = 640;
export const SETTINGS_WINDOW_MIN_WIDTH = 680;
export const SETTINGS_WINDOW_MIN_HEIGHT = 460;

/**
 * Settings-window presentation preferences ONLY: where the window was left
 * and which pane was last viewed. Additive and defaulted, so a settings
 * document written before the Settings window existed loads with these
 * defaults and no other preference is reset.
 */
export const SettingsWindowPrefsSchema = z.strictObject({
  bounds: WindowBoundsSchema.optional(),
  pane: SettingsPaneIdSchema,
  /**
   * Transient one-shot focus intent for a cold open (e.g. the deep link
   * `agentico://servers/add`): the main process writes it before raising
   * the window and the window clears it as soon as it is consumed. It is
   * absent in the steady state.
   */
  focus: SettingsFocusSchema.optional(),
});

type SettingsWindowPrefs = z.output<typeof SettingsWindowPrefsSchema>;

export function defaultSettingsWindowPrefs(): SettingsWindowPrefs {
  return { pane: 'workspace-roots' };
}

/**
 * A renderer asking the main process to raise the Settings window. Only the
 * two renderer-origin entry points need this (the command palette's Settings
 * entry and the update popover's Updates action); the menu, tray, deep-link,
 * and second-instance paths already dispatch inside the main process.
 * Omitting `section` opens whichever pane was last viewed. `focus` carries
 * the same within-pane intent as a settings deep link (e.g. the footer
 * switcher's "Add Server…" row focuses the Servers pane's paste field).
 */
export const SettingsOpenRequestSchema = z.strictObject({
  section: SettingsSectionSchema.optional(),
  focus: SettingsFocusSchema.optional(),
});

type SettingsOpenRequest = z.output<typeof SettingsOpenRequestSchema>;

/** `opened: false` when the runtime is not ready yet, matching ⌘,'s gating. */
const SettingsOpenResultSchema = z.strictObject({ opened: z.boolean() });

type SettingsOpenResult = z.output<typeof SettingsOpenResultSchema>;

/**
 * The newest Settings request (pane and one-shot focus intent) main holds
 * for a Settings renderer that has not taken one yet. Numbered so the window
 * applies each request once, whether it arrives here or as a route.
 */
const SettingsWindowRequestSchema = z.strictObject({
  seq: z.number().int().positive(),
  pane: SettingsSectionSchema.nullable(),
  focus: SettingsFocusSchema.optional(),
});
export type SettingsWindowRequest = z.output<typeof SettingsWindowRequestSchema>;

export const SettingsSchema = z.strictObject({
  schemaVersion: z.literal(SETTINGS_SCHEMA_VERSION),
  runtime: z.strictObject({
    /** Identifier of the user's preferred runtime — never a URL or token. */
    selection: z.string().max(200).nullable(),
  }),
  window: z.strictObject({
    bounds: WindowBoundsSchema.optional(),
  }),
  theme: ThemePreferenceSchema,
  wizard: WizardPrefsSchema.default(defaultWizardPrefs()),
  notifications: NotificationPrefsSchema.default(defaultNotificationPrefs()),
  shell: ShellPrefsSchema.default(defaultShellPrefs()),
  settingsWindow: SettingsWindowPrefsSchema.default(defaultSettingsWindowPrefs()),
  servers: ServersPrefsSchema.default(defaultServersPrefs()),
});

export type Settings = z.output<typeof SettingsSchema>;

export const SettingsPatchSchema = z.strictObject({
  runtime: z.strictObject({ selection: z.string().max(200).nullable() }).optional(),
  window: z.strictObject({ bounds: WindowBoundsSchema.optional() }).optional(),
  theme: ThemePreferenceSchema.optional(),
  wizard: WizardPrefsSchema.optional(),
  notifications: NotificationPrefsSchema.optional(),
  shell: ShellPatchSchema.optional(),
  settingsWindow: SettingsWindowPrefsSchema.optional(),
  servers: ServersPatchSchema.optional(),
});

export type SettingsPatch = z.output<typeof SettingsPatchSchema>;

export function defaultSettings(): Settings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    runtime: { selection: null },
    window: {},
    theme: 'system',
    wizard: defaultWizardPrefs(),
    notifications: defaultNotificationPrefs(),
    shell: defaultShellPrefs(),
    settingsWindow: defaultSettingsWindowPrefs(),
    servers: defaultServersPrefs(),
  };
}

// --- Recoverable local review drafts --------------------------------------
// These are intentionally not server review-session snapshots. The app stores
// only a user's unsaved text, its lookup key, and a save timestamp so that a
// renderer can honestly distinguish recovered local text from server state.

const LOCAL_DRAFT_STORE_SCHEMA_VERSION = 1;
export const MAX_LOCAL_REVIEW_DRAFT_BYTES = 1024 * 1024;

const ReviewIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9._-]+$/i);

const DraftRevisionSchema = z.string().min(1).max(512);

/** An opaque runtime identity, typically the selected runtime's state dir. */
const RuntimeIdSchema = z.string().min(1).max(4096);

/** Fallback runtime identity when no runtime is selected. */
export const DEFAULT_RUNTIME_ID = 'default-runtime';

/** True when a feature status indicates a pending review gate. */
export function isPendingReviewStatus(status: string): boolean {
  return status.endsWith('NeedsReview');
}

/** Human-readable label for a review kind, stripping the status suffix. */
export function reviewKindLabel(reviewKind: string): string {
  return reviewKind.replace(/NeedsReview$/, '');
}

/** The status that waits for the user to choose between mockups, not to review a document. */
export const LOOK_NEEDS_REVIEW_STATUS = 'LookNeedsReview';

/** That status as an attention item's review kind. */
export const LOOK_REVIEW_KIND = reviewKindLabel(LOOK_NEEDS_REVIEW_STATUS);

/** What the app calls that step, everywhere. */
export const PICK_A_LOOK = 'Pick a look';

/** What a pending review asks for, from its kind (`Research` → `Research review`). */
export function reviewRequestLabel(reviewKind: string): string {
  return reviewKind === LOOK_REVIEW_KIND ? PICK_A_LOOK : `${reviewKind} review`;
}

/** The identity of exactly one unsaved review buffer. */
const ReviewDraftKeySchema = z.strictObject({
  runtimeId: RuntimeIdSchema,
  featureId: FeatureIdSchema,
  reviewId: ReviewIdSchema,
  baseDraftRevision: DraftRevisionSchema,
});
export type ReviewDraftKey = z.output<typeof ReviewDraftKeySchema>;

/** How many unsaved review edits the renderer keeps in session memory. */
export const MAX_REVIEW_EDITS = 32;

/**
 * The renderer's in-memory review edits handed across a window reload in the
 * same process (never persisted by this channel; disk recovery stays with the
 * owner-only local draft store). Each edit is the latest text under its exact
 * key, the review name, the destination it is reached from, the caret as
 * text offsets, why it was left behind (closed elsewhere or deleted) and
 * whether its text is known to be on disk. `pendingDiscards` are retired
 * keys whose removal from disk has not succeeded yet.
 */
export const ReviewEditsHandoffSchema = z.strictObject({
  edits: z
    .array(
      z.strictObject({
        key: ReviewDraftKeySchema,
        text: z.string().max(MAX_LOCAL_REVIEW_DRAFT_BYTES),
        label: z.string().min(1).max(500),
        destinationFeatureId: FeatureIdSchema,
        selection: z
          .strictObject({
            start: z.number().int().nonnegative().max(MAX_LOCAL_REVIEW_DRAFT_BYTES),
            end: z.number().int().nonnegative().max(MAX_LOCAL_REVIEW_DRAFT_BYTES),
          })
          .nullable(),
        orphan: z.enum(['closed', 'deleted']).nullable(),
        onDisk: z.boolean(),
        /** Keep mine: the newer server revision this text is kept against. */
        keptAgainst: DraftRevisionSchema.optional(),
      }),
    )
    .max(MAX_REVIEW_EDITS),
  pendingDiscards: z
    .array(
      z.strictObject({
        key: ReviewDraftKeySchema,
        label: z.string().min(1).max(500),
        destinationFeatureId: FeatureIdSchema,
      }),
    )
    .max(MAX_REVIEW_EDITS),
});
export type ReviewEditsHandoff = z.output<typeof ReviewEditsHandoffSchema>;

const DraftDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Main asks a window to capture its last edit now: the main window flushes
 * pending review recovery writes and pushes its session handoff, Settings
 * re-reports its unsaved forms. `discard` instead asks the main window to
 * drop exactly one listed draft if it still matches `revision`.
 */
export const DraftCaptureRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  discard: z
    .strictObject({ itemId: z.string().min(1).max(300), revision: DraftDigestSchema })
    .optional(),
});
export type DraftCaptureRequest = z.output<typeof DraftCaptureRequestSchema>;

/**
 * One piece of unsent local work, without its contents: kind, the server
 * (main window) or name (Settings) it belongs to, whether the session
 * handoff a recreated main window resumes carries it, and a fingerprint.
 * A review edit also names its exact key so main can verify its disk copy.
 */
const DraftCaptureItemSchema = z.strictObject({
  id: z.string().min(1).max(300),
  kind: UpdateDraftHoldKindSchema,
  serverKey: z.string().min(1).max(300).nullable(),
  label: z.string().min(1).max(200).nullable(),
  carried: z.boolean(),
  revision: DraftDigestSchema,
  /** A review edit the person can no longer return to in place. */
  orphan: z.boolean().optional(),
  destinationFeatureId: FeatureIdSchema.optional(),
  review: z.strictObject({ key: ReviewDraftKeySchema }).optional(),
});
export type DraftCaptureItem = z.output<typeof DraftCaptureItemSchema>;

export const DraftCaptureReportSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  items: z.array(DraftCaptureItemSchema).max(256),
  /** Answer to a discard request: whether that one draft was dropped. */
  discarded: z.boolean().optional(),
});
export type DraftCaptureReport = z.output<typeof DraftCaptureReportSchema>;

const LocalReviewDraftSchema = ReviewDraftKeySchema.extend({
  text: z.string().max(MAX_LOCAL_REVIEW_DRAFT_BYTES),
  savedAt: z.string().datetime({ offset: true }),
});
export type LocalReviewDraft = z.output<typeof LocalReviewDraftSchema>;

export const LocalReviewDraftSaveRequestSchema = ReviewDraftKeySchema.extend({
  text: z.string().max(MAX_LOCAL_REVIEW_DRAFT_BYTES),
});
export type LocalReviewDraftSaveRequest = z.output<typeof LocalReviewDraftSaveRequestSchema>;

/** Finds the most recent unsaved buffer for one review, regardless of its base revision. */
const LocalReviewDraftLookupRequestSchema = ReviewDraftKeySchema.pick({
  runtimeId: true,
  featureId: true,
  reviewId: true,
}).extend({ baseDraftRevision: DraftRevisionSchema.optional() });
export type LocalReviewDraftLookupRequest = z.output<typeof LocalReviewDraftLookupRequestSchema>;

const LocalReviewDraftDiscardRequestSchema = ReviewDraftKeySchema;
type LocalReviewDraftDiscardRequest = z.output<typeof LocalReviewDraftDiscardRequestSchema>;

/** Disk-only envelope. Versioning keeps incompatible persisted content safe. */
export const LocalReviewDraftStoreSchema = z.strictObject({
  schemaVersion: z.literal(LOCAL_DRAFT_STORE_SCHEMA_VERSION),
  drafts: z.array(LocalReviewDraftSchema).max(20),
});

const ReviewSessionSchema = z.strictObject({
  featureId: FeatureIdSchema,
  reviewId: ReviewIdSchema,
  reviewMode: z.string().min(1).max(200),
  targetPhase: z.string().min(1).max(200),
  runNumber: z.number().int().nonnegative(),
  artifactId: z.string().min(1).max(500),
  text: z.string().max(2 * 1024 * 1024),
  draftRevision: DraftRevisionSchema,
  sourceRevision: DraftRevisionSchema,
  canIterate: z.boolean(),
});
export type ReviewSession = z.output<typeof ReviewSessionSchema>;

const ReviewReadRequestSchema = z.strictObject({ featureId: FeatureIdSchema });
type ReviewReadRequest = z.output<typeof ReviewReadRequestSchema>;
export const ReviewSaveRequestSchema = ReviewReadRequestSchema.extend({
  reviewId: ReviewIdSchema,
  baseRevision: DraftRevisionSchema,
  text: z.string().max(2 * 1024 * 1024),
});
export type ReviewSaveRequest = z.output<typeof ReviewSaveRequestSchema>;
export const ReviewValidateRequestSchema = ReviewReadRequestSchema.extend({
  reviewId: ReviewIdSchema,
  text: z.string().max(2 * 1024 * 1024),
});
export type ReviewValidateRequest = z.output<typeof ReviewValidateRequestSchema>;
export const ReviewDecisionRequestSchema = ReviewReadRequestSchema.extend({
  reviewId: ReviewIdSchema,
  baseRevision: DraftRevisionSchema,
  decision: z.enum(['proceed', 'iterate']),
});
export type ReviewDecisionRequest = z.output<typeof ReviewDecisionRequestSchema>;
const ReviewValidationSchema = z.strictObject({
  applicable: z.boolean(),
  valid: z.boolean(),
  revision: DraftRevisionSchema,
  findings: z
    .array(z.strictObject({ code: z.string().min(1), message: z.string().min(1) }))
    .max(100),
});
export type ReviewValidation = z.output<typeof ReviewValidationSchema>;
const ReviewConflictSchema = z.strictObject({
  type: z.literal('conflict'),
});
const ReviewSaveResultSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('saved'), session: ReviewSessionSchema }),
  ReviewConflictSchema,
]);
type ReviewSaveResult = z.output<typeof ReviewSaveResultSchema>;
const ReviewDecisionResultSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('saved'), result: z.string().min(1).max(500) }),
  ReviewConflictSchema,
]);
type ReviewDecisionResult = z.output<typeof ReviewDecisionResultSchema>;

// --- Pick a look -------------------------------------------------------------

export const LOOK_OPTION_IDS = ['A', 'B', 'C'] as const;
const LookOptionIdSchema = z.enum(LOOK_OPTION_IDS);
export type LookOptionId = z.output<typeof LookOptionIdSchema>;
export const MAX_LOOK_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_LOOK_NOTES_LENGTH = 4000;
const LOOK_IMAGE_URL_PREFIX = 'data:image/png;base64,';

const LookScreenIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const LookRoundSchema = z.number().int().positive().max(1_000_000);

export const LookSchema = z.strictObject({
  featureId: FeatureIdSchema,
  runNumber: z.number().int().nonnegative(),
  state: z.enum(['making', 'ready', 'picked', 'skipped']),
  round: LookRoundSchema,
  screens: z
    .array(z.strictObject({ id: LookScreenIdSchema, name: z.string().min(1).max(200) }))
    .max(4),
  options: z
    .array(z.strictObject({ id: LookOptionIdSchema, summary: z.string().max(1000) }))
    .max(LOOK_OPTION_IDS.length),
  /** The picked option, or the earlier pick after a rewind. */
  option: LookOptionIdSchema.optional(),
  /** Bounded generously: the server counts characters, not UTF-16 units. */
  notes: z
    .string()
    .max(MAX_LOOK_NOTES_LENGTH * 2)
    .optional(),
});
export type Look = z.output<typeof LookSchema>;

export const LookReadRequestSchema = z.strictObject({ featureId: FeatureIdSchema });
type LookReadRequest = z.output<typeof LookReadRequestSchema>;

export const LookImageRequestSchema = z.strictObject({
  featureId: FeatureIdSchema,
  round: LookRoundSchema,
  option: LookOptionIdSchema,
  screen: LookScreenIdSchema,
});
export type LookImageRequest = z.output<typeof LookImageRequestSchema>;

/** One verified PNG as a data URL, with its size in pixels. */
export const LookImageSchema = z.strictObject({
  url: z
    .string()
    .startsWith(LOOK_IMAGE_URL_PREFIX)
    .max(LOOK_IMAGE_URL_PREFIX.length + Math.ceil(MAX_LOOK_IMAGE_BYTES / 3) * 4),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type LookImage = z.output<typeof LookImageSchema>;

const LookNotesSchema = z.string().max(MAX_LOOK_NOTES_LENGTH).optional();
export const LookDecisionRequestSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    featureId: FeatureIdSchema,
    round: LookRoundSchema,
    decision: z.literal('pick'),
    option: LookOptionIdSchema,
    notes: LookNotesSchema,
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    round: LookRoundSchema,
    decision: z.literal('another_round'),
    notes: LookNotesSchema,
  }),
  z.strictObject({
    featureId: FeatureIdSchema,
    round: LookRoundSchema,
    decision: z.literal('skip'),
  }),
]);
export type LookDecisionRequest = z.output<typeof LookDecisionRequestSchema>;

/** `conflict`: the round is stale or the feature no longer waits for a pick. */
const LookDecisionResultSchema = z.strictObject({ type: z.enum(['saved', 'conflict']) });
export type LookDecisionResult = z.output<typeof LookDecisionResultSchema>;

// --- Structured configuration (feature config, workspace defaults, model catalogue) ---

/** Per-phase model assignments. Empty/omitted means "use the default". */
const PhaseModelsSchema = z.strictObject({
  inquiry: z.string().max(200).optional(),
  research: z.string().max(200).optional(),
  planning: z.string().max(200).optional(),
  implementation: z.string().max(200).optional(),
  review: z.string().max(200).optional(),
  utilities: z.string().max(200).optional(),
  automaticReview: z.string().max(200).optional(),
});
export type PhaseModels = z.output<typeof PhaseModelsSchema>;

const PhaseEffortSchema = z.strictObject({
  inquiry: EffortLevelSchema.optional(),
  research: EffortLevelSchema.optional(),
  planning: EffortLevelSchema.optional(),
  implementation: EffortLevelSchema.optional(),
  review: EffortLevelSchema.optional(),
  utilities: EffortLevelSchema.optional(),
});
export type PhaseEffort = z.output<typeof PhaseEffortSchema>;

const CheckpointsSchema = z.strictObject({
  inquiryReview: z.boolean(),
  researchReview: z.boolean(),
  /** Absent when connected to a server that predates Pick a look. */
  pickLook: z.boolean().optional(),
  designReview: z.boolean(),
  roadmapReview: z.boolean(),
  phasePlanReview: z.boolean(),
  manualPublish: z.boolean(),
  /** Not user-editable; round-tripped so saves preserve it. */
  draftPublish: z.boolean(),
});
export type Checkpoints = z.output<typeof CheckpointsSchema>;

const InquirenessSchema = z.enum(['none', 'medium', 'high']);
export type Inquireness = z.output<typeof InquirenessSchema>;

const InputNotificationsModeSchema = z.enum(['default', 'enabled', 'muted']);
export type InputNotificationsMode = z.output<typeof InputNotificationsModeSchema>;

const FeatureConfigSchema = z.strictObject({
  models: PhaseModelsSchema,
  effort: PhaseEffortSchema,
  inquireness: InquirenessSchema,
  checkpoints: CheckpointsSchema,
  pipeline: z.string().max(50),
  inputNotifications: InputNotificationsModeSchema,
  automaticReviewMode: AutomaticReviewModeSchema,
  /** Absent when connected to a server that predates verification branches. */
  allowRemoteVerification: z.boolean().optional(),
});
export type FeatureConfig = z.output<typeof FeatureConfigSchema>;

const FeatureConfigSnapshotSchema = z.strictObject({
  featureId: z.string().min(1).max(200),
  current: FeatureConfigSchema,
  defaults: FeatureConfigSchema,
  /**
   * Whether every repository can be published from here, so Manual publish
   * is a real choice. Derived from repository publishability, never from the
   * gate's checked value; when false the server keeps Manual publish on.
   */
  manualPublishAvailable: z.boolean(),
  /** Repositories that cannot be published, when any (why Manual publish is forced). */
  unpublishableRepos: z.array(z.string().max(500)).max(200).optional(),
});
export type FeatureConfigSnapshot = z.output<typeof FeatureConfigSnapshotSchema>;

export const FeatureConfigUpdateRequestSchema = z.strictObject({
  featureId: z.string().min(1).max(200),
  config: FeatureConfigSchema,
});
export type FeatureConfigUpdateRequest = z.output<typeof FeatureConfigUpdateRequestSchema>;

const WorkspaceDefaultsSchema = z.strictObject({
  models: PhaseModelsSchema,
  effort: PhaseEffortSchema,
  inquireness: InquirenessSchema,
  checkpoints: CheckpointsSchema,
  pipeline: z.string().max(50),
  /** Workspace-level input alerts: true mutes feature-input notifications. */
  muteFeatureInput: z.boolean(),
  /** Default Automatic Bash review state for newly dispatched sessions. */
  automaticReviewEnabled: z.boolean(),
  dangerouslySkipPermissions: z.boolean().optional(),
});
export type WorkspaceDefaults = z.output<typeof WorkspaceDefaultsSchema>;

// --- Verified configuration saves -------------------------------------------
// The server cannot compare-and-set configuration, so main binds every
// verified read and save to the connected server and connection generation it
// read from: a save first rechecks that nothing changed since the editor's
// baseline, then writes, then reads back and accepts only a matching result.

/** The connected server and main-process connection generation a read came from. */
const ConfigBindingSchema = z.strictObject({
  serverKey: z.string().max(500).nullable(),
  generation: z.number().int().nonnegative(),
});
export type ConfigBinding = z.output<typeof ConfigBindingSchema>;

/** The other record of a parent and active child that share configuration. */
const FeatureConfigPairSchema = z.strictObject({
  parentId: FeatureIdSchema,
  parentName: z.string().max(500),
  childId: FeatureIdSchema,
  childName: z.string().max(500),
  /** The record the editor did not open from, with its own pipeline. */
  other: FeatureConfigSnapshotSchema,
});
export type FeatureConfigPair = z.output<typeof FeatureConfigPairSchema>;

const FeatureConfigTargetSchema = z.strictObject({
  binding: ConfigBindingSchema,
  featureId: FeatureIdSchema,
  featureName: z.string().max(500),
  /** The run the live record is on; a draft for another run never resumes here. */
  activeRun: z.number().int().nonnegative(),
  snapshot: FeatureConfigSnapshotSchema,
  /** Current workspace values, for inherited alerts and Auto mode. */
  workspace: WorkspaceDefaultsSchema,
  pair: FeatureConfigPairSchema.optional(),
  /** The record has an active child whose discard is pending: no save until it settles. */
  pairBlocked: z.enum(['discard-pending']).optional(),
  readAt: z.number().int().nonnegative(),
});
export type FeatureConfigTarget = z.output<typeof FeatureConfigTargetSchema>;

const WorkspaceDefaultsTargetSchema = z.strictObject({
  binding: ConfigBindingSchema,
  defaults: WorkspaceDefaultsSchema,
  readAt: z.number().int().nonnegative(),
});
export type WorkspaceDefaultsTarget = z.output<typeof WorkspaceDefaultsTargetSchema>;

export const FeatureConfigTargetRequestSchema = z.strictObject({ featureId: FeatureIdSchema });
export type FeatureConfigTargetRequest = z.output<typeof FeatureConfigTargetRequestSchema>;

export const FeatureConfigSaveRequestSchema = z.strictObject({
  expectedWorkspaceSkip: z.boolean().optional(),
  activeRun: z.number().int().nonnegative(),
  featureId: FeatureIdSchema,
  binding: ConfigBindingSchema,
  /** The verified values the draft was edited against. */
  expected: FeatureConfigSchema,
  config: FeatureConfigSchema,
  /**
   * Optional groups left out of the write. A paired save never sends both:
   * the server can fail when one request carries checkpoints and Auto mode.
   */
  omit: z.strictObject({ checkpoints: z.boolean(), automaticReviewMode: z.boolean() }).optional(),
  /** For a paired editor: the pair it was opened on and the other record's verified values. */
  pair: z
    .strictObject({
      parentId: FeatureIdSchema,
      childId: FeatureIdSchema,
      otherExpected: FeatureConfigSchema,
    })
    .optional(),
});
export type FeatureConfigSaveRequest = z.output<typeof FeatureConfigSaveRequestSchema>;

export const WorkspaceDefaultsSaveRequestSchema = z.strictObject({
  binding: ConfigBindingSchema,
  expected: WorkspaceDefaultsSchema,
  defaults: WorkspaceDefaultsSchema,
});
export type WorkspaceDefaultsSaveRequest = z.output<typeof WorkspaceDefaultsSaveRequestSchema>;

/**
 * What a verified save established. Nothing was sent for `target-changed`,
 * `changed`, `pair-changed` and `rejected`; `saved` and `mismatch` carry the
 * values read back; `uncertain` means the write may have landed and must be
 * verified before any further write.
 */
function configSaveOutcomeSchema<T extends z.ZodTypeAny>(target: T) {
  return z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('saved'), target }),
    z.strictObject({ outcome: z.literal('changed'), target }),
    z.strictObject({ outcome: z.literal('pair-changed'), target: target.nullable() }),
    z.strictObject({ outcome: z.literal('mismatch'), target }),
    z.strictObject({ outcome: z.literal('target-changed') }),
    z.strictObject({ outcome: z.literal('rejected'), error: CanonicalErrorSchema }),
    z.strictObject({
      outcome: z.literal('uncertain'),
      stage: z.enum(['write', 'readback']),
      error: CanonicalErrorSchema,
    }),
  ]);
}
const FeatureConfigSaveOutcomeSchema = configSaveOutcomeSchema(FeatureConfigTargetSchema);
export type FeatureConfigSaveOutcome = z.output<typeof FeatureConfigSaveOutcomeSchema>;
const WorkspaceDefaultsSaveOutcomeSchema = configSaveOutcomeSchema(WorkspaceDefaultsTargetSchema);
export type WorkspaceDefaultsSaveOutcome = z.output<typeof WorkspaceDefaultsSaveOutcomeSchema>;

/**
 * Main asks the Settings window to account for unsaved drafts after its
 * `beforeunload` held a close that was not part of quitting.
 */
export const SettingsCloseRequestSchema = z.strictObject({ reason: z.literal('close') });
export type SettingsCloseRequest = z.output<typeof SettingsCloseRequestSchema>;

const CatalogueModelSchema = z.strictObject({
  id: z.string().min(1).max(200),
  displayName: z.string().max(200).optional(),
  aliases: z.array(z.string().min(1).max(200)).max(20).optional(),
  category: z.string().max(50).optional(),
  contextWindow: z.number().int().nonnegative().optional(),
  effortCapabilities: z.array(EffortLevelSchema).max(6).optional(),
});
export type CatalogueModel = z.output<typeof CatalogueModelSchema>;

/** OpenCode behind a model gateway lists every model the gateway serves. */
const MAX_CATALOGUE_MODELS_PER_PROVIDER = 2000;

const ModelCatalogueSchema = z.strictObject({
  providerOrder: z.array(z.string().max(100)).max(20),
  chatDefaultEffort: z.record(z.string().max(100), EffortLevelSchema).optional(),
  providerModels: z.record(
    z.string().max(100),
    z.array(CatalogueModelSchema).max(MAX_CATALOGUE_MODELS_PER_PROVIDER),
  ),
  /** Recommended model per phase field (keys match PhaseModels). */
  phaseDefaults: PhaseModelsSchema,
  /** Phase field -> provider -> eligible model ids. */
  phaseProviderModels: z.record(
    z.string().max(50),
    z.record(
      z.string().max(100),
      z.array(z.string().max(200)).max(MAX_CATALOGUE_MODELS_PER_PROVIDER),
    ),
  ),
});
export type ModelCatalogue = z.output<typeof ModelCatalogueSchema>;

const ProviderNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9._-]+$/);

const ProviderModelRefreshResultSchema = z.strictObject({
  readiness: ReadinessSnapshotSchema,
  catalogue: ModelCatalogueSchema,
});
export type ProviderModelRefreshResult = z.output<typeof ProviderModelRefreshResultSchema>;

// --- Per-channel contracts ---------------------------------------------------

interface IpcContract {
  /** Tuple schema for the invoke arguments. */
  request: z.ZodType<readonly unknown[]>;
  /** Schema for the successful response value. */
  response: z.ZodType;
}

export const ipcContracts = {
  getConnectionStatus: { request: z.tuple([]), response: ConnectionStateSchema },
  retryConnection: { request: z.tuple([]), response: ConnectionStateSchema },
  restartConnection: { request: z.tuple([]), response: ConnectionStateSchema },
  chooseConnectionServer: {
    request: z.tuple([ChooseServerRequestSchema]),
    response: ConnectionStateSchema,
  },
  switchConnectionServer: {
    request: z.tuple([SwitchServerRequestSchema]),
    response: ConnectionStateSchema,
  },
  startLocalRuntime: { request: z.tuple([]), response: ConnectionStateSchema },
  listServers: { request: z.tuple([]), response: ServerListSnapshotSchema },
  probeServers: {
    request: z.tuple([ServersProbeRequestSchema]),
    response: ServerListSnapshotSchema,
  },
  addRemoteServer: {
    request: z.tuple([RemoteServerAddRequestSchema]),
    response: RemoteServerAddResultSchema,
  },
  removeServer: { request: z.tuple([ServerRemoveRequestSchema]), response: ConnectionStateSchema },
  renewRemoteServer: {
    request: z.tuple([RemoteServerRenewRequestSchema]),
    response: RemoteServerRenewResultSchema,
  },
  getRuntimeFolderStatus: { request: z.tuple([]), response: RuntimeFolderStatusSchema },
  setRuntimeFolder: {
    request: z.tuple([RuntimeFolderSetRequestSchema]),
    response: RuntimeFolderSetResultSchema,
  },
  checkRuntimeRestart: {
    request: z.tuple([RuntimeRestartRequestSchema]),
    response: RuntimeRestartCheckSchema,
  },
  applyRuntimeRestart: {
    request: z.tuple([RuntimeRestartRequestSchema]),
    response: RuntimeRestartResultSchema,
  },
  getServerTokenStatus: {
    request: z.tuple([ServerTokenStatusRequestSchema]),
    response: ServerTokenStatusResultSchema,
  },
  getSettings: { request: z.tuple([]), response: SettingsSchema },
  updateSettings: { request: z.tuple([SettingsPatchSchema]), response: SettingsSchema },
  openSettingsWindow: {
    request: z.tuple([SettingsOpenRequestSchema]),
    response: SettingsOpenResultSchema,
  },
  getThemePreference: { request: z.tuple([]), response: ThemeInfoSchema },
  setThemePreference: { request: z.tuple([ThemePreferenceSchema]), response: ThemeInfoSchema },
  getRuntimeReadiness: { request: z.tuple([]), response: RuntimeReadinessSnapshotSchema },
  refreshRuntimeReadiness: { request: z.tuple([]), response: RuntimeReadinessSnapshotSchema },
  getReadiness: { request: z.tuple([]), response: ReadinessSnapshotSchema },
  refreshReadiness: { request: z.tuple([]), response: ReadinessSnapshotSchema },
  pickWorkspaceDirectory: { request: z.tuple([]), response: PickedDirectorySchema },
  addWorkspaceRoot: { request: z.tuple([AbsolutePathSchema]), response: ReadinessSnapshotSchema },
  removeWorkspaceRoot: {
    request: z.tuple([AbsolutePathSchema]),
    response: ReadinessSnapshotSchema,
  },
  reorderWorkspaceRoots: {
    request: z.tuple([z.array(AbsolutePathSchema).max(100)]),
    response: ReadinessSnapshotSchema,
  },
  initRepository: {
    request: z.tuple([InitRepositoryRequestSchema]),
    response: ReadinessSnapshotSchema,
  },
  startClone: { request: z.tuple([CloneStartRequestSchema]), response: CloneOperationSchema },
  getCloneOperation: {
    request: z.tuple([z.string().min(1).max(64)]),
    response: CloneOperationSchema,
  },
  listCloneOperations: { request: z.tuple([]), response: CloneOperationsListSchema },
  cancelCloneOperation: {
    request: z.tuple([z.string().min(1).max(64)]),
    response: CloneOperationSchema,
  },
  retryCloneCleanup: {
    request: z.tuple([z.string().min(1).max(64)]),
    response: CloneOperationSchema,
  },
  retryCloneOperation: {
    request: z.tuple([z.string().min(1).max(64)]),
    response: CloneOperationSchema,
  },
  createRepository: {
    request: z.tuple([CreateRepositoryRequestSchema]),
    response: CreateRepositoryResultSchema,
  },
  initializeRepository: {
    request: z.tuple([InitializeRepositoryRequestSchema]),
    response: InitializeRepositoryResultSchema,
  },
  listRepositories: { request: z.tuple([]), response: z.array(RepositoryStateSchema) },
  listFeatures: { request: z.tuple([]), response: FeaturesListResultSchema },
  getFeature: { request: z.tuple([FeatureIdSchema]), response: FeatureSnapshotSchema },
  createFeature: {
    request: z.tuple([CreateFeatureInputSchema]),
    response: CreateFeatureResultSchema,
  },
  dispatchFeatureSetup: {
    request: z.tuple([FeatureIdSchema]),
    response: SetupDispatchResultSchema,
  },
  dispatchFeatureAction: {
    request: z.tuple([FeatureActionRequestSchema]),
    response: FeatureActionResultSchema,
  },
  getAttention: { request: z.tuple([]), response: AttentionSnapshotSchema },
  answerPermission: {
    request: z.tuple([PermissionDecisionRequestSchema]),
    response: AttentionActionResultSchema,
  },
  answerQuestions: {
    request: z.tuple([AskUserAnswerRequestSchema]),
    response: AttentionActionResultSchema,
  },
  sendHelp: { request: z.tuple([HelpAnswerRequestSchema]), response: AttentionActionResultSchema },
  listSessions: { request: z.tuple([]), response: z.array(SessionSummarySchema).max(1000) },
  getSession: { request: z.tuple([SessionIdSchema]), response: SessionDetailSchema },
  getSessionTranscript: {
    request: z.tuple([SessionTranscriptRequestSchema]),
    response: SessionTranscriptSchema,
  },
  openSessionOutput: {
    request: z.tuple([SessionOutputOpenRequestSchema]),
    response: SessionOutputOpenResultSchema,
  },
  cancelSessionOutput: { request: z.tuple([SubscriptionIdSchema]), response: z.boolean() },
  getSupervisorState: { request: z.tuple([]), response: SupervisorStateSchema },
  updateSupervisorSettings: {
    request: z.tuple([SupervisorSettingsRequestSchema]),
    response: SupervisorStateSchema,
  },
  cancelSupervisorPendingChange: {
    request: z.tuple([SupervisorPendingChangeCancelRequestSchema]),
    response: SupervisorStateSchema,
  },
  dismissSupervisorPersistFailure: { request: z.tuple([]), response: SupervisorStateSchema },
  getSupervisorTranscript: {
    request: z.tuple([SupervisorTranscriptRequestSchema]),
    response: SupervisorTranscriptPageSchema,
  },
  sendSupervisorMessage: {
    request: z.tuple([SupervisorMessageRequestSchema]),
    response: SupervisorMessageResultSchema,
  },
  interruptSupervisor: { request: z.tuple([]), response: SupervisorActionResultSchema },
  endSupervisor: { request: z.tuple([]), response: SupervisorActionResultSchema },
  resetSupervisor: { request: z.tuple([]), response: SupervisorResetResultSchema },
  getCreationDefaults: { request: z.tuple([]), response: CreationDefaultsSchema },
  inspectRepositorySources: {
    request: z.tuple([RepositorySourcesRequestSchema]),
    response: RepositorySourcesResultSchema,
  },
  checkRepositoryOriginStatus: {
    request: z.tuple([RepositoryOriginStatusRequestSchema]),
    response: RepositoryOriginStatusResultSchema,
  },
  updateRepositorySource: {
    request: z.tuple([RepositoryUpdateSourceRequestSchema]),
    response: RepositoryUpdateSourceResultSchema,
  },
  reconcileSourceUpdate: {
    request: z.tuple([RepositorySourceReconcileRequestSchema]),
    response: RepositorySourceReconcileResultSchema,
  },
  pickCreationFiles: {
    request: z.tuple([CreationFileKindSchema]),
    response: PickedCreationFilesSchema,
  },
  uploadCreationFiles: {
    request: z.tuple([
      CreationFileKindSchema,
      z.array(AbsolutePathSchema).max(CREATION_ATTACHMENT_LIMIT),
    ]),
    response: UploadCreationFilesResultSchema,
  },
  readClipboardImage: { request: z.tuple([]), response: PickedCreationFilesSchema },
  searchCreationFiles: {
    request: z.tuple([CreationFileSearchRequestSchema]),
    response: CreationFileSearchResultSchema,
  },
  cancelCreationFileSearch: { request: z.tuple([z.string().uuid()]), response: z.boolean() },
  loadLocalReviewDraft: {
    request: z.tuple([LocalReviewDraftLookupRequestSchema]),
    response: LocalReviewDraftSchema.nullable(),
  },
  saveLocalReviewDraft: {
    request: z.tuple([LocalReviewDraftSaveRequestSchema]),
    response: LocalReviewDraftSchema,
  },
  discardLocalReviewDraft: {
    request: z.tuple([LocalReviewDraftDiscardRequestSchema]),
    response: z.boolean(),
  },
  listOperationChecks: {
    request: z.tuple([z.string().min(1).max(500)]),
    response: z.array(OperationCheckSchema).max(MAX_OPERATION_CHECKS),
  },
  recordOperationCheck: {
    request: z.tuple([OperationCheckRecordRequestSchema]),
    response: OperationCheckSchema,
  },
  updateOperationCheck: {
    request: z.tuple([OperationCheckUpdateRequestSchema]),
    response: OperationCheckSchema.nullable(),
  },
  clearOperationCheck: {
    request: z.tuple([OperationCheckClearRequestSchema]),
    response: z.boolean(),
  },
  listPublishLocks: {
    request: z.tuple([z.string().min(1).max(500)]),
    response: z.array(FeatureIdSchema).max(500),
  },
  lockPublish: {
    request: z.tuple([PublishLockRequestSchema]),
    response: z.boolean(),
  },
  readReview: { request: z.tuple([ReviewReadRequestSchema]), response: ReviewSessionSchema },
  openReview: { request: z.tuple([ReviewReadRequestSchema]), response: ReviewSessionSchema },
  saveReview: { request: z.tuple([ReviewSaveRequestSchema]), response: ReviewSaveResultSchema },
  validateReview: {
    request: z.tuple([ReviewValidateRequestSchema]),
    response: ReviewValidationSchema,
  },
  decideReview: {
    request: z.tuple([ReviewDecisionRequestSchema]),
    response: ReviewDecisionResultSchema,
  },
  readLook: { request: z.tuple([LookReadRequestSchema]), response: LookSchema },
  readLookImage: { request: z.tuple([LookImageRequestSchema]), response: LookImageSchema },
  decideLook: {
    request: z.tuple([LookDecisionRequestSchema]),
    response: LookDecisionResultSchema,
  },
  getFeatureConfig: {
    request: z.tuple([z.string().min(1).max(200)]),
    response: FeatureConfigSnapshotSchema,
  },
  updateFeatureConfig: {
    request: z.tuple([FeatureConfigUpdateRequestSchema]),
    response: FeatureConfigSnapshotSchema,
  },
  getWorkspaceDefaults: { request: z.tuple([]), response: WorkspaceDefaultsSchema },
  updateWorkspaceDefaults: {
    request: z.tuple([WorkspaceDefaultsSchema]),
    response: WorkspaceDefaultsSchema,
  },
  getModelCatalogue: { request: z.tuple([]), response: ModelCatalogueSchema },
  readFeatureConfigTarget: {
    request: z.tuple([FeatureConfigTargetRequestSchema]),
    response: FeatureConfigTargetSchema,
  },
  saveFeatureConfigTarget: {
    request: z.tuple([FeatureConfigSaveRequestSchema]),
    response: FeatureConfigSaveOutcomeSchema,
  },
  readWorkspaceDefaultsTarget: { request: z.tuple([]), response: WorkspaceDefaultsTargetSchema },
  saveWorkspaceDefaultsTarget: {
    request: z.tuple([WorkspaceDefaultsSaveRequestSchema]),
    response: WorkspaceDefaultsSaveOutcomeSchema,
  },
  refreshProviderModels: {
    request: z.tuple([ProviderNameSchema]),
    response: ProviderModelRefreshResultSchema,
  },
  listRuns: { request: z.tuple([RunListRequestSchema]), response: RunListResultSchema },
  getRun: { request: z.tuple([RunGetRequestSchema]), response: RunDetailViewSchema },
  listRunSessions: {
    request: z.tuple([RunGetRequestSchema]),
    response: RunSessionsListResultSchema,
  },
  getLivePreview: { request: z.tuple([FeatureIdSchema]), response: LivePreviewViewSchema },
  listRunArtifacts: {
    request: z.tuple([RunArtifactsListRequestSchema]),
    response: RunArtifactsListResultSchema,
  },
  listRunLogs: {
    request: z.tuple([RunArtifactsListRequestSchema]),
    response: RunLogsListResultSchema,
  },
  getRunArtifactContent: {
    request: z.tuple([RunArtifactContentRequestSchema]),
    response: RunTextContentSchema,
  },
  getRunLogContent: {
    request: z.tuple([RunLogContentRequestSchema]),
    response: RunTextContentSchema,
  },
  getRewindPreview: {
    request: z.tuple([RewindPreviewRequestSchema]),
    response: RewindPreviewViewSchema,
  },
  executeRewind: {
    request: z.tuple([RewindExecuteRequestSchema]),
    response: FeatureActionResultSchema,
  },
  preflightCompletion: {
    request: z.tuple([CompletionPreflightRequestSchema]),
    response: CompletionPreflightResultSchema,
  },
  getRepositoryDiff: {
    request: z.tuple([RepositoryDiffRequestSchema]),
    response: RepositoryDiffResultSchema,
  },
  generatePublishDescription: {
    request: z.tuple([PublishDescriptionRequestSchema]),
    response: PublishDescriptionResultSchema,
  },
  openExternal: {
    request: z.tuple([OpenExternalRequestSchema]),
    response: z.strictObject({ ok: z.boolean() }),
  },
  revealPath: { request: z.tuple([RevealPathRequestSchema]), response: RevealPathResultSchema },
  writeClipboardText: {
    request: z.tuple([z.string().min(1).max(CLIPBOARD_TEXT_MAX_CHARS)]),
    response: z.strictObject({ ok: z.boolean() }),
  },
  publishUiState: {
    request: z.tuple([MainWindowUiStateSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  getSessionHandoff: {
    request: z.tuple([]),
    response: z.strictObject({ handoff: SessionHandoffSchema.nullable() }),
  },
  replaceSessionHandoff: {
    request: z.tuple([SessionHandoffSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  setAttentionClickReadiness: {
    request: z.tuple([AttentionClickReadinessSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  acknowledgeAttentionClick: {
    request: z.tuple([AttentionClickRefSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  checkAttentionClick: {
    request: z.tuple([AttentionClickRefSchema]),
    response: AttentionClickCheckSchema,
  },
  publishSettingsBlocking: {
    request: z.tuple([SettingsBlockingSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  takeSettingsWindowRequest: {
    request: z.tuple([]),
    response: z.strictObject({ request: SettingsWindowRequestSchema.nullable() }),
  },
  launchRebaseChild: {
    request: z.tuple([LaunchRebaseChildRequestSchema]),
    response: LaunchRebaseChildResultSchema,
  },
  launchRefactorChild: {
    request: z.tuple([LaunchRefactorChildRequestSchema]),
    response: LaunchRefactorChildResultSchema,
  },
  discardRefactorChild: {
    request: z.tuple([DiscardRefactorChildRequestSchema]),
    response: DiscardRefactorChildResultSchema,
  },
  fetchReviewFeedback: {
    request: z.tuple([FetchReviewFeedbackRequestSchema]),
    response: FetchReviewFeedbackResultSchema,
  },
  updateReviewFeedbackSelection: {
    request: z.tuple([UpdateReviewFeedbackSelectionRequestSchema]),
    response: UpdateReviewFeedbackSelectionResultSchema,
  },
  launchReviewFeedbackChild: {
    request: z.tuple([LaunchReviewFeedbackChildRequestSchema]),
    response: LaunchReviewFeedbackChildResultSchema,
  },
  deleteFeatureCascade: {
    request: z.tuple([DeleteFeatureCascadeRequestSchema]),
    response: DeleteFeatureCascadeResultSchema,
  },
  scanRecovery: { request: z.tuple([]), response: RecoverySnapshotSchema },
  executeRecovery: {
    request: z.tuple([RecoveryExecuteRequestSchema]),
    response: RecoveryExecuteResultSchema,
  },
  readRecoveryLog: {
    request: z.tuple([RecoveryLogReadRequestSchema]),
    response: RecoveryLogReadResultSchema,
  },
  bulkPreview: { request: z.tuple([]), response: BulkPreviewSchema },
  getUpdates: { request: z.tuple([]), response: UpdateStateSchema },
  checkForUpdates: { request: z.tuple([]), response: UpdateStateSchema },
  installUpdateWhenIdle: { request: z.tuple([]), response: UpdateStateSchema },
  installUpdateNow: {
    request: z.tuple([UpdateInstallNowRequestSchema]),
    response: UpdateStateSchema,
  },
  restartToUpdate: { request: z.tuple([]), response: UpdateStateSchema },
  cancelScheduledUpdate: { request: z.tuple([]), response: UpdateStateSchema },
  reportDraftHolds: {
    request: z.tuple([DraftHoldReportSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  resolveUpdateDraftHold: {
    request: z.tuple([UpdateDraftHoldActionRequestSchema]),
    response: z.strictObject({
      outcome: z.enum([
        'returned',
        'copied',
        'copy-failed',
        'discarded',
        'changed',
        'gone',
        'unavailable',
      ]),
      state: UpdateStateSchema,
    }),
  },
  completeDraftCapture: {
    request: z.tuple([DraftCaptureReportSchema]),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  getServerUpdate: { request: z.tuple([]), response: ServerUpdateStateSchema },
  checkServerUpdate: { request: z.tuple([]), response: ServerUpdateStateSchema },
  installServerUpdate: {
    request: z.tuple([ServerUpdateInstallRequestSchema]),
    response: ServerUpdateStateSchema,
  },
  cancelServerUpdate: {
    request: z.tuple([ServerUpdateCancelRequestSchema]),
    response: ServerUpdateStateSchema,
  },
  getDiagnostics: { request: z.tuple([]), response: DiagnosticsSnapshotSchema },
  revealDiagnostics: { request: z.tuple([]), response: DiagnosticsRevealResultSchema },
  clearDiagnostics: { request: z.tuple([]), response: DiagnosticsSnapshotSchema },
} satisfies Record<IpcMethod, IpcContract>;

// --- The narrow window API the preload exposes -------------------------------

export interface AgenticoApi {
  /**
   * The desktop OS the main process is running on (Node's `process.platform`,
   * mirrored synchronously — no IPC round trip). Drives the macOS-only chrome
   * accommodations (vibrancy material, traffic-light padding/drag region);
   * every other platform is treated as the native-frame fallback.
   */
  readonly platform: string;
  /**
   * Which root this window is: the main workspace or the Settings window.
   * Supplied as a constructor argument when the window is created and read
   * synchronously here, so the entry point picks a root before first paint.
   */
  readonly windowPurpose: WindowPurpose;
  getConnectionStatus(): Promise<ConnectionState>;
  retryConnection(): Promise<ConnectionState>;
  restartConnection(): Promise<ConnectionState>;
  /**
   * Picks one candidate from the awaiting-server-choice snapshot; attaching
   * runs through the existing attach path and failures surface via the
   * existing error states (retry rescans).
   */
  chooseConnectionServer(request: ChooseServerRequest): Promise<ConnectionState>;
  /**
   * Switches the workspace to another running server without an app restart.
   * Invokable while ready and from a failed switch's error state; the result
   * (and every intermediate transition) also streams via onConnectionChanged.
   */
  switchConnectionServer(request: SwitchServerRequest): Promise<ConnectionState>;
  /**
   * Starts (or attaches to, when already live) the app's own bundled runtime
   * and switches the workspace to it. Invokable while ready on another
   * server and from any terminal error state, including a failed link
   * launch. Failures surface as a failed switch (Retry / Back).
   */
  startLocalRuntime(): Promise<ConnectionState>;
  /** Renderer-safe switcher rows: registry scan union persisted known servers. */
  listServers(): Promise<ServerListSnapshot>;
  /** Bounds health probing to the switcher popover's open lifetime. */
  probeServers(request: ServersProbeRequest): Promise<ServerListSnapshot>;
  /**
   * Adds a remote server from a pasted connection string: parses, probes,
   * guards against local duplicates, verifies the token, and persists. All
   * failures arrive as thrown canonical errors; the pasted string is never
   * echoed back.
   */
  addRemoteServer(request: RemoteServerAddRequest): Promise<RemoteServerAddResult>;
  /**
   * Removes a known server: the token blob (remote only), the settings
   * entry, and — when the removed server was the active connection — tears
   * down the connection back into the startup selection flow. The response
   * is the resulting connection state.
   */
  removeServer(request: ServerRemoveRequest): Promise<ConnectionState>;
  /** Stored-credential status for the Servers pane's details affordance. */
  getServerTokenStatus(request: ServerTokenStatusRequest): Promise<ServerTokenStatusResult>;
  /** Replaces one saved remote's credential; never switches the connection. */
  renewRemoteServer(request: RemoteServerRenewRequest): Promise<RemoteServerRenewResult>;
  /** Configured, running and connected runtime folders, compared canonically in main. */
  getRuntimeFolderStatus(): Promise<RuntimeFolderStatus>;
  /** Persists the bundled runtime folder unless it is canonically unchanged. */
  setRuntimeFolder(request: RuntimeFolderSetRequest): Promise<RuntimeFolderSetResult>;
  /** Whether the bundled runtime may restart into `runtimeDir` right now. */
  checkRuntimeRestart(request: RuntimeRestartRequest): Promise<RuntimeRestartCheck>;
  /** Rechecks, then runs one restart cycle and verifies the connected folder. */
  applyRuntimeRestart(request: RuntimeRestartRequest): Promise<RuntimeRestartResult>;
  onServersChanged(listener: (snapshot: ServerListSnapshot) => void): () => void;
  onConnectionChanged(listener: (state: ConnectionState) => void): () => void;
  onRouteRequest(listener: (event: AppRouteEvent) => void): () => void;
  getSettings(): Promise<Settings>;
  updateSettings(patch: SettingsPatch): Promise<Settings>;
  openSettingsWindow(request: SettingsOpenRequest): Promise<SettingsOpenResult>;
  getThemePreference(): Promise<ThemeInfo>;
  setThemePreference(preference: ThemePreference): Promise<ThemeInfo>;
  getRuntimeReadiness(): Promise<RuntimeReadinessSnapshot>;
  refreshRuntimeReadiness(): Promise<RuntimeReadinessSnapshot>;
  getReadiness(): Promise<ReadinessSnapshot>;
  refreshReadiness(): Promise<ReadinessSnapshot>;
  pickWorkspaceDirectory(): Promise<PickedDirectory>;
  addWorkspaceRoot(path: string): Promise<ReadinessSnapshot>;
  removeWorkspaceRoot(path: string): Promise<ReadinessSnapshot>;
  reorderWorkspaceRoots(paths: string[]): Promise<ReadinessSnapshot>;
  initRepository(request: InitRepositoryRequest): Promise<ReadinessSnapshot>;
  /**
   * Starts a server-owned clone. The returned snapshot is the durable
   * accepted (or retained) operation, independent of transfer duration.
   */
  startClone(request: CloneStartRequest): Promise<CloneOperation>;
  /** Reads one authoritative clone operation snapshot. */
  getCloneOperation(operationId: string): Promise<CloneOperation>;
  /** Lists active and recent clone operations on the connected server. */
  listCloneOperations(): Promise<CloneOperationsList>;
  /** Requests explicit cancellation; returns the cancelling snapshot. */
  cancelCloneOperation(operationId: string): Promise<CloneOperation>;
  /** Retries cleanup for a cleanup-pending attempt. */
  retryCloneCleanup(operationId: string): Promise<CloneOperation>;
  /** Starts a deliberate fresh retry of a terminal attempt. */
  retryCloneOperation(operationId: string): Promise<CloneOperation>;
  /**
   * Creates a new repository as a child of a configured workspace root:
   * one empty initial commit on main with Agentico's identity, no origin,
   * no push. The resolved result carries the actual repository key and
   * the server-resolved identity of the published repository.
   */
  createRepository(request: CreateRepositoryRequest): Promise<CreateRepositoryResult>;
  /**
   * Creates one empty local initial commit in an existing unborn clone
   * from the server's current catalog, with Agentico's identity, preserving
   * the origin remote and the existing branch and pushing nothing. The
   * result carries the refreshed repository's actual catalog key and
   * server-resolved identity; `alreadyInitialized` results (a competing
   * initializer won) are successes too.
   */
  initializeRepository(request: InitializeRepositoryRequest): Promise<InitializeRepositoryResult>;
  listRepositories(): Promise<RepositoryState[]>;
  listFeatures(): Promise<FeaturesListResult>;
  getFeature(featureId: string): Promise<FeatureSnapshot>;
  createFeature(input: CreateFeatureInput): Promise<CreateFeatureResult>;
  dispatchFeatureSetup(featureId: string): Promise<SetupDispatchResult>;
  dispatchFeatureAction(request: FeatureActionRequest): Promise<FeatureActionResult>;
  getAttention(): Promise<AttentionSnapshot>;
  answerPermission(request: PermissionDecisionRequest): Promise<AttentionActionResult>;
  answerQuestions(request: AskUserAnswerRequest): Promise<AttentionActionResult>;
  sendHelp(request: HelpAnswerRequest): Promise<AttentionActionResult>;
  listSessions(): Promise<SessionSummary[]>;
  getSession(sessionId: string): Promise<SessionDetail>;
  getSessionTranscript(request: SessionTranscriptRequest): Promise<SessionTranscript>;
  openSessionOutput(request: SessionOutputOpenRequest): Promise<SessionOutputOpenResult>;
  cancelSessionOutput(subscriptionId: string): Promise<boolean>;
  onSessionOutput(listener: (event: SessionOutputEvent) => void): () => void;
  /** Reads the supervisor conversation's lifecycle read model. */
  getSupervisorState(): Promise<SupervisorState>;
  /**
   * Commits the supervisor harness, model, and effort. Refused with the
   * server's canonical `supervisor_settings_invalid` (unknown choice) or
   * `supervisor_settings_locked` (a supervisor process exists).
   */
  updateSupervisorSettings(request: SupervisorSettingsRequest): Promise<SupervisorState>;
  cancelSupervisorPendingChange(
    request: SupervisorPendingChangeCancelRequest,
  ): Promise<SupervisorState>;
  /** Dismisses the retained history-write failure (`persistFailure`). */
  dismissSupervisorPersistFailure(): Promise<SupervisorState>;
  /** Reads one transcript page: newest with no cursor, else before/after a seq. */
  getSupervisorTranscript(request: SupervisorTranscriptRequest): Promise<SupervisorTranscriptPage>;
  /**
   * Sends one user message (launching the supervisor when stopped or
   * failed). The main process mints the idempotency key; the renderer
   * supplies only the text.
   */
  sendSupervisorMessage(request: SupervisorMessageRequest): Promise<SupervisorMessageResult>;
  /** Interrupts the current turn; `accepted` returns immediately. */
  interruptSupervisor(): Promise<SupervisorActionResult>;
  /** Stops the supervisor process, keeping the transcript and settings. */
  endSupervisor(): Promise<SupervisorActionResult>;
  /**
   * Starts a new conversation: stops any live turn or process the way End
   * does and opens a fresh conversation id, keeping settings and the old
   * transcript on disk. `noop` when the conversation was already empty.
   */
  resetSupervisor(): Promise<SupervisorResetResult>;
  /** Schema-validated supervisor stream pushes; returns the exact unsubscribe. */
  onSupervisorEvent(listener: (event: SupervisorEvent) => void): () => void;
  /** Schema-validated main-window focus pushes; returns the exact unsubscribe. */
  onWindowFocusChanged(listener: (event: WindowFocusEvent) => void): () => void;
  getCreationDefaults(): Promise<CreationDefaults>;
  inspectRepositorySources(request: RepositorySourcesRequest): Promise<RepositorySourcesResult>;
  checkRepositoryOriginStatus(
    request: RepositoryOriginStatusRequest,
  ): Promise<RepositoryOriginStatusResult>;
  /**
   * Advances one unoccupied selected source branch from origin through the
   * server's expected-old-value compare-and-swap. Sends the displayed
   * expectations unchanged; returns the typed outcome (updated, equality
   * no-op, or stale with a freshly resolved status snapshot).
   */
  updateRepositorySource(
    request: RepositoryUpdateSourceRequest,
  ): Promise<RepositoryUpdateSourceResult>;
  /**
   * Settles one uncertain Update-from-origin attempt whose response was
   * lost, timed out, or arrived stale: the server waits out the attempt's
   * lifetime, then reads the branch under coordination and reports the
   * observed state (target present, original tip, changed, or missing). It
   * never mutates and never fetches from origin.
   */
  reconcileSourceUpdate(
    request: RepositorySourceReconcileRequest,
  ): Promise<RepositorySourceReconcileResult>;
  pickCreationFiles(kind: CreationFileKind): Promise<PickedCreationFiles>;
  readClipboardImage(): Promise<PickedCreationFiles>;
  importDroppedCreationFiles(kind: CreationFileKind, files: readonly File[]): PickedCreationFiles;
  /**
   * Stages local files on the connected server (POST /api/v1/uploads, one
   * call per file), returning a per-file result in request order. Called
   * only while the connection is remote; local connections submit paths
   * directly and never stage uploads.
   */
  uploadCreationFiles(
    kind: CreationFileKind,
    paths: readonly string[],
  ): Promise<UploadCreationFilesResult>;
  searchCreationFiles(request: CreationFileSearchRequest): Promise<CreationFileSearchResult>;
  cancelCreationFileSearch(requestId: string): Promise<boolean>;
  loadLocalReviewDraft(request: LocalReviewDraftLookupRequest): Promise<LocalReviewDraft | null>;
  saveLocalReviewDraft(request: LocalReviewDraftSaveRequest): Promise<LocalReviewDraft>;
  discardLocalReviewDraft(request: LocalReviewDraftDiscardRequest): Promise<boolean>;
  /** Unresolved operation checks recorded for one server, oldest first. */
  listOperationChecks(serverKey: string): Promise<OperationCheck[]>;
  /** Durably records a check before a consequential command is sent. */
  recordOperationCheck(request: OperationCheckRecordRequest): Promise<OperationCheck>;
  updateOperationCheck(request: OperationCheckUpdateRequest): Promise<OperationCheck | null>;
  clearOperationCheck(request: OperationCheckClearRequest): Promise<boolean>;
  /** Features whose Publish timed out in this app process, for one server. */
  listPublishLocks(serverKey: string): Promise<string[]>;
  /** Locks publishing for a feature until the app fully quits. */
  lockPublish(request: PublishLockRequest): Promise<boolean>;
  readReview(request: ReviewReadRequest): Promise<ReviewSession>;
  openReview(request: ReviewReadRequest): Promise<ReviewSession>;
  saveReview(request: ReviewSaveRequest): Promise<ReviewSaveResult>;
  validateReview(request: ReviewValidateRequest): Promise<ReviewValidation>;
  decideReview(request: ReviewDecisionRequest): Promise<ReviewDecisionResult>;
  /** The active run's mockup round: what there is to choose from. */
  readLook(request: LookReadRequest): Promise<Look>;
  readLookImage(request: LookImageRequest): Promise<LookImage>;
  decideLook(request: LookDecisionRequest): Promise<LookDecisionResult>;
  getFeatureConfig(featureId: string): Promise<FeatureConfigSnapshot>;
  updateFeatureConfig(request: FeatureConfigUpdateRequest): Promise<FeatureConfigSnapshot>;
  getWorkspaceDefaults(): Promise<WorkspaceDefaults>;
  updateWorkspaceDefaults(defaults: WorkspaceDefaults): Promise<WorkspaceDefaults>;
  getModelCatalogue(): Promise<ModelCatalogue>;
  /** A verified read of one feature's configuration (and its pair), bound to the server. */
  readFeatureConfigTarget(request: FeatureConfigTargetRequest): Promise<FeatureConfigTarget>;
  /** Recheck, write and read back one feature's configuration on the read's server. */
  saveFeatureConfigTarget(request: FeatureConfigSaveRequest): Promise<FeatureConfigSaveOutcome>;
  readWorkspaceDefaultsTarget(): Promise<WorkspaceDefaultsTarget>;
  saveWorkspaceDefaultsTarget(
    request: WorkspaceDefaultsSaveRequest,
  ): Promise<WorkspaceDefaultsSaveOutcome>;
  refreshProviderModels(provider: string): Promise<ProviderModelRefreshResult>;
  listRuns(request: RunListRequest): Promise<RunListResult>;
  getRun(request: RunGetRequest): Promise<RunDetailView>;
  listRunSessions(request: RunGetRequest): Promise<RunSessionsListResult>;
  getLivePreview(featureId: string): Promise<LivePreviewView>;
  listRunArtifacts(request: RunArtifactsListRequest): Promise<RunArtifactsListResult>;
  listRunLogs(request: RunArtifactsListRequest): Promise<RunLogsListResult>;
  getRunArtifactContent(request: RunArtifactContentRequest): Promise<RunTextContent>;
  getRunLogContent(request: RunLogContentRequest): Promise<RunTextContent>;
  getRewindPreview(request: RewindPreviewRequest): Promise<RewindPreviewView>;
  executeRewind(request: RewindExecuteRequest): Promise<FeatureActionResult>;
  preflightCompletion(request: CompletionPreflightRequest): Promise<CompletionPreflightResult>;
  getRepositoryDiff(request: RepositoryDiffRequest): Promise<RepositoryDiffResult>;
  generatePublishDescription(request: PublishDescriptionRequest): Promise<PublishDescriptionResult>;
  openExternal(request: OpenExternalRequest): Promise<{ ok: boolean }>;
  revealPath(request: RevealPathRequest): Promise<RevealPathResult>;
  /**
   * Writes text to the OS clipboard through the main process. The renderer
   * has no Chromium clipboard permission by policy, so Copy Path and the
   * transcript's Copy message go through this narrow call instead.
   */
  writeClipboardText(text: string): Promise<{ ok: boolean }>;
  /**
   * One-way, fire-and-forget from the main window's renderer: the native menu
   * bar's enablement and Show/Hide labels. The renderer never reads the ack.
   */
  publishUiState(state: MainWindowUiState): Promise<{ accepted: boolean }>;
  /** Main window only: the session state an earlier load of this window handed off. */
  getSessionHandoff(): Promise<{ handoff: SessionHandoff | null }>;
  /** Main window only: replaces the handed-off session state; stale generations are refused. */
  replaceSessionHandoff(handoff: SessionHandoff): Promise<{ accepted: boolean }>;
  /**
   * Main window only: whether this renderer can act on a request
   * notification's click now — its workspace or setup gate is mounted on a
   * ready connection. Main delivers a waiting click once it is.
   */
  setAttentionClickReadiness(request: { ready: boolean }): Promise<{ accepted: boolean }>;
  /** Main window only: the click was received; main forgets it. */
  acknowledgeAttentionClick(request: { clickId: string }): Promise<{ accepted: boolean }>;
  /** Main window only: rechecks the click's server, connection and occurrence. */
  checkAttentionClick(request: { clickId: string }): Promise<AttentionClickCheck>;
  /** Settings window only: a confirmation is (or is no longer) in front. */
  publishSettingsBlocking(request: { blocking: boolean }): Promise<{ accepted: boolean }>;
  /** Settings window only: takes main's pending Settings request once (cold open). */
  takeSettingsWindowRequest(): Promise<{ request: SettingsWindowRequest | null }>;
  /** A request notification's click, its cancellation, or (Settings) a held-back click. */
  onAttentionClick(listener: (event: AttentionClickEvent) => void): () => void;
  /** Settings window only: a close was held because drafts are unsaved. */
  onSettingsCloseRequested(listener: (event: SettingsCloseRequest) => void): () => void;
  launchRebaseChild(request: LaunchRebaseChildRequest): Promise<LaunchRebaseChildResult>;
  launchRefactorChild(request: LaunchRefactorChildRequest): Promise<LaunchRefactorChildResult>;
  discardRefactorChild(request: DiscardRefactorChildRequest): Promise<DiscardRefactorChildResult>;
  fetchReviewFeedback(request: FetchReviewFeedbackRequest): Promise<FetchReviewFeedbackResult>;
  updateReviewFeedbackSelection(
    request: UpdateReviewFeedbackSelectionRequest,
  ): Promise<UpdateReviewFeedbackSelectionResult>;
  launchReviewFeedbackChild(
    request: LaunchReviewFeedbackChildRequest,
  ): Promise<LaunchReviewFeedbackChildResult>;
  deleteFeatureCascade(request: DeleteFeatureCascadeRequest): Promise<DeleteFeatureCascadeResult>;
  scanRecovery(): Promise<RecoverySnapshot>;
  executeRecovery(request: RecoveryExecuteRequest): Promise<RecoveryExecuteResult>;
  readRecoveryLog(request: RecoveryLogReadRequest): Promise<RecoveryLogReadResult>;
  bulkPreview(): Promise<BulkPreview>;
  getUpdates(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateState>;
  installUpdateWhenIdle(): Promise<UpdateState>;
  installUpdateNow(request: UpdateInstallNowRequest): Promise<UpdateState>;
  restartToUpdate(): Promise<UpdateState>;
  /** Withdraws an Install when idle choice; the verified download stays ready. */
  cancelScheduledUpdate(): Promise<UpdateState>;
  /** Settings window only: its unsaved configuration forms, without contents. */
  reportDraftHolds(report: DraftHoldReport): Promise<{ accepted: boolean }>;
  /**
   * Acts on one listed update hold: return to its owner, copy its text, or
   * (individually confirmed) discard it if it still matches `revision`.
   * Never installs: resolving holds needs a fresh install choice.
   */
  resolveUpdateDraftHold(request: UpdateDraftHoldActionRequest): Promise<UpdateHoldResolution>;
  /** Main or Settings window: answers a draft capture request (no contents). */
  completeDraftCapture(report: DraftCaptureReport): Promise<{ accepted: boolean }>;
  /** Main asks this window to capture its last edit (or drop one listed draft). */
  onDraftCaptureRequested(listener: (request: DraftCaptureRequest) => void): () => void;
  getServerUpdate(): Promise<ServerUpdateState>;
  checkServerUpdate(): Promise<ServerUpdateState>;
  installServerUpdate(request: ServerUpdateInstallRequest): Promise<ServerUpdateState>;
  cancelServerUpdate(request: ServerUpdateCancelRequest): Promise<ServerUpdateState>;
  getDiagnostics(): Promise<DiagnosticsSnapshot>;
  revealDiagnostics(): Promise<DiagnosticsRevealResult>;
  clearDiagnostics(): Promise<DiagnosticsSnapshot>;
  onAppEvent(listener: (event: AppEvent) => void): () => void;
}

type ApiChannelMethods = Exclude<
  {
    [Method in keyof AgenticoApi]: AgenticoApi[Method] extends (
      ...args: never[]
    ) => Promise<unknown>
      ? Method
      : never;
  }[keyof AgenticoApi],
  'importDroppedCreationFiles'
>;

const contractKeysMatchApi: [ApiChannelMethods] extends [IpcMethod]
  ? [IpcMethod] extends [ApiChannelMethods]
    ? true
    : false
  : false = true;
void contractKeysMatchApi;
