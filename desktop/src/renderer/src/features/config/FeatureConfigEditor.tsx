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
 * A live feature's configuration — or the configuration a parent shares with
 * its active pass — edited as a verified draft that belongs to one server,
 * feature and run. Opening from either record of a pair shows the same
 * editor naming both. A paired save never carries review stops and Auto
 * mode together; when both changed it saves in two deliberate steps.
 */
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { Ref } from 'react';
import type {
  FeatureConfig,
  FeatureConfigTarget,
  PhaseModels,
  WorkspaceDefaults,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction, useConnectionState } from '../../hooks';
import { BehaviorFields, GatesGroup } from './BehaviorFields';
import { ConfigSaveBar } from './ConfigSaveBar';
import { ConflictReview } from './ConflictReview';
import { ConsentDialog } from './ConsentDialog';
import { DismissDialog } from './DismissDialog';
import { PHASE_FIELDS, applicablePhaseFields, pipelineLabel } from './configModel';
import {
  FEATURE_MERGE_UNITS,
  featureConsentScope,
  gateReach,
  pairedBaseline,
  phaseReach,
  planPairedSave,
  sameValue,
  workspaceAutoMode,
  type PairReach,
} from './configMerge';
import { useCatalogueState } from './ModelEffortField';
import { ModelsGroup } from './ModelsGroup';
import { statusLine } from './saveStatus';
import { useConfigDraft, type ParkedDraft } from './useConfigDraft';

const FEATURE_ALERT_OPTIONS = [
  { value: 'default', label: 'Workspace default' },
  { value: 'enabled', label: 'Enabled' },
  { value: 'muted', label: 'Muted' },
] as const;

const FEATURE_AUTOMATIC_REVIEW_OPTIONS = [
  { value: 'default', label: 'Workspace default' },
  { value: 'enabled', label: 'Enabled' },
  { value: 'disabled', label: 'Disabled' },
  { value: 'dangerously_skip_permissions', label: 'Dangerously Skip Permissions' },
] as const;

/** Lets the host ask before closing, so a dirty editor protects its own edits. */
export interface FeatureConfigDismissGuard {
  /** Closes now when clean; otherwise asks Keep editing or Discard first. */
  requestDismiss(): void;
}

export interface FeatureConfigEditorProps {
  featureId: string;
  /** The server the feature lives on; drafts are kept under it. */
  serverKey?: string;
  /** The live run the host shows; a draft never moves to another run. */
  runNumber?: number;
  guardRef?: Ref<FeatureConfigDismissGuard>;
  /** Called once the editor may close (clean, or after an explicit Discard). */
  onDismissed?(): void;
}

function identityOf(target: FeatureConfigTarget): string {
  return JSON.stringify([
    target.activeRun,
    target.pair?.parentId ?? null,
    target.pair?.childId ?? null,
  ]);
}

function baselineOf(target: FeatureConfigTarget): FeatureConfig {
  return target.pair === undefined
    ? target.snapshot.current
    : pairedBaseline(target.snapshot.current, target.pair.other.current);
}

function orphanReason(parked: ParkedDraft<FeatureConfig>, target: FeatureConfigTarget) {
  const [run] = JSON.parse(parked.identity === '' ? '[null]' : parked.identity) as [number | null];
  if (run !== null && run !== target.activeRun) {
    return `These edits were made for run ${run}. This feature is now on run ${target.activeRun}, so they can’t be applied here.`;
  }
  if (parked.identity !== identityOf(target)) {
    return 'These edits were made while the feature was paired differently, so they can’t be applied here.';
  }
  return null;
}

function pairPipelines(target: FeatureConfigTarget): { parent: string; child: string } | null {
  if (target.pair === undefined) return null;
  const mine = target.snapshot.current.pipeline;
  const other = target.pair.other.current.pipeline;
  return target.featureId === target.pair.parentId
    ? { parent: mine, child: other }
    : { parent: other, child: mine };
}

export function FeatureConfigEditor({
  featureId,
  serverKey = 'local',
  runNumber,
  guardRef,
  onDismissed,
}: FeatureConfigEditorProps) {
  const catalogueState = useCatalogueState();
  const connection = useConnectionState();
  // Paused only once a ready connection was lost: the first status read of a
  // freshly mounted window is not a disconnect.
  const seenReady = useRef(false);
  if (connection.status === 'ready') seenReady.current = true;
  const paused = seenReady.current && connection.status !== 'ready';
  const [featureName, setFeatureName] = useState('this feature');

  const editor = useConfigDraft<FeatureConfig, FeatureConfigTarget>(
    {
      units: FEATURE_MERGE_UNITS,
      read: () => window.agentico.readFeatureConfigTarget({ featureId }),
      baselineOf,
      identityOf,
      draftKey: {
        serverKey,
        editor: 'feature-config',
        featureId,
        ...(runNumber === undefined ? {} : { runId: String(runNumber) }),
      },
      draftLabel: `Configuration of ${featureName}`,
    },
    { orphanReason },
  );
  const { revalidate } = editor;
  const target = editor.load.phase === 'ready' ? editor.load.target : null;
  useEffect(() => {
    if (target !== null) setFeatureName(target.featureName);
  }, [target]);

  // A reconnect rechecks the draft against fresh values before anything else.
  const wasPaused = useRef(paused);
  useEffect(() => {
    if (wasPaused.current && !paused) void revalidate();
    wasPaused.current = paused;
  }, [paused, revalidate]);

  // A save elsewhere — this feature, its pair, or inherited workspace values — reconciles here.
  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (event.type !== 'invalidated') return;
        if (event.kind === 'resync' || event.kind === 'config.updated') void revalidate();
      }),
    [revalidate],
  );

  const [consent, setConsent] = useState<{
    renewal: boolean;
    mode: string;
    /** The fresh scope a renewal was asked for. */
    fresh?: { workspace: WorkspaceDefaults; pairIds: string[] };
  } | null>(null);
  const consented = useRef<string | null>(null);
  const [copied, setCopied] = useState<ReadonlySet<string>>(new Set());
  const [dismissing, setDismissing] = useState(false);
  const [splitReport, setSplitReport] = useState<string | null>(null);
  const [stepOneSaved, setStepOneSaved] = useState(false);
  const checkingConsent = useRef(false);

  const { draft, baseline } = editor;
  const unsavedWork =
    editor.dirty ||
    editor.conflicts.length > 0 ||
    editor.save.kind === 'uncertain' ||
    editor.save.kind === 'saving' ||
    editor.save.kind === 'verifying';

  useImperativeHandle(
    guardRef,
    () => ({
      requestDismiss: () => {
        if (unsavedWork) {
          setDismissing(true);
          return;
        }
        // Clean dismissal is immediate and leaves nothing parked.
        editor.discard();
        onDismissed?.();
      },
    }),
    [editor, onDismissed, unsavedWork],
  );

  const pairIds = useMemo(
    () => (target?.pair === undefined ? [] : [target.pair.parentId, target.pair.childId]),
    [target],
  );

  const save = useCallback(async () => {
    if (draft === null || baseline === null || target === null) return;
    if (paused || editor.conflicts.length > 0 || editor.orphaned !== null) return;
    if (target.pairBlocked !== undefined || checkingConsent.current) return;
    // The effective scope is rechecked against fresh workspace values before
    // a save that changes Auto mode; a changed scope needs renewed consent.
    let expectedWorkspaceSkip = target.workspace.dangerouslySkipPermissions === true;
    if (draft.automaticReviewMode !== baseline.automaticReviewMode) {
      checkingConsent.current = true;
      let fresh: FeatureConfigTarget = target;
      try {
        fresh = await window.agentico.readFeatureConfigTarget({ featureId });
      } catch {
        await revalidate();
        return;
      } finally {
        checkingConsent.current = false;
      }
      expectedWorkspaceSkip = fresh.workspace.dangerouslySkipPermissions === true;
      const freshPair = fresh.pair === undefined ? [] : [fresh.pair.parentId, fresh.pair.childId];
      const scope = featureConsentScope(draft, baseline, fresh.workspace, featureId, freshPair);
      if (scope !== null && consented.current !== scope) {
        setConsent({
          renewal: true,
          mode: draft.automaticReviewMode,
          fresh: { workspace: fresh.workspace, pairIds: freshPair },
        });
        void revalidate();
        return;
      }
    }
    const pair = target.pair;
    const plan =
      pair === undefined
        ? { omit: undefined, split: false, config: draft }
        : planPairedSave(draft, baseline);
    const outcome = await editor.submit(
      ({ target: bound }) =>
        window.agentico.saveFeatureConfigTarget({
          featureId,
          binding: bound.binding,
          activeRun: bound.activeRun,
          expectedWorkspaceSkip,
          expected: bound.snapshot.current,
          config: plan.config,
          ...(plan.omit === undefined ? {} : { omit: plan.omit }),
          ...(bound.pair === undefined
            ? {}
            : {
                pair: {
                  parentId: bound.pair.parentId,
                  childId: bound.pair.childId,
                  otherExpected: bound.pair.other.current,
                },
              }),
        }),
      plan.config,
    );
    if (outcome === null || pair === undefined) return;
    const both = `${pair.parentName} and ${pair.childName}`;
    if (!plan.split) {
      setStepOneSaved(false);
      setSplitReport(
        outcome.outcome === 'saved' && stepOneSaved
          ? `Auto mode saved. Every change now applies to ${both}.`
          : null,
      );
      return;
    }
    // Report exactly what the first step established; the second is never sent here.
    setStepOneSaved(outcome.outcome === 'saved');
    setSplitReport(
      outcome.outcome === 'saved'
        ? `Step 1 saved: review stops and your other changes now apply to ${both}. Auto mode is not saved yet; choose Save Auto mode to apply it.`
        : outcome.outcome === 'uncertain'
          ? `Step 1 may or may not have reached ${both}, and Auto mode was not sent. Check what was saved before saving again.`
          : outcome.outcome === 'mismatch'
            ? `Step 1 was sent, but ${both} now show different values. Auto mode was not sent.`
            : 'Nothing was saved, and Auto mode was not sent.',
    );
  }, [baseline, draft, editor, featureId, paused, revalidate, stepOneSaved, target]);

  if (editor.load.phase === 'loading') {
    return <p className="config-editor__notice">Loading configuration…</p>;
  }
  if (editor.load.phase === 'error') {
    return (
      <ErrorSurface
        error={editor.load.error}
        variant="compact"
        localAction={retryAction(editor.reload)}
      />
    );
  }
  if (draft === null || baseline === null || target === null) return null;

  const pipelines = pairPipelines(target);
  const pair = target.pair;
  const pipeline = draft.pipeline;
  const fields =
    pipelines === null
      ? applicablePhaseFields(pipeline, false)
      : PHASE_FIELDS.filter((field) =>
          [pipelines.parent, pipelines.child].some((p) =>
            applicablePhaseFields(p, false).some((f) => f.key === field.key),
          ),
        );
  const reachTag = (reach: PairReach) =>
    pair === undefined || reach === 'both' ? null : (
      <span className="config-editor__reach" data-reach={reach}>
        {reach === 'parent' ? pair.parentName : pair.childName} only
      </span>
    );
  const workspace = target.workspace;
  const plan = pair === undefined ? null : planPairedSave(draft, baseline);
  const autoModeOnly =
    pair !== undefined &&
    draft.automaticReviewMode !== baseline.automaticReviewMode &&
    sameValue({ ...draft, automaticReviewMode: baseline.automaticReviewMode }, baseline);
  const saving = editor.save.kind === 'saving' || editor.save.kind === 'verifying';
  const uncertain = editor.save.kind === 'uncertain' || editor.save.kind === 'verifying';
  const owner = 'the server';
  const status = statusLine({
    save: editor.save,
    dirty: editor.dirty,
    conflicts: editor.conflicts.length,
    paused,
    owner,
    effectNote:
      pair === undefined
        ? 'Changes apply to the next dispatch. Saving doesn’t change Workspace defaults.'
        : `Changes apply to both ${pair.parentName} and ${pair.childName} from their next dispatch.`,
  });
  const blockedReason =
    editor.orphaned?.reason ??
    (target.pairBlocked === 'discard-pending'
      ? 'The pass is being discarded, so this configuration can’t be saved until that finishes.'
      : null);
  const locked = paused || editor.orphaned !== null;
  const setDraft = editor.setDraft;

  const requestAutoMode = (mode: string) => {
    const next = { ...draft, automaticReviewMode: mode as FeatureConfig['automaticReviewMode'] };
    const scope = featureConsentScope(next, baseline, workspace, featureId, pairIds);
    if (scope !== null && consented.current !== scope) {
      setConsent({ renewal: false, mode });
      return;
    }
    setDraft(next);
  };

  const consentTargets =
    pair === undefined
      ? [target.featureName]
      : [`${pair.parentName} (parent)`, `${pair.childName} (active pass)`];
  const inheriting = consent?.mode === 'default';
  const workspaceModels: PhaseModels = workspace.models;

  return (
    <div className="config-editor__host" data-paired={pair === undefined ? undefined : true}>
      <div
        className="config-editor"
        aria-label="Feature configuration editor"
        data-state={status.state}
      >
        {pair === undefined || pipelines === null ? null : (
          <p className="config-editor__paired-note">
            Shared by <b>{pair.parentName}</b> and <b>{pair.childName}</b>. Each keeps its own
            pipeline ({pipelineLabel(pipelines.parent)} and {pipelineLabel(pipelines.child)});
            settings marked with one name affect only that pipeline, and values for stages one
            pipeline skips are kept.
          </p>
        )}
        {editor.restored ? (
          <p className="config-editor__reminder">
            Your unsaved changes were restored and checked against the current values.
          </p>
        ) : null}
        {blockedReason === null ? null : (
          <div className="config-editor__blocked" data-tone="attention">
            <p>{blockedReason}</p>
            {editor.orphaned === null ? null : (
              <button
                type="button"
                className="config-editor__btn"
                onClick={() => {
                  editor.discard();
                  editor.reload();
                }}
              >
                Discard these edits
              </button>
            )}
          </div>
        )}
        {editor.conflicts.length === 0 ? null : (
          <ConflictReview
            conflicts={editor.conflicts}
            choices={editor.choices}
            catalogue={catalogueState.catalogue}
            disabled={paused}
            onChoose={editor.choose}
            onApply={editor.applyChoices}
          />
        )}
        <div className="config-editor__groups">
          <ModelsGroup
            scope="feature"
            value={draft}
            fields={fields}
            pipeline={pipeline}
            catalogue={catalogueState.catalogue}
            catalogueStatus={catalogueState.status}
            owner={owner}
            onRetryCatalogue={catalogueState.retry}
            disabled={locked}
            workspaceModels={workspaceModels}
            copied={copied}
            onCopied={(key) => setCopied((current) => new Set([...current, key]))}
            {...(pipelines === null
              ? {}
              : {
                  tagFor: (field) =>
                    reachTag(phaseReach(field.key, pipelines.parent, pipelines.child)),
                })}
            onChange={setDraft}
          />
          <BehaviorFields
            scope="feature"
            inquireness={draft.inquireness}
            disabled={locked}
            inputAlerts={{
              value: draft.inputNotifications,
              options: FEATURE_ALERT_OPTIONS,
              inherited: workspace.muteFeatureInput ? 'Muted' : 'Enabled',
            }}
            autoMode={{
              value: draft.automaticReviewMode,
              options: FEATURE_AUTOMATIC_REVIEW_OPTIONS,
              inherited: workspaceAutoMode(workspace),
            }}
            onInquireness={(inquireness) => setDraft({ ...draft, inquireness })}
            onInputAlerts={(mode) =>
              setDraft({
                ...draft,
                inputNotifications: mode as FeatureConfig['inputNotifications'],
              })
            }
            onAutoMode={requestAutoMode}
          />
          {pair === undefined && baseline.allowRemoteVerification !== undefined ? (
            <fieldset className="config-editor__group" disabled={locked}>
              <legend className="config-editor__group-title">Verification</legend>
              <label className="config-editor__gate">
                <input
                  type="checkbox"
                  aria-label="Allow remote verification"
                  checked={draft.allowRemoteVerification === true}
                  onChange={(event) =>
                    setDraft({ ...draft, allowRemoteVerification: event.target.checked })
                  }
                />
                <span className="config-editor__gate-text">
                  <b>Allow remote verification</b>
                  <span>
                    Implementation and QA can ask Agentico to push a snapshot of this feature to{' '}
                    <code>verification/{featureId}</code> on GitHub. This can include new files and
                    use Actions minutes. New snapshots can cancel older runs of the same workflow on
                    this branch. Pull requests and merges stay separate.
                  </span>
                </span>
              </label>
            </fieldset>
          ) : null}
          <GatesGroup
            scope="feature"
            pipeline={pipeline}
            checkpoints={draft.checkpoints}
            disabled={locked}
            manualPublishAvailable={target.snapshot.manualPublishAvailable}
            unpublishableRepos={target.snapshot.unpublishableRepos ?? []}
            {...(pipelines === null
              ? {}
              : {
                  pairPipelines: [pipelines.parent, pipelines.child] as const,
                  tagFor: (key) => reachTag(gateReach(key, pipelines.parent, pipelines.child)),
                })}
            onChange={(checkpoints) => setDraft({ ...draft, checkpoints })}
          />
        </div>
        <p className="config-editor__remembers">
          Saving also updates what the server remembers for this feature’s repositories and pipeline
          — models, effort, Inquireness, review stops and Manual publish — so new features in those
          repositories start from these values.
        </p>
        {plan?.split === true ? (
          <p className="config-editor__split-note">
            Review stops and Auto mode are saved in two steps for a shared configuration. Save
            changes first saves review stops and your other changes; Auto mode stays unsaved until
            you save it separately.
          </p>
        ) : null}
        {splitReport === null ? null : <p className="config-editor__split-report">{splitReport}</p>}
      </div>
      <ConfigSaveBar
        state={status.state}
        message={status.message}
        error={status.error}
        saveLabel={autoModeOnly && stepOneSaved ? 'Save Auto mode' : 'Save changes'}
        canSave={
          editor.dirty &&
          !saving &&
          !uncertain &&
          !paused &&
          editor.conflicts.length === 0 &&
          blockedReason === null
        }
        canReset={editor.dirty && !saving}
        recovery={
          uncertain
            ? {
                label:
                  editor.save.kind === 'uncertain' && editor.save.verifyError !== undefined
                    ? 'Retry check'
                    : 'Check saved values',
                onClick: () => void editor.verify(),
                disabled: editor.save.kind === 'verifying' || paused,
              }
            : null
        }
        onSave={() => void save()}
        onReset={() => {
          setSplitReport(null);
          setStepOneSaved(false);
          editor.reset();
        }}
      />
      {consent === null ? null : (
        <ConsentDialog
          variant="sheet"
          targets={consentTargets}
          scope={
            inheriting
              ? 'The workspace default skips permissions, so choosing Workspace default skips them here too, from the next request in running sessions; later workspace changes apply here as well.'
              : `This overrides the workspace default for ${consentTargets.join(' and ')}, from the next request in running sessions.`
          }
          {...(consent.renewal
            ? {
                renewal:
                  'What this save affects changed since you agreed, so confirm again before saving.',
              }
            : {})}
          confirmLabel={inheriting ? 'Use workspace default' : 'Confirm skip permissions'}
          onCancel={() => setConsent(null)}
          onConfirm={() => {
            const next = {
              ...draft,
              automaticReviewMode: consent.mode as FeatureConfig['automaticReviewMode'],
            };
            consented.current = featureConsentScope(
              next,
              baseline,
              consent.fresh?.workspace ?? workspace,
              featureId,
              consent.fresh?.pairIds ?? pairIds,
            );
            setConsent(null);
            setDraft(next);
          }}
        />
      )}
      {dismissing ? (
        <DismissDialog
          subject={
            pair === undefined ? target.featureName : `${pair.parentName} and ${pair.childName}`
          }
          uncertain={editor.save.kind === 'uncertain'}
          onKeepEditing={() => setDismissing(false)}
          onDiscard={() => {
            setDismissing(false);
            editor.discard();
            onDismissed?.();
          }}
        />
      ) : null}
    </div>
  );
}
