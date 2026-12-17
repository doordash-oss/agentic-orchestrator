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
 * Rewind: seal the current run and start a successor from an earlier phase.
 *
 * Choose — nothing is preselected. The server's preview names the valid
 * phases for the selected pipeline, the Implement scopes with a saved
 * commit, the upgrades and the consequences; only the latest eligible
 * preview for exactly the current choices and the run this opened on can
 * authorize Continue. Confirm — the same consequence ledger, the typed
 * phrase and a separate **Rewind** activation. The preview is read again at
 * that moment; any difference withdraws consent and returns here with the
 * changes marked. Send — a pending check is recorded first, then one
 * request (`rewindAttempt`). Success hands the outcome straight to the
 * cockpit's landing; a lost reply is determined from run history, read-only.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { CanonicalError, RewindPreviewView } from '../../../shared/ipc';
import { parseIpcError } from '../wizard/ipcError';
import { ErrorSurface } from '../components/ErrorSurface';
import { FieldError } from '../components/FieldError';
import { displayPhaseLabel } from './featureView';
import { OperationSheet, type OperationTargetFact } from './operations/OperationSheet';
import {
  admitOperationAfterRead,
  CHECKS_UNREAD_REASON,
  recordOperation,
  useOperationChecks,
} from './operations/operationLedger';
import {
  claimRewindOutcome,
  determineRecordedRewind,
  dismissRewindAttempt,
  dispatchRewind,
  holdRewindSubmission,
  recheckRewind,
  rewindAttemptFor,
  useRewindAttempt,
  type RewindOutcome,
} from './operations/rewindAttempt';
import { rewindAttemptView } from './operations/RewindAttemptView';
import { RewindChoices, samePhase, type PipelineOptions } from './operations/RewindChoices';
import { RewindConsequences } from './operations/RewindConsequences';
import {
  EMPTY_INPUTS,
  consequenceSignature,
  inputsKey,
  isImplement,
  isScopeFinding,
  needsScope,
  previewAuthorizes,
  requestOf,
  type RewindInputs,
} from './operations/rewindModel';
import { UnsentReviewEditsGroup, useUnsentReviewEdits } from './operations/UnsentReviewEdits';

interface RewindJourneyProps {
  serverKey?: string;
  featureId: string;
  featureName: string;
  /** Target phases the action catalogue offers, shown until the server's preview answers. */
  validPhaseOptions: string[];
  currentRoadmapPhase?: number;
  totalRoadmapPhases?: number;
  /** The feature's pipeline, named when offering to keep it. */
  currentPipeline?: string;
  /**
   * The run active when Rewind was chosen. A preview for any other run cannot
   * authorize, and a remounted dialog determines a submission recorded for it.
   */
  reconcileSourceRunNumber?: number;
  onClose(): void;
  /** The verified new run; `focus` is true while this dialog still owned focus. */
  onRewindComplete(outcome: RewindOutcome, options: { focus: boolean }): void;
}

type Step =
  | { kind: 'choose' }
  | { kind: 'confirm' }
  | { kind: 'checking' }
  | { kind: 'save-failed'; error: CanonicalError }
  | { kind: 'ended'; message: string };

interface PreviewRead {
  key: string;
  view: RewindPreviewView;
}

function replacedMessage(current: number, opened: number, lead: string): string {
  return `${lead}Run ${current} has replaced Run ${opened}, so this rewind has ended. Close and open Rewind again to review the current run.`;
}

export function RewindJourney(props: RewindJourneyProps) {
  const {
    featureId,
    featureName,
    validPhaseOptions,
    currentRoadmapPhase,
    totalRoadmapPhases,
    reconcileSourceRunNumber: openedRun,
    onClose,
    onRewindComplete,
  } = props;
  const serverKey = props.serverKey ?? 'local';
  const currentPipeline =
    props.currentPipeline === undefined || props.currentPipeline === ''
      ? 'current'
      : props.currentPipeline;

  const attempt = useRewindAttempt(serverKey, featureId);
  const checks = useOperationChecks(serverKey);
  const unsent = useUnsentReviewEdits(serverKey, [featureId]);

  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [inputs, setInputs] = useState<RewindInputs>(EMPTY_INPUTS);
  const [read, setRead] = useState<PreviewRead | null>(null);
  const [readError, setReadError] = useState<CanonicalError | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [options, setOptions] = useState<Record<string, PipelineOptions>>({});
  const [roadmap, setRoadmap] = useState<Record<string, number[]>>({});
  const [reviewed, setReviewed] = useState<RewindPreviewView | null>(null);
  const [baseline, setBaseline] = useState<RewindPreviewView | null>(null);
  const [phrase, setPhrase] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<CanonicalError | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [rejectionChecked, setRejectionChecked] = useState<string | null>(null);

  const live = useRef(true);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const adoptedKey = useRef<string | null>(null);
  const marker = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const key = inputsKey(inputs);
  const request = requestOf(inputs, totalRoadmapPhases);
  const scopeNeeded = needsScope(inputs, totalRoadmapPhases);
  const currentRead = read !== null && read.key === key ? read : null;
  const authorized =
    request !== null &&
    currentRead !== null &&
    previewAuthorizes(currentRead.view, request, openedRun);

  // The phase a read uses before one is chosen: any valid one shows the
  // pipeline's options without choosing anything.
  const probePhase = useRef('implement');
  probePhase.current = options['']?.phases[0]?.phase ?? validPhaseOptions[0] ?? probePhase.current;

  const rememberOptions = useCallback(
    (upgrade: string, target: string, view: RewindPreviewView) => {
      // The server omits empty lists: absent means none.
      setOptions((current) => ({
        ...current,
        [upgrade]: { phases: view.validPhases ?? [], upgrades: view.upgradePipelineOptions ?? [] },
      }));
      if (isImplement(target)) {
        setRoadmap((current) => ({ ...current, [upgrade]: view.validRoadmapPhases ?? [] }));
      }
    },
    [],
  );

  // One read per distinct choice set. A newer choice or a refresh retires
  // the older read at once; its late answer is ignored and cannot authorize.
  const choosing = step.kind === 'choose';
  const attemptPresent = attempt !== undefined;
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  useEffect(() => {
    if (!choosing || attemptPresent) return;
    if (adoptedKey.current === key) {
      adoptedKey.current = null;
      return;
    }
    const current = ++generation.current;
    setRead(null);
    setReadError(null);
    const chosen = inputsRef.current;
    const target = chosen.targetPhase ?? probePhase.current;
    const upgrade = chosen.upgrade;
    void window.agentico
      .getRewindPreview({
        featureId,
        targetPhase: target,
        ...(typeof chosen.scope === 'number' && isImplement(target)
          ? { roadmapPhase: chosen.scope }
          : {}),
        ...(upgrade === '' ? {} : { upgradePipeline: upgrade }),
      })
      .then((view) => {
        if (!live.current || current !== generation.current) return;
        rememberOptions(upgrade, target, view);
        if (openedRun !== undefined && view.sourceRunNumber !== openedRun) {
          setStep({
            kind: 'ended',
            message: replacedMessage(view.sourceRunNumber, openedRun, 'Since Rewind was opened, '),
          });
          return;
        }
        setRead({ key, view });
      })
      .catch((error: unknown) => {
        if (!live.current || current !== generation.current) return;
        setReadError(parseIpcError(error));
      });
  }, [attemptPresent, choosing, featureId, key, openedRun, refreshTick, rememberOptions]);

  // Keep valid choices; clear the ones the selected pipeline no longer allows.
  useEffect(() => {
    if (currentRead === null) return;
    const view = currentRead.view;
    const chosen = inputsRef.current;
    const target = chosen.targetPhase;
    const pipeline = chosen.upgrade === '' ? currentPipeline : chosen.upgrade;
    if (
      target !== null &&
      !(view.validPhases ?? []).some((choice) => samePhase(target, choice.phase))
    ) {
      setInputs((current) => ({ ...current, targetPhase: null, scope: null }));
      setNotice(
        `${displayPhaseLabel(target)} is not available on the ${pipeline} pipeline, so it was cleared. Choose where to start again.`,
      );
      return;
    }
    const scope = chosen.scope;
    if (
      typeof scope === 'number' &&
      isImplement(target) &&
      !(view.validRoadmapPhases ?? []).includes(scope)
    ) {
      setInputs((current) => ({ ...current, scope: null }));
      setNotice(
        `Roadmap phase ${scope} can no longer be a starting point, so the Implement scope was cleared. Choose again.`,
      );
    }
  }, [currentPipeline, currentRead]);

  const baseOptions = options[''];
  const upgradeOnlyRoute =
    baseOptions !== undefined && baseOptions.phases.length === 0 && baseOptions.upgrades.length > 0;
  useEffect(() => {
    if (upgradeOnlyRoute) setAdvancedOpen(true);
  }, [upgradeOnlyRoute]);

  // A dialog remounted by a surface change determines a submission recorded
  // for the run it opened on; a fresh dialog with no recorded check does not.
  useEffect(() => {
    if (openedRun === undefined || rewindAttemptFor(serverKey, featureId) !== undefined) return;
    const recorded = checks.find(
      (check) =>
        check.featureId === featureId &&
        check.effect === 'rewind' &&
        check.sourceRun === openedRun &&
        check.status !== 'incomplete',
    );
    if (recorded !== undefined) determineRecordedRewind(serverKey, recorded);
  }, [checks, featureId, openedRun, serverKey]);

  // The verified new run goes straight to the landing — no second dialog.
  const attemptKind = attempt?.state.kind;
  useEffect(() => {
    if (attemptKind !== 'applied') return;
    // The modal owns focus unless something outside it took focus since:
    // focus inside the sheet, or abandoned to the body when a control left.
    const sheet = marker.current?.closest('.operation-sheet');
    const active = document.activeElement;
    const focus =
      sheet != null && (active === null || active === document.body || sheet.contains(active));
    const outcome = claimRewindOutcome(serverKey, featureId);
    if (outcome !== null) onRewindComplete(outcome, { focus });
  }, [attemptKind, featureId, onRewindComplete, serverKey]);

  useEffect(() => {
    if (attemptKind === 'sending' || attemptKind === 'determining') progressRef.current?.focus();
  }, [attemptKind]);

  const returnWithChanges = useCallback(
    (fresh: RewindPreviewView, message: string) => {
      const chosen = inputsRef.current;
      setBaseline(reviewed);
      setPhrase('');
      setConfirmError(null);
      rememberOptions(chosen.upgrade, chosen.targetPhase ?? probePhase.current, fresh);
      adoptedKey.current = inputsKey(chosen);
      generation.current += 1;
      setRead({ key: inputsKey(chosen), view: fresh });
      setReadError(null);
      setStep({ kind: 'choose' });
      setNotice(message);
      setAnnouncement(message);
    },
    [rememberOptions, reviewed],
  );

  // The live region follows the attempt, so "Sealing…" never outlives it.
  useEffect(() => {
    const message =
      attemptKind === 'uncertain'
        ? 'Rewind outcome unknown. Check again before changing this feature.'
        : attemptKind === 'superseded'
          ? 'A different change to this run took effect.'
          : attemptKind === 'rejected'
            ? 'Rewind was not accepted.'
            : null;
    if (message !== null) setAnnouncement(message);
  }, [attemptKind]);

  // A definitive refusal: if the run moved underneath, show what changed.
  useEffect(() => {
    if (attempt?.state.kind !== 'rejected' || rejectionChecked === attempt.check.id) return;
    const rejected = attempt;
    const error = attempt.state.error;
    setRejectionChecked(rejected.check.id);
    void window.agentico
      .getRewindPreview({ featureId, ...rejected.request })
      .then((fresh) => {
        if (!live.current) return;
        if (fresh.sourceRunNumber !== rejected.sourceRun) {
          dismissRewindAttempt(serverKey, featureId);
          setStep({
            kind: 'ended',
            message: replacedMessage(
              fresh.sourceRunNumber,
              rejected.sourceRun,
              'The server refused the rewind and ',
            ),
          });
          return;
        }
        if (reviewed !== null && consequenceSignature(fresh) !== consequenceSignature(reviewed)) {
          dismissRewindAttempt(serverKey, featureId);
          returnWithChanges(
            fresh,
            `The server refused the rewind: ${error.summary} What it would change is different now; the changes are marked. Review them and continue again.`,
          );
        }
      })
      .catch(() => {});
  }, [attempt, featureId, rejectionChecked, returnWithChanges, reviewed, serverKey]);

  const chooseInputs = (change: (current: RewindInputs) => RewindInputs) => {
    setInputs(change);
    setBaseline(null);
    setNotice(null);
  };

  // Revalidate, secure unsent edits, record the check, then send — once.
  const submit = useCallback(async () => {
    if (inFlight.current || reviewed === null || request === null || phrase !== 'REWIND') return;
    inFlight.current = true;
    const decision = await admitOperationAfterRead({ serverKey, featureId });
    if (decision.kind !== 'admitted') {
      if (live.current) {
        if (decision.kind === 'unread' && decision.error !== undefined) {
          setNotice(null);
          setConfirmError(decision.error);
        } else {
          setNotice(
            decision.kind === 'unread'
              ? CHECKS_UNREAD_REASON
              : 'Another change to this feature is still being sent or checked. Nothing was sent.',
          );
        }
      }
      inFlight.current = false;
      return;
    }
    const { admission } = decision;
    let handedOff = false;
    const releaseHold = holdRewindSubmission(serverKey, featureId);
    try {
      setStep({ kind: 'checking' });
      setNotice(null);
      setConfirmError(null);
      setAnnouncement('Checking the rewind against the server…');
      let fresh: RewindPreviewView;
      try {
        fresh = await window.agentico.getRewindPreview({ featureId, ...request });
      } catch (error) {
        if (!live.current) return;
        setConfirmError(parseIpcError(error));
        setStep({ kind: 'confirm' });
        return;
      }
      if (!live.current) return;
      if (
        fresh.sourceRunNumber !== reviewed.sourceRunNumber ||
        (openedRun !== undefined && fresh.sourceRunNumber !== openedRun)
      ) {
        setStep({
          kind: 'ended',
          message: replacedMessage(
            fresh.sourceRunNumber,
            reviewed.sourceRunNumber,
            'Nothing was sent. Since you reviewed this rewind, ',
          ),
        });
        setAnnouncement('The run was replaced. This rewind has ended.');
        return;
      }
      if (
        !previewAuthorizes(fresh, request, reviewed.sourceRunNumber) ||
        consequenceSignature(fresh) !== consequenceSignature(reviewed)
      ) {
        returnWithChanges(
          fresh,
          'What this rewind would change is different now. Nothing was sent. The changes are marked; review them and continue again.',
        );
        return;
      }
      if (!(await unsent.secure())) {
        if (live.current) setStep({ kind: 'confirm' });
        return;
      }
      let check;
      try {
        check = await recordOperation({
          serverKey,
          featureId,
          sourceRun: fresh.sourceRunNumber,
          effect: 'rewind',
          rewind: request,
        });
      } catch (error) {
        if (live.current) setStep({ kind: 'save-failed', error: parseIpcError(error) });
        return;
      }
      dispatchRewind({
        serverKey,
        featureId,
        sourceRun: fresh.sourceRunNumber,
        sourceRevision: fresh.sourceRevision,
        request,
        check,
        admission,
      });
      handedOff = true;
      setPhrase('');
      setStep({ kind: 'confirm' });
      setAnnouncement(`Sealing Run ${fresh.sourceRunNumber} and starting the new run…`);
    } finally {
      releaseHold();
      if (!handedOff) admission.release();
      inFlight.current = false;
    }
  }, [featureId, openedRun, phrase, request, returnWithChanges, reviewed, serverKey, unsent]);

  // Once sent, the attempt alone decides: the pre-send step no longer applies.
  const busy =
    attempt !== undefined
      ? attemptKind === 'sending' || attemptKind === 'determining'
      : step.kind === 'checking';
  const dismiss = () => {
    if (busy) return;
    // A settled attempt is forgotten here; an uncertain one keeps its check
    // on the feature, so Check again survives dismissal and relaunch.
    if (attempt !== undefined) dismissRewindAttempt(serverKey, featureId);
    onClose();
  };

  const sourceShown = openedRun ?? reviewed?.sourceRunNumber ?? currentRead?.view.sourceRunNumber;
  const target: OperationTargetFact[] = [
    { label: 'Feature', value: featureName },
    ...(sourceShown === undefined ? [] : [{ label: 'Run', value: `Run ${sourceShown}` }]),
    { label: 'Pipeline', value: currentPipeline },
  ];
  const noticeNode =
    notice !== null ? (
      <p className="operation-sheet__notice" role="status">
        {notice}
      </p>
    ) : null;

  let body: ReactNode;
  let footer: ReactNode;
  if (attempt !== undefined) {
    ({ body, footer } = rewindAttemptView(attempt, {
      featureName,
      progressRef,
      onCheckAgain: () => recheckRewind(serverKey, featureId),
      onBackToReview: () => {
        dismissRewindAttempt(serverKey, featureId);
        setPhrase('');
        setBaseline(null);
        setStep({ kind: 'choose' });
        setRefreshTick((tick) => tick + 1);
      },
      onClose: dismiss,
    }));
  } else if (step.kind === 'ended') {
    body = (
      <p className="operation-sheet__notice" role="status">
        {step.message}
      </p>
    );
    footer = (
      <button
        type="button"
        className="operation-sheet__button"
        onClick={onClose}
        data-initial-focus
      >
        Close
      </button>
    );
  } else if (step.kind === 'save-failed') {
    body = (
      <>
        <ErrorSurface
          error={step.error}
          variant="compact"
          caption="The pending check could not be saved, so Rewind was not sent"
        />
        <p>
          Rewind is sent only after a check is saved that lets this app find out what happened if
          the reply is lost.
        </p>
      </>
    );
    footer = (
      <>
        <button type="button" className="operation-sheet__button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="operation-sheet__button operation-sheet__button--primary"
          onClick={() => void submit()}
          data-initial-focus
        >
          Retry saving
        </button>
      </>
    );
  } else if ((step.kind === 'confirm' || step.kind === 'checking') && reviewed !== null) {
    const checking = step.kind === 'checking';
    const findings = reviewed.validationFindings ?? [];
    body = (
      <>
        {noticeNode}
        <p>
          Rewind seals Run {reviewed.sourceRunNumber} for good and starts a new run. Sealing cannot
          be undone.
        </p>
        <dl className="rewind-sheet__facts">
          <div>
            <dt>Target phase</dt>
            <dd>{displayPhaseLabel(reviewed.targetPhase)}</dd>
          </div>
          <div>
            <dt>Starts from</dt>
            <dd>{displayPhaseLabel(reviewed.effectivePhase)}</dd>
          </div>
          {scopeNeeded ? (
            <div>
              <dt>Implement scope</dt>
              <dd>
                {typeof inputs.scope === 'number'
                  ? `From roadmap phase ${inputs.scope}`
                  : 'All of Implement'}
              </dd>
            </div>
          ) : null}
          <div>
            <dt>Pipeline</dt>
            <dd>
              {inputs.upgrade === '' ? `Keep ${currentPipeline}` : `Upgrade to ${inputs.upgrade}`}
            </dd>
          </div>
        </dl>
        <RewindConsequences preview={reviewed} baseline={null} currentPipeline={currentPipeline} />
        {findings.length > 0 ? (
          <ul className="rewind-sheet__findings" aria-label="Validation findings">
            {findings.map((finding, index) => (
              <li key={finding}>
                <FieldError id={`rewind-confirm-finding-${index}`} message={finding} />
              </li>
            ))}
          </ul>
        ) : null}
        <UnsentReviewEditsGroup
          state={unsent}
          operation="rewind"
          onRetry={() => void unsent.secure()}
        />
        {confirmError !== null ? (
          <ErrorSurface
            error={confirmError}
            variant="compact"
            caption="The rewind could not be checked against the server, so nothing was sent"
          />
        ) : null}
        <div className="rewind-sheet__phrase">
          <label htmlFor="rewind-confirm-input">
            Type <code>REWIND</code> to confirm
          </label>
          <input
            id="rewind-confirm-input"
            className="rewind-sheet__phrase-input"
            type="text"
            value={phrase}
            onChange={(event) => setPhrase(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            readOnly={checking}
            data-initial-focus
          />
        </div>
      </>
    );
    footer = (
      <>
        <button
          type="button"
          className="operation-sheet__button"
          disabled={checking}
          onClick={() => {
            setPhrase('');
            setConfirmError(null);
            setNotice(null);
            setStep({ kind: 'choose' });
          }}
        >
          Back
        </button>
        <button
          type="button"
          className="operation-sheet__button"
          disabled={checking}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="button"
          className="operation-sheet__button operation-sheet__button--destructive"
          disabled={phrase !== 'REWIND' || checking}
          aria-busy={checking}
          onClick={() => void submit()}
        >
          Rewind
        </button>
      </>
    );
  } else {
    const findings = currentRead?.view.validationFindings ?? [];
    const noTargets =
      validPhaseOptions.length === 0 &&
      (readError !== null ||
        (baseOptions !== undefined &&
          baseOptions.phases.length === 0 &&
          baseOptions.upgrades.length === 0));
    const view = currentRead?.view;
    body = (
      <>
        {noticeNode}
        <RewindChoices
          inputs={inputs}
          onChange={chooseInputs}
          catalogue={validPhaseOptions}
          baseOptions={baseOptions}
          pipelineOptions={options[inputs.upgrade]}
          roadmapValid={roadmap[inputs.upgrade]}
          scopeNeeded={scopeNeeded}
          totalRoadmapPhases={totalRoadmapPhases ?? 0}
          currentRoadmapPhase={currentRoadmapPhase}
          currentPipeline={currentPipeline}
          targetFindings={
            request === null ? [] : findings.filter((f) => !scopeNeeded || !isScopeFinding(f))
          }
          scopeFindings={request === null || !scopeNeeded ? [] : findings.filter(isScopeFinding)}
          noTargets={noTargets}
          advancedOpen={advancedOpen}
          onAdvancedToggle={setAdvancedOpen}
          startChange={
            request !== null &&
            view !== undefined &&
            view.effectivePhase !== '' &&
            !samePhase(view.effectivePhase, view.targetPhase)
              ? { requested: view.targetPhase, effective: view.effectivePhase }
              : null
          }
        />
        <section className="rewind-sheet__preview" aria-label="Rewind preview">
          {request === null ? (
            <p className="rewind-sheet__hint">
              {inputs.targetPhase === null
                ? 'Choose where to start again to see what this rewind changes.'
                : 'Choose how much of Implement to redo to see what this rewind changes.'}
            </p>
          ) : readError !== null ? (
            <ErrorSurface
              error={readError}
              variant="compact"
              caption="The preview could not be read, so Continue is unavailable"
            />
          ) : view === undefined ? (
            <p className="rewind-sheet__hint" aria-live="polite">
              Reading what this rewind would change…
            </p>
          ) : (
            <RewindConsequences
              preview={view}
              baseline={baseline}
              currentPipeline={currentPipeline}
            />
          )}
          {request !== null ? (
            <button
              type="button"
              className="operation-sheet__button"
              onClick={() => setRefreshTick((tick) => tick + 1)}
            >
              Refresh preview
            </button>
          ) : null}
        </section>
      </>
    );
    footer = (
      <>
        <button type="button" className="operation-sheet__button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="operation-sheet__button operation-sheet__button--primary"
          disabled={!authorized}
          onClick={() => {
            if (!authorized || currentRead === null) return;
            setReviewed(currentRead.view);
            setBaseline(null);
            setPhrase('');
            setNotice(null);
            setConfirmError(null);
            setStep({ kind: 'confirm' });
          }}
        >
          Continue
        </button>
      </>
    );
  }

  return (
    <OperationSheet
      name={`Rewind ${featureName}`}
      eyebrow="Rewind"
      title={`Rewind ${featureName}`}
      target={target}
      tone="destructive"
      busy={busy}
      announcement={announcement}
      onDismiss={dismiss}
      footer={footer}
    >
      <div ref={marker} className="rewind-sheet">
        {body}
      </div>
    </OperationSheet>
  );
}
