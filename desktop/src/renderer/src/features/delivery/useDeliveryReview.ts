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
 * The fresh review every delivery dialog stands on.
 *
 * A dialog never decides from what the page last showed. On open, on Retry
 * and again immediately before sending it reads the feature and the
 * completion preflight together, then rechecks the target: the same server,
 * feature, run and pass the reader chose, the same verb effect, the server's
 * authority (catalogue) plus the window's gates, a current non-empty source
 * revision and — for Publish — no lock. The window's durable operation
 * checks (and, for Publish, main's publish locks) must have been read
 * successfully too, so a recreated window never mistakes an unread store for
 * an empty one. A read that fails never falls back to cached data: the
 * dialog shows a local Retry and nothing can be confirmed.
 * Late answers for an older read, or for a dialog that has closed, are
 * dropped by generation.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanonicalError,
  CompletionPreflightResult,
  FeatureSnapshot,
} from '../../../../shared/ipc';
import { featureCommandViews, type FeatureCommandGate } from '../../../../shared/commands';
import { parseIpcError } from '../../wizard/ipcError';
import { featureCommandContextOf, featureCommandOwnerOf } from '../featureCommands';
import { classifyRepos, type DeliveryVerb, type RepoDelivery } from './deliveryRepos';
import { deliveryVerbModels, type DeliveryVerbModel } from './deliveryGate';
import { ensurePublishLocks, isPublishLocked } from './publishLocks';
import { checkFor, ensureOperationChecks } from '../operations/operationLedger';

export interface DeliveryReading {
  snapshot: FeatureSnapshot;
  preflight: CompletionPreflightResult;
  repos: RepoDelivery[];
  model: DeliveryVerbModel;
}

export type DeliveryReviewState =
  | { kind: 'reading' }
  | { kind: 'read-failed'; error: CanonicalError }
  | { kind: 'refused'; reason: string; reading?: DeliveryReading }
  | { kind: 'ready'; reading: DeliveryReading };

export type DeliveryRecheck =
  | { ok: true; reading: DeliveryReading }
  | { ok: false; kind: 'read-failed'; error: CanonicalError }
  | { ok: false; kind: 'refused'; reason: string; reading?: DeliveryReading };

export const CONTEXT_CHANGED_REASON =
  'The feature changed since this opened — its server, run or pass is different. Close and review it again.';
export const EFFECT_CHANGED_REASON =
  'This action now has a different effect. Close and choose it again.';
export const REVISION_MISSING_REASON =
  'The server did not report a current revision for this feature. Refresh before acting.';

/**
 * Judges one fresh reading against what the dialog was opened for. Pure, so
 * every rule is testable without a renderer.
 */
export function judgeReading(input: {
  serverKey: string;
  openedContext: string;
  verb: DeliveryVerb;
  /** The effect the reader chose (e.g. `publish:updates`); null accepts any. */
  openedEffect: string | null;
  snapshot: FeatureSnapshot;
  preflight: CompletionPreflightResult;
  publishLocked: boolean;
  /** A held gate from the window (busy, sealed…), if any. */
  gate?: FeatureCommandGate;
}):
  | { ok: true; reading: DeliveryReading }
  | { ok: false; reason: string; reading?: DeliveryReading } {
  const { snapshot, preflight } = input;
  if (
    preflight.featureId !== snapshot.id ||
    featureCommandContextOf(input.serverKey, snapshot) !== input.openedContext
  ) {
    return { ok: false, reason: CONTEXT_CHANGED_REASON };
  }
  const repos = classifyRepos(preflight);
  const commands = featureCommandViews(
    snapshot.actions,
    {
      ...featureCommandOwnerOf(snapshot),
      ...(input.gate === undefined ? {} : { gate: input.gate }),
    },
    { hasSelection: true },
  );
  const model = deliveryVerbModels({
    commands,
    preflight,
    repos,
    preflightState: 'ready',
    publishLocked: input.publishLocked,
  }).find((candidate) => candidate.verb === input.verb)!;
  const reading: DeliveryReading = { snapshot, preflight, repos, model };
  if (input.openedEffect !== null && model.effect !== input.openedEffect) {
    // A Publish that became "Publish updates" (or the reverse) is reviewed
    // again from the start, never sent under the old promise.
    return { ok: false, reason: EFFECT_CHANGED_REASON, reading };
  }
  if (!model.enabled) {
    return { ok: false, reason: model.reason ?? 'This action is no longer available.', reading };
  }
  if (preflight.sourceRevision.trim() === '') {
    return { ok: false, reason: REVISION_MISSING_REASON, reading };
  }
  return { ok: true, reading };
}

export function useDeliveryReview(options: {
  serverKey: string;
  featureId: string;
  openedContext: string;
  verb: DeliveryVerb;
  openedEffect: string | null;
}) {
  const { serverKey, featureId, openedContext, verb, openedEffect } = options;
  const [state, setState] = useState<DeliveryReviewState>({ kind: 'reading' });
  const generation = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // Any read still in flight belongs to a closed dialog.
      generation.current += 1;
    };
  }, []);

  /** One fresh reading; null when superseded or the dialog closed. */
  const read = useCallback(async (): Promise<DeliveryRecheck | null> => {
    const mine = ++generation.current;
    let snapshot: FeatureSnapshot;
    let preflight: CompletionPreflightResult;
    try {
      [snapshot, preflight] = await Promise.all([
        window.agentico.getFeature(featureId),
        window.agentico.preflightCompletion({ featureId }),
        ensureOperationChecks(serverKey),
        verb === 'publish' ? ensurePublishLocks(serverKey) : undefined,
      ]);
    } catch (error) {
      if (!live.current || mine !== generation.current) return null;
      return { ok: false, kind: 'read-failed', error: parseIpcError(error) };
    }
    if (!live.current || mine !== generation.current) return null;
    // An unresolved earlier outcome holds every delivery verb, wherever it opened.
    const unresolved = checkFor(serverKey, featureId) !== undefined;
    const verdict = judgeReading({
      serverKey,
      openedContext,
      verb,
      openedEffect,
      snapshot,
      preflight,
      publishLocked: isPublishLocked(serverKey, featureId),
      ...(unresolved ? { gate: 'unresolved' as const } : {}),
    });
    return verdict.ok
      ? { ok: true, reading: verdict.reading }
      : {
          ok: false,
          kind: 'refused',
          reason: verdict.reason,
          ...(verdict.reading === undefined ? {} : { reading: verdict.reading }),
        };
  }, [featureId, openedContext, openedEffect, serverKey, verb]);

  /**
   * A fresh reading for the dialog. `quiet` keeps the shown review (and the
   * focused decision) in place until the result lands — confirmation always
   * re-reads before sending, so the shown reading is never what gets sent.
   */
  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setState({ kind: 'reading' });
      const result = await read();
      if (result === null) return;
      if (result.ok) setState({ kind: 'ready', reading: result.reading });
      else if (result.kind === 'read-failed')
        setState({ kind: 'read-failed', error: result.error });
      else
        setState({
          kind: 'refused',
          reason: result.reason,
          ...(result.reading === undefined ? {} : { reading: result.reading }),
        });
    },
    [read],
  );

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * The read immediately before sending. It never updates the shown review
   * by itself; the dialog compares and decides whether to ask again.
   */
  const recheck = useCallback(async (): Promise<DeliveryRecheck> => {
    const result = await read();
    return result ?? { ok: false, kind: 'refused', reason: CONTEXT_CHANGED_REASON };
  }, [read]);

  /** Adopts a recheck's reading as the shown review (after a change was explained). */
  const adopt = useCallback((reading: DeliveryReading) => {
    if (live.current) setState({ kind: 'ready', reading });
  }, []);

  const retry = useCallback(() => load(), [load]);
  /** A background re-read after an invalidation; see `load`. */
  const refresh = useCallback(() => load(true), [load]);

  return { state, retry, refresh, recheck, adopt };
}
