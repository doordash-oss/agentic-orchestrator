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

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_RUNTIME_ID, ReviewViewSnapshotSchema } from '../../../shared/ipc';
import type {
  CanonicalError,
  ReviewDraftKey,
  ReviewSession,
  ReviewViewSnapshot,
  SessionViewSlot,
} from '../../../shared/ipc';
import {
  MonacoBuffer,
  useResolvedTheme,
  type MonacoBufferHandle,
  type MonacoBufferInitialView,
  type MonacoBufferView,
} from '../components/monaco';
import { ErrorSurface } from '../components/ErrorSurface';
import { useSessionNavigation } from '../navigation/sessionNavigation';
import { parseIpcError } from '../wizard/ipcError';
import { defined } from '../../../shared/defined';
import { useReviewEdits, useReviewEditsVersion } from './reviewDraft/reviewEditSession';
import { reviewEditId } from './reviewDraft/reviewEditStore';
import { reviewProblemSentence } from './reviewDraft/ReviewDraftNotices';
import { AlignOnReveal } from './reviewDocument/AlignOnReveal';
import { ReviewComparison, type ComparisonChoice } from './reviewDocument/ReviewComparison';
import { ReviewConfirmation } from './reviewDocument/ReviewConfirmation';
import {
  REVIEW_STATUS_ID,
  ReviewDecisionStrip,
  type SaveStateTone,
} from './reviewDocument/ReviewDecisionStrip';
import {
  ReviewPreview,
  type PreviewPosition,
  type ReviewPreviewHandle,
} from './reviewDocument/ReviewPreview';
import { reviewGate, type ValidationState } from './reviewDocument/reviewGate';
import {
  openingView,
  reviewKindLabel,
  selectionFits,
  shownView,
  splitAvailable,
  type ReviewPane,
  type ReviewView,
} from './reviewDocument/reviewLayout';
import { replyIsUncertain, reviewIsClosed } from './reviewDocument/reviewReplies';
import {
  BASE_UNAVAILABLE,
  BASE_UNAVAILABLE_RECOVERED,
  blockingOverlayOpen,
  fingerprint,
  recallRead,
  rememberRead,
  reviewKey,
  type Confirmation,
  type Conflict,
  type Decision,
  type DecisionState,
  type LoadState,
  type NoticeFailure,
  type Reading,
  type RefreshState,
  type ViewMemory,
} from './reviewDocument/reviewSession';
import { useElementWidth } from './reviewDocument/useElementWidth';

/** The remembered-view slot holding a destination's review reading position. */
export const REVIEW_VIEW_SLOT: SessionViewSlot = 'reviewView';
/** Focus targets the pane restore can return to (the editor's host forwards focus). */
export const REVIEW_EDITOR_ID = 'review-draft-editor';
export const REVIEW_PREVIEW_ID = 'review-draft-preview';
/** The document's heading: where explicit jumps land. */
export const REVIEW_HEADING_ID = 'review-doc-heading';
export { REVIEW_STATUS_ID };

/** The validation delay after the last edit. */
const VALIDATION_DELAY_MS = 250;

/**
 * One review document: compact identity and view controls above, an
 * independently scrolling Edit / Preview / Split body, and a fixed decision
 * strip below. Local recovery, comparison and decisions are explicit: the
 * server is written only by Save draft, Replace server, Iterate or Approve,
 * each exactly once, and never by navigation.
 */
export function ReviewSurface({
  featureId,
  destinationFeatureId = featureId,
  ownerLabel,
  focusOnOpen = false,
  onOpened,
  onDecided,
  onResolved,
}: {
  /** The feature or child that owns the review. */
  featureId: string;
  /** The feature whose page shows this review (the parent for a child review). */
  destinationFeatureId?: string;
  /** The owner's name, shown with the document's identity. */
  ownerLabel?: string;
  /** Returning to this review: focus the document once it is open. */
  focusOnOpen?: boolean;
  /** Called once focus-on-open has been honoured. */
  onOpened?(): void;
  /** A recorded decision's outcome, before the owner refreshes. */
  onDecided?(message: string): void;
  onResolved(): Promise<void>;
}) {
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [session, setSession] = useState<ReviewSession | null>(null);
  const [text, setText] = useState('');
  const [baseText, setBaseText] = useState('');
  const [runtimeId, setRuntimeId] = useState(DEFAULT_RUNTIME_ID);
  const [preferredView, setPreferredView] = useState<ReviewView>('preview');
  const [lastPane, setLastPane] = useState<ReviewPane | null>(null);
  const [validation, setValidation] = useState<ValidationState>({ kind: 'pending' });
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [notice, setNotice] = useState('Loading review…');
  const [noticeError, setNoticeError] = useState<NoticeFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [comparing, setComparing] = useState(false);
  const [refresh, setRefresh] = useState<RefreshState>({ kind: 'idle' });
  const [keptMine, setKeptMine] = useState<string | null>(null);
  const [reading, setReading] = useState<Reading | null>(null);
  const [changed, setChanged] = useState<{ prior: string | null } | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const confirmationRef = useRef(confirmation);
  confirmationRef.current = confirmation;
  const [decision, setDecision] = useState<DecisionState>(null);
  const [announcement, setAnnouncement] = useState('');
  const [editorKey, setEditorKey] = useState(0);
  // The editor loads lazily: only once Edit or Split is first shown, then
  // stays mounted (hidden) so its undo history and selection survive.
  const [editorWanted, setEditorWanted] = useState(false);
  const theme = useResolvedTheme();
  const navigation = useSessionNavigation();
  const edits = useReviewEdits();
  useReviewEditsVersion(edits);

  const frameRef = useRef<HTMLElement>(null);
  const { width: documentWidth, ref: bodyRef } = useElementWidth();
  const canSplit = splitAvailable(documentWidth);
  const editorHandle = useRef<MonacoBufferHandle | null>(null);
  const previewHandle = useRef<ReviewPreviewHandle | null>(null);
  /** A preview that first appears is aligned to this editor line. */
  const pendingAlignRef = useRef<number | null>(null);

  // Mirrors read synchronously by edit capture, Save and departure, which can
  // run between renders or after this surface is gone.
  const textRef = useRef('');
  const baseTextRef = useRef('');
  const sessionRef = useRef<ReviewSession | null>(null);
  /**
   * The key edits are captured under: the reviewed revision's, or — while a
   * newer server draft is unresolved or after Keep mine — the original base's.
   */
  const keyRef = useRef<ReviewDraftKey | null>(null);
  const conflictRef = useRef<Conflict | null>(null);
  const keptMineRef = useRef<string | null>(null);
  const recoveredRef = useRef(false);
  const runtimeRef = useRef(DEFAULT_RUNTIME_ID);
  const viewRef = useRef<ViewMemory>({});
  const preferredViewRef = useRef<ReviewView>('preview');
  const composingRef = useRef(false);
  /** One write or decision at a time, guarded before any render. */
  const inFlightRef = useRef(false);
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;

  // Return to review: once the document is open, the reader lands in it —
  // the editor if it is shown and ready, otherwise the preview.
  useEffect(() => {
    if (!focusOnOpen || load.kind !== 'ready') return;
    const frame = requestAnimationFrame(() => {
      const editor = editorHandle.current;
      const editorShown = preferredViewRef.current !== 'preview' && editor !== null;
      if (editorShown) editor.focus();
      else
        (
          document.getElementById(REVIEW_PREVIEW_ID) ?? document.getElementById(REVIEW_HEADING_ID)
        )?.focus();
      onOpenedRef.current?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusOnOpen, load.kind]);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const latestText = (next: string): void => {
    textRef.current = next;
    setText(next);
  };
  const adoptBase = (next: string): void => {
    baseTextRef.current = next;
    setBaseText(next);
  };
  const adoptSession = (next: ReviewSession, captureKey?: ReviewDraftKey): void => {
    sessionRef.current = next;
    keyRef.current = captureKey ?? reviewKey(runtimeRef.current, next);
    rememberRead(runtimeRef.current, next);
    setSession(next);
  };
  const adoptConflict = (next: Conflict | null): void => {
    conflictRef.current = next;
    setConflict(next);
  };
  const adoptKeptMine = (next: string | null): void => {
    keptMineRef.current = next;
    setKeptMine(next);
  };
  const adoptRecovered = (next: boolean): void => {
    recoveredRef.current = next;
    setRecovered(next);
  };
  const editContext = (current: ReviewSession) => ({
    label: current.artifactId,
    baseText: baseTextRef.current,
    destinationFeatureId,
  });

  const setStatus = (message: string): void => {
    setNoticeError(null);
    setNotice(message);
  };
  const setFailure = (
    error: CanonicalError,
    caption?: string,
    action?: NoticeFailure['action'],
  ): void => {
    setNotice('');
    setNoticeError({ error, ...defined('caption', caption), ...defined('action', action) });
  };
  const destination = { kind: 'feature', featureId: destinationFeatureId } as const;

  /** Records the text-free reading position for this destination. */
  const rememberView = (): void => {
    const key = keyRef.current;
    if (key === null) return;
    const memory = viewRef.current;
    const snapshot = ReviewViewSnapshotSchema.safeParse({
      featureId: key.featureId,
      reviewId: key.reviewId,
      draftRevision: key.baseDraftRevision,
      view: preferredViewRef.current,
      ...defined('selection', memory.selection),
      ...defined('editorTopLine', memory.topLine),
      ...defined('editorScrollTop', memory.scrollTop),
      ...defined('previewAnchor', memory.preview?.anchor),
      ...defined('previewOffset', memory.preview?.offset),
      ...defined('previewScrollTop', memory.preview?.scrollTop),
    });
    if (snapshot.success) {
      navigation.rememberView(key.runtimeId, destination, REVIEW_VIEW_SLOT, snapshot.data);
    }
  };

  const chooseView = (next: ReviewView): void => {
    const shown = shownView(preferredViewRef.current, canSplit, lastPane);
    // The first reveal of a pane lines it up with the passage being read.
    if (shown === 'preview' && next !== 'preview' && viewRef.current.topLine === undefined) {
      const line = previewHandle.current?.topLine();
      if (line !== undefined) viewRef.current = { ...viewRef.current, topLine: line };
    }
    if (shown === 'edit' && next !== 'edit' && viewRef.current.preview === undefined) {
      pendingAlignRef.current =
        editorHandle.current?.readView()?.topLine ?? viewRef.current.topLine ?? 1;
    }
    preferredViewRef.current = next;
    setPreferredView(next);
    if (next !== 'split') setLastPane(next);
    if (next !== 'preview') setEditorWanted(true);
    rememberView();
  };

  const onEditorView = (next: MonacoBufferView): void => {
    viewRef.current = {
      ...viewRef.current,
      selection: next.selection,
      topLine: next.topLine,
      scrollTop: next.scrollTop,
    };
    const key = keyRef.current;
    if (key !== null) edits.setSelection(key, next.offsets);
    rememberView();
  };

  const onPreviewPosition = (position: PreviewPosition): void => {
    viewRef.current = { ...viewRef.current, preview: position };
    rememberView();
  };

  /** Each keystroke is captured synchronously; the disk copy follows on the debounce. */
  const onEdit = (value: string): void => {
    latestText(value);
    setChanged(null);
    const key = keyRef.current;
    const current = sessionRef.current;
    if (key === null || current === null) return;
    edits.edit(key, value, editContext(current));
  };

  // A departure — pane exit, server switch, readiness loss — writes the
  // pending edit now instead of letting the unmount cancel its debounce.
  useLayoutEffect(
    () => () => {
      const key = keyRef.current;
      if (key !== null) void edits.flush(key);
    },
    [edits],
  );

  const mountedReviewId = session?.reviewId ?? null;
  useEffect(() => {
    if (mountedReviewId === null) return;
    return edits.mount({ runtimeId, featureId, reviewId: mountedReviewId });
  }, [edits, featureId, mountedReviewId, runtimeId]);

  /**
   * Puts back this review's remembered view. A view from another revision
   * of an unedited document still restores the mode and the nearest
   * passage, but only a selection that still fits the latest text.
   */
  const recallView = (
    serverKey: string,
    next: ReviewSession,
    revision: string,
    fallback: ReviewView,
    allowOtherRevision: boolean,
  ): ReviewViewSnapshot | null => {
    const remembered = ReviewViewSnapshotSchema.safeParse(
      navigation.recallView(serverKey, destination, REVIEW_VIEW_SLOT),
    );
    const usable =
      remembered.success &&
      remembered.data.featureId === featureId &&
      remembered.data.reviewId === next.reviewId &&
      (remembered.data.draftRevision === revision || allowOtherRevision);
    if (!usable) {
      preferredViewRef.current = fallback;
      setPreferredView(fallback);
      if (fallback !== 'preview') setEditorWanted(true);
      return null;
    }
    const view = remembered.data;
    const sameRevision = view.draftRevision === revision;
    preferredViewRef.current = view.view;
    setPreferredView(view.view);
    if (view.view !== 'preview') setEditorWanted(true);
    const selection =
      view.selection !== undefined && (sameRevision || selectionFits(next.text, view.selection))
        ? view.selection
        : undefined;
    viewRef.current = {
      ...defined('selection', selection),
      ...defined('topLine', view.editorTopLine),
      ...(sameRevision ? defined('scrollTop', view.editorScrollTop) : {}),
      ...(view.previewScrollTop === undefined
        ? {}
        : {
            preview: {
              anchor: view.previewAnchor ?? 0,
              offset: view.previewOffset ?? 0,
              scrollTop: view.previewScrollTop,
            },
          }),
    };
    return view;
  };
  useEffect(() => {
    let alive = true;
    setLoad({ kind: 'loading' });
    void (async () => {
      try {
        // Local recovery drafts are scoped to the connected server's identity,
        // read once per mount: the connection shell remounts this surface on
        // every switch, and a second load would race the reader's first keys.
        const serverKey =
          (await window.agentico.getConnectionStatus()).serverKey ?? DEFAULT_RUNTIME_ID;
        const next = await window.agentico.openReview({ featureId });
        if (!alive) return;
        const lookup = { runtimeId: serverKey, featureId, reviewId: next.reviewId };
        // Any other review of this feature still held here has closed.
        edits.markReviewsClosed(serverKey, featureId, next.reviewId);
        // The latest in-memory edit wins over a disk read that may be stale;
        // otherwise read only after this review's queued disk work settles,
        // and never show a copy this session already retired.
        const memory = edits.latest(lookup);
        let local: {
          key: ReviewDraftKey;
          text: string;
          fromDisk: boolean;
          keptAgainst: string | null;
          originBase: string | null;
        } | null =
          memory === null
            ? null
            : {
                key: memory.key,
                text: memory.text,
                fromDisk: false,
                keptAgainst: memory.keptAgainst,
                originBase: memory.originBase,
              };
        if (local === null) {
          await edits.settled(lookup);
          const disk = await window.agentico.loadLocalReviewDraft(lookup);
          if (!alive) return;
          if (disk !== null) {
            const key = {
              runtimeId: disk.runtimeId,
              featureId: disk.featureId,
              reviewId: disk.reviewId,
              baseDraftRevision: disk.baseDraftRevision,
            };
            if (!edits.isRetired(key)) {
              edits.adoptDiskCopy(key, disk.text);
              local = { key, text: disk.text, fromDisk: true, keptAgainst: null, originBase: null };
            }
          }
        }
        const priorRead = recallRead(serverKey, next);
        runtimeRef.current = serverKey;
        setRuntimeId(serverKey);
        adoptBase(next.text);
        setLoad({ kind: 'ready' });
        if (local === null) {
          adoptSession(next);
          latestText(next.text);
          const view = recallView(serverKey, next, next.draftRevision, openingView(false), true);
          if (view !== null && view.draftRevision !== next.draftRevision) {
            // The saved document changed since it was last read here.
            setChanged({
              prior:
                priorRead !== null && priorRead.revision === view.draftRevision
                  ? priorRead.text
                  : null,
            });
            setStatus(
              'This document changed since you last read it. You are at the nearest passage.',
            );
            return;
          }
          setStatus('Server draft loaded.');
          return;
        }
        latestText(local.text);
        adoptRecovered(local.fromDisk);
        recallView(serverKey, next, local.key.baseDraftRevision, openingView(true), false);
        if (local.key.baseDraftRevision !== next.draftRevision) {
          adoptSession(next, local.key);
          if (local.keptAgainst === next.draftRevision) {
            // Keep mine still stands against this revision: edit on, and the
            // first Save confirms the overwrite.
            adoptKeptMine(next.draftRevision);
            setStatus('Your text is kept against the newer server draft. Saving replaces it.');
            return;
          }
          // A newly discovered stale draft is compared first.
          adoptConflict({
            current: next,
            localKey: local.key,
            base:
              local.originBase !== null
                ? { text: local.originBase }
                : { unavailable: local.fromDisk ? BASE_UNAVAILABLE_RECOVERED : BASE_UNAVAILABLE },
          });
          setComparing(true);
          setStatus(
            local.keptAgainst !== null
              ? 'The server draft changed again. Compare before you continue.'
              : local.fromDisk
                ? 'Recovered draft needs reconciliation with a newer server draft.'
                : 'Your unsaved draft needs reconciliation with a newer server draft.',
          );
          return;
        }
        adoptSession(next);
        setStatus(local.fromDisk ? 'Recovered unsaved draft loaded.' : 'Unsaved changes restored.');
      } catch (error) {
        if (!alive) return;
        const parsed = parseIpcError(error);
        setLoad({ kind: 'failed', error: parsed, closed: reviewIsClosed(parsed) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [featureId, loadAttempt]);
  // Every edit invalidates the last answer at once; only the latest response
  // for exactly the text on screen and the reviewed revision counts.
  useEffect(() => {
    if (session === null) return;
    setValidation({ kind: 'pending' });
    let active = true;
    const requested = text;
    const timer = window.setTimeout(() => {
      void window.agentico
        .validateReview({ featureId, reviewId: session.reviewId, text: requested })
        .then((result) => {
          if (!active || textRef.current !== requested || sessionRef.current !== session) return;
          setValidation({ kind: 'done', result });
        })
        .catch((error: unknown) => {
          if (!active || textRef.current !== requested) return;
          // A failed check reads as a failure, never as a pending one.
          setValidation({ kind: 'failed', error: parseIpcError(error) });
        });
    }, VALIDATION_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [featureId, session, text, validationAttempt]);

  // Settled outcomes only, so typing is never interrupted by announcements.
  useEffect(() => {
    if (validation.kind === 'pending') return;
    if (validation.kind === 'failed') {
      setAnnouncement('The draft could not be checked.');
      return;
    }
    const result = validation.result;
    setAnnouncement(
      !result.applicable || result.valid
        ? 'No issues found in the draft.'
        : result.findings.length === 1
          ? 'The draft has 1 issue.'
          : `The draft has ${result.findings.length} issues.`,
    );
  }, [validation]);

  const dirty = session !== null && text !== baseText;
  const decisionHold = decision?.kind === 'pending' || decision?.kind === 'unverified';
  const gate = reviewGate({
    dirty,
    mutating: mutating || saving || decisionHold || decision?.kind === 'accepted',
    conflict: conflict !== null,
    comparing: comparing || reading !== null,
    unverified: unverified || decision?.kind === 'unverified',
    canIterate: session?.canIterate ?? false,
    savedRevision: session?.draftRevision ?? '',
    validation,
  });
  const gateRef = useRef(gate);
  gateRef.current = gate;
  /**
   * Moves `later` text onto `saved`'s key, then retires `oldKey` by its exact
   * identity, so later edits are protected before the old copy goes.
   */
  const moveLocalCopy = async (
    saved: ReviewSession,
    later: string,
    oldKey: ReviewDraftKey,
    failureCaption: string,
  ): Promise<void> => {
    const nextKey = reviewKey(runtimeRef.current, saved);
    const unsaved = later !== baseTextRef.current;
    if (unsaved) {
      edits.edit(nextKey, later, editContext(saved));
      void edits.flush(nextKey);
    }
    // An unchanged revision keeps the key: retire it only once nothing is unsaved.
    if (unsaved && reviewEditId(nextKey) === reviewEditId(oldKey)) return;
    await edits.retire(oldKey, { label: saved.artifactId, destinationFeatureId, failureCaption });
  };

  /** The original base for a comparison, or why it cannot be shown. A newer draft never stands in. */
  const baseOf = (): Conflict['base'] => {
    const key = keyRef.current;
    const memory = key === null ? null : edits.get(reviewEditId(key));
    if (memory?.originBase != null) return { text: memory.originBase };
    const current = sessionRef.current;
    if (key !== null && current !== null && key.baseDraftRevision === current.draftRevision) {
      return { text: baseTextRef.current };
    }
    return { unavailable: recoveredRef.current ? BASE_UNAVAILABLE_RECOVERED : BASE_UNAVAILABLE };
  };

  const saveSucceeded = async (
    saved: ReviewSession,
    submitted: string,
    submittedKey: ReviewDraftKey,
  ): Promise<void> => {
    adoptSession(saved);
    adoptBase(submitted);
    adoptKeptMine(null);
    adoptConflict(null);
    adoptRecovered(false);
    const later = textRef.current;
    setStatus(
      later === submitted
        ? 'Saved to the server.'
        : 'Saved what you submitted. Your later edits are not saved yet.',
    );
    await moveLocalCopy(
      saved,
      later,
      submittedKey,
      'Saved, but the local recovery copy could not be removed.',
    );
  };

  /**
   * After a write whose reply was lost, reads the server's draft before any
   * other write is offered: the save landed, it did not, or a different
   * draft is there now.
   */
  const checkUncertainSave = async (
    submitted: string,
    baseRevision: string,
    submittedKey: ReviewDraftKey,
    original: CanonicalError,
  ): Promise<void> => {
    setUnverified(true);
    setStatus('The save may not have finished. Checking the server draft…');
    try {
      const current = await window.agentico.readReview({ featureId });
      if (!aliveRef.current) return;
      setUnverified(false);
      if (current.reviewId !== submittedKey.reviewId) {
        setStatus('This review is no longer open. Your text stays on this computer.');
        return;
      }
      if (current.text === submitted && current.draftRevision !== baseRevision) {
        await saveSucceeded(current, submitted, submittedKey);
        return;
      }
      if (current.draftRevision === baseRevision) {
        // Checked: nothing landed. The latest work stays here and on disk.
        setFailure(original, 'Save failed');
        return;
      }
      void edits.flush(submittedKey);
      adoptConflict({ current, localKey: submittedKey, base: baseOf() });
      setComparing(true);
      setStatus('The server has a different draft now. Choose how to continue.');
    } catch (error) {
      if (!aliveRef.current) return;
      setFailure(parseIpcError(error), 'Couldn’t check whether the save finished', {
        label: 'Check again',
        onAction: () => void checkUncertainSave(submitted, baseRevision, submittedKey, original),
      });
    }
  };

  /**
   * Saves exactly `submitted` against `baseRevision`. Typing continues
   * meanwhile: later edits stay unsaved against the confirmed revision and
   * keep their caret (no editor remount). A conflict or unexpected returned
   * text keeps the local text for comparison; nothing is ever merged,
   * repeated or silently overwritten.
   */
  const writeDraft = async (submitted: string, baseRevision: string): Promise<void> => {
    const current = sessionRef.current;
    const submittedKey = keyRef.current;
    if (current === null || submittedKey === null || inFlightRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setStatus('Saving draft…');
    const next = await (async (): Promise<(() => Promise<void>) | null> => {
      try {
        const result = await window.agentico.saveReview({
          featureId,
          reviewId: current.reviewId,
          baseRevision,
          text: submitted,
        });
        if (!aliveRef.current) return null;
        if (result.type === 'conflict') {
          void edits.flush(submittedKey);
          return () => compareWithServer(baseOf());
        }
        const saved = result.session;
        if (saved.text !== submitted) {
          void edits.flush(submittedKey);
          adoptConflict({ current: saved, localKey: submittedKey, base: baseOf() });
          setComparing(true);
          setStatus(
            'The server saved different text than you sent. Choose how to continue — nothing else has been written.',
          );
          return null;
        }
        await saveSucceeded(saved, submitted, submittedKey);
      } catch (error) {
        if (!aliveRef.current) return null;
        const parsed = parseIpcError(error);
        if (replyIsUncertain(parsed)) {
          return () => checkUncertainSave(submitted, baseRevision, submittedKey, parsed);
        }
        // The latest work stays here and in the recovery copy.
        setFailure(parsed, 'Save failed');
      } finally {
        inFlightRef.current = false;
        if (aliveRef.current) setSaving(false);
      }
      return null;
    })();
    if (next !== null) await next();
  };

  /** Save draft and Command/Ctrl+S: one guarded action. */
  const requestSave = (): void => {
    const current = sessionRef.current;
    if (current === null || !gateRef.current.save.enabled || inFlightRef.current) return;
    if (composingRef.current || blockingOverlayOpen(frameRef.current)) return;
    if (confirmationRef.current !== null) return;
    if (keptMineRef.current !== null) {
      // The first save after Keep mine replaces a newer server draft.
      setConfirmation({
        kind: 'overwrite',
        fingerprint: fingerprint(current.draftRevision, textRef.current),
        lostText: current.text,
      });
      return;
    }
    void writeDraft(textRef.current, current.draftRevision);
  };

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 's') {
        return;
      }
      // Another dialog owns the keyboard; it decides what the shortcut does.
      if (blockingOverlayOpen(frameRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || event.isComposing) return;
      requestSave();
    };
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  });
  /**
   * Opens the comparison with the server's current draft through the
   * non-mutating read; the local side is always the latest text, even if
   * typing continued while the read was out.
   */
  const compareWithServer = async (base: Conflict['base']): Promise<void> => {
    const localKey = keyRef.current;
    if (sessionRef.current === null || localKey === null) return;
    setComparing(true);
    setRefresh({ kind: 'loading' });
    setStatus('Loading the current server draft…');
    try {
      const current = await window.agentico.readReview({ featureId });
      if (!aliveRef.current) return;
      if (current.reviewId !== localKey.reviewId) {
        setComparing(false);
        setRefresh({ kind: 'idle' });
        setStatus('This review was replaced. Your text stays readable from the feature’s notices.');
        return;
      }
      adoptConflict({ current, localKey, base });
      setRefresh({ kind: 'idle' });
      setStatus('Choose how to continue. Nothing has been written.');
    } catch (error) {
      if (!aliveRef.current) return;
      // Local text stays safe; stale choices stay blocked until a read succeeds.
      setRefresh({ kind: 'failed', error: parseIpcError(error) });
      setStatus('');
    }
  };

  /** Shows replaced text in the editor at the nearest valid passage. */
  const replaceEditorText = (next: string): void => {
    latestText(next);
    const memory = viewRef.current;
    if (memory.selection !== undefined && !selectionFits(next, memory.selection)) {
      const { selection: _dropped, ...rest } = memory;
      viewRef.current = rest;
    }
    setEditorKey((key) => key + 1);
  };

  /** Uses the verified server draft and retires exactly the local copy. Writes nothing remotely. */
  const takeServer = (current: ReviewSession, localKey: ReviewDraftKey): void => {
    adoptSession(current);
    adoptBase(current.text);
    replaceEditorText(current.text);
    adoptRecovered(false);
    adoptKeptMine(null);
    adoptConflict(null);
    setComparing(false);
    setStatus('Using the current server draft. Nothing was written to the server.');
    void edits.retire(localKey, {
      label: current.artifactId,
      destinationFeatureId,
      failureCaption: 'Using the server draft, but your local copy could not be removed.',
    });
  };

  /**
   * Keeps the local text editable against the compared server revision
   * without writing remotely. The copy stays under its original base, so a
   * full restart before saving compares again; within the session the
   * choice is remembered.
   */
  const keepMine = (): void => {
    const standing = conflictRef.current;
    if (standing === null) return;
    if (standing.current.draftRevision === standing.localKey.baseDraftRevision) {
      // Nothing newer on the server: simply back to the draft.
      adoptConflict(null);
      setComparing(false);
      setStatus('');
      return;
    }
    const local = textRef.current;
    adoptBase(standing.current.text);
    adoptSession(standing.current, standing.localKey);
    edits.edit(standing.localKey, local, editContext(standing.current));
    edits.keepAgainst(standing.localKey, standing.current.draftRevision);
    adoptKeptMine(standing.current.draftRevision);
    adoptConflict(null);
    setComparing(false);
    setStatus('Your text is ready to edit against the current server draft. Nothing was written.');
  };

  /** Saves the displayed local text against the compared revision, once. */
  const replaceServer = async (snapshot: string): Promise<void> => {
    const standing = conflictRef.current;
    if (standing === null || inFlightRef.current) return;
    inFlightRef.current = true;
    setMutating(true);
    setStatus('Replacing the server draft…');
    const next = await (async (): Promise<(() => Promise<void>) | null> => {
      try {
        const result = await window.agentico.saveReview({
          featureId,
          reviewId: standing.current.reviewId,
          baseRevision: standing.current.draftRevision,
          text: snapshot,
        });
        if (!aliveRef.current) return null;
        if (result.type === 'conflict') {
          // A second conflict refreshes the comparison and asks again.
          return async () => {
            await compareWithServer(standing.base);
            setStatus('The server draft changed again. Compare and choose again.');
          };
        }
        if (result.session.text !== snapshot) {
          adoptConflict({ ...standing, current: result.session });
          setStatus('The server saved different text than you sent. Choose how to continue.');
          return null;
        }
        adoptSession(result.session);
        adoptBase(snapshot);
        adoptKeptMine(null);
        adoptConflict(null);
        adoptRecovered(false);
        setComparing(false);
        setStatus('Your text replaced the server draft. It is saved and still needs a decision.');
        await moveLocalCopy(
          result.session,
          textRef.current,
          standing.localKey,
          'Replaced the server draft, but the local recovery copy could not be removed.',
        );
      } catch (error) {
        if (!aliveRef.current) return null;
        const parsed = parseIpcError(error);
        if (replyIsUncertain(parsed)) {
          return () =>
            checkUncertainSave(snapshot, standing.current.draftRevision, standing.localKey, parsed);
        }
        setFailure(parsed, 'Could not replace the server draft');
      } finally {
        inFlightRef.current = false;
        if (aliveRef.current) setMutating(false);
      }
      return null;
    })();
    if (next !== null) await next();
  };

  const cancelComparison = (): void => {
    const standing = conflictRef.current;
    setComparing(false);
    setRefresh({ kind: 'idle' });
    if (
      standing === null ||
      standing.current.draftRevision === standing.localKey.baseDraftRevision
    ) {
      // A voluntary look with nothing newer: simply back to the draft.
      adoptConflict(null);
      setStatus('');
      return;
    }
    setStatus('Your text is unchanged. Compare again before you save or decide.');
  };

  /** Drops the recovered text for the verified server draft. Writes nothing remotely. */
  const discardRecovered = (): void => {
    const current = sessionRef.current;
    const key = keyRef.current;
    if (current === null || key === null) return;
    const serverDraft = conflictRef.current?.current ?? current;
    adoptSession(serverDraft);
    adoptBase(serverDraft.text);
    replaceEditorText(serverDraft.text);
    adoptRecovered(false);
    adoptKeptMine(null);
    adoptConflict(null);
    setComparing(false);
    setStatus('Recovered local draft discarded.');
    void edits.retire(key, {
      label: current.artifactId,
      destinationFeatureId,
      failureCaption: 'Discarded, but the recovered draft could not be removed from disk.',
    });
  };

  // Consent belongs to the exact texts it was given for: any change closes it.
  const consentNow =
    confirmation === null || session === null
      ? null
      : confirmation.kind === 'resend'
        ? fingerprint(session.draftRevision, '')
        : confirmation.kind === 'overwrite'
          ? fingerprint(session.draftRevision, text)
          : fingerprint(conflict?.current.draftRevision ?? session.draftRevision, text);
  useEffect(() => {
    if (confirmation === null || consentNow === null) return;
    if (consentNow !== confirmation.fingerprint) {
      setConfirmation(null);
      setStatus('The text changed, so nothing was done. Choose again.');
    }
  }, [confirmation, consentNow]);

  const onConfirmed = (confirmed: Confirmation): void => {
    setConfirmation(null);
    switch (confirmed.kind) {
      case 'discard':
        discardRecovered();
        return;
      case 'take-server': {
        const standing = conflictRef.current;
        if (standing !== null) takeServer(standing.current, standing.localKey);
        return;
      }
      case 'replace':
        void replaceServer(confirmed.snapshot);
        return;
      case 'overwrite': {
        const current = sessionRef.current;
        if (current !== null) void writeDraft(textRef.current, current.draftRevision);
        return;
      }
      case 'resend':
        setDecision(null);
        void decide(confirmed.decision, true);
        return;
    }
  };
  /** A recorded decision: announce it once, retire the copy, refresh the owner. */
  const settleDecision = async (message: string): Promise<void> => {
    const decided = sessionRef.current;
    const key = keyRef.current;
    setDecision({ kind: 'accepted', message, refreshFailed: false });
    setStatus(message);
    onDecided?.(message);
    if (decided !== null && key !== null) {
      // The decision stands; a failed removal stays a retryable local problem.
      void edits.retire(key, {
        label: decided.artifactId,
        destinationFeatureId,
        failureCaption: 'The review was decided, but the local recovery copy could not be removed.',
      });
    }
    try {
      await onResolved();
    } catch {
      if (!aliveRef.current) return;
      setDecision({ kind: 'accepted', message, refreshFailed: true });
    }
  };

  /** After a lost decision reply: is the same review still waiting? Never replays. */
  const verifyDecision = async (pending: Decision): Promise<void> => {
    const decided = sessionRef.current;
    setDecision({ kind: 'unverified', decision: pending });
    setStatus('The reply was lost, so the decision may or may not have been recorded. Checking…');
    try {
      const current = await window.agentico.readReview({ featureId });
      if (!aliveRef.current) return;
      if (decided !== null && current.reviewId === decided.reviewId) {
        setDecision({ kind: 'resend', decision: pending });
        setStatus(
          'The review is still waiting, so the decision was not recorded. You can decide again.',
        );
        return;
      }
      await settleDecision('The review is no longer waiting, so the decision was recorded.');
    } catch (error) {
      if (!aliveRef.current) return;
      const parsed = parseIpcError(error);
      if (reviewIsClosed(parsed)) {
        await settleDecision('The review is no longer waiting, so the decision was recorded.');
        return;
      }
      setFailure(parsed, 'Couldn’t check the review’s status', {
        label: 'Check status',
        onAction: () => void verifyDecision(pending),
      });
    }
  };

  /** The saved revision changed under a decision: show both, then open the latest. */
  const showDecisionConflict = async (decided: ReviewSession): Promise<void> => {
    setStatus('The saved draft changed before your decision arrived. Loading the latest…');
    try {
      const latest = await window.agentico.readReview({ featureId });
      if (!aliveRef.current) return;
      setUnverified(false);
      setReading({
        title: 'The draft changed before your decision',
        eyebrow: 'Nothing was decided',
        intro:
          'Your decision was for the version on the left. The server now has the version on the right. Open the latest and decide again.',
        leftLabel: 'Version you decided on',
        rightLabel: 'Latest server draft',
        left: decided.text,
        right: latest.text,
        choices: [
          {
            label: 'Open the latest',
            description: 'Shows the latest server draft. You decide again from there.',
            tone: 'primary',
            onChoose: () => {
              const key = keyRef.current;
              setReading(null);
              if (latest.reviewId !== decided.reviewId) {
                setLoadAttempt((attempt) => attempt + 1);
                return;
              }
              adoptSession(latest);
              adoptBase(latest.text);
              replaceEditorText(latest.text);
              setStatus('The latest server draft is open. Decide again when ready.');
              if (key !== null && key.baseDraftRevision !== latest.draftRevision) {
                void edits.retire(key, { label: latest.artifactId, destinationFeatureId });
              }
            },
          },
        ],
      });
      setStatus('Nothing was decided. Compare, then open the latest.');
    } catch (error) {
      if (!aliveRef.current) return;
      setUnverified(true);
      setFailure(parseIpcError(error), 'Couldn’t load the latest draft', {
        label: 'Load the latest',
        onAction: () => void showDecisionConflict(decided),
      });
    }
  };

  /** Iterate or Approve: once, for the intended owner, review and revision. Never saves. */
  async function decide(choice: Decision, resend = false): Promise<void> {
    const current = sessionRef.current;
    if (current === null || inFlightRef.current) return;
    if (!resend) {
      const allowed = choice === 'proceed' ? gateRef.current.approve : gateRef.current.iterate;
      if (!allowed.enabled) return;
      if (decisionRef.current?.kind === 'resend') {
        setConfirmation({
          kind: 'resend',
          fingerprint: fingerprint(current.draftRevision, ''),
          decision: choice,
        });
        return;
      }
    }
    inFlightRef.current = true;
    setDecision({ kind: 'pending', decision: choice });
    setStatus(choice === 'proceed' ? 'Approving review…' : 'Sending back for iteration…');
    const next = await (async (): Promise<(() => Promise<void>) | null> => {
      try {
        const result = await window.agentico.decideReview({
          featureId,
          reviewId: current.reviewId,
          baseRevision: current.draftRevision,
          decision: choice,
        });
        if (!aliveRef.current) return null;
        if (result.type === 'conflict') {
          setDecision(null);
          return () => showDecisionConflict(current);
        }
        return () => settleDecision(result.result);
      } catch (error) {
        if (!aliveRef.current) return null;
        const parsed = parseIpcError(error);
        if (replyIsUncertain(parsed)) {
          return () => verifyDecision(choice);
        }
        // A definite refusal: editing comes back for the same, still-open review.
        setDecision(null);
        setFailure(parsed, choice === 'proceed' ? 'Approve was refused' : 'Iterate was refused');
      } finally {
        inFlightRef.current = false;
      }
      return null;
    })();
    if (next !== null) await next();
  }
  const decisionRef = useRef(decision);
  decisionRef.current = decision;
  // While a decision is out the text is read-only; scrolling, selection and
  // Copy stay available.
  const readOnly = decisionHold || decision?.kind === 'accepted' || load.kind !== 'ready';

  const noticeSlot: ReactNode =
    noticeError !== null ? (
      <ErrorSurface
        error={noticeError.error}
        variant="compact"
        {...defined('caption', noticeError.caption)}
        {...defined('localAction', noticeError.action)}
      />
    ) : (
      <p role="status">{notice}</p>
    );

  if (load.kind !== 'ready' || session === null) {
    return (
      <section
        ref={frameRef}
        className="review-doc"
        aria-label="Review editor"
        data-state={load.kind}
      >
        {load.kind === 'failed' ? (
          <div className="review-doc__unavailable">
            {load.closed ? (
              <>
                <h3 id={REVIEW_HEADING_ID} tabIndex={-1}>
                  This review is no longer open
                </h3>
                <p>
                  It was decided or replaced. Any unsaved text stays readable from the feature’s
                  notices.
                </p>
              </>
            ) : (
              <ErrorSurface
                error={load.error}
                variant="compact"
                caption="The review couldn’t be loaded"
                localAction={{ label: 'Retry', onAction: () => setLoadAttempt((n) => n + 1) }}
              />
            )}
          </div>
        ) : (
          <p role="status" className="review-doc__loading">
            Loading review…
          </p>
        )}
      </section>
    );
  }

  const validationFailure =
    validation.kind === 'failed' ? (
      <ErrorSurface
        key="validation"
        error={validation.error}
        variant="compact"
        caption="Draft validation failed"
        localAction={{
          label: 'Retry validation',
          onAction: () => setValidationAttempt((attempt) => attempt + 1),
        }}
      />
    ) : null;
  const copyProblems = edits
    .problems(runtimeId)
    .filter(
      (problem) => problem.key.featureId === featureId && problem.key.reviewId === session.reviewId,
    )
    .map((problem) => (
      <ErrorSurface
        key={problem.id}
        error={problem.error}
        variant="compact"
        caption={problem.caption ?? reviewProblemSentence(problem)}
        localAction={{ label: 'Retry', onAction: () => void edits.retry(problem.id) }}
      />
    ));
  const problems = validationFailure === null ? copyProblems : [validationFailure, ...copyProblems];

  const view = shownView(preferredView, canSplit, lastPane);
  const showsEditor = view === 'edit' || view === 'split';
  const showsPreview = view === 'preview' || view === 'split';
  const memory = viewRef.current;
  const editorView: MonacoBufferInitialView = {
    ...defined('selection', memory.selection),
    ...defined('topLine', memory.topLine),
    ...defined('scrollTop', memory.scrollTop),
  };

  const saveTone: SaveStateTone = saving
    ? 'saving'
    : recovered && dirty
      ? 'recovered'
      : dirty
        ? 'unsaved'
        : 'saved';
  const saveState = {
    saving: 'Saving draft…',
    recovered: 'Recovered unsaved draft',
    unsaved: 'Unsaved changes',
    saved: 'Saved draft',
  }[saveTone];
  const copies = !dirty
    ? 'Matches the server draft.'
    : keptMine !== null
      ? 'Kept against a newer server draft. Saving replaces it, after you confirm.'
      : copyProblems.length > 0
        ? 'Not on the server. The local recovery copy couldn’t be written.'
        : 'Not on the server yet. A local recovery copy is kept on this computer.';

  const tools = documentTools();
  function documentTools(): ReactNode[] {
    if (session === null) return [];
    const list: ReactNode[] = [];
    if (conflict !== null && !comparing) {
      list.push(
        <button
          className="review-doc__button"
          key="compare-stale"
          type="button"
          onClick={() => setComparing(true)}
        >
          Compare to server
        </button>,
      );
    } else if (recovered && conflict === null) {
      list.push(
        <button
          className="review-doc__button"
          key="compare"
          type="button"
          onClick={() => void compareWithServer(baseOf())}
          disabled={saving || mutating}
        >
          Compare to server
        </button>,
      );
    }
    if (recovered && dirty) {
      list.push(
        <button
          className="review-doc__button"
          key="discard"
          type="button"
          disabled={saving || mutating}
          onClick={() => {
            const target = conflictRef.current?.current ?? session;
            setConfirmation({
              kind: 'discard',
              fingerprint: fingerprint(target.draftRevision, textRef.current),
              lostText: textRef.current,
            });
          }}
        >
          Discard recovered draft
        </button>,
      );
    }
    if (changed?.prior != null && reading === null) {
      const prior = changed.prior;
      const latest = session.text;
      list.push(
        <button
          className="review-doc__button"
          key="changed"
          type="button"
          onClick={() =>
            setReading({
              title: 'What changed since you last read it',
              eyebrow: 'Read-only comparison',
              intro:
                'The left side is the version you last read here; the right side is the current server draft.',
              leftLabel: 'What you last read',
              rightLabel: 'Current server draft',
              left: prior,
              right: latest,
              choices: [
                {
                  label: 'Close comparison',
                  description: 'Returns to the document. Nothing changes.',
                  onChoose: () => setReading(null),
                },
              ],
            })
          }
        >
          Compare with what you read
        </button>,
      );
    }
    if (decision?.kind === 'accepted' && decision.refreshFailed) {
      const accepted = decision;
      list.push(
        <button
          className="review-doc__button"
          key="status"
          type="button"
          onClick={() => {
            setDecision({ ...accepted, refreshFailed: false });
            void onResolved().catch(() => setDecision({ ...accepted, refreshFailed: true }));
          }}
        >
          Check status
        </button>,
      );
    }
    return list;
  }

  function comparisonChoices(): ComparisonChoice[] {
    const standing = conflict;
    const unavailable = standing === null || refresh.kind !== 'idle' || mutating || saving;
    const identical = standing !== null && standing.current.text === textRef.current;
    const newer =
      standing !== null && standing.current.draftRevision !== standing.localKey.baseDraftRevision;
    return [
      {
        label: 'Take server draft',
        description:
          'Shows the server draft and removes your local text from this computer. Writes nothing.',
        disabled: unavailable,
        onChoose: () => {
          if (standing === null) return;
          if (identical) {
            takeServer(standing.current, standing.localKey);
            return;
          }
          setConfirmation({
            kind: 'take-server',
            fingerprint: fingerprint(standing.current.draftRevision, textRef.current),
            lostText: textRef.current,
          });
        },
      },
      {
        label: 'Keep mine',
        description:
          'Keeps editing your text against this server draft. Writes nothing until you save.',
        disabled: unavailable,
        onChoose: keepMine,
      },
      {
        label: 'Replace server',
        description: 'Saves your text over the server draft, after you confirm. Decide separately.',
        tone: 'danger',
        disabled: unavailable,
        onChoose: () => {
          if (standing === null) return;
          const snapshot = textRef.current;
          if (identical) {
            void replaceServer(snapshot);
            return;
          }
          setConfirmation({
            kind: 'replace',
            fingerprint: fingerprint(standing.current.draftRevision, snapshot),
            lostText: standing.current.text,
            snapshot,
          });
        },
      },
      {
        label: 'Cancel',
        description: newer
          ? 'Returns to your text. Save, Iterate and Approve stay blocked until you choose.'
          : 'Returns to your draft. Nothing changes.',
        disabled: mutating || saving,
        onChoose: cancelComparison,
      },
    ];
  }

  const comparison =
    reading !== null ? (
      <ReviewComparison
        ariaLabel="Compare drafts"
        title={reading.title}
        eyebrow={reading.eyebrow}
        intro={reading.intro}
        serverLabel={reading.leftLabel}
        otherLabel={reading.rightLabel}
        serverText={reading.left}
        otherText={reading.right}
        status={noticeSlot}
        choices={reading.choices}
        choicesLabel="Continue"
      />
    ) : comparing ? (
      <ReviewComparison
        ariaLabel="Reconcile stale review draft"
        title="Compare drafts"
        eyebrow={`${session.artifactId} · no automatic merge`}
        intro="The current server draft is on the left and your local text on the right. Nothing is written until you choose."
        serverLabel="Current server draft"
        otherLabel="Your local draft"
        serverText={conflict?.current.text ?? ''}
        otherText={text}
        {...defined('base', conflict?.base)}
        status={
          refresh.kind === 'failed' ? (
            <ErrorSurface
              error={refresh.error}
              variant="compact"
              caption="Couldn’t load the current server draft. Your text is safe here."
              localAction={{ label: 'Retry', onAction: () => void compareWithServer(baseOf()) }}
            />
          ) : (
            noticeSlot
          )
        }
        choices={comparisonChoices()}
      />
    ) : null;

  const identity = [
    reviewKindLabel(session.reviewMode),
    `for ${session.targetPhase}`,
    `Run ${session.runNumber}`,
    ...(ownerLabel === undefined ? [] : [ownerLabel]),
  ].join(' · ');

  return (
    <section
      ref={frameRef}
      className="review-doc"
      aria-label="Review editor"
      data-view={view}
      data-comparing={comparison !== null}
    >
      <header className="review-doc__head">
        <div className="review-doc__identity">
          <p className="review-doc__kind">{identity}</p>
          <h3 id={REVIEW_HEADING_ID} tabIndex={-1}>
            {session.artifactId}
          </h3>
        </div>
        {comparison === null ? (
          <div className="review-doc__views" role="group" aria-label="Review view">
            <button
              className="review-doc__button"
              type="button"
              onClick={() => chooseView('edit')}
              aria-pressed={view === 'edit'}
            >
              Edit
            </button>
            <button
              className="review-doc__button"
              type="button"
              onClick={() => chooseView('preview')}
              aria-pressed={view === 'preview'}
            >
              Preview
            </button>
            {canSplit ? (
              <button
                className="review-doc__button"
                type="button"
                onClick={() => chooseView('split')}
                aria-pressed={view === 'split'}
              >
                Split
              </button>
            ) : null}
          </div>
        ) : null}
        {showsEditor && comparison === null ? (
          <p className="review-doc__hint">
            <kbd>Esc</kbd> leaves the editor
          </p>
        ) : null}
      </header>
      <div ref={bodyRef} className="review-doc__body" data-view={view} hidden={comparison !== null}>
        {editorWanted || showsEditor ? (
          <div
            className="review-doc__pane review-doc__pane--edit"
            role="region"
            aria-label="Editor"
            hidden={!showsEditor}
            onFocus={() => setLastPane('edit')}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(event) => {
              // Escape belongs to the editor's own widgets and selections first.
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              if (event.nativeEvent.isComposing || composingRef.current) return;
              event.preventDefault();
              document.getElementById(REVIEW_STATUS_ID)?.focus();
            }}
          >
            <MonacoBuffer
              key={editorKey}
              id={REVIEW_EDITOR_ID}
              defaultValue={text}
              language="markdown"
              theme={theme}
              readOnly={readOnly}
              ariaLabel="Review draft"
              className="review-doc__editor"
              initialView={editorView}
              onViewChange={onEditorView}
              onChange={onEdit}
              handleRef={editorHandle}
            />
          </div>
        ) : null}
        {showsPreview ? (
          <div
            className="review-doc__pane review-doc__pane--preview"
            role="region"
            aria-label="Preview"
          >
            <ReviewPreview
              id={REVIEW_PREVIEW_ID}
              text={text}
              initialPosition={memory.preview}
              onPosition={onPreviewPosition}
              onDeliberate={() => setLastPane('preview')}
              handleRef={previewHandle}
            />
          </div>
        ) : null}
      </div>
      <AlignOnReveal
        showsEditor={showsEditor}
        showsPreview={showsPreview}
        editor={editorHandle}
        preview={previewHandle}
        memory={viewRef}
        pendingAlign={pendingAlignRef}
      />
      {comparison}
      {comparison === null ? (
        <ReviewDecisionStrip
          saveState={saveState}
          saveTone={saveTone}
          copies={copies}
          gate={gate}
          validation={validation}
          problems={problems}
          notice={noticeSlot}
          tools={tools.length === 0 ? undefined : tools}
          onSave={requestSave}
          onIterate={() => void decide('iterate')}
          onApprove={() => void decide('proceed')}
        />
      ) : null}
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      {confirmation !== null ? (
        <ReviewConfirmation
          confirmation={confirmation}
          documentName={session.artifactId}
          savedText={session.text}
          onCancel={() => setConfirmation(null)}
          onConfirm={onConfirmed}
        />
      ) : null}
    </section>
  );
}
