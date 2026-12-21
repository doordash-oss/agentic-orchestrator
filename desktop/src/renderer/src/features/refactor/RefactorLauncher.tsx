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
 * Refactor pass launcher: What, Pipeline and Review, at parity with feature
 * creation minus the Where step (the parent's repositories are fixed scope).
 *
 * Review settings are shared: the server writes them to the parent too and
 * a discard keeps them. The Review step therefore shows every parent value
 * that changes, keeps the parent's values for stages the child's pipeline
 * skips, and asks for an acknowledgment only when the parent will change.
 * Before sending it rechecks the parent: untouched values follow the latest
 * parent, independent edits stay, and differing overlaps are the reader's
 * call. The unfinished form is kept for the session per server, parent and
 * run; consent never is.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  CanonicalError,
  EffortLevel,
  FeatureConfigSnapshot,
  FeatureSnapshot,
  RepositoryFileRef,
} from '../../../../shared/ipc';
import { definedNonEmpty } from '../../../../shared/defined';
import { ErrorSurface } from '../../components/ErrorSurface';
import { FieldError, fieldAriaDescribedBy, fieldAriaInvalid } from '../../components/FieldError';
import { retryAction, useConnectionState, useIpcLoad } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import {
  GATE_FIELDS,
  ModelEffortRow,
  applicablePassGates,
  applicablePhaseFields,
  useModelCatalogue,
  type PhaseKey,
} from '../ConfigEditor';
import { DescriptionComposer } from '../DescriptionComposer';
import { PIPELINES, checkpointSummary, isPipeline, type Pipeline } from '../runContract';
import {
  isBlockingStagedItem,
  STAGED_ITEMS_BLOCK_SUBMIT,
  submittableReferences,
  type ComposerUploadItem,
} from '../stagedItems';
import { runPassLaunch } from './passLaunch';
import {
  recallRefactorDraft,
  retireRefactorDraft,
  saveRefactorDraft,
  type RefactorDraft,
} from './refactorDraft';
import {
  effectiveShared,
  parentShared,
  reconcile,
  sharedChanges,
  sharedRequest,
  type Overlap,
  type SharedSettings,
} from './refactorShared';
import { SharedChangesReview, verifyCreatedSettings } from './RefactorLauncherShared';

const STEPS = ['What', 'Pipeline', 'Review'] as const;
const NAME_LIMIT = 200;
const EXIT_CRITERIA_LIMIT = 4000;
const LIVE_CONNECTION = new Set(['ready', 'idle', 'resolving-runtime']);

interface RefactorLauncherProps {
  featureId: string;
  snapshot: FeatureSnapshot;
  /** The connected server; defaults to the connection's own identity. */
  serverKey?: string;
  onCancel(): void;
  onDispatched(launch: { childId: string; autoStart: boolean }): void;
  /** Opens a pass someone else launched while this form was open. */
  onOpenPass?(): void;
}

type Notice = { tone: 'info' | 'attention'; text: string } | null;

export function RefactorLauncher({
  featureId,
  snapshot,
  serverKey: serverKeyProp,
  onCancel,
  onDispatched,
  onOpenPass,
}: RefactorLauncherProps): React.ReactElement {
  const connection = useConnectionState();
  const connectedKey = connection.status === 'ready' ? (connection.serverKey ?? null) : null;
  const serverKey = serverKeyProp ?? connectedKey ?? 'local';
  const run = snapshot.activeRun;
  const [restored] = useState(() => recallRefactorDraft(serverKey, featureId, run));

  const [stepIndex, setStepIndex] = useState(restored?.stepIndex ?? 0);
  const [name, setName] = useState(restored?.name ?? `Refactor ${snapshot.name}`);
  const [description, setDescription] = useState(restored?.description ?? '');
  const [images, setImages] = useState<readonly string[]>(restored?.images ?? []);
  const [attachments, setAttachments] = useState<readonly string[]>(restored?.attachments ?? []);
  const [imageUploads, setImageUploads] = useState<readonly ComposerUploadItem[]>(
    restored?.imageUploads ?? [],
  );
  const [attachmentUploads, setAttachmentUploads] = useState<readonly ComposerUploadItem[]>(
    restored?.attachmentUploads ?? [],
  );
  const [repositoryFiles, setRepositoryFiles] = useState<readonly RepositoryFileRef[]>(
    restored?.repositoryFiles ?? [],
  );
  const [pipeline, setPipeline] = useState<Pipeline>(
    restored?.pipeline ?? (isPipeline(snapshot.pipeline) ? snapshot.pipeline : 'medium'),
  );
  const [values, setValues] = useState<SharedSettings | null>(restored?.values ?? null);
  const [baseline, setBaseline] = useState<SharedSettings | null>(restored?.baseline ?? null);
  const [autoStart, setAutoStart] = useState(restored?.autoStart ?? true);
  const [acknowledged, setAcknowledged] = useState(false);
  const [overlaps, setOverlaps] = useState<readonly Overlap[]>([]);
  const [pending, setPending] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<CanonicalError | null>(null);
  const [notice, setNotice] = useState<Notice>(
    restored === undefined
      ? null
      : {
          tone: 'info',
          text: 'Your unfinished refactor is restored. Its settings are checked again.',
        },
  );
  const catalogue = useModelCatalogue();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);
  const retiredRef = useRef(false);
  const uploadServerKey = connectedKey;
  // In-progress, failed, or foreign-server uploads block launch until they
  // are removed or retried.
  const uploadsBlocking = [...imageUploads, ...attachmentUploads].some((item) =>
    isBlockingStagedItem(item, uploadServerKey),
  );

  const loadSeed = useCallback(
    (): Promise<FeatureConfigSnapshot> => window.agentico.getFeatureConfig(featureId),
    [featureId],
  );
  const { state: seed, reload: reloadSeed } = useIpcLoad(loadSeed, [featureId]);

  // Seed from the parent once; a restored draft is reconciled instead, so
  // untouched values follow the parent and the reader's edits stay.
  const seededRef = useRef(false);
  useEffect(() => {
    if (seed.phase !== 'loaded' || seededRef.current) return;
    seededRef.current = true;
    const latest = parentShared(seed.data, snapshot);
    if (values === null || baseline === null) {
      setValues(latest);
      setBaseline(latest);
      if (restored === undefined && isPipeline(seed.data.current.pipeline)) {
        setPipeline(seed.data.current.pipeline);
      }
      return;
    }
    const result = reconcile(values, baseline, latest);
    setValues(result.draft);
    setBaseline(latest);
    setOverlaps(result.overlaps);
  }, [baseline, restored, seed, snapshot, values]);

  // The draft follows every edit for this session; launch or Discard draft retires it.
  useEffect(() => {
    if (retiredRef.current || values === null || baseline === null) return;
    const draft: RefactorDraft = {
      stepIndex,
      name,
      description,
      images,
      attachments,
      imageUploads,
      attachmentUploads,
      repositoryFiles,
      pipeline,
      values,
      baseline,
      autoStart,
    };
    saveRefactorDraft(serverKey, featureId, run, draft);
  }, [
    attachmentUploads,
    attachments,
    autoStart,
    baseline,
    description,
    featureId,
    imageUploads,
    images,
    name,
    pipeline,
    repositoryFiles,
    run,
    serverKey,
    stepIndex,
    values,
  ]);

  // Someone else launched a pass: launch is blocked, the form stays
  // editable, and the parent becoming free again requires a fresh review.
  const otherPass = snapshot.activeChild;
  const sawOtherPass = useRef(false);
  useEffect(() => {
    if (otherPass !== undefined) {
      sawOtherPass.current = true;
      return;
    }
    if (!sawOtherPass.current) return;
    sawOtherPass.current = false;
    setAcknowledged(false);
    seededRef.current = false;
    reloadSeed();
    setNotice({
      tone: 'attention',
      text: `${snapshot.name} is available again. Review the settings again before launching.`,
    });
  }, [otherPass, reloadSeed, snapshot.name]);

  useEffect(() => {
    if (formError !== null) formErrorRef.current?.focus();
  }, [formError]);

  const effective = useMemo(
    () =>
      values === null || baseline === null ? null : effectiveShared(pipeline, values, baseline),
    [baseline, pipeline, values],
  );
  const changes = useMemo(
    () => (effective === null || baseline === null ? [] : sharedChanges(baseline, effective)),
    [baseline, effective],
  );
  // Any change to what the parent receives withdraws an earlier acknowledgment.
  const changesKey = JSON.stringify(changes);
  const [ackFor, setAckFor] = useState(changesKey);
  if (ackFor !== changesKey) {
    setAckFor(changesKey);
    setAcknowledged(false);
  }

  const setValue = (key: string, value: string) =>
    setValues((current) => (current === null ? current : { ...current, [key]: value }));

  const validateName = (): boolean => {
    if (name.trim() !== '') return true;
    setNameError('Enter a child name.');
    nameRef.current?.focus();
    return false;
  };

  const next = (): void => {
    if (stepIndex === 0 && !validateName()) return;
    setStepIndex((current) => Math.min(current + 1, STEPS.length - 1));
  };

  const discardDraft = (): void => {
    retiredRef.current = true;
    retireRefactorDraft(serverKey, featureId, run);
    onCancel();
  };

  const resolveOverlap = (overlap: Overlap, keep: 'mine' | 'latest') => {
    if (keep === 'latest' && baseline !== null) setValue(overlap.key, baseline[overlap.key] ?? '');
    setOverlaps((current) => current.filter((candidate) => candidate.key !== overlap.key));
  };

  /** Rechecks the parent; true when the reviewed settings still hold. */
  const recheckParent = async (): Promise<boolean> => {
    if (values === null || baseline === null) return false;
    let latest: SharedSettings;
    try {
      const [config, fresh] = await Promise.all([
        window.agentico.getFeatureConfig(featureId),
        window.agentico.getFeature(featureId),
      ]);
      latest = parentShared(config, fresh);
    } catch (error) {
      // A failed read keeps every entry; the launch button is the retry.
      setFormError(parseIpcError(error));
      return false;
    }
    const result = reconcile(values, baseline, latest);
    if (result.refreshed.length === 0 && result.overlaps.length === 0) return true;
    setValues(result.draft);
    setBaseline(latest);
    setOverlaps(result.overlaps);
    setAcknowledged(false);
    setNotice({
      tone: 'attention',
      text:
        `${snapshot.name}’s settings changed since you reviewed them.` +
        (result.refreshed.length > 0
          ? ` Updated to the latest: ${result.refreshed.join(', ')}.`
          : '') +
        (result.overlaps.length > 0 ? ' Choose a value for each setting listed below.' : '') +
        ' Review the changes again, then launch.',
    });
    return false;
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (pending || uploadsBlocking || seed.phase !== 'loaded' || effective === null) return;
    if (otherPass !== undefined || overlaps.length > 0) return;
    if (!validateName()) {
      setStepIndex(0);
      return;
    }
    if (changes.length > 0 && !acknowledged) return;
    setFormError(null);
    setNotice(null);
    setPending(true);
    const imageRefs = submittableReferences(imageUploads, 'image', uploadServerKey);
    const attachmentRefs = submittableReferences(attachmentUploads, 'attachment', uploadServerKey);
    void (async () => {
      try {
        if (!(await recheckParent())) return;
        const outcome = await runPassLaunch({
          serverKey,
          parent: snapshot,
          effect: 'launch-refactor',
          currentServerKey: () => (LIVE_CONNECTION.has(connection.status) ? serverKey : null),
          send: () =>
            window.agentico.launchRefactorChild({
              parentId: featureId,
              name: name.trim(),
              ...definedNonEmpty(
                'description',
                description.trim() === '' ? undefined : description,
              ),
              ...(images.length === 0 ? {} : { images: [...images] }),
              ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
              ...(imageRefs.length === 0 ? {} : { imageUploads: imageRefs }),
              ...(attachmentRefs.length === 0 ? {} : { attachmentUploads: attachmentRefs }),
              ...(repositoryFiles.length === 0 ? {} : { repositoryFiles: [...repositoryFiles] }),
              pipeline,
              ...sharedRequest(effective),
            }),
        });
        switch (outcome.kind) {
          case 'launched':
            retiredRef.current = true;
            retireRefactorDraft(serverKey, featureId, run);
            void verifyCreatedSettings(serverKey, outcome.reply.childId, pipeline, effective);
            onDispatched({ childId: outcome.reply.childId, autoStart });
            onCancel();
            return;
          case 'rejected':
          case 'save-failed':
          case 'up-to-date':
            // Every field stays so the remedy is a retry, not a restart.
            setFormError(outcome.error);
            return;
          case 'uncertain':
            setFormError(outcome.error);
            setNotice({
              tone: 'attention',
              text: 'The launch may have reached the server. It won’t be sent again; the feature shows a Check again status.',
            });
            return;
          case 'refused':
          case 'changed':
          case 'mismatch':
            setNotice({ tone: 'attention', text: outcome.reason });
            return;
        }
      } finally {
        setPending(false);
      }
    })();
  };

  if (seed.phase === 'error')
    return (
      <section className="refactor-wizard" aria-label="Start refactor">
        <ErrorSurface error={seed.error} variant="compact" localAction={retryAction(reloadSeed)} />
      </section>
    );
  if (seed.phase === 'loading' || values === null)
    return (
      <section className="refactor-wizard" aria-label="Start refactor">
        <p role="status">Loading the parent’s run contract…</p>
      </section>
    );

  const currentStep = STEPS[stepIndex];
  const gates = applicablePassGates(pipeline);
  const visibleGates = GATE_FIELDS.filter((gate) => gates.has(gate.key));
  const modelDefaults = seed.data.defaults.models;
  const effortDefaults = seed.data.defaults.effort;
  const riskLevel = values.risk === '' ? 'medium' : (values.risk ?? 'medium');
  const gateOn = (key: string) => values[`gate.${key}`] === 'on';
  const launchBlocked =
    pending ||
    uploadsBlocking ||
    otherPass !== undefined ||
    overlaps.length > 0 ||
    (changes.length > 0 && !acknowledged);

  return (
    <form
      className="create-form creation-wizard refactor-wizard"
      aria-label="Start refactor"
      noValidate
      onSubmit={submit}
    >
      {/* The actions sit outside this scroller so a focused control scrolls
          into view above them instead of underneath. Chromium only reveals a
          text field's caret on focus, so bring the whole control in. */}
      <div
        className="refactor-wizard__body"
        onFocus={(event) => event.target.scrollIntoView?.({ block: 'nearest' })}
      >
        <section className="refactor-wizard__inherited" aria-label="Inherited repositories">
          <p className="eyebrow-label">Where · Inherited from {snapshot.name}</p>
          <ul className="refactor-wizard__repos">
            {snapshot.repos.map((repo) => (
              <li key={repo}>
                <code>{repo}</code>
              </li>
            ))}
          </ul>
        </section>
        <nav className="creation-wizard__spine" aria-label="Refactor steps">
          {STEPS.map((step, index) => {
            const state = index < stepIndex ? 'done' : index === stepIndex ? 'current' : 'upcoming';
            return (
              <button
                key={step}
                type="button"
                data-state={state}
                aria-current={index === stepIndex ? 'step' : undefined}
                disabled={index > stepIndex || pending}
                onClick={() => setStepIndex(index)}
              >
                <span className="creation-wizard__step-marker" aria-hidden="true">
                  {state === 'done' ? '✓' : index + 1}
                </span>
                <span className="creation-wizard__step-label">{step}</span>
              </button>
            );
          })}
        </nav>
        {otherPass !== undefined ? (
          <div className="pass-lock" role="status">
            <p>
              <strong>{otherPass.name}</strong> is now active on {snapshot.name}, so this refactor
              can’t launch. Your entries stay here.
            </p>
            {onOpenPass === undefined ? null : (
              <button type="button" className="pass-lock__return" onClick={onOpenPass}>
                Open pass
              </button>
            )}
          </div>
        ) : null}
        {notice !== null ? (
          <p className="refactor-wizard__notice" role="status" data-tone={notice.tone}>
            {notice.text}
          </p>
        ) : null}
        {formError !== null ? (
          <ErrorSurface
            error={formError}
            variant="compact"
            rootRef={formErrorRef}
            rootTabIndex={-1}
          />
        ) : null}

        {currentStep === 'What' ? (
          <section className="creation-wizard__panel" aria-labelledby="refactor-what">
            <p className="eyebrow-label">What</p>
            <h2 id="refactor-what">Define the refactor</h2>
            <label className="form-field">
              <span className="form-field__label">Child name</span>
              <input
                ref={nameRef}
                autoFocus
                id="refactor-child-name"
                className="form-field__input"
                value={name}
                maxLength={NAME_LIMIT}
                aria-invalid={fieldAriaInvalid(nameError !== null)}
                aria-describedby={fieldAriaDescribedBy(
                  'refactor-child-name-error',
                  nameError !== null,
                )}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameError(null);
                }}
              />
              <FieldError id="refactor-child-name-error" message={nameError} />
            </label>
            <DescriptionComposer
              id="refactor-brief"
              label="Brief"
              placeholder="Describe the refactor. Type @ to reference files in the inherited repositories; paste or drop files to attach them."
              value={description}
              searchRepositories={snapshot.repos.map((key) => ({ key }))}
              images={images}
              attachments={attachments}
              imageUploads={imageUploads}
              attachmentUploads={attachmentUploads}
              repositoryFiles={repositoryFiles}
              onValueChange={setDescription}
              onImagesChange={setImages}
              onAttachmentsChange={setAttachments}
              onImageUploadsChange={setImageUploads}
              onAttachmentUploadsChange={setAttachmentUploads}
              onRepositoryFilesChange={setRepositoryFiles}
              onError={setFormError}
            />
          </section>
        ) : null}

        {currentStep === 'Pipeline' ? (
          <section className="creation-wizard__panel" aria-labelledby="refactor-pipeline">
            <p className="eyebrow-label">Pipeline</p>
            <h2 id="refactor-pipeline">Set the depth</h2>
            <p className="config-editor__group-desc">
              The pipeline is the pass’s own; {snapshot.name}’s pipeline stays as it is.
            </p>
            <div className="pipeline-grid">
              {PIPELINES.map((profile) => (
                <label
                  key={profile.id}
                  className="pipeline-card"
                  data-selected={pipeline === profile.id}
                >
                  <input
                    type="radio"
                    name="pipeline"
                    checked={pipeline === profile.id}
                    onChange={() => setPipeline(profile.id)}
                  />
                  <b>{profile.title}</b>
                  <span>{profile.note}</span>
                  <small>{checkpointSummary(profile.id, profile.checkpoints)}</small>
                </label>
              ))}
            </div>
          </section>
        ) : null}

        {currentStep === 'Review' ? (
          <section className="creation-wizard__panel" aria-labelledby="refactor-review">
            <p className="eyebrow-label">Review</p>
            <h2 id="refactor-review">Review the run contract</h2>
            <div className="review-knobs">
              <div className="review-controls">
                <label>
                  Risk
                  <select value={riskLevel} onChange={(e) => setValue('risk', e.target.value)}>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </label>
                <label>
                  Inquireness
                  <select
                    value={values.inquireness}
                    onChange={(e) => setValue('inquireness', e.target.value)}
                  >
                    <option value="none">None</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </label>
              </div>
              <label className="form-field">
                <span className="form-field__label">Exit criteria</span>
                <textarea
                  value={values.exitCriteria}
                  maxLength={EXIT_CRITERIA_LIMIT}
                  rows={3}
                  aria-describedby="refactor-exit-hint"
                  placeholder="What must be true for this refactor to be considered done?"
                  onChange={(event) => setValue('exitCriteria', event.target.value)}
                />
                <span id="refactor-exit-hint" className="config-editor__group-desc">
                  Up to 4,000 characters. Left blank, the server keeps {snapshot.name}’s current
                  criteria for both records.
                </span>
              </label>
            </div>
            <section className="review-contract" aria-label="Models and checkpoints">
              <fieldset className="config-editor__group">
                <legend className="config-editor__group-title">Models</legend>
                <p className="config-editor__group-desc">
                  Seeded from {snapshot.name}. Untouched rows use the workspace default. Only models
                  available from provider discovery can be selected.
                </p>
                <div className="config-editor__phase-rows">
                  {applicablePhaseFields(pipeline, false).map((field) => (
                    <ModelEffortRow
                      key={field.key}
                      field={field}
                      modelValue={values[`model.${field.key}`] ?? ''}
                      defaultModel={modelDefaults[field.key as PhaseKey] ?? ''}
                      effortValue={
                        (values[`effort.${field.key}`] ?? '') === ''
                          ? undefined
                          : (values[`effort.${field.key}`] as EffortLevel)
                      }
                      defaultEffort={
                        field.key === 'automaticReview' ? undefined : effortDefaults[field.key]
                      }
                      catalogue={catalogue}
                      pipeline={pipeline}
                      onModelChange={(model, resetEffort) => {
                        setValue(`model.${field.key}`, model);
                        if (resetEffort !== undefined) setValue(`effort.${field.key}`, resetEffort);
                      }}
                      onEffortChange={(effort) => setValue(`effort.${field.key}`, effort ?? '')}
                    />
                  ))}
                </div>
              </fieldset>
              <fieldset className="config-editor__group">
                <legend className="config-editor__group-title">Review checkpoints</legend>
                <p className="config-editor__group-desc">
                  Checkpoints pause the pass for your review before continuing. The {pipeline}{' '}
                  pipeline supports the checkpoints below; {snapshot.name} keeps its own values for
                  the rest.
                </p>
                {visibleGates.map((gate) => (
                  <label key={gate.key} className="config-editor__gate">
                    <input
                      type="checkbox"
                      checked={gateOn(gate.key)}
                      onChange={(event) => {
                        const on = event.target.checked ? 'on' : 'off';
                        setValue(`gate.${gate.key}`, on);
                        // Roadmap review and phase plan review move together.
                        if (gate.key === 'roadmapReview') setValue('gate.phasePlanReview', on);
                      }}
                    />
                    <span className="config-editor__gate-text">
                      <b>{gate.label}</b>
                      <span>{gate.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </section>

            <SharedChangesReview
              parentName={snapshot.name}
              changes={changes}
              overlaps={overlaps}
              acknowledged={acknowledged}
              onAcknowledge={setAcknowledged}
              onResolve={resolveOverlap}
            />

            <label className="config-editor__gate creation-autostart">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(event) => setAutoStart(event.target.checked)}
              />
              <span className="config-editor__gate-text">
                <b>Start immediately</b>
                <span>
                  Begin the first phase as soon as the pass&apos;s worktrees are ready. Setup runs
                  either way, and you can cancel the automatic start until it is sent.
                </span>
              </span>
            </label>
            <dl className="creation-summary">
              <div>
                <dt>Where</dt>
                <dd>{snapshot.repos.join(', ')} (inherited)</dd>
              </div>
              <div>
                <dt>What</dt>
                <dd>{name}</dd>
              </div>
              <div>
                <dt>Pipeline</dt>
                <dd>{pipeline}</dd>
              </div>
              <div>
                <dt>Review</dt>
                <dd>
                  {riskLevel} risk ·{' '}
                  {checkpointSummary(pipeline, {
                    inquiryReview: gateOn('inquiryReview'),
                    researchReview: gateOn('researchReview'),
                    designReview: gateOn('designReview'),
                    roadmapReview: gateOn('roadmapReview'),
                    phasePlanReview: gateOn('phasePlanReview'),
                    manualPublish: gateOn('manualPublish'),
                    draftPublish: gateOn('draftPublish'),
                  })}
                </dd>
              </div>
            </dl>
          </section>
        ) : null}
      </div>

      <footer className="creation-wizard__actions">
        {stepIndex > 0 ? (
          <button type="button" disabled={pending} onClick={() => setStepIndex((c) => c - 1)}>
            Back
          </button>
        ) : (
          <button type="button" disabled={pending} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button
          type="button"
          className="refactor-wizard__discard"
          disabled={pending}
          onClick={discardDraft}
        >
          Discard draft
        </button>
        {stepIndex < STEPS.length - 1 ? (
          <button
            key="next-step"
            type="button"
            className="create-form__submit"
            onClick={(event) => {
              // React can reuse this DOM node as the submit button when the
              // click advances to Review. Cancel the original
              // button's browser default before that type transition occurs.
              event.preventDefault();
              next();
            }}
          >
            Next: {STEPS[stepIndex + 1]}
          </button>
        ) : (
          <>
            {uploadsBlocking ? (
              <span className="creation-wizard__blocking-note" role="status">
                {STAGED_ITEMS_BLOCK_SUBMIT}
              </span>
            ) : null}
            <button
              key="launch-child"
              type="submit"
              className="create-form__submit"
              disabled={launchBlocked}
            >
              {pending ? 'Launching…' : autoStart ? 'Launch and start' : 'Launch child'}
            </button>
          </>
        )}
      </footer>
    </form>
  );
}
