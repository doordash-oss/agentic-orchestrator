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
 */
import { useEffect, useState } from 'react';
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

/**
 * Admits one operation for the owner (and any related pass or parent named in
 * `related`). Returns null while another is admitted or a check is
 * unresolved for any of them: equivalent retries and conflicting parent or
 * pass actions are refused alike.
 */
export function admitOperation(
  owner: OwnerKey,
  related: readonly string[] = [],
  options: { continuing?: string } = {},
): OperationAdmission | null {
  const keys = [owner.featureId, ...related].map((featureId) =>
    ownerKeyOf({ serverKey: owner.serverKey, featureId }),
  );
  if (keys.some((key) => admitted.has(key))) return null;
  if (
    [owner.featureId, ...related].some((featureId) =>
      unresolvedChecks(owner.serverKey).some(
        (check) =>
          check.id !== options.continuing &&
          (check.featureId === featureId || check.passId === featureId),
      ),
    )
  ) {
    return null;
  }
  const token = Symbol('operation');
  for (const key of keys) admitted.set(key, token);
  notify();
  let released = false;
  return {
    token,
    release: () => {
      if (released) return;
      released = true;
      for (const key of keys) if (admitted.get(key) === token) admitted.delete(key);
      notify();
    },
  };
}

/** True while any operation is admitted for this owner. */
export function operationAdmitted(owner: OwnerKey): boolean {
  return admitted.has(ownerKeyOf(owner));
}

// --- Durable checks -------------------------------------------------------------

/** The last authoritative list per server, as read from main. */
const checksByServer = new Map<string, OperationCheck[]>();
const loadGeneration = new Map<string, number>();

function setChecks(serverKey: string, checks: OperationCheck[]): void {
  checksByServer.set(serverKey, checks);
  notify();
}

/** Unresolved checks known for a server (empty until loaded). */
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
 * never overwrites a newer one.
 */
export async function loadOperationChecks(serverKey: string): Promise<readonly OperationCheck[]> {
  const generation = (loadGeneration.get(serverKey) ?? 0) + 1;
  loadGeneration.set(serverKey, generation);
  const checks = await window.agentico.listOperationChecks(serverKey);
  if (loadGeneration.get(serverKey) === generation) setChecks(serverKey, checks);
  return unresolvedChecks(serverKey);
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
  setChecks(request.serverKey, [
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
  setChecks(
    check.serverKey,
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
    setChecks(
      check.serverKey,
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
  setChecks(
    check.serverKey,
    unresolvedChecks(check.serverKey).filter((existing) => existing.id !== check.id),
  );
}

/** Re-renders on admission or check changes; loads the server's checks once per server. */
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
  loadGeneration.clear();
  notify();
}
