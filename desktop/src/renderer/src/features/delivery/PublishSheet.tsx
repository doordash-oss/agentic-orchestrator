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
 * Publish: new pull requests and updates to open ones, reviewed together and
 * sent once — and the single-repository retry that recovers one failure.
 *
 * The dialog stands on a fresh review (`useDeliveryReview`): it never offers
 * a confirmation from cached data, re-reads immediately before sending and
 * asks again — consent withdrawn, typed text and still-eligible choices kept —
 * whenever scope, risk, revision or eligibility moved. The narrative is
 * generated only for selected new pull requests and never overwrites what the
 * reader typed. After an answer, each attempted repository is reconciled
 * against fresh evidence on its own; a failure stays open with Diagnostics and
 * a Retry that opens a fresh single-repository review. Unfinished text and
 * choices are kept in memory for the same server, feature and run.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { FieldError, fieldAriaDescribedBy, fieldAriaInvalid } from '../../components/FieldError';
import { parseIpcError } from '../../wizard/ipcError';
import { OperationSheet, type OperationTargetFact } from '../operations/OperationSheet';
import { runDeliveryAttempt, type DeliveryAttemptOutcome } from './deliveryAttempt';
import { PUBLISH_LOCKED_REASON } from './deliveryGate';
import { classifyRepos, pendingWorkPhrase, type RepoDelivery } from './deliveryRepos';
import {
  forgetPublishDraft,
  recallPublishDraft,
  recordConfirmedStep,
  rememberPublishDraft,
  type ConfirmedStep,
} from './deliverySession';
import type { DeliverySheetProps } from './deliverySheet';
import {
  BODY_MAX,
  TITLE_MAX,
  buildPublishRequest,
  confirmedOutcome,
  consentKey,
  deliveredMessage,
  dirtyEntries,
  eligibleNames,
  groupPublish,
  initialSelection,
  isEdited,
  isResolved,
  kindOf,
  listPhrase,
  notIncludedReason,
  publishChanges,
  pullNumber,
  reconcileResults,
  reconcileSelection,
  restoreDraft,
  resultText,
  rewriteConfirmation,
  rewriteRepos,
  selectedTargets,
  selectionTotals,
  totalsPhrase,
  validateNarrative,
  type DirtyEntry,
  type PublishKind,
  type RepoResult,
} from './publishModel';
import { useDeliveryReview, type DeliveryReading } from './useDeliveryReview';

export const PUBLISH_DIALOG_NAME = 'Publish reviewed changes';
const INVALIDATION_DEBOUNCE_MS = 250;
/** Listed paths shown before the rest fold behind a disclosure. */
const FILES_SHOWN = 8;

export interface PublishSheetProps extends DeliverySheetProps {
  /**
   * A single-repository retry: a fresh review of exactly this repository,
   * independent of any bulk selection. Opened by a repository's Retry.
   */
  target?: { repo: string };
  /** Opens a pull-request link; defaults to `window.agentico.openExternal`. */
  openExternal?(url: string): unknown;
}

/**
 * The Publish dialog. A Retry on a failed repository replaces the bulk view
 * with a fresh single-repository review inside the same modal boundary.
 */
export function PublishSheet(props: PublishSheetProps) {
  const [retry, setRetry] = useState<{ repo: string; generation: number } | null>(null);
  const openRetry = useCallback((repo: string) => {
    setRetry((previous) => ({ repo, generation: (previous?.generation ?? 0) + 1 }));
  }, []);
  if (retry !== null) {
    return (
      <PublishReview
        key={`retry:${retry.generation}`}
        {...props}
        openedEffect={null}
        target={{ repo: retry.repo }}
        onRetryRepo={openRetry}
      />
    );
  }
  return (
    <PublishReview
      key={props.target === undefined ? 'publish' : `target:${props.target.repo}`}
      {...props}
      openedEffect={props.target === undefined ? props.openedEffect : null}
      onRetryRepo={openRetry}
    />
  );
}

type GenerationState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'preview'; title: string; body: string }
  | { kind: 'failed'; error: CanonicalError }
  | { kind: 'discarded' };

type ResultsPhase = {
  kind: 'results';
  error: CanonicalError;
  results: RepoResult[];
  refreshFailed: boolean;
};

type Phase =
  | { kind: 'review' }
  | { kind: 'checking' }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'sending' }
  | ResultsPhase
  | { kind: 'uncertain'; error: CanonicalError; message: string };

interface Notes {
  heading: string;
  items: string[];
}

const CHANGED_WHILE_OPEN = 'Changed since this opened';
const CHANGED_BEFORE_SEND = 'Changed before publishing — review again';

async function readFreshRepos(featureId: string): Promise<RepoDelivery[] | null> {
  try {
    const preflight = await window.agentico.preflightCompletion({ featureId });
    return preflight.featureId === featureId ? classifyRepos(preflight) : null;
  } catch {
    return null;
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function PublishReview({
  serverKey,
  snapshot: offered,
  openedContext,
  openedEffect,
  onDismiss,
  onDelivered,
  onRefresh,
  target,
  openExternal,
  onRetryRepo,
}: PublishSheetProps & { onRetryRepo(repo: string): void }) {
  // The target is fixed when the dialog opens; a refresh behind it never retargets it.
  const [snapshot] = useState(offered);
  const featureId = snapshot.id;
  const run = snapshot.activeRun;
  const single = target?.repo;
  const review = useDeliveryReview({
    serverKey,
    featureId,
    openedContext,
    verb: 'publish',
    openedEffect,
  });
  const { recheck, adopt, retry: rereadReview, refresh: refreshReview } = review;

  const [shown, setShown] = useState<DeliveryReading | null>(null);
  const shownRef = useRef<DeliveryReading | null>(null);
  const [selected, setSelectedState] = useState<ReadonlySet<string>>(() => new Set());
  const selectedRef = useRef<ReadonlySet<string>>(selected);
  const seenEligible = useRef(new Set<string>());
  const [newSince, setNewSince] = useState<ReadonlySet<string>>(() => new Set());
  const [title, setTitleState] = useState('');
  const [body, setBodyState] = useState('');
  const titleValue = useRef('');
  const bodyValue = useRef('');
  /** What generation last put in each field; typing away from it is "edited". */
  const filled = useRef({ title: '', body: '' });
  const [showErrors, setShowErrors] = useState(false);
  const [gen, setGen] = useState<GenerationState>({ kind: 'idle' });
  const genRef = useRef<GenerationState>(gen);
  genRef.current = gen;
  const genId = useRef(0);
  const [consented, setConsented] = useState<string | null>(null);
  const [consentPrompt, setConsentPrompt] = useState(false);
  const [notes, setNotes] = useState<Notes | null>(null);
  const [restored, setRestored] = useState(false);
  const [phase, setPhaseState] = useState<Phase>({ kind: 'review' });
  const phaseRef = useRef<Phase>(phase);
  const [readError, setReadError] = useState<CanonicalError | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<{ caption: string; error: CanonicalError } | null>(
    null,
  );
  const [announcement, setAnnouncement] = useState('');

  const titleRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const consentRef = useRef<HTMLInputElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const sent = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const ids = {
    title: useId(),
    titleError: useId(),
    body: useId(),
    bodyHint: useId(),
    bodyError: useId(),
    consentError: useId(),
    confirmation: useId(),
  };

  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (live.current) setPhaseState(next);
  }, []);
  const setSelected = useCallback((next: ReadonlySet<string>) => {
    selectedRef.current = next;
    setSelectedState(next);
  }, []);
  const setTitle = useCallback((value: string) => {
    titleValue.current = value;
    setTitleState(value);
  }, []);
  const setBody = useCallback((value: string) => {
    bodyValue.current = value;
    setBodyState(value);
  }, []);
  const focusLater = useCallback((get: () => HTMLElement | null) => {
    requestAnimationFrame(() => get()?.focus());
  }, []);

  /**
   * Shows a reading. The first one sets the selection (all eligible, the
   * remembered draft, or the retry target); later ones keep still-eligible
   * choices, never add a repository and report what moved. Returns what
   * changed for the reader (empty when nothing did).
   */
  const applyReading = useCallback(
    (next: DeliveryReading, heading: string): string[] => {
      const previous = shownRef.current;
      const groups = groupPublish(next.repos);
      shownRef.current = next;
      setShown(next);
      if (previous === null) {
        const draft = recallPublishDraft(serverKey, featureId, run);
        let initial: Set<string>;
        if (single !== undefined) {
          initial = kindOf(groups, single) === undefined ? new Set() : new Set([single]);
          if (draft !== undefined) {
            setTitle(draft.title);
            setBody(draft.body);
          }
        } else if (draft !== undefined) {
          const restoredDraft = restoreDraft(draft, groups, next.preflight.sourceRevision);
          if (restoredDraft.selected.size === 0) {
            // Nothing the draft chose can still be published: that work resolved.
            forgetPublishDraft(serverKey, featureId, run);
            initial = initialSelection(groups);
          } else {
            initial = restoredDraft.selected;
            setTitle(draft.title);
            setBody(draft.body);
            setRestored(true);
            if (restoredDraft.notes.length > 0) {
              setNotes({ heading: 'Changed since you left', items: restoredDraft.notes });
            }
          }
        } else {
          initial = initialSelection(groups);
        }
        for (const repo of eligibleNames(groups)) seenEligible.current.add(repo);
        setSelected(initial);
        return [];
      }
      const change = publishChanges(
        { revision: previous.preflight.sourceRevision, repos: previous.repos },
        { revision: next.preflight.sourceRevision, repos: next.repos },
        selectedRef.current,
        { includeUnselected: single === undefined },
      );
      const reconciled = reconcileSelection(selectedRef.current, seenEligible.current, groups);
      if (single === undefined && reconciled.added.length > 0) {
        setNewSince((marks) => new Set([...marks, ...reconciled.added]));
      }
      for (const repo of reconciled.added) seenEligible.current.add(repo);
      setSelected(reconciled.selected);
      if (change.changed) {
        setNotes({ heading, items: change.notes });
        setConsented(null);
      }
      return change.notes;
    },
    [featureId, run, serverKey, setBody, setSelected, setTitle, single],
  );

  // Every fresh reading from the review (open, Retry, invalidation) is shown.
  useEffect(() => {
    const state = review.state;
    if (state.kind === 'ready') {
      setReadError(null);
      setRefusal(null);
      if (state.reading !== shownRef.current) applyReading(state.reading, CHANGED_WHILE_OPEN);
    } else if (state.kind === 'refused' && state.reading !== undefined) {
      if (state.reading !== shownRef.current) applyReading(state.reading, CHANGED_WHILE_OPEN);
    }
  }, [applyReading, review.state]);

  // Re-read on invalidation while the reader is still deciding.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deciding = () => phaseRef.current.kind === 'review' && !inFlight.current;
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      if (event.kind !== 'resync' && event.featureId !== featureId) return;
      if (!deciding()) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (deciding()) void refreshReview();
      }, INVALIDATION_DEBOUNCE_MS);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [featureId, refreshReview]);

  // --- Derived review -----------------------------------------------------------

  const groups = useMemo(() => (shown === null ? null : groupPublish(shown.repos)), [shown]);
  const targets = useMemo(
    () => (groups === null ? [] : selectedTargets(groups, selected)),
    [groups, selected],
  );
  const selectedNew = useMemo(
    () => targets.filter((t) => t.kind === 'new').map((t) => t.repo.repo),
    [targets],
  );
  const needsTitle = selectedNew.length > 0;
  const errors = validateNarrative({ title, body, needsTitle });
  const dirty = useMemo(() => dirtyEntries(targets.map((t) => t.repo)), [targets]);
  const revision = shown?.preflight.sourceRevision ?? '';
  const currentConsentKey = consentKey(revision, dirty);
  const consentRequired = dirty.length > 0;
  const consentGiven = consentRequired && consented === currentConsentKey;
  const rewrites = rewriteRepos(targets.map((t) => t.repo));
  const totals = groups === null ? null : selectionTotals(groups, selected);

  // Consent covers one dirty set, its totals and the revision; any change asks again.
  useEffect(() => {
    if (consented !== null && consented !== currentConsentKey) setConsented(null);
  }, [consented, currentConsentKey]);

  // A changed set of new pull requests makes any pending or shown suggestion obsolete.
  const newKey = selectedNew.join('\u0000');
  const lastNewKey = useRef(newKey);
  useEffect(() => {
    if (lastNewKey.current === newKey) return;
    lastNewKey.current = newKey;
    genId.current += 1;
    const current = genRef.current.kind;
    if (current === 'running' || current === 'preview') {
      setGen({ kind: 'discarded' });
      setAnnouncement('The selection changed, so the narrative suggestion was discarded.');
    } else if (current === 'failed') {
      setGen({ kind: 'idle' });
    }
  }, [newKey]);

  const targetProblem = useMemo(() => {
    if (single === undefined || shown === null || groups === null) return undefined;
    if (kindOf(groups, single) !== undefined) return undefined;
    const repo = shown.repos.find((r) => r.repo === single);
    if (repo === undefined) {
      return `${single} is no longer reported for this feature. Nothing will be sent.`;
    }
    if (repo.state === 'published' || repo.state === 'merged') {
      return `${single} is already published${repo.prUrl === undefined ? '' : ' and its pull request is open'}. Nothing will be sent.`;
    }
    return `${single} can no longer be published: ${notIncludedReason(repo)}. Nothing will be sent.`;
  }, [groups, shown, single]);

  const reviewReady = review.state.kind === 'ready' && readError === null && refusal === null;
  const canConfirm =
    (phase.kind === 'review' || phase.kind === 'save-failed') &&
    reviewReady &&
    shown !== null &&
    targets.length > 0 &&
    targetProblem === undefined;

  const primaryLabel =
    single !== undefined
      ? 'Retry publish'
      : needsTitle || targets.length === 0
        ? 'Publish'
        : 'Publish updates';

  // --- Draft memory --------------------------------------------------------------

  /** Keeps unfinished text and still-open choices for this server, feature and run. */
  const keepDraft = useCallback(
    (unresolved: readonly string[], reviewedRevision: string) => {
      const existing = recallPublishDraft(serverKey, featureId, run);
      const others =
        single === undefined ? [] : (existing?.selected ?? []).filter((repo) => repo !== single);
      const remaining = [...new Set([...others, ...unresolved])];
      if (remaining.length === 0) {
        forgetPublishDraft(serverKey, featureId, run);
        return;
      }
      rememberPublishDraft(serverKey, featureId, run, {
        title: titleValue.current,
        body: bodyValue.current,
        selected: remaining,
        reviewedRevision:
          reviewedRevision === '' ? (existing?.reviewedRevision ?? '') : reviewedRevision,
      });
    },
    [featureId, run, serverKey, single],
  );

  /** Cancel or Close. An unfinished draft keeps the latest text and choices. */
  const dismiss = useCallback(() => {
    const existing = recallPublishDraft(serverKey, featureId, run);
    if (existing !== undefined) {
      const reviewing = phaseRef.current.kind === 'review' && single === undefined;
      const reading = shownRef.current;
      rememberPublishDraft(serverKey, featureId, run, {
        ...existing,
        title: titleValue.current,
        body: bodyValue.current,
        ...(reviewing && reading !== null && selectedRef.current.size > 0
          ? {
              selected: [...selectedRef.current],
              reviewedRevision: reading.preflight.sourceRevision,
            }
          : {}),
      });
    }
    onDismiss();
  }, [featureId, onDismiss, run, serverKey, single]);

  // --- Narrative generation ------------------------------------------------------

  const generate = useCallback(async () => {
    const repos = selectedNew;
    if (repos.length === 0) return;
    const mine = ++genId.current;
    setGen({ kind: 'running' });
    try {
      const result = await window.agentico.generatePublishDescription({ featureId, repos });
      if (!live.current || mine !== genId.current) return;
      const edited =
        isEdited(titleValue.current, filled.current.title) ||
        isEdited(bodyValue.current, filled.current.body);
      if (edited) {
        setGen({ kind: 'preview', title: result.title, body: result.body });
        setAnnouncement('A narrative suggestion is ready. Apply it or keep your text.');
        return;
      }
      filled.current = { title: result.title, body: result.body };
      setTitle(result.title);
      setBody(result.body);
      setGen({ kind: 'idle' });
      setAnnouncement('Narrative suggestion filled in. Edit it as needed before publishing.');
    } catch (error) {
      if (!live.current || mine !== genId.current) return;
      setGen({ kind: 'failed', error: parseIpcError(error) });
    }
  }, [featureId, selectedNew, setBody, setTitle]);

  const applySuggestion = useCallback(() => {
    const current = genRef.current;
    if (current.kind !== 'preview') return;
    filled.current = { title: current.title, body: current.body };
    setTitle(current.title);
    setBody(current.body);
    setGen({ kind: 'idle' });
    focusLater(() => titleRef.current);
  }, [focusLater, setBody, setTitle]);

  const keepText = useCallback(() => {
    setGen({ kind: 'idle' });
    focusLater(() => titleRef.current);
  }, [focusLater]);

  // --- Outcome --------------------------------------------------------------------

  const succeed = useCallback(
    async (attempted: readonly { repo: string; kind: PublishKind }[], label: string) => {
      const [, after] = await Promise.all([onRefresh(), readFreshRepos(featureId)]);
      const results = reconcileResults(attempted, after);
      // The server accepted every repository it was sent: none is left unfinished.
      keepDraft([], '');
      const message = deliveredMessage(results);
      const step: ConfirmedStep = {
        verb: 'publish',
        label,
        confirmedAt: new Date().toISOString(),
        accepted: true,
        repos: results.map(confirmedOutcome),
        summary: message,
      };
      recordConfirmedStep(serverKey, featureId, run, step);
      onDelivered({ verb: 'publish', message, step });
    },
    [featureId, keepDraft, onDelivered, onRefresh, run, serverKey],
  );

  /** Re-reads after a definitive answer that changed nothing, and asks again. */
  const reviewAgain = useCallback(
    async (lead: string) => {
      sent.current = false;
      setConsented(null);
      const re = await recheck();
      if (!live.current) return;
      setPhase({ kind: 'review' });
      let items: string[] = [];
      if (!re.ok && re.kind === 'read-failed') {
        setReadError(re.error);
      } else {
        const reading = re.reading;
        if (reading !== undefined) {
          items = applyReading(reading, CHANGED_BEFORE_SEND);
          if (re.ok) adopt(reading);
        }
        if (!re.ok) setRefusal(re.reason);
      }
      setNotes({ heading: CHANGED_BEFORE_SEND, items: [lead, ...items] });
      focusLater(() => noticeRef.current);
    },
    [adopt, applyReading, focusLater, recheck, setPhase],
  );

  const settle = useCallback(
    async (
      outcome: DeliveryAttemptOutcome,
      attempted: readonly { repo: string; kind: PublishKind }[],
      label: string,
      sentRevision: string,
    ) => {
      switch (outcome.kind) {
        case 'refused':
          setPhase({ kind: 'review' });
          setFormNotice(outcome.reason);
          setAnnouncement(outcome.reason);
          return;
        case 'save-failed':
          setPhase({ kind: 'save-failed', error: outcome.error });
          setAnnouncement('The pending check could not be saved. Nothing was sent.');
          focusLater(() => errorRef.current);
          return;
        case 'accepted':
          await succeed(attempted, label);
          return;
        case 'uncertain':
          if (outcome.resolved && outcome.verdict.kind === 'applied') {
            await succeed(attempted, label);
            return;
          }
          void onRefresh();
          setPhase({ kind: 'uncertain', error: outcome.error, message: outcome.verdict.message });
          setAnnouncement('The Publish outcome is unknown. It will not be sent again.');
          focusLater(() => errorRef.current);
          return;
        case 'stale':
          void onRefresh();
          await reviewAgain(
            'The feature changed before Publish was applied, so nothing was published. Review the changes and confirm again.',
          );
          return;
        case 'rejected':
          void onRefresh();
          setFormError({ caption: 'Publish was not accepted', error: outcome.error });
          await reviewAgain('The server did not accept this Publish, so nothing was published.');
          focusLater(() => errorRef.current);
          return;
        case 'failed': {
          const [, after] = await Promise.all([onRefresh(), readFreshRepos(featureId)]);
          const results = reconcileResults(attempted, after);
          const unresolved = results.filter((r) => !isResolved(r)).map((r) => r.repo);
          keepDraft(unresolved, sentRevision);
          setPhase({
            kind: 'results',
            error: outcome.error,
            results,
            refreshFailed: after === null,
          });
          setAnnouncement(
            unresolved.length === 0
              ? 'Publish reported a failure. Review the results.'
              : `Publish did not finish for ${listPhrase(unresolved)}.`,
          );
          focusLater(() => errorRef.current);
          return;
        }
      }
    },
    [featureId, focusLater, keepDraft, onRefresh, reviewAgain, setPhase, succeed],
  );

  const confirm = useCallback(async () => {
    if (inFlight.current || sent.current) return;
    if (!canConfirm) return;
    if (needsTitle && (errors.title !== undefined || errors.body !== undefined)) {
      setShowErrors(true);
      focusLater(() => (errors.title !== undefined ? titleRef.current : bodyRef.current));
      return;
    }
    if (consentRequired && !consentGiven) {
      setConsentPrompt(true);
      focusLater(() => consentRef.current);
      return;
    }
    inFlight.current = true;
    setPhase({ kind: 'checking' });
    setFormError(null);
    setFormNotice(null);
    setAnnouncement('Checking the latest state before publishing…');
    try {
      const re = await recheck();
      if (!live.current) return; // Cancelled before dispatch: nothing is sent.
      if (!re.ok) {
        setPhase({ kind: 'review' });
        setConsented(null);
        if (re.kind === 'read-failed') {
          setReadError(re.error);
          setAnnouncement('The latest state could not be read. Nothing was sent.');
          return;
        }
        if (re.reading !== undefined) applyReading(re.reading, CHANGED_BEFORE_SEND);
        setRefusal(re.reason);
        setAnnouncement(re.reason);
        return;
      }
      const changes = applyReading(re.reading, CHANGED_BEFORE_SEND);
      adopt(re.reading);
      if (changes.length > 0) {
        setPhase({ kind: 'review' });
        setAnnouncement('Something changed since you reviewed it. Review and confirm again.');
        focusLater(() => noticeRef.current);
        return;
      }
      const reviewed = selectedTargets(groupPublish(re.reading.repos), selectedRef.current);
      if (reviewed.length === 0) {
        setPhase({ kind: 'review' });
        return;
      }
      const sentRevision = re.reading.preflight.sourceRevision;
      const attempted = reviewed.map((t) => ({ repo: t.repo.repo, kind: t.kind }));
      const request = buildPublishRequest({
        featureId,
        revision: sentRevision,
        targets: attempted,
        title: titleValue.current,
        body: bodyValue.current,
      });
      const outcome = await runDeliveryAttempt({
        serverKey,
        snapshot,
        effect: 'publish',
        targets: attempted.map((a) => ({
          repo: a.repo,
          kind: a.kind === 'new' ? ('publish-new' as const) : ('publish-update' as const),
        })),
        request,
        onSending: () => {
          sent.current = true;
          setPhase({ kind: 'sending' });
          setAnnouncement('Publishing…');
        },
      });
      await settle(outcome, attempted, primaryLabel, sentRevision);
    } finally {
      inFlight.current = false;
    }
  }, [
    adopt,
    applyReading,
    canConfirm,
    consentGiven,
    consentRequired,
    errors.body,
    errors.title,
    featureId,
    focusLater,
    needsTitle,
    primaryLabel,
    recheck,
    serverKey,
    setPhase,
    settle,
    snapshot,
  ]);

  const retryRead = useCallback(() => {
    setReadError(null);
    void rereadReview();
  }, [rereadReview]);

  const toggle = useCallback(
    (repo: string) => {
      const next = new Set(selectedRef.current);
      if (next.has(repo)) next.delete(repo);
      else next.add(repo);
      setSelected(next);
    },
    [setSelected],
  );

  const open = useCallback(
    (url: string) => {
      if (openExternal !== undefined) void Promise.resolve(openExternal(url)).catch(() => {});
      else void window.agentico.openExternal({ url }).catch(() => {});
    },
    [openExternal],
  );

  // An IME composition's Escape cancels the composition, never the dialog.
  const guardComposition = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape' && event.nativeEvent.isComposing) event.preventDefault();
  };

  // --- Render ---------------------------------------------------------------------

  const editable = phase.kind === 'review' || phase.kind === 'save-failed';
  const afterDispatch =
    phase.kind === 'sending' || phase.kind === 'results' || phase.kind === 'uncertain';
  const checking = phase.kind === 'checking';
  const sending = phase.kind === 'sending';
  const name = single === undefined ? PUBLISH_DIALOG_NAME : `Retry publish ${single}`;
  const targetFacts: OperationTargetFact[] = [
    { label: 'Feature', value: snapshot.name },
    { label: 'Run', value: `Run ${run}` },
    { label: 'Revision', value: revision === '' ? '—' : revision.slice(0, 12) },
  ];
  if (single !== undefined) targetFacts.push({ label: 'Repository', value: single });

  const showForm = shown !== null && groups !== null && !afterDispatch;
  const confirmationLine =
    rewrites.length > 0 && !afterDispatch ? rewriteConfirmation(rewrites) : null;
  const footerNote =
    phase.kind === 'sending'
      ? 'Publish keeps running on the server. Close only hides this view.'
      : afterDispatch || totals === null || single !== undefined
        ? null
        : totalsPhrase(totals);
  const shownReadError =
    readError ?? (review.state.kind === 'read-failed' ? review.state.error : null);
  const refusalText =
    refusal ??
    (review.state.kind === 'refused' && targetProblem === undefined ? review.state.reason : null);

  const form =
    showForm && groups !== null ? (
      <>
        {single === undefined ? (
          <>
            <RepoGroup
              heading="New pull requests"
              repos={groups.newPullRequests}
              kind="new"
              selected={selected}
              newSince={newSince}
              disabled={!editable}
              onToggle={toggle}
            />
            <RepoGroup
              heading="Updates to open pull requests"
              repos={groups.updates}
              kind="update"
              selected={selected}
              newSince={newSince}
              disabled={!editable}
              onToggle={toggle}
            />
            {groups.newPullRequests.length + groups.updates.length === 0 ? (
              <p className="operation-ledger__empty">No repository has work to publish.</p>
            ) : targets.length === 0 ? (
              <p className="delivery-publish__hint" role="status">
                Select at least one repository to publish.
              </p>
            ) : null}
          </>
        ) : targets[0] !== undefined ? (
          <section
            className="operation-ledger__group delivery-publish__group"
            aria-label="Repository to retry"
          >
            <h3 className="operation-ledger__heading">
              {targets[0].kind === 'new' ? 'New pull request' : 'Update to open pull request'}
            </h3>
            <ul className="delivery-publish__rows">
              <RepoRow repo={targets[0].repo} kind={targets[0].kind} />
            </ul>
          </section>
        ) : null}
        {needsTitle ? (
          <section className="delivery-publish__narrative" aria-label="Pull request text">
            <div className="delivery-publish__narrative-head">
              <h3 className="operation-ledger__heading">New pull request text</h3>
              <button
                type="button"
                className="operation-sheet__button"
                onClick={() => void generate()}
                disabled={!editable || gen.kind === 'running'}
                aria-busy={gen.kind === 'running'}
              >
                {gen.kind === 'running' ? 'Generating…' : 'Generate narrative'}
              </button>
            </div>
            <p className="delivery-publish__hint">
              Used for {listPhrase(selectedNew)}.
              {targets.some((t) => t.kind === 'update')
                ? ' Updates keep their existing descriptions.'
                : ''}
            </p>
            <div className="delivery-publish__field">
              <label className="delivery-publish__label" htmlFor={ids.title}>
                PR title <em>Required</em>
              </label>
              <input
                id={ids.title}
                ref={titleRef}
                className="form-field__input"
                aria-label="PR title"
                aria-invalid={fieldAriaInvalid(showErrors && errors.title !== undefined)}
                aria-describedby={fieldAriaDescribedBy(
                  ids.titleError,
                  showErrors && errors.title !== undefined,
                )}
                placeholder="Enter PR title"
                value={title}
                readOnly={!editable}
                onKeyDown={guardComposition}
                onChange={(event) => setTitle(event.target.value)}
              />
              <span className="delivery-publish__count" aria-hidden="true">
                {title.trim().length}/{TITLE_MAX}
              </span>
              <FieldError id={ids.titleError} message={showErrors ? errors.title : undefined} />
            </div>
            <div className="delivery-publish__field">
              <label className="delivery-publish__label" htmlFor={ids.body}>
                PR body <em>Optional</em>
              </label>
              <textarea
                id={ids.body}
                ref={bodyRef}
                className="form-field__input form-field__input--multiline"
                aria-label="PR body"
                aria-invalid={fieldAriaInvalid(showErrors && errors.body !== undefined)}
                aria-describedby={
                  showErrors && errors.body !== undefined
                    ? `${ids.bodyHint} ${ids.bodyError}`
                    : ids.bodyHint
                }
                placeholder="Enter PR description"
                rows={5}
                value={body}
                readOnly={!editable}
                onKeyDown={guardComposition}
                onChange={(event) => setBody(event.target.value)}
              />
              <span className="delivery-publish__count" aria-hidden="true">
                {body.length.toLocaleString('en-US')}/{BODY_MAX.toLocaleString('en-US')}
              </span>
              <p id={ids.bodyHint} className="delivery-publish__hint">
                Leave the body blank and the server writes it while publishing.
              </p>
              <FieldError id={ids.bodyError} message={showErrors ? errors.body : undefined} />
            </div>
            {gen.kind === 'preview' ? (
              <div
                className="delivery-publish__suggestion"
                role="group"
                aria-label="Narrative suggestion"
              >
                <p className="delivery-publish__hint">
                  You edited the text while the suggestion was generated. Your text stays until you
                  choose.
                </p>
                <p className="delivery-publish__suggestion-title">{gen.title}</p>
                <p className="delivery-publish__suggestion-body">{gen.body}</p>
                <div className="delivery-publish__suggestion-actions">
                  <button
                    type="button"
                    className="operation-sheet__button"
                    onClick={applySuggestion}
                  >
                    Apply suggestion
                  </button>
                  <button type="button" className="operation-sheet__button" onClick={keepText}>
                    Keep my text
                  </button>
                </div>
              </div>
            ) : null}
            {gen.kind === 'discarded' ? (
              <p className="delivery-publish__hint" role="status">
                The selection changed, so the suggestion was discarded. Generate again for the
                current selection.
              </p>
            ) : null}
            {gen.kind === 'failed' ? (
              <ErrorSurface
                error={gen.error}
                variant="compact"
                caption="Narrative generation failed"
                localAction={{ label: 'Retry', onAction: () => void generate() }}
              />
            ) : null}
          </section>
        ) : null}
        {dirty.length > 0 ? (
          <section
            className="operation-ledger__group delivery-publish__dirty"
            data-rail="warning"
            aria-label="Uncommitted changes"
          >
            <h3 className="operation-ledger__heading">Uncommitted changes</h3>
            {dirty.map((entry) => (
              <DirtyRepo key={entry.repo} entry={entry} />
            ))}
            <label className="delivery-publish__consent">
              <input
                ref={consentRef}
                type="checkbox"
                aria-label="Commit uncommitted files"
                aria-invalid={fieldAriaInvalid(consentPrompt && !consentGiven)}
                aria-describedby={fieldAriaDescribedBy(
                  ids.consentError,
                  consentPrompt && !consentGiven,
                )}
                checked={consentGiven}
                disabled={!editable}
                onChange={() => setConsented(consentGiven ? null : currentConsentKey)}
              />
              <span>
                Commit these files as part of this publish, including any the server could not list.
              </span>
            </label>
            <FieldError
              id={ids.consentError}
              message={
                consentPrompt && !consentGiven
                  ? 'Confirm committing these files to publish.'
                  : undefined
              }
            />
          </section>
        ) : null}
        {rewrites.length > 0 ? (
          <section
            className="operation-ledger__group"
            data-rail="warning"
            aria-label="Branch rewrites"
          >
            <h3 className="operation-ledger__heading">Branch rewrites</h3>
            <p className="delivery-publish__hint">
              Predicted from this reading: {listPhrase(rewrites)} cannot fast-forward, so Publish
              replaces {rewrites.length === 1 ? 'its' : 'their'} pull-request branch with
              force-with-lease. The server checks the remote again before pushing and stops if it
              moved.
            </p>
          </section>
        ) : null}
        {single === undefined && groups.notIncluded.length > 0 ? (
          <section
            className="operation-ledger__group delivery-publish__aside"
            aria-label="Not in this publish"
          >
            <h3 className="operation-ledger__heading">Not in this publish</h3>
            <ul className="delivery-publish__rows">
              {groups.notIncluded.map(({ repo, reason }) => (
                <li key={repo.repo} className="delivery-publish__row delivery-publish__row--quiet">
                  <span className="delivery-publish__repo">{repo.repo}</span>
                  <span className="delivery-publish__work">{reason}</span>
                  {repo.prUrl !== undefined ? (
                    <PrLink repo={repo.repo} url={repo.prUrl} open={open} />
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </>
    ) : null;

  return (
    <OperationSheet
      name={name}
      eyebrow={single === undefined ? 'Publish' : 'Retry publish'}
      title={name}
      target={targetFacts}
      announcement={announcement}
      onDismiss={dismiss}
      footer={
        <>
          {footerNote !== null || confirmationLine !== null ? (
            <div className="operation-sheet__footer-note delivery-publish__footer-note">
              {footerNote !== null ? (
                <p className="delivery-publish__totals">{footerNote}</p>
              ) : null}
              {confirmationLine !== null ? (
                <p id={ids.confirmation} className="delivery-publish__rewrite-confirm">
                  {confirmationLine}
                </p>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            className="operation-sheet__button"
            onClick={dismiss}
            data-initial-focus
          >
            {afterDispatch ? 'Close' : 'Cancel'}
          </button>
          {phase.kind === 'save-failed' ? (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
            >
              Retry saving
            </button>
          ) : afterDispatch && !sending ? null : (
            <button
              type="button"
              className="operation-sheet__button operation-sheet__button--primary"
              onClick={() => void confirm()}
              disabled={!canConfirm || checking || sending}
              aria-busy={checking || sending}
              aria-describedby={confirmationLine === null ? undefined : ids.confirmation}
            >
              {primaryLabel}
            </button>
          )}
        </>
      }
    >
      {notes !== null && notes.items.length > 0 && !afterDispatch ? (
        <div
          ref={noticeRef}
          tabIndex={-1}
          className="operation-sheet__notice delivery-publish__changes"
          role="status"
          aria-label={notes.heading}
        >
          <p className="delivery-publish__changes-heading">{notes.heading}</p>
          <ul className="delivery-publish__changes-list">
            {notes.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {refusalText !== null && !afterDispatch ? (
        <p className="operation-sheet__notice" role="status">
          {refusalText}
        </p>
      ) : null}
      {formNotice !== null && !afterDispatch ? (
        <p className="operation-sheet__notice" role="status">
          {formNotice}
        </p>
      ) : null}
      {targetProblem !== undefined && !afterDispatch ? (
        <p className="operation-sheet__notice" role="status">
          {targetProblem}
        </p>
      ) : null}
      {restored && !afterDispatch ? (
        <p className="delivery-publish__hint">
          Restored the title, body and choices you left unfinished. Confirm any files to commit
          again.
        </p>
      ) : null}
      {review.state.kind === 'reading' && shown === null ? (
        <p aria-live="polite">Reading what can be published…</p>
      ) : null}
      {shownReadError !== null && !afterDispatch ? (
        <ErrorSurface
          error={shownReadError}
          variant="compact"
          caption="Delivery status could not be read, so Publish is unavailable"
          localAction={{ label: 'Retry', onAction: retryRead }}
        />
      ) : null}
      {form}
      {formError !== null && !afterDispatch ? (
        <ErrorSurface
          error={formError.error}
          variant="compact"
          caption={formError.caption}
          rootRef={errorRef}
          rootTabIndex={-1}
          explain={{ featureName: snapshot.name }}
        />
      ) : null}
      {phase.kind === 'save-failed' ? (
        <>
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="The pending check could not be saved, so nothing was sent"
            rootRef={errorRef}
            rootTabIndex={-1}
          />
          <p className="delivery-publish__hint">
            Retry saving to publish with protection against sending twice.
          </p>
        </>
      ) : null}
      {phase.kind === 'sending' ? (
        <p aria-live="polite">
          Publishing {listPhrase(targets.map((t) => t.repo.repo))}… Publish keeps running on the
          server if you close this view.
        </p>
      ) : null}
      {phase.kind === 'results' ? (
        <PublishResults
          phase={phase}
          featureId={featureId}
          featureName={snapshot.name}
          errorRef={errorRef}
          open={open}
          onRetryRepo={onRetryRepo}
        />
      ) : null}
      {phase.kind === 'uncertain' ? (
        <>
          <ErrorSurface
            error={phase.error}
            variant="compact"
            caption="Publish outcome unknown"
            rootRef={errorRef}
            rootTabIndex={-1}
            explain={{ featureName: snapshot.name }}
          />
          <p>{phase.message}</p>
          <p className="operation-sheet__notice" role="status">
            {PUBLISH_LOCKED_REASON}
          </p>
          <p>Publish will not be sent again from here.</p>
        </>
      ) : null}
    </OperationSheet>
  );
}

function RepoGroup({
  heading,
  repos,
  kind,
  selected,
  newSince,
  disabled,
  onToggle,
}: {
  heading: string;
  repos: readonly RepoDelivery[];
  kind: PublishKind;
  selected: ReadonlySet<string>;
  newSince: ReadonlySet<string>;
  disabled: boolean;
  onToggle(repo: string): void;
}) {
  if (repos.length === 0) return null;
  return (
    <section className="operation-ledger__group delivery-publish__group" aria-label={heading}>
      <h3 className="operation-ledger__heading">{heading}</h3>
      <ul className="delivery-publish__rows">
        {repos.map((repo) => (
          <RepoRow
            key={repo.repo}
            repo={repo}
            kind={kind}
            checkbox={{
              checked: selected.has(repo.repo),
              disabled,
              onToggle: () => onToggle(repo.repo),
            }}
            isNew={newSince.has(repo.repo)}
          />
        ))}
      </ul>
    </section>
  );
}

/** A routing slip: repository, branch → destination, pending work and risk. */
function RepoRow({
  repo,
  kind,
  checkbox,
  isNew = false,
}: {
  repo: RepoDelivery;
  kind: PublishKind;
  checkbox?: { checked: boolean; disabled: boolean; onToggle(): void };
  isNew?: boolean;
}) {
  const destination =
    kind === 'new' ? 'new pull request' : (pullNumber(repo.prUrl) ?? 'open pull request');
  const work = pendingWorkPhrase(repo);
  return (
    <li className="delivery-publish__row" data-new={isNew ? 'true' : undefined}>
      {checkbox !== undefined ? (
        <label className="delivery-publish__check">
          <input
            type="checkbox"
            aria-label={repo.repo}
            checked={checkbox.checked}
            disabled={checkbox.disabled}
            onChange={checkbox.onToggle}
          />
          <span className="delivery-publish__repo">{repo.repo}</span>
        </label>
      ) : (
        <span className="delivery-publish__repo">{repo.repo}</span>
      )}
      <span className="delivery-publish__route">
        {repo.branch ?? 'branch not reported'} → {destination}
        {repo.pushMode === 'rewrite' ? (
          <span className="delivery-publish__rewrite">
            {' '}
            · rewrites this branch with a safety lease
          </span>
        ) : null}
      </span>
      {work !== '' ? <span className="delivery-publish__work">{work}</span> : null}
      {repo.state === 'failed' && repo.error !== undefined ? (
        <span className="delivery-publish__work">Last attempt failed: {repo.error.title}</span>
      ) : null}
      {isNew ? <span className="delivery-publish__new-mark">New since you opened this</span> : null}
    </li>
  );
}

function DirtyRepo({ entry }: { entry: DirtyEntry }) {
  const listed = entry.files.slice(0, FILES_SHOWN);
  const folded = entry.files.slice(FILES_SHOWN);
  const colon = entry.files.length > 0 ? ':' : '.';
  const lead = entry.unverified
    ? `${entry.repo} — the server did not report whether this worktree is clean. Any uncommitted files would be committed and pushed.`
    : entry.total !== undefined
      ? `${entry.repo} — ${plural(entry.total, 'uncommitted file', 'uncommitted files')} will be committed and pushed${colon}`
      : `${entry.repo} — uncommitted files will be committed and pushed${colon}`;
  return (
    <div className="delivery-publish__dirty-repo">
      <p className="delivery-publish__dirty-lead">{lead}</p>
      {listed.length > 0 ? (
        <ul className="delivery-publish__files">
          {listed.map((path) => (
            <li key={path}>
              <code>{path}</code>
            </li>
          ))}
        </ul>
      ) : null}
      {folded.length > 0 ? (
        <details className="operation-ledger__more">
          <summary>
            Show {folded.length} more in {entry.repo}
          </summary>
          <ul className="delivery-publish__files">
            {folded.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {entry.omitted > 0 ? (
        <p className="delivery-publish__hint">+{entry.omitted} more not listed</p>
      ) : null}
      {entry.listUnavailable ? (
        <p className="delivery-publish__hint">file list unavailable</p>
      ) : null}
    </div>
  );
}

function PrLink({ repo, url, open }: { repo: string; url: string; open(url: string): void }) {
  const number = pullNumber(url);
  return (
    <button
      type="button"
      className="delivery-publish__link"
      aria-label={`Open pull request for ${repo}`}
      onClick={() => open(url)}
    >
      Open pull request{number === undefined ? '' : ` ${number}`} ↗
    </button>
  );
}

function PublishResults({
  phase,
  featureId,
  featureName,
  errorRef,
  open,
  onRetryRepo,
}: {
  phase: ResultsPhase;
  featureId: string;
  featureName: string;
  errorRef: RefObject<HTMLDivElement | null>;
  open(url: string): void;
  onRetryRepo(repo: string): void;
}) {
  const firstOwner = phase.results.find(
    (r) => r.outcome === 'failed' || r.outcome === 'branch-pushed',
  )?.repo;
  return (
    <>
      <section
        className="operation-ledger__group delivery-publish__results"
        data-rail="warning"
        aria-label="Publish results"
      >
        <h3 className="operation-ledger__heading">Publish results</h3>
        <ul className="delivery-publish__rows">
          {phase.results.map((result) => (
            <li
              key={result.repo}
              className="delivery-publish__row delivery-publish__result"
              data-outcome={result.outcome}
            >
              <span className="delivery-publish__repo">{result.repo}</span>
              <span className="delivery-publish__result-status">{resultText(result)}</span>
              {(result.outcome === 'opened' || result.outcome === 'updated') &&
              result.prUrl !== undefined ? (
                <PrLink repo={result.repo} url={result.prUrl} open={open} />
              ) : null}
              {result.outcome === 'failed' || result.outcome === 'branch-pushed' ? (
                <ErrorSurface
                  error={result.error}
                  {...(result.repo === firstOwner ? { rootRef: errorRef, rootTabIndex: -1 } : {})}
                  localAction={{
                    label: `Retry publish ${result.repo}`,
                    onAction: () => onRetryRepo(result.repo),
                  }}
                  explain={{
                    reference: {
                      scope: 'repository',
                      code: result.error.code,
                      featureId,
                      repository: result.repo,
                    },
                    featureName,
                  }}
                />
              ) : null}
              {result.outcome === 'not-confirmed' ? (
                <button
                  type="button"
                  className="operation-sheet__button"
                  onClick={() => onRetryRepo(result.repo)}
                >
                  Retry publish {result.repo}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      {firstOwner === undefined ? (
        <ErrorSurface
          error={phase.error}
          variant="compact"
          caption="Publish did not finish"
          rootRef={errorRef}
          rootTabIndex={-1}
          explain={{ featureName }}
        />
      ) : null}
      {phase.refreshFailed ? (
        <p className="operation-sheet__notice" role="status">
          The latest state could not be read, so repositories without evidence show as Not
          confirmed.
        </p>
      ) : null}
      <p className="delivery-publish__hint">
        Confirmed pull requests stay as they are; nothing is undone automatically. Retry a
        repository to review and publish it on its own.
      </p>
    </>
  );
}
