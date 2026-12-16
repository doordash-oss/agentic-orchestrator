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
 * What the connection view says about one connection state: the concise
 * current step, the server it is reaching, who manages that server, the
 * six-stage sequence and the recovery actions a failure offers. Pure, so
 * every rule is testable without rendering. Nothing here guesses: a stage
 * the app never reported is "not observed", never success, and unknown
 * ownership never claims control.
 */
import {
  CONNECTION_STAGES,
  isConnectionErrorState,
  type ConnectionStage,
  type ConnectionState,
  type ServerChoiceCandidate,
} from '../../../shared/ipc';
import { serverLabel, type ServerIdentity } from './serverLabels';

export const STAGE_NAMES: Record<ConnectionStage, string> = {
  'resolve-runtime': 'Resolve runtime',
  discover: 'Discover',
  connect: 'Connect',
  'wait-health': 'Wait for health',
  authenticate: 'Authenticate',
  ready: 'Ready',
};

const STAGE_PURPOSE: Record<ConnectionStage, string> = {
  'resolve-runtime': 'Find the bundled runtime this app would start.',
  discover: 'Look for an Agentico server that is already running.',
  connect: 'Attach to a running server, or start the bundled runtime when none was found.',
  'wait-health': 'Wait for a newly started runtime to answer its health check.',
  authenticate: "Sign in with the server's credentials.",
  ready: 'Connected. Agentico then checks whether the server is ready for work.',
};

export type StageState =
  'done' | 'current' | 'paused' | 'failed' | 'skipped' | 'unobserved' | 'pending';

export const STAGE_STATE_META: Record<StageState, { symbol: string; word: string }> = {
  done: { symbol: '✓', word: 'Done' },
  current: { symbol: '◐', word: 'In progress' },
  paused: { symbol: '◉', word: 'Waiting for your choice' },
  failed: { symbol: '✕', word: 'Failed' },
  skipped: { symbol: '–', word: 'Skipped' },
  unobserved: { symbol: '?', word: 'Not observed' },
  pending: { symbol: '○', word: 'Not reached' },
};

export interface StageRow {
  id: ConnectionStage;
  name: string;
  state: StageState;
  /** What the stage does, or what happened at it in this attempt. */
  note: string;
}

/** What the view has seen of the attempt now in progress. */
export interface AttemptHistory {
  stages: ReadonlySet<ConnectionStage>;
  attached: boolean;
  launched: boolean;
  /** The attempt began from a connected or failed state (a switch or retry). */
  fromSettled: boolean;
}

export const EMPTY_HISTORY: AttemptHistory = {
  stages: new Set(),
  attached: false,
  launched: false,
  fromSettled: false,
};

const SETTLED: ReadonlySet<ConnectionState['status']> = new Set([
  'ready',
  'awaiting-server-choice',
  'incompatible',
  'resources-missing',
  'launch-failed',
  'crashed',
  'error',
]);

/**
 * Folds one state into the attempt history. A new attempt begins when a
 * settled state (ready, a choice or a failure) gives way to progress, or
 * when progress moves back to an earlier stage.
 */
export function nextHistory(
  history: AttemptHistory,
  previous: ConnectionState | null,
  state: ConnectionState,
): AttemptHistory {
  const index = CONNECTION_STAGES.indexOf(state.stage);
  const previousIndex = previous === null ? -1 : CONNECTION_STAGES.indexOf(previous.stage);
  const restarted =
    previous !== null &&
    !SETTLED.has(state.status) &&
    (SETTLED.has(previous.status) || index < previousIndex);
  const base: AttemptHistory = restarted
    ? { ...EMPTY_HISTORY, stages: new Set(), fromSettled: SETTLED.has(previous.status) }
    : history;
  if (state.status === 'idle') return base;
  const stages = new Set(base.stages);
  stages.add(state.stage);
  return {
    stages,
    attached: base.attached || state.status === 'attaching',
    launched: base.launched || state.status === 'launching' || state.status === 'waiting-health',
    fromSettled: base.fromSettled,
  };
}

function targetOf(state: ConnectionState): ServerChoiceCandidate | null {
  if (state.status === 'error' && state.switchContext !== undefined) {
    return state.switchContext.attempted;
  }
  return state.target ?? null;
}

function isRemote(state: ConnectionState): boolean {
  if (state.status === 'ready') return state.kind === 'remote';
  return targetOf(state)?.kind === 'remote';
}

function skipReason(
  stage: ConnectionStage,
  state: ConnectionState,
  history: AttemptHistory,
): string | null {
  const direct =
    isRemote(state) ||
    (state.status === 'error' && (state.switchContext !== undefined || state.startupLink === true));
  if ((stage === 'resolve-runtime' || stage === 'discover') && direct) {
    return state.status === 'error' && state.startupLink === true
      ? 'A server link names its server directly.'
      : isRemote(state)
        ? 'A remote server needs no local runtime or discovery.'
        : 'Switching goes straight to the chosen server.';
  }
  if (stage === 'wait-health' && (isRemote(state) || (history.attached && !history.launched))) {
    return 'The server was already running, so there was no startup to wait for.';
  }
  return null;
}

export function stageRows(state: ConnectionState, history: AttemptHistory): StageRow[] {
  const current = CONNECTION_STAGES.indexOf(state.stage);
  const failed = isConnectionErrorState(state);
  return CONNECTION_STAGES.map((id, index) => {
    const name = STAGE_NAMES[id];
    if (index === current) {
      if (failed) return { id, name, state: 'failed', note: state.detail };
      if (state.status === 'awaiting-server-choice') {
        return {
          id,
          name,
          state: 'paused',
          note: 'Several servers are running. Agentico waits for you to choose one.',
        };
      }
      if (state.status === 'ready') {
        return { id, name, state: 'done', note: STAGE_PURPOSE.ready };
      }
      const note =
        state.status === 'attaching'
          ? 'Attaching to a server that is already running.'
          : state.status === 'launching'
            ? 'Starting the bundled runtime.'
            : STAGE_PURPOSE[id];
      return { id, name, state: 'current', note };
    }
    if (index < current) {
      if (history.stages.has(id)) return { id, name, state: 'done', note: STAGE_PURPOSE[id] };
      const skipped = skipReason(id, state, history);
      if (skipped !== null) return { id, name, state: 'skipped', note: skipped };
      return {
        id,
        name,
        state: 'unobserved',
        note: 'Agentico moved past this step without reporting it here.',
      };
    }
    return { id, name, state: 'pending', note: STAGE_PURPOSE[id] };
  });
}

/** The display label of a server identity carried on a connection state. */
export function labelOf(
  candidate: ServerChoiceCandidate,
  peers: readonly ServerIdentity[] = [],
): string {
  return serverLabel(candidate, peers).display;
}

/** The server the view leads with: the one being reached, or the one connected. */
export function intendedServer(
  state: ConnectionState,
  peers: readonly ServerIdentity[] = [],
): string | null {
  const target = targetOf(state);
  if (target !== null) return labelOf(target, peers);
  if (state.serverName !== undefined && state.serverName !== null && state.serverName !== '') {
    return state.serverName;
  }
  return null;
}

/** The one concise sentence for the current step. */
export function headline(state: ConnectionState, server: string | null): string {
  const named = (withName: string, without: string): string =>
    server === null ? without : `${withName} ${server}`;
  switch (state.status) {
    case 'idle':
    case 'resolving-runtime':
      return 'Getting ready to connect';
    case 'discovering':
      return 'Looking for a running server';
    case 'attaching':
      return named('Attaching to', 'Attaching to a running server');
    case 'launching':
      return 'Starting the bundled runtime';
    case 'waiting-health':
      return 'Waiting for the bundled runtime to respond';
    case 'connecting':
      return named('Signing in to', 'Signing in');
    case 'awaiting-server-choice':
      return 'Choose a server to connect to';
    case 'ready':
      return server === null ? 'Checking readiness' : `Checking whether ${server} is ready`;
    case 'incompatible':
      return `${server ?? 'This server'} is not compatible with this app`;
    case 'resources-missing':
      return 'The bundled runtime is missing';
    case 'launch-failed':
      return 'The bundled runtime could not start';
    case 'crashed':
      return state.recovery?.state === 'scheduled'
        ? 'Restarting the app-managed runtime'
        : 'The app-managed runtime stopped';
    case 'error':
      if (state.switchContext?.startLocal === true) return 'Could not start the bundled runtime';
      if (state.switchContext !== undefined)
        return named('Could not switch to', 'Could not switch');
      if (state.startupLink === true) return 'Could not open the linked server';
      if (state.recovery?.owner === 'remote') {
        return state.recovery.state === 'scheduled'
          ? named('Reconnecting to', 'Reconnecting')
          : named('Lost the connection to', 'Lost the connection');
      }
      return named('Could not connect to', 'Could not connect');
  }
}

/** Who manages the process, said without guessing from where it runs. */
export function ownershipText(state: ConnectionState): { label: string; explanation: string } {
  if (state.ownership === 'app-owned') {
    return {
      label: 'App-managed runtime',
      explanation: 'Agentico started this server and stops it when you quit.',
    };
  }
  if (state.ownership === 'external') {
    return {
      label: 'External runtime',
      explanation: 'Managed outside Agentico. Agentico never stops it.',
    };
  }
  return {
    label: 'Not known yet',
    explanation: 'Agentico only ever stops a server it started itself.',
  };
}

export function localityText(state: ConnectionState): string | null {
  if (state.status === 'ready') return state.kind === 'remote' ? 'Remote host' : 'This computer';
  const target = targetOf(state);
  if (target === null) return null;
  return target.kind === 'remote' ? 'Remote host' : 'This computer';
}

/** Codes whose repair happens elsewhere, so going back is the useful default. */
const REPAIR_ELSEWHERE = new Set([
  'E_INCOMPATIBLE_SERVER',
  'E_REMOTE_INCOMPATIBLE',
  'E_BUNDLED_INCOMPATIBLE',
  'E_REMOTE_TOKEN_MISSING',
  'E_REMOTE_TOKEN_UNREADABLE',
  'E_REMOTE_AUTH_REJECTED',
  'E_REMOTE_STORED_TOKEN_REJECTED',
  'E_ATTACH_NO_TOKEN',
  'E_ATTACH_AUTH',
]);

const REMOTE_CREDENTIAL_CODES = new Set([
  'E_REMOTE_TOKEN_MISSING',
  'E_REMOTE_TOKEN_UNREADABLE',
  'E_REMOTE_AUTH_REJECTED',
  'E_REMOTE_STORED_TOKEN_REJECTED',
]);

export type RecoveryAction =
  | { kind: 'retry'; label: string }
  | { kind: 'retry-switch'; label: string; serverKey: string }
  | { kind: 'retry-start'; label: string }
  | { kind: 'back'; label: string; serverKey: string }
  | { kind: 'choose' }
  | { kind: 'start-bundled'; label: string };

export interface FailurePlan {
  actions: RecoveryAction[];
  /** Said before Retry is used, when its effect is broader than one server. */
  retryNote: string | null;
  /** Where to renew credentials once a working server is connected. */
  credentialNote: string | null;
  /** Main's automatic recovery, or that it has stopped. */
  recoveryNote: string | null;
}

export function failurePlan(
  state: ConnectionState,
  peers: readonly ServerIdentity[] = [],
): FailurePlan | null {
  if (!isConnectionErrorState(state)) return null;
  const code = state.error.code;
  const credentialNote = REMOTE_CREDENTIAL_CODES.has(code)
    ? 'Settings opens once Agentico is connected. Connect to a working server first, then open ' +
      "Settings → Servers and paste this server's connection string again to renew its credentials."
    : null;
  const recoveryNote = recoveryText(state);
  if (state.status === 'error' && state.switchContext !== undefined) {
    const context = state.switchContext;
    const retry: RecoveryAction =
      context.startLocal === true
        ? { kind: 'retry-start', label: 'Retry' }
        : { kind: 'retry-switch', label: 'Retry', serverKey: context.attempted.serverKey };
    const back: RecoveryAction | null =
      context.previous !== null && context.previous.serverKey !== context.attempted.serverKey
        ? {
            kind: 'back',
            label: `Back to ${labelOf(context.previous, peers)}`,
            serverKey: context.previous.serverKey,
          }
        : null;
    const actions: RecoveryAction[] =
      back !== null && REPAIR_ELSEWHERE.has(code)
        ? [back, retry, { kind: 'choose' }]
        : [retry, ...(back === null ? [] : [back]), { kind: 'choose' }];
    return { actions, retryNote: null, credentialNote, recoveryNote };
  }
  if (state.status === 'error' && state.startupLink === true) {
    return {
      actions: [
        { kind: 'retry', label: 'Retry link' },
        { kind: 'choose' },
        { kind: 'start-bundled', label: 'Start bundled runtime' },
      ],
      retryNote: null,
      credentialNote,
      recoveryNote,
    };
  }
  const discovery = state.retryScope === 'discovery';
  return {
    actions: [
      { kind: 'retry', label: discovery ? 'Retry discovery' : 'Retry' },
      { kind: 'choose' },
    ],
    retryNote: discovery
      ? 'Retry discovery looks for running servers again. It may connect to a different server or ' +
        'start the bundled runtime. To reach one particular server, choose it instead.'
      : null,
    credentialNote,
    recoveryNote,
  };
}

function recoveryText(state: ConnectionState): string | null {
  if (!isConnectionErrorState(state) || state.recovery === undefined) return null;
  const recovery = state.recovery;
  const app = recovery.owner === 'app-managed';
  switch (recovery.state) {
    case 'scheduled':
      return app
        ? `Restarting automatically: attempt ${String(recovery.attempt)} of ${String(recovery.limit ?? recovery.attempt)}.`
        : 'Reconnecting automatically. Agentico keeps checking the server for a few minutes.';
    case 'exhausted':
      return app
        ? `Automatic restart stopped after ${String(recovery.attempt)} attempts.`
        : 'Automatic reconnect stopped. The server did not answer in time.';
    case 'unavailable':
      return app
        ? 'Automatic restart could not be scheduled.'
        : 'Automatic reconnect could not be scheduled.';
  }
}
