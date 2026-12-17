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
 * The shared life of a configuration draft: a verified baseline read from
 * the server, the person's draft over it, reconciliation against fresh
 * values (on return, on invalidation and when a save finds them changed),
 * explicit per-conflict choices, and a save whose outcome is one of
 * unchanged, unsaved, saving, saved, rejected or uncertain.
 *
 * The draft is parked in the in-memory draft registry under its owner (the
 * server and, for a feature, the feature and run) on every change, so a pane
 * switch, a dismissal by force or a server switch never loses it; nothing is
 * ever saved automatically or written to disk.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';
import { settingsDrafts, type DraftKey } from '../settings/settingsDrafts';
import {
  resolveConflict,
  sameValue,
  threeWayMerge,
  type MergeConflict,
  type MergeUnit,
} from './configMerge';

/** What a verified save reported (mirrors main's outcomes). */
export type VerifiedOutcome<Target> =
  | { outcome: 'saved'; target: Target }
  | { outcome: 'changed'; target: Target }
  | { outcome: 'pair-changed'; target: Target | null }
  | { outcome: 'mismatch'; target: Target }
  | { outcome: 'target-changed' }
  | { outcome: 'rejected'; error: CanonicalError }
  | { outcome: 'uncertain'; stage: 'write' | 'readback'; error: CanonicalError };

export type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: number }
  | { kind: 'rejected'; error: CanonicalError }
  | { kind: 'uncertain'; error: CanonicalError; verifyError?: CanonicalError }
  | { kind: 'verifying' }
  /** Nothing was sent: the values, pair or connection changed first. */
  | { kind: 'stopped'; reason: 'changed' | 'pair-changed' | 'target-changed' | 'mismatch' };

/** What the registry holds for one parked draft. */
export interface ParkedDraft<T> {
  baseline: T;
  draft: T;
  /** Identity the draft was made against (run, pair); checked before resuming. */
  identity: string;
  /** The save that may have landed, which must be verified before any other write. */
  uncertain?: { submitted: T };
}

export interface ConfigDraftAdapter<T, Target> {
  units: ReadonlyArray<MergeUnit<T>>;
  read(): Promise<Target>;
  /** The editable baseline a verified read establishes. */
  baselineOf(target: Target): T;
  /** Identity a parked draft must match to resume (feature, run, pair). */
  identityOf(target: Target): string;
  /** Registry key; null keeps the draft local (no owner known yet). */
  draftKey: DraftKey | null;
  draftLabel: string;
}

export type LoadState<Target> =
  | { phase: 'loading' }
  | { phase: 'error'; error: CanonicalError }
  | { phase: 'ready'; target: Target };

export interface ConfigDraft<T, Target> {
  load: LoadState<Target>;
  baseline: T | null;
  draft: T | null;
  dirty: boolean;
  conflicts: readonly MergeConflict[];
  choices: Readonly<Record<string, 'current' | 'proposed'>>;
  save: SaveState;
  /** Set when a parked draft could not resume here (another run or pair). */
  orphaned: { reason: string } | null;
  /** Set once when a parked draft was restored on open. */
  restored: boolean;
  setDraft(next: T): void;
  choose(conflictId: string, choice: 'current' | 'proposed'): void;
  applyChoices(): void;
  reset(): void;
  discard(): void;
  reload(): void;
  revalidate(): Promise<void>;
  /** Runs one verified save; returns the outcome for editor-specific follow-up. */
  submit(
    send: (ctx: { target: Target; baseline: T; draft: T }) => Promise<VerifiedOutcome<Target>>,
    submitted: T,
  ): Promise<VerifiedOutcome<Target> | null>;
  verify(): Promise<void>;
}

export function useConfigDraft<T, Target>(
  adapter: ConfigDraftAdapter<T, Target>,
  options: {
    paused?: boolean;
    generation?: number;
    orphanReason?: (parked: ParkedDraft<T>, target: Target) => string | null;
  } = {},
): ConfigDraft<T, Target> {
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const keyId = adapter.draftKey === null ? null : JSON.stringify(adapter.draftKey);

  const [load, setLoad] = useState<LoadState<Target>>({ phase: 'loading' });
  const [baseline, setBaseline] = useState<T | null>(null);
  const [draft, setDraftState] = useState<T | null>(null);
  const [conflicts, setConflicts] = useState<MergeConflict[]>([]);
  const [choices, setChoices] = useState<Record<string, 'current' | 'proposed'>>({});
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [orphaned, setOrphaned] = useState<{ reason: string } | null>(null);
  const [restored, setRestored] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Refs mirror the latest values for async continuations.
  const readSequence = useRef(0);
  // Only unresolved units retain their original comparison value. Reset and
  // Save always use the latest verified server baseline.
  const mergeBaseRef = useRef<T | null>(null);
  const targetRef = useRef<Target | null>(null);
  const baselineRef = useRef<T | null>(null);
  const draftRef = useRef<T | null>(null);
  const identityRef = useRef('');
  const inFlight = useRef(false);
  const uncertainRef = useRef<T | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const park = useCallback((nextBaseline: T | null, nextDraft: T | null) => {
    const key = adapterRef.current.draftKey;
    if (key === null || nextBaseline === null || nextDraft === null) return;
    const unsaved = !sameValue(nextBaseline, nextDraft) || uncertainRef.current !== null;
    if (!unsaved) {
      settingsDrafts.clear(key);
      return;
    }
    const parked: ParkedDraft<T> = {
      baseline: mergeBaseRef.current ?? nextBaseline,
      draft: nextDraft,
      identity: identityRef.current,
      ...(uncertainRef.current === null ? {} : { uncertain: { submitted: uncertainRef.current } }),
    };
    settingsDrafts.markDirty(key, parked, { label: adapterRef.current.draftLabel });
  }, []);

  const adopt = useCallback(
    (target: Target, nextBaseline: T, nextDraft: T, nextConflicts: MergeConflict[]) => {
      targetRef.current = target;
      baselineRef.current = nextBaseline;
      let mergeBase = nextBaseline;
      for (const conflict of nextConflicts) {
        const unit = adapterRef.current.units.find((u) => u.id === conflict.id);
        if (unit) mergeBase = unit.set(mergeBase, conflict.base);
      }
      mergeBaseRef.current = mergeBase;
      draftRef.current = nextDraft;
      identityRef.current = adapterRef.current.identityOf(target);
      setLoad({ phase: 'ready', target });
      setBaseline(nextBaseline);
      setDraftState(nextDraft);
      setConflicts(nextConflicts);
      setChoices({});
      park(nextBaseline, nextDraft);
    },
    [park],
  );

  /** Reconciles the draft against fresh values; independent changes survive. */
  const reconcile = useCallback(
    (target: Target, base: T, mine: T) => {
      if (identityRef.current && identityRef.current !== adapterRef.current.identityOf(target)) {
        setOrphaned({
          reason:
            'The active run or pairing changed. Discard these edits and reopen configuration to review the current target.',
        });
        setLoad({ phase: 'ready', target });
        return;
      }
      const fresh = adapterRef.current.baselineOf(target);
      const { merged, conflicts: found } = threeWayMerge(
        adapterRef.current.units,
        base,
        mine,
        fresh,
      );
      adopt(target, fresh, merged, found);
      return found;
    },
    [adopt],
  );

  // First read, and re-read on reload or a change of owner.
  useEffect(() => {
    readSequence.current++;
    if (options.paused) return;
    let cancelled = false;
    setLoad({ phase: 'loading' });
    setSave({ kind: 'idle' });
    setOrphaned(null);
    setRestored(false);
    uncertainRef.current = null;
    adapterRef.current.read().then(
      (target) => {
        if (cancelled) return;
        const key = adapterRef.current.draftKey;
        const parked = key === null ? undefined : settingsDrafts.getDraft<ParkedDraft<T>>(key);
        const fresh = adapterRef.current.baselineOf(target);
        if (parked === undefined) {
          adopt(target, fresh, fresh, []);
          return;
        }
        const reason =
          optionsRef.current.orphanReason?.(parked.draft, target) ??
          (parked.draft.identity !== adapterRef.current.identityOf(target)
            ? 'These edits were made for a different run or pairing of this feature.'
            : null);
        if (reason !== null) {
          // Never redirect a draft into another run or pairing.
          targetRef.current = target;
          baselineRef.current = fresh;
          draftRef.current = fresh;
          identityRef.current = adapterRef.current.identityOf(target);
          setLoad({ phase: 'ready', target });
          setBaseline(fresh);
          setDraftState(fresh);
          setOrphaned({ reason });
          return;
        }
        if (parked.draft.uncertain !== undefined) {
          uncertainRef.current = parked.draft.uncertain.submitted;
        }
        reconcile(target, parked.draft.baseline, parked.draft.draft);
        setRestored(true);
        if (uncertainRef.current !== null) {
          // A save that may have landed is verified against these fresh values first.
          const submitted = uncertainRef.current;
          uncertainRef.current = null;
          if (sameValue(fresh, submitted)) {
            setSave({ kind: 'saved', at: Date.now() });
          }
          park(baselineRef.current, draftRef.current);
        }
      },
      (err: unknown) => {
        if (!cancelled) setLoad({ phase: 'error', error: parseIpcError(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [options.paused, options.generation, keyId, attempt, adopt, reconcile, park]);

  const setDraft = useCallback(
    (next: T) => {
      draftRef.current = next;
      setDraftState(next);
      setSave((current) =>
        current.kind === 'saved' || current.kind === 'stopped' ? { kind: 'idle' } : current,
      );
      park(baselineRef.current, next);
    },
    [park],
  );

  const choose = useCallback((conflictId: string, choice: 'current' | 'proposed') => {
    setChoices((current) => ({ ...current, [conflictId]: choice }));
  }, []);

  const applyChoices = useCallback(() => {
    let next = draftRef.current;
    if (next === null) return;
    for (const conflict of conflicts) {
      const choice = choices[conflict.id];
      if (choice === undefined) return;
      next = resolveConflict(adapterRef.current.units, next, conflict, choice);
    }
    mergeBaseRef.current = baselineRef.current;
    setConflicts([]);
    setChoices({});
    setDraft(next);
  }, [choices, conflicts, setDraft]);

  const reset = useCallback(() => {
    const base = baselineRef.current;
    if (base === null) return;
    draftRef.current = base;
    setDraftState(base);
    mergeBaseRef.current = baselineRef.current;
    setConflicts([]);
    setChoices({});
    setSave((current) => (current.kind === 'uncertain' ? current : { kind: 'idle' }));
    park(base, base);
  }, [park]);

  const discard = useCallback(() => {
    const key = adapterRef.current.draftKey;
    if (key !== null) settingsDrafts.discard(key);
    const base = baselineRef.current;
    draftRef.current = base;
    setDraftState(base);
    mergeBaseRef.current = baselineRef.current;
    setConflicts([]);
    setChoices({});
    setOrphaned(null);
  }, []);

  const revalidate = useCallback(async () => {
    if (inFlight.current || optionsRef.current.paused) return;
    const sequence = ++readSequence.current;
    const base = baselineRef.current;
    const mine = draftRef.current;
    if (base === null || mine === null) return;
    let target: Target;
    try {
      target = await adapterRef.current.read();
    } catch (err) {
      if (alive.current && sequence === readSequence.current) {
        setLoad({ phase: 'error', error: parseIpcError(err) });
      }
      return;
    }
    if (!alive.current || inFlight.current || sequence !== readSequence.current) return;
    // Only the draft as it is now is reconciled; edits made while reading survive.
    reconcile(target, mergeBaseRef.current ?? base, draftRef.current ?? mine);
  }, [reconcile]);

  // An asynchronous consent check must never authorize a newer draft or target.
  const loadTarget = load.phase === 'ready' ? load.target : null;
  const submit = useCallback(
    async (
      send: (ctx: { target: Target; baseline: T; draft: T }) => Promise<VerifiedOutcome<Target>>,
      submitted: T,
    ): Promise<VerifiedOutcome<Target> | null> => {
      const target = targetRef.current;
      const base = baselineRef.current;
      const mine = draftRef.current;
      if (
        !alive.current ||
        inFlight.current ||
        target === null ||
        base === null ||
        mine === null ||
        target !== loadTarget ||
        mine !== draft ||
        uncertainRef.current !== null
      )
        return null;
      readSequence.current++;
      inFlight.current = true;
      setSave({ kind: 'saving' });
      let outcome: VerifiedOutcome<Target>;
      try {
        outcome = await send({ target, baseline: base, draft: mine });
      } catch (err) {
        outcome = { outcome: 'uncertain', stage: 'write', error: parseIpcError(err) };
      }
      inFlight.current = false;
      if (!alive.current) {
        // Dismissed while saving: the parked draft records what is unknown.
        if (outcome.outcome === 'uncertain') {
          uncertainRef.current = submitted;
          park(base, draftRef.current ?? mine);
        }
        return outcome;
      }
      switch (outcome.outcome) {
        case 'saved': {
          // Edits made while saving are kept on top of the verified result.
          reconcile(outcome.target, submitted, draftRef.current ?? mine);
          setSave({ kind: 'saved', at: Date.now() });
          break;
        }
        case 'changed':
        case 'mismatch':
          reconcile(outcome.target, base, draftRef.current ?? mine);
          setSave({ kind: 'stopped', reason: outcome.outcome });
          break;
        case 'pair-changed':
          if (outcome.target !== null) reconcile(outcome.target, base, draftRef.current ?? mine);
          setSave({ kind: 'stopped', reason: 'pair-changed' });
          break;
        case 'target-changed':
          setSave({ kind: 'stopped', reason: 'target-changed' });
          await revalidate();
          break;
        case 'rejected':
          setSave({ kind: 'rejected', error: outcome.error });
          break;
        case 'uncertain':
          uncertainRef.current = submitted;
          park(base, draftRef.current ?? mine);
          setSave({ kind: 'uncertain', error: outcome.error });
          break;
      }
      return outcome;
    },
    [park, reconcile, revalidate, loadTarget, draft],
  );

  const verify = useCallback(async () => {
    const submitted = uncertainRef.current;
    const base = baselineRef.current;
    if (submitted === null || base === null || inFlight.current) return;
    readSequence.current++;
    inFlight.current = true;
    setSave({ kind: 'verifying' });
    let target: Target;
    try {
      target = await adapterRef.current.read();
    } catch (err) {
      inFlight.current = false;
      if (!alive.current) return;
      setSave((current) => ({
        kind: 'uncertain',
        error: current.kind === 'uncertain' ? current.error : parseIpcError(err),
        verifyError: parseIpcError(err),
      }));
      return;
    }
    inFlight.current = false;
    if (!alive.current) return;
    uncertainRef.current = null;
    const fresh = adapterRef.current.baselineOf(target);
    if (sameValue(fresh, submitted)) {
      reconcile(target, submitted, draftRef.current ?? submitted);
      setSave({ kind: 'saved', at: Date.now() });
    } else {
      reconcile(target, base, draftRef.current ?? submitted);
      setSave({ kind: 'stopped', reason: 'mismatch' });
    }
  }, [reconcile]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const dirty = baseline !== null && draft !== null && !sameValue(baseline, draft);
  return {
    load,
    baseline,
    draft,
    dirty,
    conflicts,
    choices,
    save,
    orphaned,
    restored,
    setDraft,
    choose,
    applyChoices,
    reset,
    discard,
    reload,
    revalidate,
    submit,
    verify,
  };
}
