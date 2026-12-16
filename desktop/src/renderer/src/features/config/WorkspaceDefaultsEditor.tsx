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
 * The workspace's defaults for new work, edited as a verified draft that
 * belongs to one server. The draft survives pane switches, server switches
 * and disconnects in memory; Reset returns to the verified values without
 * sending anything; Save rechecks, writes and reads back on the same server.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ModelCatalogue,
  WorkspaceDefaults,
  WorkspaceDefaultsTarget,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction } from '../../hooks';
import { useSettingsDrafts } from '../settings/settingsDrafts';
import { BehaviorFields, GatesGroup } from './BehaviorFields';
import { ConfigSaveBar } from './ConfigSaveBar';
import { ConflictReview } from './ConflictReview';
import { ConsentDialog } from './ConsentDialog';
import { applicablePhaseFields } from './configModel';
import {
  WORKSPACE_MERGE_UNITS,
  withWorkspaceAutoMode,
  workspaceAutoMode,
  workspaceConsentScope,
} from './configMerge';
import { useCatalogueState } from './ModelEffortField';
import { ModelsGroup } from './ModelsGroup';
import { statusLine } from './saveStatus';
import { useConfigDraft } from './useConfigDraft';

const WORKSPACE_ALERT_OPTIONS = [
  { value: 'enabled', label: 'Enabled' },
  { value: 'muted', label: 'Muted' },
] as const;

const WORKSPACE_AUTOMATIC_REVIEW_OPTIONS = [
  { value: 'disabled', label: 'Disabled' },
  { value: 'enabled', label: 'Enabled' },
  { value: 'dangerously_skip_permissions', label: 'Dangerously Skip Permissions' },
] as const;

const EFFECT_NOTE =
  'New features copy these values when created. Saving doesn’t change existing features’ own settings.';

/** Whose defaults these are, as the Settings target names them. */
export interface DefaultsOwner {
  serverKey: string | null;
  /** The scope label people read ("Local · ~/agentico", "Remote · Lab · 3f2a1c"). */
  name: string;
  status: 'ready' | 'connecting' | 'lost';
  generation: number;
}

export interface WorkspaceDefaultsEditorProps {
  catalogue?: ModelCatalogue | null;
  owner?: DefaultsOwner;
  /**
   * Places the editor's body and its save bar; the Settings pane pins the
   * bar in its footer. Without it both render in one block.
   */
  frame?(parts: { body: ReactNode; footer: ReactNode; state: string }): ReactNode;
}

const UNKNOWN_OWNER: DefaultsOwner = {
  serverKey: null,
  name: 'this server',
  status: 'ready',
  generation: 0,
};

export function WorkspaceDefaultsEditor({
  catalogue: catalogueOverride = null,
  owner = UNKNOWN_OWNER,
  frame,
}: WorkspaceDefaultsEditorProps) {
  const catalogueState = useCatalogueState();
  const catalogue = catalogueOverride ?? catalogueState.catalogue;
  const catalogueStatus = catalogueOverride !== null ? 'ready' : catalogueState.status;
  const paused = owner.status !== 'ready';

  const editor = useConfigDraft<WorkspaceDefaults, WorkspaceDefaultsTarget>({
    units: WORKSPACE_MERGE_UNITS,
    read: () => window.agentico.readWorkspaceDefaultsTarget(),
    baselineOf: (target) => target.defaults,
    identityOf: () => 'workspace',
    draftKey:
      owner.serverKey === null
        ? null
        : { serverKey: owner.serverKey, editor: 'workspace-defaults' },
    draftLabel: `Workspace defaults on ${owner.name}`,
  });
  const { revalidate } = editor;

  // A return to readiness, or any reconnect, rechecks the draft against fresh values.
  const lastReady = useRef<number | null>(null);
  useEffect(() => {
    if (owner.status !== 'ready') return;
    if (lastReady.current !== null && lastReady.current !== owner.generation) void revalidate();
    lastReady.current = owner.generation;
  }, [owner.status, owner.generation, revalidate]);

  // Saves elsewhere (another window, another client) reconcile here.
  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (event.type !== 'invalidated') return;
        if (
          event.kind === 'resync' ||
          (event.kind === 'config.updated' && event.featureId === undefined)
        ) {
          void revalidate();
        }
      }),
    [revalidate],
  );

  const [consent, setConsent] = useState<{ renewal: boolean } | null>(null);
  const consented = useRef<string | null>(null);

  const others = useSettingsDrafts().filter(
    (entry) => entry.key.editor === 'workspace-defaults' && entry.key.serverKey !== owner.serverKey,
  );

  const { draft, baseline } = editor;
  const consentScope =
    draft === null || baseline === null
      ? null
      : workspaceConsentScope(draft, baseline, owner.serverKey);

  const save = useCallback(() => {
    if (draft === null || paused || editor.conflicts.length > 0) return;
    if (consentScope !== null && consented.current !== consentScope) {
      setConsent({ renewal: true });
      return;
    }
    void editor.submit(
      ({ target, draft: current }) =>
        window.agentico.saveWorkspaceDefaultsTarget({
          binding: target.binding,
          expected: target.defaults,
          defaults: current,
        }),
      draft,
    );
  }, [consentScope, draft, editor, paused]);

  const fields = useMemo(
    () => applicablePhaseFields(draft?.pipeline ?? '', true),
    [draft?.pipeline],
  );

  if (editor.load.phase === 'loading') {
    const body = <p className="config-editor__notice">Loading workspace defaults…</p>;
    return frame === undefined ? body : frame({ body, footer: null, state: 'loading' });
  }
  if (editor.load.phase === 'error') {
    const body = (
      <ErrorSurface
        error={editor.load.error}
        variant="compact"
        localAction={retryAction(editor.reload)}
      />
    );
    return frame === undefined ? body : frame({ body, footer: null, state: 'failed' });
  }
  if (draft === null || baseline === null) return null;

  const saving = editor.save.kind === 'saving' || editor.save.kind === 'verifying';
  const uncertain = editor.save.kind === 'uncertain' || editor.save.kind === 'verifying';
  const status = statusLine({
    save: editor.save,
    dirty: editor.dirty,
    conflicts: editor.conflicts.length,
    paused,
    owner: owner.name,
    effectNote: EFFECT_NOTE,
  });
  const setDraft = editor.setDraft;

  const body = (
    <div className="config-editor" aria-label="Workspace defaults editor" data-state={status.state}>
      {others.length === 0 ? null : (
        <p className="config-editor__reminder">
          You also have unsaved changes in{' '}
          {others.map((entry) => entry.label ?? 'another server').join(', ')}. Switch to that server
          to save or reset them.
        </p>
      )}
      {editor.restored ? (
        <p className="config-editor__reminder">
          Your unsaved changes were restored and checked against the current values.
        </p>
      ) : null}
      {editor.conflicts.length === 0 ? null : (
        <ConflictReview
          conflicts={editor.conflicts}
          choices={editor.choices}
          catalogue={catalogue}
          disabled={paused}
          onChoose={editor.choose}
          onApply={editor.applyChoices}
        />
      )}
      <div className="config-editor__groups">
        <ModelsGroup
          scope="workspace"
          value={draft}
          fields={fields}
          pipeline={draft.pipeline}
          catalogue={catalogue}
          catalogueStatus={catalogueStatus}
          owner={owner.name}
          onRetryCatalogue={catalogueState.retry}
          disabled={paused}
          copied={new Set()}
          onCopied={() => undefined}
          onChange={setDraft}
        />
        <BehaviorFields
          scope="workspace"
          inquireness={draft.inquireness}
          disabled={paused}
          inputAlerts={{
            value: draft.muteFeatureInput ? 'muted' : 'enabled',
            options: WORKSPACE_ALERT_OPTIONS,
          }}
          autoMode={{
            value: workspaceAutoMode(draft),
            options: WORKSPACE_AUTOMATIC_REVIEW_OPTIONS,
          }}
          onInquireness={(inquireness) => setDraft({ ...draft, inquireness })}
          onInputAlerts={(mode) => setDraft({ ...draft, muteFeatureInput: mode === 'muted' })}
          onAutoMode={(mode) => {
            const next = withWorkspaceAutoMode(draft, mode);
            const scope = workspaceConsentScope(next, baseline, owner.serverKey);
            if (scope !== null && consented.current !== scope) {
              setConsent({ renewal: false });
              return;
            }
            setDraft(next);
          }}
        />
        <GatesGroup
          scope="workspace"
          pipeline={draft.pipeline}
          checkpoints={draft.checkpoints}
          disabled={paused}
          manualPublishAvailable
          onChange={(checkpoints) => setDraft({ ...draft, checkpoints })}
        />
      </div>
      {consent === null ? null : (
        <ConsentDialog
          variant={frame === undefined ? 'sheet' : 'settings'}
          targets={[
            `Every feature on ${owner.name} set to Workspace default for Auto mode`,
            `New features created on ${owner.name}`,
          ]}
          scope={`This applies to all features using the workspace default on ${owner.name}, including running sessions from their next request.`}
          {...(consent.renewal
            ? {
                renewal:
                  'What this save affects changed since you last agreed, so confirm again before saving.',
              }
            : {})}
          confirmLabel="Confirm skip permissions"
          onCancel={() => setConsent(null)}
          onConfirm={() => {
            const next = withWorkspaceAutoMode(draft, 'dangerously_skip_permissions');
            consented.current = workspaceConsentScope(next, baseline, owner.serverKey);
            setConsent(null);
            setDraft(next);
          }}
        />
      )}
    </div>
  );

  const footer = (
    <ConfigSaveBar
      state={status.state}
      message={status.message}
      error={status.error}
      canSave={editor.dirty && !saving && !uncertain && !paused && editor.conflicts.length === 0}
      canReset={editor.dirty && !saving}
      recovery={
        editor.save.kind === 'uncertain' || editor.save.kind === 'verifying'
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
      onSave={save}
      onReset={editor.reset}
    />
  );

  if (frame !== undefined) return frame({ body, footer, state: status.state });
  return (
    <div className="config-editor__host">
      {body}
      {footer}
    </div>
  );
}
