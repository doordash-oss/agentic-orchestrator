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

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_RUNTIME_ID, ReviewViewSnapshotSchema } from '../../../shared/ipc';
import type {
  CanonicalError,
  ReviewDraftKey,
  ReviewSession,
  ReviewValidation,
  ReviewViewSnapshot,
  SessionViewSlot,
} from '../../../shared/ipc';
import {
  MonacoBuffer,
  MonacoDiff,
  useResolvedTheme,
  type MonacoBufferInitialView,
  type MonacoBufferView,
} from '../components/monaco';
import { ErrorSurface } from '../components/ErrorSurface';
import { FieldError } from '../components/FieldError';
import { useMediaQuery } from '../hooks';
import { useSessionNavigation } from '../navigation/sessionNavigation';
import { parseIpcError } from '../wizard/ipcError';
import { renderSanitizedMarkdown } from './sanitizedMarkdown';
import { defined } from '../../../shared/defined';
import { useReviewEdits, useReviewEditsVersion } from './reviewDraft/reviewEditSession';
import { reviewEditId } from './reviewDraft/reviewEditStore';
import { reviewProblemSentence } from './reviewDraft/ReviewDraftNotices';

type View = 'edit' | 'preview' | 'split';

/** The remembered-view slot holding a destination's review reading position. */
export const REVIEW_VIEW_SLOT: SessionViewSlot = 'reviewView';
/** Focus targets the pane restore can return to (the editor's host forwards focus). */
export const REVIEW_EDITOR_ID = 'review-draft-editor';
export const REVIEW_PREVIEW_ID = 'review-draft-preview';

/**
 * The single notice slot's two branches: plain progress/success text, or a
 * failure rendered as a compact ErrorSurface fed by a canonical error (with
 * an optional caption naming which operation failed). One slot, one visible
 * message at a time.
 */
interface NoticeFailure {
  error: CanonicalError;
  caption?: string;
}

interface ReconcileState {
  current: ReviewSession;
  localText: string;
  baseText: string | null;
  localKey: ReviewDraftKey;
}

interface PreviewPosition {
  anchor: number;
  offset: number;
  scrollTop: number;
}

/** The first visible block and how far past its top the preview is scrolled. */
function readPreviewPosition(node: HTMLElement): PreviewPosition {
  const scrollTop = node.scrollTop;
  const blocks = Array.from(node.children) as HTMLElement[];
  let anchor = Math.max(0, blocks.length - 1);
  for (const [index, block] of blocks.entries()) {
    if (block.offsetTop + block.offsetHeight > scrollTop) {
      anchor = index;
      break;
    }
  }
  return { anchor, offset: scrollTop - (blocks[anchor]?.offsetTop ?? 0), scrollTop };
}

function restorePreviewPosition(node: HTMLElement, position: PreviewPosition): void {
  const block = node.children[position.anchor] as HTMLElement | undefined;
  node.scrollTop =
    block === undefined ? position.scrollTop : Math.max(0, block.offsetTop + position.offset);
}

function MarkdownPreview({
  text,
  initialPosition,
  onPosition,
}: {
  text: string;
  initialPosition?: PreviewPosition | undefined;
  onPosition?(position: PreviewPosition): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const initialRef = useRef(initialPosition);
  const html = renderSanitizedMarkdown(text);
  useLayoutEffect(() => {
    const node = ref.current;
    const position = initialRef.current;
    if (node !== null && position !== undefined) restorePreviewPosition(node, position);
  }, []);
  return (
    <div
      ref={ref}
      id={REVIEW_PREVIEW_ID}
      className="review-surface__preview"
      aria-label="Sanitized Markdown preview"
      // A scrollable reading region is reachable from the keyboard.
      tabIndex={0}
      onScroll={(event) => onPosition?.(readPreviewPosition(event.currentTarget))}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function reviewKey(
  runtimeId: string,
  session: ReviewSession,
  baseDraftRevision = session.draftRevision,
): ReviewDraftKey {
  return { runtimeId, featureId: session.featureId, reviewId: session.reviewId, baseDraftRevision };
}

interface ViewMemory {
  selection?: ReviewViewSnapshot['selection'];
  topLine?: number;
  scrollTop?: number;
  preview?: PreviewPosition;
}

export function ReviewSurface({
  featureId,
  destinationFeatureId = featureId,
  onResolved,
}: {
  /** The feature or child that owns the review. */
  featureId: string;
  /** The feature whose page shows this review (the parent for a child review). */
  destinationFeatureId?: string;
  onResolved(): Promise<void>;
}) {
  const [session, setSession] = useState<ReviewSession | null>(null);
  const [text, setText] = useState('');
  const [baseText, setBaseText] = useState('');
  const [runtimeId, setRuntimeId] = useState(DEFAULT_RUNTIME_ID);
  const [preferredView, setPreferredView] = useState<View>('edit');
  const [validation, setValidation] = useState<ReviewValidation | null>(null);
  const [validationError, setValidationError] = useState<CanonicalError | null>(null);
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [notice, setNotice] = useState('Loading review…');
  const [noticeError, setNoticeError] = useState<NoticeFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const [recoveredKey, setRecoveredKey] = useState<ReviewDraftKey | null>(null);
  const [reconcile, setReconcile] = useState<ReconcileState | null>(null);
  const isNarrow = useMediaQuery('(max-width: 900px)');
  const theme = useResolvedTheme();
  const [editorKey, setEditorKey] = useState(0);
  const navigation = useSessionNavigation();
  const edits = useReviewEdits();
  useReviewEditsVersion(edits);

  // Mirrors read synchronously by edit capture, Save and departure, which can
  // run between renders or after this surface is gone.
  const textRef = useRef('');
  const baseTextRef = useRef('');
  const sessionRef = useRef<ReviewSession | null>(null);
  const keyRef = useRef<ReviewDraftKey | null>(null);
  const reconcileRef = useRef<ReconcileState | null>(null);
  const runtimeRef = useRef(DEFAULT_RUNTIME_ID);
  const viewRef = useRef<ViewMemory>({});
  const preferredViewRef = useRef<View>('edit');

  const latestText = (next: string): void => {
    textRef.current = next;
    setText(next);
  };
  const adoptBase = (next: string): void => {
    baseTextRef.current = next;
    setBaseText(next);
  };
  /** The session and the exact key its edits are captured under. */
  const adoptSession = (next: ReviewSession): void => {
    sessionRef.current = next;
    keyRef.current = reviewKey(runtimeRef.current, next);
    setSession(next);
  };
  const adoptReconcile = (next: ReconcileState | null): void => {
    reconcileRef.current = next;
    setReconcile(next);
  };
  const editContext = (current: ReviewSession) => ({
    label: current.artifactId,
    baseText: baseTextRef.current,
    destinationFeatureId,
  });

  const setStatus = (text: string): void => {
    setNoticeError(null);
    setNotice(text);
  };
  const setFailure = (error: CanonicalError, caption?: string): void => {
    setNotice('');
    setNoticeError(caption === undefined ? { error } : { error, caption });
  };
  const noticeSlot =
    noticeError !== null ? (
      <ErrorSurface
        error={noticeError.error}
        variant="compact"
        {...defined('caption', noticeError.caption)}
      />
    ) : (
      <p role="status">{notice}</p>
    );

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

  const chooseView = (next: View): void => {
    preferredViewRef.current = next;
    setPreferredView(next);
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
    const key = keyRef.current;
    const current = sessionRef.current;
    if (key === null || current === null || reconcileRef.current !== null) return;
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

  /** Puts back this review's remembered view when it matches the revision being edited. */
  const recallView = (serverKey: string, next: ReviewSession, revision: string): void => {
    const remembered = ReviewViewSnapshotSchema.safeParse(
      navigation.recallView(serverKey, destination, REVIEW_VIEW_SLOT),
    );
    if (!remembered.success) return;
    const view = remembered.data;
    if (
      view.featureId !== featureId ||
      view.reviewId !== next.reviewId ||
      view.draftRevision !== revision
    ) {
      return;
    }
    preferredViewRef.current = view.view;
    setPreferredView(view.view);
    viewRef.current = {
      ...defined('selection', view.selection),
      ...defined('topLine', view.editorTopLine),
      ...defined('scrollTop', view.editorScrollTop),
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
  };

  useEffect(() => {
    let alive = true;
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
        let local: { key: ReviewDraftKey; text: string; fromDisk: boolean } | null =
          memory === null ? null : { key: memory.key, text: memory.text, fromDisk: false };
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
              local = { key, text: disk.text, fromDisk: true };
            }
          }
        }
        runtimeRef.current = serverKey;
        setRuntimeId(serverKey);
        adoptSession(next);
        adoptBase(next.text);
        recallView(serverKey, next, local?.key.baseDraftRevision ?? next.draftRevision);
        if (local === null) {
          latestText(next.text);
          setStatus('Server draft loaded.');
          return;
        }
        latestText(local.text);
        if (local.fromDisk) {
          setRecovered(true);
          setRecoveredKey(local.key);
        }
        if (local.key.baseDraftRevision !== next.draftRevision) {
          setStatus(
            local.fromDisk
              ? 'Recovered draft needs reconciliation with a newer server draft.'
              : 'Your unsaved draft needs reconciliation with a newer server draft.',
          );
          adoptReconcile({
            current: next,
            localText: local.text,
            baseText: null,
            localKey: local.key,
          });
          return;
        }
        setStatus(local.fromDisk ? 'Recovered unsaved draft loaded.' : 'Unsaved changes restored.');
      } catch (error) {
        if (alive) setFailure(parseIpcError(error));
      }
    })();
    return () => {
      alive = false;
    };
  }, [featureId]);

  useEffect(() => {
    if (session === null) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void window.agentico
        .validateReview({ featureId, reviewId: session.reviewId, text })
        .then((result) => {
          if (!active) return;
          setValidation(result);
          setValidationError(null);
        })
        .catch((error: unknown) => {
          // A failed check reads as a failure, never as a pending one.
          if (!active) return;
          setValidation(null);
          setValidationError(parseIpcError(error));
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [featureId, session, text, validationAttempt]);

  const dirty = session !== null && text !== baseText;

  /**
   * Captures `localText` under the current revision's key first, so later
   * edits are protected before the old copy is retired by its exact key.
   */
  const moveLocalCopy = async (
    current: ReviewSession,
    localText: string,
    oldKey: ReviewDraftKey,
    failureCaption: string,
  ): Promise<void> => {
    const nextKey = reviewKey(runtimeRef.current, current);
    const unsaved = localText !== baseTextRef.current;
    if (unsaved) {
      edits.edit(nextKey, localText, editContext(current));
      void edits.flush(nextKey);
    }
    // An unchanged revision keeps the key: retire it only once nothing is unsaved.
    if (unsaved && reviewEditId(nextKey) === reviewEditId(oldKey)) return;
    await edits.retire(oldKey, { label: current.artifactId, destinationFeatureId, failureCaption });
  };

  const startReconcile = async (
    localText: string,
    localKey: ReviewDraftKey,
    baseOverride?: string | null,
  ) => {
    if (sessionRef.current === null) return;
    setBusy(true);
    setStatus('Loading the current server draft…');
    try {
      const current = await window.agentico.readReview({ featureId });
      adoptReconcile({
        current,
        localText,
        baseText: baseOverride !== undefined ? baseOverride : baseTextRef.current,
        localKey,
      });
      setStatus('Choose how to reconcile the two drafts. Nothing has been written.');
    } catch (error) {
      setFailure(parseIpcError(error), 'Could not load the current draft');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Saves exactly the submitted snapshot. Typing continues meanwhile: edits
   * made during the request stay unsaved against the confirmed revision and
   * keep their caret (no editor remount). A conflict or unexpected returned
   * text keeps the local text and asks for an explicit choice.
   */
  const save = async () => {
    const current = sessionRef.current;
    const submittedKey = keyRef.current;
    if (current === null || submittedKey === null || busy) return;
    const submitted = textRef.current;
    const baseBefore = baseTextRef.current;
    setBusy(true);
    setStatus('Saving draft…');
    try {
      const result = await window.agentico.saveReview({
        featureId,
        reviewId: current.reviewId,
        baseRevision: current.draftRevision,
        text: submitted,
      });
      if (result.type === 'conflict') {
        void edits.flush(submittedKey);
        await startReconcile(textRef.current, submittedKey);
        return;
      }
      const saved = result.session;
      if (saved.text !== submitted) {
        void edits.flush(submittedKey);
        adoptReconcile({
          current: saved,
          localText: textRef.current,
          baseText: baseBefore,
          localKey: submittedKey,
        });
        setStatus(
          'The server saved different text than you sent. Choose how to reconcile — nothing else has been written.',
        );
        return;
      }
      adoptSession(saved);
      adoptBase(submitted);
      setRecovered(false);
      setRecoveredKey(null);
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
    } catch (error) {
      setFailure(parseIpcError(error), 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && dirty) {
        event.preventDefault();
        event.stopPropagation();
        void save();
      }
    };
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  });

  if (session === null)
    return (
      <section className="review-surface" aria-label="Review editor">
        {noticeSlot}
      </section>
    );

  const problems = edits
    .problems(runtimeId)
    .filter(
      (problem) => problem.key.featureId === featureId && problem.key.reviewId === session.reviewId,
    );
  const problemSlot =
    problems.length === 0 ? null : (
      <div className="review-surface__validation-failure">
        {problems.map((problem) => (
          <ErrorSurface
            key={problem.id}
            error={problem.error}
            variant="compact"
            caption={problem.caption ?? reviewProblemSentence(problem)}
            localAction={{ label: 'Retry', onAction: () => void edits.retry(problem.id) }}
          />
        ))}
      </div>
    );

  const proceedBlocked =
    validation === null ||
    (validation.applicable && (!validation.valid || validation.revision !== session.draftRevision));
  const proceedDisabledReason =
    validation !== null && validation.applicable && !validation.valid
      ? 'Fix validation findings before approving.'
      : dirty
        ? 'Save the draft before approving.'
        : validationError !== null
          ? 'Draft validation failed.'
          : validation === null ||
              (validation.applicable && validation.revision !== session.draftRevision)
            ? 'Validating the draft…'
            : null;
  const iterateDisabledReason = !session.canIterate
    ? 'This review does not accept iterate feedback.'
    : dirty
      ? 'Save the draft before iterating.'
      : null;
  const decide = async (decision: 'proceed' | 'iterate') => {
    if (busy) return;
    setBusy(true);
    setStatus(decision === 'proceed' ? 'Approving review…' : 'Sending back for iteration…');
    try {
      const result = await window.agentico.decideReview({
        featureId,
        reviewId: session.reviewId,
        baseRevision: session.draftRevision,
        decision,
      });
      if (result.type === 'conflict') {
        await startReconcile(textRef.current, reviewKey(runtimeId, session));
        return;
      }
      setStatus(result.result);
      // The decision stands; a failed removal stays a retryable problem.
      await edits.retire(reviewKey(runtimeId, session), {
        label: session.artifactId,
        destinationFeatureId,
        failureCaption: 'The review was decided, but the local recovery copy could not be removed.',
      });
      await onResolved();
    } catch (error) {
      setFailure(parseIpcError(error), 'Decision failed');
    } finally {
      setBusy(false);
    }
  };

  if (reconcile !== null) {
    const takeServer = async () => {
      adoptSession(reconcile.current);
      adoptBase(reconcile.current.text);
      latestText(reconcile.current.text);
      setRecovered(false);
      setRecoveredKey(null);
      adoptReconcile(null);
      setStatus('Using the current server draft.');
      await edits.retire(reconcile.localKey, {
        label: reconcile.current.artifactId,
        destinationFeatureId,
        failureCaption: 'Using the server draft, but your local copy could not be removed.',
      });
    };
    const continueEditing = async () => {
      adoptSession(reconcile.current);
      adoptBase(reconcile.current.text);
      latestText(reconcile.localText);
      setRecovered(true);
      setRecoveredKey(reviewKey(runtimeId, reconcile.current));
      adoptReconcile(null);
      setStatus('Your local text is ready to edit against the current server revision.');
      await moveLocalCopy(
        reconcile.current,
        reconcile.localText,
        reconcile.localKey,
        'Could not discard the old draft',
      );
    };
    const replaceServer = async () => {
      setBusy(true);
      try {
        const result = await window.agentico.saveReview({
          featureId,
          reviewId: reconcile.current.reviewId,
          baseRevision: reconcile.current.draftRevision,
          text: reconcile.localText,
        });
        if (result.type === 'conflict') {
          await startReconcile(reconcile.localText, reconcile.localKey);
          return;
        }
        adoptSession(result.session);
        adoptBase(result.session.text);
        latestText(result.session.text);
        adoptReconcile(null);
        setStatus('Your local draft replaced the server draft.');
        await edits.retire(reconcile.localKey, {
          label: reconcile.current.artifactId,
          destinationFeatureId,
          failureCaption:
            'Replaced the server draft, but the local recovery copy could not be removed.',
        });
      } catch (error) {
        setFailure(parseIpcError(error), 'Could not replace the server draft');
      } finally {
        setBusy(false);
      }
    };
    const cancel = () => {
      if (
        reconcile.baseText === null &&
        reconcile.localKey.baseDraftRevision !== reconcile.current.draftRevision
      ) {
        // Editing continues against the current revision: the text moves to
        // that key before the orphaned copy goes.
        setRecoveredKey(reviewKey(runtimeId, reconcile.current));
        void moveLocalCopy(
          reconcile.current,
          textRef.current,
          reconcile.localKey,
          'Could not remove the orphaned local draft — it may reappear on reopen.',
        );
      }
      adoptReconcile(null);
    };
    return (
      <section
        className="review-surface review-surface--reconcile"
        aria-label="Reconcile stale review draft"
      >
        <header className="review-surface__header">
          <div>
            <p className="review-surface__eyebrow">Stale revision · no automatic merge</p>
            <h3>Reconcile drafts</h3>
          </div>
        </header>
        <p className="review-surface__reconcile-copy">
          Left is the current server draft; right is your local draft. Choose explicitly before
          anything is written.
        </p>
        <MonacoDiff
          currentText={reconcile.current.text}
          localText={reconcile.localText}
          language="markdown"
          theme={theme}
          ariaLabel="Local draft compared with current server draft"
          className="review-surface__diff"
        />
        {reconcile.baseText !== null ? (
          <details className="review-surface__base">
            <summary>Show the base draft used when editing began</summary>
            <pre>{reconcile.baseText}</pre>
          </details>
        ) : (
          <p className="review-surface__base-note">
            The original base draft is unavailable for recovered drafts — only the current server
            draft and your local text are shown.
          </p>
        )}
        <footer className="review-surface__footer">
          {noticeSlot}
          <div>
            <button type="button" onClick={cancel} disabled={busy}>
              Cancel
            </button>
            <button type="button" onClick={() => void takeServer()} disabled={busy}>
              Take server draft
            </button>
            <button type="button" onClick={() => void continueEditing()} disabled={busy}>
              Keep editing mine
            </button>
            <button
              type="button"
              className="review-surface__proceed"
              onClick={() => void replaceServer()}
              disabled={busy}
            >
              Replace server with mine
            </button>
          </div>
        </footer>
      </section>
    );
  }

  // The chosen view survives resizing: Split shows as Edit only while narrow.
  const view: View = isNarrow && preferredView === 'split' ? 'edit' : preferredView;
  const memory = viewRef.current;
  const editorView: MonacoBufferInitialView = {
    ...defined('selection', memory.selection),
    ...defined('topLine', memory.topLine),
    ...defined('scrollTop', memory.scrollTop),
  };
  const editor = (
    <MonacoBuffer
      key={editorKey}
      id={REVIEW_EDITOR_ID}
      defaultValue={text}
      language="markdown"
      theme={theme}
      ariaLabel="Review draft"
      className="review-surface__editor"
      initialView={editorView}
      onViewChange={onEditorView}
      onChange={onEdit}
    />
  );
  const preview = (
    <MarkdownPreview text={text} initialPosition={memory.preview} onPosition={onPreviewPosition} />
  );
  const discardRecovered = (): void => {
    const key = recoveredKey ?? reviewKey(runtimeId, session);
    setRecovered(false);
    setRecoveredKey(null);
    latestText(baseText);
    setEditorKey((k) => k + 1);
    setStatus('Recovered local draft discarded.');
    void edits.retire(key, {
      label: session.artifactId,
      destinationFeatureId,
      failureCaption: 'Discarded, but the recovered draft could not be removed from disk.',
    });
  };
  return (
    <section className="review-surface" aria-label="Review editor">
      <header className="review-surface__header">
        <div>
          <p className="review-surface__eyebrow">
            {session.reviewMode} · {session.targetPhase}
          </p>
          <h3>{session.artifactId}</h3>
        </div>
        <p className="review-surface__state" data-dirty={dirty}>
          {recovered && dirty
            ? 'Recovered unsaved draft'
            : dirty
              ? 'Unsaved changes'
              : 'Saved draft'}
        </p>
      </header>
      <div className="review-surface__toolbar" role="group" aria-label="Review view">
        <button type="button" onClick={() => chooseView('edit')} aria-pressed={view === 'edit'}>
          Edit
        </button>
        <button
          type="button"
          onClick={() => chooseView('preview')}
          aria-pressed={view === 'preview'}
        >
          Preview
        </button>
        {!isNarrow ? (
          <button type="button" onClick={() => chooseView('split')} aria-pressed={view === 'split'}>
            Split
          </button>
        ) : null}
        <button type="button" onClick={() => void save()} disabled={!dirty || busy}>
          Save draft
        </button>
        {recovered ? (
          <>
            <button
              type="button"
              onClick={() =>
                void startReconcile(text, recoveredKey ?? reviewKey(runtimeId, session), null)
              }
              disabled={busy}
            >
              Compare to server
            </button>
            <button type="button" onClick={discardRecovered}>
              Discard recovered draft
            </button>
          </>
        ) : null}
      </div>
      {view === 'edit' ? (
        editor
      ) : view === 'preview' ? (
        preview
      ) : (
        <div className="review-surface__split">
          {editor}
          {preview}
        </div>
      )}
      {validation?.applicable && !validation.valid ? (
        // Per-finding FieldError elements; the editor is the finding's host
        // surface (Monaco owns focus, so no live-region role here).
        <ul aria-label="Validation findings">
          {validation.findings.map((finding) => (
            <li key={finding.code}>
              <FieldError id={`review-finding-${finding.code}`} message={finding.message} />
            </li>
          ))}
        </ul>
      ) : null}
      {validationError !== null ? (
        <div className="review-surface__validation-failure">
          <ErrorSurface
            error={validationError}
            variant="compact"
            caption="Draft validation failed"
          />
          <button
            type="button"
            onClick={() => setValidationAttempt((attempt) => attempt + 1)}
            disabled={busy}
          >
            Retry validation
          </button>
        </div>
      ) : null}
      {problemSlot}
      <footer className="review-surface__footer">
        {noticeSlot}
        <div className="review-surface__decisions">
          <div className="review-surface__decision">
            <button
              type="button"
              onClick={() => void decide('iterate')}
              disabled={busy || !session.canIterate || dirty}
            >
              Iterate
            </button>
            {iterateDisabledReason !== null && (busy || !session.canIterate || dirty) ? (
              <span className="review-surface__decision-reason">{iterateDisabledReason}</span>
            ) : null}
          </div>
          <div className="review-surface__decision">
            <button
              type="button"
              className="review-surface__proceed"
              onClick={() => void decide('proceed')}
              disabled={busy || dirty || proceedBlocked}
            >
              Approve
            </button>
            {proceedDisabledReason !== null ? (
              <span className="review-surface__decision-reason">{proceedDisabledReason}</span>
            ) : null}
          </div>
        </div>
      </footer>
    </section>
  );
}
