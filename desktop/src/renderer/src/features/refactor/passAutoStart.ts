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
 * Automatic start for a just-launched pass. The instruction is session
 * memory only — never persisted — and is kept apart from the durable
 * operation checks, which record commands already sent.
 *
 * One intent exists per server and child. It is armed once at launch and
 * moves forward only: armed → starting → sent | failed, or armed → canceled.
 * Nothing re-arms an intent, so repeated events, a manual Start, a receipt
 * replay or a remount can never start the child twice or undo a Cancel.
 *
 * The driver lives at the app root so a detour to Supervisor or another
 * feature does not drop the instruction. It reads only when an existing
 * event names the child (or on arm and on hold release) — no polling.
 */
import { useEffect, useState } from 'react';
import type { CanonicalError, FeatureSnapshot } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';

export type AutoStartStatus = 'armed' | 'starting' | 'sent' | 'failed' | 'canceled';

export type AutoStartCancelReason =
  | 'user'
  | 'connection'
  | 'setup-failed'
  | 'closed'
  | 'replaced'
  | 'manual-start';

export interface AutoStartIntent {
  serverKey: string;
  parentId: string;
  childId: string;
  status: AutoStartStatus;
  /** True while a discard review is open: the unsent start waits. */
  held: boolean;
  reason?: AutoStartCancelReason;
  error?: CanonicalError;
}

const intents = new Map<string, AutoStartIntent>();
const listeners = new Set<() => void>();

function keyOf(serverKey: string, childId: string): string {
  return `${serverKey}\u0000${childId}`;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function put(intent: AutoStartIntent): void {
  intents.set(keyOf(intent.serverKey, intent.childId), intent);
  notify();
}

export function autoStartIntent(serverKey: string, childId: string): AutoStartIntent | undefined {
  return intents.get(keyOf(serverKey, childId));
}

/** Arms automatic start once. An existing intent — in any state — is kept. */
export function armAutoStart(serverKey: string, parentId: string, childId: string): boolean {
  if (intents.has(keyOf(serverKey, childId))) return false;
  put({ serverKey, parentId, childId, status: 'armed', held: false });
  return true;
}

/** Cancels an unsent start. Setup and the pass itself are untouched. */
export function cancelAutoStart(
  serverKey: string,
  childId: string,
  reason: AutoStartCancelReason,
): void {
  const intent = autoStartIntent(serverKey, childId);
  if (intent?.status !== 'armed') return;
  put({ ...intent, status: 'canceled', reason });
}

/** Cancels every unsent start except those on `keepServerKey` (connection or server change). */
export function cancelAutoStartsExcept(keepServerKey: string | null): void {
  for (const intent of [...intents.values()]) {
    if (intent.serverKey !== keepServerKey && intent.status === 'armed') {
      put({ ...intent, status: 'canceled', reason: 'connection' });
    }
  }
}

/** Holds an unsent start while the discard review is open. */
export function holdAutoStart(serverKey: string, childId: string, held: boolean): void {
  const intent = autoStartIntent(serverKey, childId);
  if (intent === undefined || intent.held === held) return;
  put({ ...intent, held });
  if (!held && intent.status === 'armed') void checkAutoStart(serverKey, childId);
}

function cancelReason(
  intent: AutoStartIntent,
  child: FeatureSnapshot,
  parent: FeatureSnapshot | null,
): AutoStartCancelReason | null {
  if (child.closeOutcome !== undefined && child.closeOutcome !== '') return 'closed';
  if (child.parentId !== intent.parentId) return 'replaced';
  if (parent !== null && parent.activeChild?.id !== intent.childId) {
    return parent.activeChild === undefined ? 'closed' : 'replaced';
  }
  if (child.setup?.status === 'failed') return 'setup-failed';
  // Initial setup only: once the run has moved past Created, a start is
  // no longer the launch's to give.
  if (child.status !== 'Created' && child.status !== 'SettingUpWorktrees') return 'closed';
  return null;
}

const inFlightReads = new Map<string, number>();

/**
 * Reads the child and its parent fresh and, when the exact confirmed child
 * is still the parent's active pass and the server now offers Start, sends
 * Start once. Obsolete reads (a newer check began) are ignored.
 */
export async function checkAutoStart(serverKey: string, childId: string): Promise<void> {
  const key = keyOf(serverKey, childId);
  const before = intents.get(key);
  if (before?.status !== 'armed' || before.held) return;
  const generation = (inFlightReads.get(key) ?? 0) + 1;
  inFlightReads.set(key, generation);
  let child: FeatureSnapshot;
  let parent: FeatureSnapshot | null;
  try {
    [child, parent] = await Promise.all([
      window.agentico.getFeature(childId),
      window.agentico.getFeature(before.parentId).catch(() => null),
    ]);
  } catch {
    // A failed read proves nothing; the next event re-checks.
    return;
  }
  if (inFlightReads.get(key) !== generation) return;
  const intent = intents.get(key);
  if (intent?.status !== 'armed' || intent.held || intent.serverKey !== serverKey) return;
  const reason = cancelReason(intent, child, parent);
  if (reason !== null) {
    put({ ...intent, status: 'canceled', reason });
    return;
  }
  const startable = child.actions.some((action) => action.id === 'start' && action.enabled);
  if (!startable || child.setupComplete === false) return;
  put({ ...intent, status: 'starting' });
  try {
    await window.agentico.dispatchFeatureAction({ featureId: childId, action: 'start' });
    put({ ...intents.get(key)!, status: 'sent' });
  } catch (error) {
    // The start belongs to the existing child: it is reported, never retried
    // automatically and never recreates the pass.
    put({ ...intents.get(key)!, status: 'failed', error: parseIpcError(error) });
  }
}

/** Marks a manual Start: the automatic one is withdrawn before it can race. */
export function supersedeAutoStart(serverKey: string, childId: string): void {
  cancelAutoStart(serverKey, childId, 'manual-start');
}

/** Re-renders when any intent changes; returns this child's intent. */
export function useAutoStartIntent(
  serverKey: string | null,
  childId: string | undefined,
): AutoStartIntent | undefined {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((tick) => tick + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return serverKey === null || childId === undefined
    ? undefined
    : autoStartIntent(serverKey, childId);
}

/**
 * Mounted once at the app root. Cancels unsent starts when the connection
 * drops or the server changes, and re-checks an armed child only when an
 * existing invalidation event names it or its parent.
 */
export function usePassAutoStartDriver(serverKey: string | null): void {
  useEffect(() => {
    cancelAutoStartsExcept(serverKey);
  }, [serverKey]);
  useEffect(() => {
    if (serverKey === null) return;
    return window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      for (const intent of [...intents.values()]) {
        if (intent.serverKey !== serverKey || intent.status !== 'armed') continue;
        const names = [event.childId, event.featureId, event.resourceId, event.parentId];
        if (
          event.kind === 'resync' ||
          names.includes(intent.childId) ||
          names.includes(intent.parentId)
        ) {
          void checkAutoStart(serverKey, intent.childId);
        }
      }
    });
  }, [serverKey]);
}

export function resetPassAutoStartForTests(): void {
  intents.clear();
  inFlightReads.clear();
  notify();
}
