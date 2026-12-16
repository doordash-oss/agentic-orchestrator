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
 * One consequential operation at a time per feature, whatever opened it, and
 * a durable pending check for any whose outcome is not yet known.
 *
 * Admission is in memory and spans entry points (page, Actions, palette,
 * native menu and error cards all reach the same cockpit flow). The durable
 * part lives in Electron main (`operationChecks.ts`): a check is written
 * before a Stop, Restart, Delete or Rewind is sent and cleared only on a
 * definitive answer, verified supersession or a deliberate acknowledgment.
 * A lost reply therefore leaves an unresolved check that survives window
 * recreation, reconnects and relaunch — it never turns into a retry.
 *
 * The renderer mirror starts unread for every server. Admission requires a
 * successful read of main's list first, whichever screen asks: an unread or
 * failed read is a refusal, never an empty list.
 */
import { useEffect, useState } from 'react';
import { parseIpcError } from '../../wizard/ipcError';
import type {
  CanonicalError,
  OperationCheck,
  OperationCheckEffect,
  OperationCheckRecordRequest,
} from '../../../../shared/ipc';

/**
 * Codes after which the command may or may not have taken effect: the reply
 * was lost, timed out, came from a replaced connection or could not be read.
 * Anything else is a definitive answer from the server before any effect.
 */
const UNCERTAIN_CODES: ReadonlySet<string> = new Set([
  'E_REQUEST_TIMEOUT',
  'E_IPC_UNREACHABLE',
  'E_IPC_PROTOCOL',
  'E_INTERNAL',
  'E_GATEWAY',
  'E_NOT_CONNECTED',
  'E_SERVER_SWITCHED',
  'E_SERVER_EXITED',
  'E_REMOTE_SERVER_LOST_REPROBING',
  'E_REMOTE_SERVER_LOST',
  'E_REMOTE_UNREACHABLE',
  'E_EXTERNAL_RUNTIME_UNRESPONSIVE',
]);

export type OperationErrorKind = 'rejected' | 'uncertain';

/** Separates a definitive rejection before any effect from a possibly partial one. */
export function classifyOperationError(error: CanonicalError): OperationErrorKind {
  return UNCERTAIN_CODES.has(error.code) ? 'uncertain' : 'rejected';
}

interface OwnerKey {
  serverKey: string;
  featureId: string;
}

function ownerKeyOf({ serverKey, featureId }: OwnerKey): string {
  return `${serverKey}\u0000${featureId}`;
}

// --- In-memory admission ------------------------------------------------------

const admitted = new Map<string, symbol>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** A held admission; `release` is idempotent. */
export interface OperationAdmission {
  readonly token: symbol;
  release(): void;
}

/** The refusal shown when a server's durable checks could not be read. */
export const CHECKS_UNREAD_REASON =
  "This server's saved operation checks could not be read, so nothing was sent. Try again.";

/** Why an admission was refused, or the held admission. */
export type AdmissionDecision =
  | { kind: 'admitted'; admission: OperationAdmission }
  /** Another operation is admitted for the owner or a related pass or parent. */
  | { kind: 'busy' }
  /** A durable check from an earlier operation is still unresolved. */
  | { kind: 'unresolved'; check: OperationCheck }
  /** The server's durable checks have not been read successfully. */
  | { kind: 'unread'; error?: CanonicalError };

/**
 * Decides admission against what is known now. Refuses as `unread` until the
 * server's durable checks have been read successfully at least once.
 */
export function decideAdmission(
  owner: OwnerKey,
  related: readonly string[] = [],
  options: { continuing?: string } = {},
): AdmissionDecision {
  const read = operationChecksRead(owner.serverKey);
  if (read.status !== 'ready') {
    return read.status === 'failed' ? { kind: 'unread', error: read.error } : { kind: 'unread' };
  }
  const featureIds = [owner.featureId, ...related];
  const keys = featureIds.map((featureId) => ownerKeyOf({ serverKey: owner.serverKey, featureId }));
  if (keys.some((key) => admitted.has(key))) return { kind: 'busy' };
  const blocking = unresolvedChecks(owner.serverKey).find(
    (check) =>
      check.id !== options.continuing &&
      featureIds.some((featureId) => check.featureId === featureId || check.passId === featureId),
  );
  if (blocking !== undefined) return { kind: 'unresolved', check: blocking };
  const token = Symbol('operation');
  for (const key of keys) admitted.set(key, token);
  notify();
  let released = false;
  return {
    kind: 'admitted',
    admission: {
      token,
      release: () => {
        if (released) return;
        released = true;
        for (const key of keys) if (admitted.get(key) === token) admitted.delete(key);
        notify();
      },
    },
  };
}

/**
 * Admits one operation for the owner (and any related pass or parent named in
 * `related`). Returns null while another is admitted, a check is unresolved
 * for any of them, or the server's checks have not been read: equivalent
 * retries and conflicting parent or pass actions are refused alike.
 */
export function admitOperation(
  owner: OwnerKey,
  related: readonly string[] = [],
  options: { continuing?: string } = {},
): OperationAdmission | null {
  const decision = decideAdmission(owner, related, options);
  return decision.kind === 'admitted' ? decision.admission : null;
}

/**
 * Admission that first reads the server's durable checks when they are not
 * yet known, whichever screen asks. When they are already read the decision
 * is made synchronously, so a repeated click is still refused at once. A
 * failed read refuses as `unread` with the read's error.
 */
export async function admitOperationAfterRead(
  owner: OwnerKey,
  related: readonly string[] = [],
  options: { continuing?: string } = {},
): Promise<AdmissionDecision> {
  if (operationChecksRead(owner.serverKey).status !== 'ready') {
    try {
      await ensureOperationChecks(owner.serverKey);
    } catch (error) {
      return { kind: 'unread', error: parseIpcError(error) };
    }
  }
  return decideAdmission(owner, related, options);
}

/** True while any operation is admitted for this owner. */
export function operationAdmitted(owner: OwnerKey): boolean {
  return admitted.has(ownerKeyOf(owner));
}

// --- Durable checks -------------------------------------------------------------

/** Where the mirror of one server's durable checks stands. */
export type OperationChecksRead =
  | { status: 'unread' }
  | { status: 'loading' }
  /** Read successfully at least once; later refreshes keep it ready. */
  | { status: 'ready' }
  | { status: 'failed'; error: CanonicalError };

/** The mirror per server: main's last list plus this renderer's later writes. */
const checksByServer = new Map<string, OperationCheck[]>();
const readStates = new Map<string, OperationChecksRead>();
const loadGeneration = new Map<string, number>();
const inflightLoads = new Map<string, Promise<readonly OperationCheck[]>>();
/** A per-server write counter, and the counter value of each check's last local write. */
const writeSeq = new Map<string, number>();
const touchedAt = new Map<string, Map<string, number>>();

function setChecks(serverKey: string, checks: OperationCheck[]): void {
  checksByServer.set(serverKey, checks);
  notify();
}

function setReadState(serverKey: string, state: OperationChecksRead): void {
  readStates.set(serverKey, state);
  notify();
}

/** Records a local write so a list read that started earlier cannot undo it. */
function writeChecks(serverKey: string, checkId: string, checks: OperationCheck[]): void {
  const seq = (writeSeq.get(serverKey) ?? 0) + 1;
  writeSeq.set(serverKey, seq);
  let touched = touchedAt.get(serverKey);
  if (touched === undefined) {
    touched = new Map();
    touchedAt.set(serverKey, touched);
  }
  touched.set(checkId, seq);
  setChecks(serverKey, checks);
}

/** The read state of a server's durable checks. */
export function operationChecksRead(serverKey: string): OperationChecksRead {
  return readStates.get(serverKey) ?? { status: 'unread' };
}

/** Unresolved checks known for a server (empty until read; see `operationChecksRead`). */
export function unresolvedChecks(serverKey: string): readonly OperationCheck[] {
  return checksByServer.get(serverKey) ?? [];
}

/** The unresolved check that blocks this feature or pass, if any. */
export function checkFor(serverKey: string, featureId: string): OperationCheck | undefined {
  return unresolvedChecks(serverKey).find(
    (check) => check.featureId === featureId || check.passId === featureId,
  );
}

/**
 * Reads the durable checks for a server. A slower read for an older request
 * never overwrites a newer one, and a list that was read before a local
 * write never replaces that write: written checks keep their local state.
 * Rejects with the read error (recorded as `failed` unless already ready).
 */
export function loadOperationChecks(serverKey: string): Promise<readonly OperationCheck[]> {
  const generation = (loadGeneration.get(serverKey) ?? 0) + 1;
  loadGeneration.set(serverKey, generation);
  const startedAt = writeSeq.get(serverKey) ?? 0;
  const current = () => loadGeneration.get(serverKey) === generation;
  if (operationChecksRead(serverKey).status !== 'ready') {
    setReadState(serverKey, { status: 'loading' });
  }
  const load = (async (): Promise<readonly OperationCheck[]> => {
    let listed: OperationCheck[];
    try {
      listed = await window.agentico.listOperationChecks(serverKey);
    } catch (error) {
      if (!current()) return supersededBy(serverKey);
      if (operationChecksRead(serverKey).status !== 'ready') {
        setReadState(serverKey, { status: 'failed', error: parseIpcError(error) });
      }
      throw error;
    }
    if (!current()) return supersededBy(serverKey);
    const touched = touchedAt.get(serverKey);
    const writtenSince = (id: string) => (touched?.get(id) ?? 0) > startedAt;
    setChecks(serverKey, [
      ...listed.filter((check) => !writtenSince(check.id)),
      ...unresolvedChecks(serverKey).filter((check) => writtenSince(check.id)),
    ]);
    setReadState(serverKey, { status: 'ready' });
    return unresolvedChecks(serverKey);
  })();
  inflightLoads.set(serverKey, load);
  const forget = () => {
    if (inflightLoads.get(serverKey) === load) inflightLoads.delete(serverKey);
  };
  load.then(forget, forget);
  return load;
}

/** A superseded read settles as the newest one does. */
function supersededBy(serverKey: string): Promise<readonly OperationCheck[]> {
  return inflightLoads.get(serverKey) ?? Promise.resolve(unresolvedChecks(serverKey));
}

/**
 * Resolves once the server's checks have been read successfully, starting or
 * joining a read when needed. Rejects with the read error otherwise.
 */
export async function ensureOperationChecks(serverKey: string): Promise<void> {
  while (operationChecksRead(serverKey).status !== 'ready') {
    await (inflightLoads.get(serverKey) ?? loadOperationChecks(serverKey));
  }
}

function newCheckId(): string {
  return crypto.randomUUID();
}

export interface BeginOperationRequest {
  serverKey: string;
  featureId: string;
  passId?: string;
  sourceRun: number;
  effect: OperationCheckEffect;
  rewind?: OperationCheckRecordRequest['rewind'];
  targets?: OperationCheckRecordRequest['targets'];
}

/**
 * Durably records the pending check. Throws the canonical save error when it
 * cannot be written; the caller must then withhold dispatch.
 */
export async function recordOperation(request: BeginOperationRequest): Promise<OperationCheck> {
  const check = await window.agentico.recordOperationCheck({
    id: newCheckId(),
    serverKey: request.serverKey,
    featureId: request.featureId,
    ...(request.passId === undefined ? {} : { passId: request.passId }),
    sourceRun: request.sourceRun,
    effect: request.effect,
    ...(request.rewind === undefined ? {} : { rewind: request.rewind }),
    ...(request.targets === undefined ? {} : { targets: request.targets }),
  });
  writeChecks(request.serverKey, check.id, [
    ...unresolvedChecks(request.serverKey).filter((existing) => existing.id !== check.id),
    check,
  ]);
  return check;
}

/** Marks the check uncertain, keeping only the error's code, title and summary. */
export async function markUncertain(check: OperationCheck, error: CanonicalError): Promise<void> {
  await updateCheck(check, {
    status: 'uncertain',
    error: { code: error.code, title: error.title, summary: error.summary },
  });
}

/** Marks a known unfinished deletion with the server's own operation identity. */
export async function markIncompleteDeletion(
  check: OperationCheck,
  serverOperationId: string,
  deletionStatus: 'cleanup_pending' | 'attention_required',
): Promise<void> {
  await updateCheck(check, { status: 'incomplete', serverOperationId, deletionStatus });
}

async function updateCheck(
  check: OperationCheck,
  changes: Pick<OperationCheck, 'status'> &
    Partial<Pick<OperationCheck, 'error' | 'serverOperationId' | 'deletionStatus'>>,
): Promise<void> {
  const local: OperationCheck = { ...check, ...changes };
  writeChecks(
    check.serverKey,
    check.id,
    unresolvedChecks(check.serverKey).map((existing) =>
      existing.id === check.id ? local : existing,
    ),
  );
  const stored = await window.agentico.updateOperationCheck({
    id: check.id,
    serverKey: check.serverKey,
    ...changes,
  });
  if (stored !== null) {
    writeChecks(
      check.serverKey,
      check.id,
      unresolvedChecks(check.serverKey).map((existing) =>
        existing.id === check.id ? stored : existing,
      ),
    );
  }
}

/**
 * Clears a check: a definitive outcome, verified supersession or a deliberate
 * acknowledgment of independent verification. It never dispatches anything.
 */
export async function clearOperation(
  check: Pick<OperationCheck, 'id' | 'serverKey'>,
): Promise<void> {
  await window.agentico.clearOperationCheck({ id: check.id, serverKey: check.serverKey });
  writeChecks(
    check.serverKey,
    check.id,
    unresolvedChecks(check.serverKey).filter((existing) => existing.id !== check.id),
  );
}

/**
 * Re-renders on admission, check or read-state changes; reads the server's
 * checks on mount. A failed read is kept in `operationChecksRead`, where
 * admission refuses on it.
 */
export function useOperationChecks(serverKey: string): readonly OperationCheck[] {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((tick) => tick + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  useEffect(() => {
    void loadOperationChecks(serverKey).catch(() => {});
  }, [serverKey]);
  return unresolvedChecks(serverKey);
}

/** Test seam: forgets every admission and cached check. */
export function resetOperationLedgerForTests(): void {
  admitted.clear();
  checksByServer.clear();
  readStates.clear();
  loadGeneration.clear();
  inflightLoads.clear();
  writeSeq.clear();
  touchedAt.clear();
  notify();
}
