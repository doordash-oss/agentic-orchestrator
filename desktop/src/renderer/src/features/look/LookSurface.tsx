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
 * Pick a look: three options drawn as pictures, one to choose before the
 * design is written. The pictures are the page; everything else is a line
 * above them and a strip below.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  MAX_LOOK_NOTES_LENGTH,
  PICK_A_LOOK,
  type CanonicalError,
  type Look,
  type LookDecisionRequest,
  type LookOptionId,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { useModalDismiss } from '../../components/useModalDismiss';
import { useSessionNavigation, type Destination } from '../../navigation/sessionNavigation';
import { parseIpcError } from '../../wizard/ipcError';
import { LookOptions } from './LookOptions';
import { LookViewer, type LookPosition } from './LookViewer';
import { useLookPictures } from './useLookPictures';

/** Session memory only: what was typed and chosen but not sent yet. */
const LOOK_DRAFT_SLOT = 'lookDraft';

interface LookDraft {
  runNumber: number;
  round: number;
  option: LookOptionId | null;
  notes: string;
}

type Decision = LookDecisionRequest['decision'];

function outcomeText(decision: Decision, option: LookOptionId | null): string {
  if (decision === 'pick') return `Look ${option ?? ''} picked. The design comes next.`;
  if (decision === 'skip') return 'Continuing without a look. The design comes next.';
  return 'Another round of mockups is on its way.';
}

export function LookSurface({
  serverKey,
  featureId,
  workSeconds,
  focusOnOpen = false,
  onOpened,
  onDecided,
  onResolved,
}: {
  serverKey: string;
  featureId: string;
  /**
   * How long the run has worked. It stands still while a round waits for a
   * pick, so a new value means this round may have been replaced.
   */
  workSeconds: number | undefined;
  focusOnOpen?: boolean;
  onOpened?(): void;
  /** What was decided, in words, for the page that replaces this one. */
  onDecided(message: string): void;
  /** Refreshes the feature; its new status replaces this surface. */
  onResolved(): Promise<unknown>;
}) {
  const navigation = useSessionNavigation();
  const destination = useMemo<Destination>(() => ({ kind: 'feature', featureId }), [featureId]);
  const [look, setLook] = useState<Look | null>(null);
  const [loadError, setLoadError] = useState<CanonicalError | null>(null);
  const [option, setOption] = useState<LookOptionId | null>(null);
  const [notes, setNotes] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [sending, setSending] = useState<Decision | null>(null);
  const [viewing, setViewing] = useState<LookPosition | null>(null);
  const [confirmingSkip, setConfirmingSkip] = useState(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(false);
  const shownRef = useRef<Look | null>(null);
  const requestRef = useRef(0);
  const shownRequestRef = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pictures = useLookPictures(look);
  const id = useId();

  /** Reads the round. The draft's notes outlive a new round; its choice does not. */
  const load = useCallback(async (): Promise<Look | null> => {
    const request = ++requestRef.current;
    setLoadError(null);
    try {
      const next = await window.agentico.readLook({ featureId });
      if (!mountedRef.current) return null;
      const shown = shownRef.current;
      // Reads can overlap: an older answer never replaces a newer one.
      if (request < shownRequestRef.current) return shown;
      shownRequestRef.current = request;
      shownRef.current = next;
      setLoadError(null);
      if (next.state !== 'ready') setNotice(null);
      if (shown !== null && shown.round !== next.round) {
        // Whatever is open on top is about the round that is gone.
        setViewing(null);
        setConfirmingSkip(false);
        if (next.state === 'ready') {
          setNotice(
            `Round ${String(next.round)} replaced the one you were looking at. Choose again.`,
          );
        }
      }
      const stored = navigation.recallView(serverKey, destination, LOOK_DRAFT_SLOT) as
        LookDraft | undefined;
      const draft = stored?.runNumber === next.runNumber ? stored : undefined;
      setLook(next);
      setOption((draft?.round === next.round ? draft.option : null) ?? next.option ?? null);
      // Notes that come with an earlier pick were written for that pick.
      setNotes(draft?.notes ?? (next.option === undefined ? '' : (next.notes ?? '')));
      return next;
    } catch (cause) {
      if (mountedRef.current && request >= shownRequestRef.current) {
        setLoadError(parseIpcError(cause));
      }
      return null;
    }
  }, [destination, featureId, navigation, serverKey]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load, workSeconds]);

  const loaded = look !== null;
  useEffect(() => {
    if (!focusOnOpen || !loaded) return;
    headingRef.current?.focus();
    onOpened?.();
  }, [focusOnOpen, loaded, onOpened]);

  if (look === null) {
    return (
      <section className="look look--waiting" aria-label={PICK_A_LOOK}>
        {loadError === null ? (
          <p role="status">Loading the mockups…</p>
        ) : (
          <ErrorSurface
            error={loadError}
            caption="The mockups couldn’t be loaded"
            localAction={{ label: 'Try again', onAction: () => void load() }}
          />
        )}
      </section>
    );
  }

  const edit = (change: { option?: LookOptionId; notes?: string }): void => {
    const next = { option, notes, ...change };
    setOption(next.option);
    setNotes(next.notes);
    navigation.rememberView(serverKey, destination, LOOK_DRAFT_SLOT, {
      runNumber: look.runNumber,
      round: look.round,
      ...next,
    } satisfies LookDraft);
  };

  const requestFor = (decision: Decision): LookDecisionRequest | null => {
    const base = { featureId, round: look.round };
    const written = notes.trim() === '' ? {} : { notes: notes.trim() };
    if (decision === 'skip') return { ...base, decision };
    if (decision === 'another_round') return { ...base, decision, ...written };
    return option === null ? null : { ...base, decision, option, ...written };
  };

  /** The round was replaced or decided somewhere else. Nothing typed is lost. */
  const explainConflict = async (): Promise<void> => {
    const fresh = await load();
    if (fresh === null) {
      if (mountedRef.current) setNotice('That didn’t go through. Your notes are still here.');
    } else if (fresh.state !== 'ready') {
      onDecided('This was already decided somewhere else.');
    } else if (fresh.round === look.round) {
      setNotice('That didn’t go through because the feature was changing. Try again.');
    }
    await onResolved();
  };

  const decide = async (decision: Decision): Promise<void> => {
    const request = requestFor(decision);
    if (request === null || sendingRef.current) return;
    sendingRef.current = true;
    setSending(decision);
    setError(null);
    setNotice(null);
    try {
      const result = await window.agentico.decideLook(request);
      if (result.type === 'conflict') {
        await explainConflict();
        return;
      }
      navigation.rememberView(serverKey, destination, LOOK_DRAFT_SLOT, undefined);
      onDecided(outcomeText(decision, option));
      await onResolved();
      // Still here after the refresh: read what is waiting now.
      if (mountedRef.current) await load();
    } catch (cause) {
      if (mountedRef.current) setError(parseIpcError(cause));
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(null);
    }
  };

  const busy = sending !== null || look.state !== 'ready';
  return (
    <section className="look" aria-labelledby={`${id}-title`} aria-busy={sending !== null}>
      <header className="look__head">
        <h3 id={`${id}-title`} ref={headingRef} tabIndex={-1}>
          {PICK_A_LOOK}
        </h3>
        {look.round > 1 ? <span className="look__round">Round {look.round}</span> : null}
        {look.option !== undefined ? (
          <p className="look__context">
            You picked {look.option} earlier. Keep it or choose again.
          </p>
        ) : look.round > 1 && (look.notes ?? '') !== '' ? (
          <p className="look__context" title={look.notes}>
            You asked for: {look.notes}
          </p>
        ) : null}
      </header>
      <LookOptions
        look={look}
        pictures={pictures}
        chosen={option}
        disabled={busy}
        labelledBy={`${id}-title`}
        onChoose={(next) => edit({ option: next })}
        onOpen={setViewing}
      />
      <footer className="look__strip">
        {error !== null ? (
          <div className="look__error">
            <ErrorSurface
              error={error}
              variant="compact"
              caption="That didn’t go through. Your notes are still here."
            />
          </div>
        ) : null}
        {loadError !== null ? (
          <div className="look__error">
            <ErrorSurface
              error={loadError}
              variant="compact"
              caption="The mockups couldn’t be loaded again"
              localAction={{ label: 'Try again', onAction: () => void load() }}
            />
          </div>
        ) : null}
        <p className="look__notice" role="status">
          {notice ??
            (look.state === 'ready' ? '' : 'This is no longer waiting for you. Updating the page…')}
        </p>
        <div className="look__notes">
          <label htmlFor={`${id}-notes`}>Anything to change?</label>
          <textarea
            id={`${id}-notes`}
            rows={1}
            maxLength={MAX_LOOK_NOTES_LENGTH}
            value={notes}
            disabled={busy}
            placeholder="Optional, for the design or for another round"
            onChange={(event) => edit({ notes: event.target.value })}
          />
        </div>
        <div className="look__actions">
          <button
            type="button"
            className="review-doc__button look__quiet"
            disabled={busy}
            onClick={() => setConfirmingSkip(true)}
          >
            Continue without a look
          </button>
          <button
            type="button"
            className="review-doc__button"
            disabled={busy}
            onClick={() => void decide('another_round')}
          >
            Make another round
          </button>
          <button
            type="button"
            className="review-doc__button review-doc__primary"
            disabled={busy || option === null}
            title={option === null ? 'Choose an option first' : undefined}
            onClick={() => void decide('pick')}
          >
            Use this look
          </button>
        </div>
        <p className="visually-hidden" role="status">
          {sending === null ? '' : 'Sending your decision…'}
        </p>
      </footer>
      {viewing !== null ? (
        <LookViewer
          look={look}
          pictures={pictures}
          position={viewing}
          chosen={option}
          disabled={busy}
          onMove={setViewing}
          onChoose={(next) => {
            edit({ option: next });
            setViewing(null);
          }}
          onClose={() => setViewing(null)}
        />
      ) : null}
      {confirmingSkip ? (
        <SkipConfirmation
          onCancel={() => setConfirmingSkip(false)}
          onConfirm={() => {
            setConfirmingSkip(false);
            void decide('skip');
          }}
        />
      ) : null}
    </section>
  );
}

function SkipConfirmation({ onConfirm, onCancel }: { onConfirm(): void; onCancel(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useModalDismiss(ref, onCancel);
  return (
    <div className="review-doc__confirm-backdrop" onClick={onCancel}>
      <div
        ref={ref}
        className="review-doc__confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-body`}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={`${id}-title`}>Continue without a look?</h2>
        <p id={`${id}-body`}>
          The design is written without mockups to follow. To pick a look after this, you would have
          to rewind to Design.
        </p>
        <div className="review-doc__confirm-actions">
          <button type="button" className="review-doc__button" onClick={onCancel}>
            Go back
          </button>
          <button
            type="button"
            className="review-doc__button review-doc__primary"
            onClick={onConfirm}
          >
            Continue without a look
          </button>
        </div>
      </div>
    </div>
  );
}
