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
 * Shared clone surface: the repository-clone form and the operation-state
 * view used by both entry points — the Settings workspace pane and the
 * creation sheet's picker. Both use the same URL/destination validation,
 * editable folder suggestion, ordered configured roots, first usable root
 * selection, server/destination preview, canonical error mapping, and
 * operation-state presentation; only their surrounding chrome differs.
 * The destination-root control (shared with repository creation) also
 * offers the native folder chooser on a local server: choosing or creating
 * a folder persists it as a workspace root before any preparation starts.
 */
import { useEffect, useRef, useState } from 'react';
import { ErrorSurface } from '../components/ErrorSurface';
import { FieldError, fieldAriaDescribedBy, fieldAriaInvalid } from '../components/FieldError';
import { parseIpcError } from '../wizard/ipcError';
import { FolderReview, useReviewedFolderSave } from './FolderReview';
import {
  computerLabel,
  readyServerKey,
  reconcileDestinationRoot,
  withoutTrailingSeparators,
} from './folderPreparation';
import type {
  CanonicalError,
  CloneOperation,
  ConnectionState,
  ReadinessSnapshot,
  WorkspaceRootState,
} from '../../../shared/ipc';

export const CLONE_STATE_LABELS: Record<CloneOperation['state'], string> = {
  accepted: 'Starting',
  running: 'Cloning',
  finalizing: 'Publishing into the workspace',
  cancelling: 'Cancelling',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
  cleanup_pending: 'Cleanup pending',
};

export const CLONE_ACTIVE_STATES: CloneOperation['state'][] = [
  'accepted',
  'running',
  'finalizing',
  'cancelling',
];

export const RETRYABLE_STATES: CloneOperation['state'][] = ['failed', 'cancelled', 'interrupted'];

/** Strips a trailing ".git" and trailing slashes, mirroring the server's suggestion rule. */
function suggestDestination(remote: string): string {
  let trimmed = remote
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
  const lastSegment = trimmed.split('/').pop() ?? '';
  trimmed = lastSegment;
  if (trimmed.includes(':')) {
    trimmed =
      trimmed
        .slice(trimmed.lastIndexOf(':') + 1)
        .split('/')
        .pop() ?? '';
  }
  trimmed = trimmed.replace(/\.git$/, '');
  return trimmed.slice(0, 128);
}

/**
 * Client-side remote rules, mirroring the server's: HTTP(S), SSH and
 * SCP-style Git URLs only, never a local path or file URL, and never a URL
 * carrying credentials, a query or a fragment. Messages never echo the
 * input, so a pasted token is not repeated on screen.
 */
export function checkCloneRemote(value: string): string | null {
  const remote = value.trim();
  if (remote === '') return 'A repository URL is required.';
  if (/^file:/i.test(remote) || /^(\/|\.{1,2}\/|~|[A-Za-z]:[\\/])/.test(remote)) {
    return 'Local paths and file URLs cannot be cloned here. Use an https://, http://, ssh:// or SCP-style repository URL.';
  }
  if (!/^(https?:\/\/|ssh:\/\/)|^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^/]/.test(remote)) {
    return 'Use an https://, http://, ssh:// or SCP-style repository URL.';
  }
  if (/[?#]/.test(remote)) {
    return 'Remove the query or fragment (the part after ? or #) from the repository URL.';
  }
  const scheme = /^([a-z]+):\/\/([^/]*)/i.exec(remote);
  if (scheme !== null) {
    const authority = scheme[2] ?? '';
    const at = authority.lastIndexOf('@');
    if (at !== -1) {
      const userinfo = authority.slice(0, at);
      if (/^https?$/i.test(scheme[1] ?? '') || userinfo.includes(':')) {
        return 'Remove the username, password or token from the URL. The server uses its own Git credentials.';
      }
    }
  }
  return null;
}

/** The remote as safe to display: any userinfo is dropped. */
export function displayRemote(value: string): string {
  return value.trim().replace(/^([a-z]+:\/\/)[^/@]*@/i, '$1');
}

export function serverDescriptor(connection: ConnectionState): string {
  if (connection.status === 'ready') {
    return connection.kind === 'remote' ? 'the remote server' : 'this computer';
  }
  return 'the connected server';
}

export interface CloneStartInput {
  remoteUrl: string;
  rootPath: string;
  destination: string;
  idempotencyKey: string;
}

/** The roots usable as a clone/create destination, in the server's configured order. */
export function cloneEligibleRoots(
  workspaceRoots: readonly WorkspaceRootState[],
): WorkspaceRootState[] {
  return workspaceRoots.filter((root) => root.valid && root.cloneEligible);
}

/**
 * The shared destination-root control: the ordered configured roots with
 * the first usable root as the default, plus the native folder chooser on
 * a local server. Choosing a folder never saves it: the shared folder
 * review names the server and path and explains persistence, and only its
 * explicit “Add this folder” saves the root through the runtime-config
 * mutation. The refreshed entry is selected only when it is a usable
 * destination. Cancelling the chooser or the review keeps the current root
 * and every form input. A review (and any save in flight) is bound to the
 * server that was connected when the chooser opened: a switch discards it.
 *
 * An explicit choice survives refreshes while it stays usable; one that
 * stops being usable is cleared with its reason so it must be reviewed,
 * never silently replaced by another root.
 */
export function DestinationRootControl({
  idPrefix,
  workspaceRoots,
  connection,
  value,
  onValueChange,
  onReadinessChanged,
  serverError = null,
  disabled = false,
}: {
  /** Element-id prefix so two mounted forms never collide. */
  idPrefix: string;
  workspaceRoots: readonly WorkspaceRootState[];
  connection: ConnectionState;
  value: string;
  onValueChange(path: string): void;
  /** Notifies the owner of the authoritative root list after an addition. */
  onReadinessChanged?(snapshot: ReadinessSnapshot): void;
  /** A submit-time rejection associated with the root control. */
  serverError?: string | null;
  disabled?: boolean;
}) {
  const cloneable = cloneEligibleRoots(workspaceRoots);
  const localServer = connection.status === 'ready' && connection.kind === 'local';
  const serverKey = readyServerKey(connection);
  const [picking, setPicking] = useState(false);
  const [review, setReview] = useState<{ path: string; serverKey: string | null } | null>(null);
  const [chooserError, setChooserError] = useState<string | null>(null);
  const [explicit, setExplicit] = useState(false);
  const [invalidChoice, setInvalidChoice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<CanonicalError | null>(null);
  const chooseRef = useRef<HTMLButtonElement | null>(null);
  const serverKeyRef = useRef(serverKey);
  serverKeyRef.current = serverKey;
  const pickAttemptRef = useRef(0);
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;

  const folderSave = useReviewedFolderSave({
    connection,
    onSaved: (fresh, savedPath) => {
      setReview(null);
      onReadinessChanged?.(fresh);
      // Select the authoritative entry the server reported — never the raw
      // picked path — and only when it is a usable destination.
      const wanted = withoutTrailingSeparators(savedPath);
      const entry = fresh.workspaceRoots.find(
        (root) => withoutTrailingSeparators(root.path) === wanted,
      );
      if (entry === undefined) {
        setChooserError('The server did not report the chosen folder as a workspace root.');
        return;
      }
      if (!entry.valid || !entry.cloneEligible) {
        setChooserError(
          entry.cloneIssue?.summary ??
            entry.issue?.summary ??
            'The chosen folder cannot be used as a destination root.',
        );
        return;
      }
      setExplicit(true);
      setInvalidChoice(null);
      onValueChangeRef.current(entry.path);
      chooseRef.current?.focus();
    },
  });
  const resetSave = folderSave.reset;

  // A switch of server discards the review and any pending chooser result.
  useEffect(() => {
    pickAttemptRef.current += 1;
    setReview(null);
    setPicking(false);
    setChooserError(null);
    setRefreshError(null);
    resetSave();
  }, [serverKey, resetSave]);

  // Keep the selection valid as readiness changes (see the doc comment).
  useEffect(() => {
    if (value === '' && invalidChoice !== null) return;
    const next = reconcileDestinationRoot(value, explicit, workspaceRoots);
    if (next.invalid !== null) {
      setInvalidChoice(next.invalid);
      setExplicit(false);
      onValueChangeRef.current('');
      return;
    }
    if (next.value !== value) onValueChangeRef.current(next.value);
  }, [workspaceRoots, value, explicit, invalidChoice]);

  const handleChooseFolder = (): void => {
    if (picking || disabled || folderSave.state.phase === 'saving') return;
    const attempt = ++pickAttemptRef.current;
    const startKey = serverKeyRef.current;
    setPicking(true);
    setChooserError(null);
    void window.agentico.pickWorkspaceDirectory().then(
      (picked) => {
        if (attempt !== pickAttemptRef.current || serverKeyRef.current !== startKey) return;
        setPicking(false);
        // Cancelling the chooser preserves the current root and the form.
        if (picked.path === null) return;
        folderSave.reset();
        setReview({ path: picked.path, serverKey: startKey });
      },
      (e: unknown) => {
        if (attempt !== pickAttemptRef.current) return;
        setPicking(false);
        const parsed = parseIpcError(e);
        if (parsed.code === 'E_SERVER_SWITCHED' || parsed.code === 'E_REQUIRES_LOCAL_SERVER') {
          return;
        }
        setChooserError(parsed.summary);
      },
    );
  };

  const handleRefresh = (): void => {
    if (refreshing) return;
    const startKey = serverKeyRef.current;
    setRefreshing(true);
    setRefreshError(null);
    void window.agentico.getReadiness().then(
      (snapshot) => {
        if (serverKeyRef.current !== startKey) return;
        setRefreshing(false);
        onReadinessChanged?.(snapshot);
      },
      (e: unknown) => {
        if (serverKeyRef.current !== startKey) return;
        setRefreshing(false);
        setRefreshError(parseIpcError(e));
      },
    );
  };

  const selectId = `${idPrefix}-root-select`;
  const error = serverError ?? chooserError ?? invalidChoice;
  const describedBy = `${idPrefix}-root-error`;
  const busy = picking || folderSave.state.phase === 'saving';

  return (
    <div className="settings-panel__clone-field">
      <label htmlFor={selectId}>Destination root</label>
      <div className="settings-panel__clone-root-row">
        {cloneable.length === 0 ? (
          <p className="settings-panel__clone-no-roots" id={selectId}>
            {localServer
              ? 'No clone-eligible workspace root yet. Choose a folder to add one.'
              : `No clone-eligible workspace root on ${serverDescriptor(connection)}. Ask the server administrator to configure a writable, non-repository folder as a workspace root, then refresh.`}
          </p>
        ) : (
          <select
            id={selectId}
            value={value}
            disabled={disabled}
            onChange={(event) => {
              setExplicit(true);
              setInvalidChoice(null);
              onValueChange(event.target.value);
            }}
            aria-invalid={fieldAriaInvalid(error !== null)}
            aria-describedby={fieldAriaDescribedBy(describedBy, error !== null)}
          >
            {value === '' ? (
              <option value="" disabled>
                Choose a destination root
              </option>
            ) : null}
            {cloneable.map((root) => (
              <option key={root.path} value={root.path}>
                {root.path}
              </option>
            ))}
          </select>
        )}
        {localServer ? (
          <button
            ref={chooseRef}
            type="button"
            className="settings-panel__clone-choose"
            onClick={handleChooseFolder}
            disabled={disabled || busy}
          >
            {picking ? 'Choosing…' : 'Choose folder…'}
          </button>
        ) : cloneable.length === 0 ? (
          <button
            type="button"
            className="settings-panel__clone-choose"
            onClick={handleRefresh}
            disabled={refreshing}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        ) : null}
      </div>
      <FieldError id={describedBy} message={error} />
      {refreshError !== null ? (
        <ErrorSurface
          error={refreshError}
          variant="compact"
          caption="The root list could not be refreshed"
        />
      ) : null}
      {review !== null && localServer && review.serverKey === serverKey ? (
        <FolderReview
          idPrefix={idPrefix}
          path={review.path}
          serverLabel={computerLabel(connection)}
          confirmLabel="Add this folder"
          state={folderSave.state}
          onConfirm={() => folderSave.save(review.path)}
          onRecheck={() => folderSave.recheck(review.path)}
          onChooseAnother={handleChooseFolder}
          onCancel={() => {
            folderSave.reset();
            setReview(null);
            chooseRef.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * The clone form. `onStart` performs the actual start and rejects with the
 * canonical error when the server refuses; the form maps canonical
 * rejections onto their controls and clears itself on acceptance.
 */
export function CloneRepositoryForm({
  workspaceRoots,
  connection,
  idPrefix,
  onStart,
  onStarted,
  onReadinessChanged,
  disabled = false,
}: {
  workspaceRoots: readonly WorkspaceRootState[];
  connection: ConnectionState;
  /** Element-id prefix so two mounted forms never collide. */
  idPrefix: string;
  onStart(input: CloneStartInput): Promise<void>;
  onStarted?(input: CloneStartInput): void;
  onReadinessChanged?(snapshot: ReadinessSnapshot): void;
  disabled?: boolean;
}) {
  const cloneableRoots = cloneEligibleRoots(workspaceRoots);
  const [remote, setRemote] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [destination, setDestination] = useState('');
  const [destinationEdited, setDestinationEdited] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [rootError, setRootError] = useState<string | null>(null);
  const [destinationError, setDestinationError] = useState<string | null>(null);
  const [formError, setFormError] = useState<CanonicalError | null>(null);
  const [starting, setStarting] = useState(false);

  const handleRemoteChange = (value: string): void => {
    setRemote(value);
    setRemoteError(null);
    if (!destinationEdited) {
      setDestination(suggestDestination(value));
    }
  };

  const handleStart = (): void => {
    if (starting) return;
    setFormError(null);
    const trimmedRemote = remote.trim();
    const trimmedDestination = destination.trim();
    let valid = true;
    const remoteProblem = checkCloneRemote(trimmedRemote);
    setRemoteError(remoteProblem);
    if (remoteProblem !== null) valid = false;
    if (rootPath === '') {
      setRootError('Choose a destination root.');
      valid = false;
    } else {
      setRootError(null);
    }
    if (trimmedDestination === '') {
      setDestinationError('A destination folder name is required.');
      valid = false;
    } else if (/[\\/\s]|^\.|\.$|^-/.test(trimmedDestination) || trimmedDestination.length > 128) {
      setDestinationError(
        'The destination must be a single new folder name of up to 128 characters (no separators, dots at the edges, or leading dash).',
      );
      valid = false;
    } else {
      setDestinationError(null);
    }
    if (!valid) return;
    setStarting(true);
    const input: CloneStartInput = {
      remoteUrl: trimmedRemote,
      rootPath,
      destination: trimmedDestination,
      idempotencyKey: crypto.randomUUID(),
    };
    void onStart(input)
      .then(() => {
        setStarting(false);
        setRemote('');
        setDestination('');
        setDestinationEdited(false);
        onStarted?.(input);
      })
      .catch((e: unknown) => {
        setStarting(false);
        const parsed = parseIpcError(e);
        // Field-associated rejections land on their control; everything
        // else renders once at the form level.
        if (parsed.code === 'clone_remote_invalid') {
          setRemoteError(parsed.summary);
        } else if (parsed.code === 'clone_root_ineligible') {
          setRootError(parsed.summary);
        } else if (
          parsed.code === 'clone_destination_invalid' ||
          parsed.code === 'clone_destination_exists' ||
          parsed.code === 'clone_destination_reserved' ||
          parsed.code === 'clone_destination_shadowed'
        ) {
          setDestinationError(parsed.summary);
        } else {
          setFormError(parsed);
        }
      });
  };

  const destinationPreview =
    rootPath !== '' && destination.trim() !== ''
      ? `${rootPath.replace(/\/+$/, '')}/${destination.trim()}`
      : null;

  return (
    <div className="settings-panel__clone-form">
      <div className="settings-panel__clone-field">
        <label htmlFor={`${idPrefix}-remote`}>Repository URL</label>
        <input
          id={`${idPrefix}-remote`}
          type="text"
          value={remote}
          onChange={(event) => handleRemoteChange(event.target.value)}
          placeholder="https://github.com/owner/repository.git"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={fieldAriaInvalid(remoteError !== null)}
          aria-describedby={fieldAriaDescribedBy(`${idPrefix}-remote-error`, remoteError !== null)}
        />
        <FieldError id={`${idPrefix}-remote-error`} message={remoteError} />
      </div>

      <DestinationRootControl
        idPrefix={`${idPrefix}-root`}
        workspaceRoots={workspaceRoots}
        connection={connection}
        value={rootPath}
        onValueChange={setRootPath}
        onReadinessChanged={onReadinessChanged}
        serverError={rootError}
        disabled={disabled || starting}
      />

      <div className="settings-panel__clone-field">
        <label htmlFor={`${idPrefix}-destination`}>Folder name</label>
        <input
          id={`${idPrefix}-destination`}
          type="text"
          value={destination}
          onChange={(event) => {
            setDestinationEdited(true);
            setDestination(event.target.value);
            setDestinationError(null);
          }}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={fieldAriaInvalid(destinationError !== null)}
          aria-describedby={fieldAriaDescribedBy(
            `${idPrefix}-destination-error`,
            destinationError !== null,
          )}
        />
        <FieldError id={`${idPrefix}-destination-error`} message={destinationError} />
      </div>

      {destinationPreview !== null ? (
        <p className="settings-panel__clone-preview">
          {remote.trim() !== '' && checkCloneRemote(remote) === null ? (
            <>
              Clones <code>{displayRemote(remote)}</code> into{' '}
            </>
          ) : (
            'Will clone into '
          )}
          <code>{destinationPreview}</code> on {computerLabel(connection)}. The repository is
          published into the workspace when the clone finishes; nothing is pushed.
        </p>
      ) : null}

      {formError !== null ? <ErrorSurface error={formError} variant="compact" /> : null}

      <button
        type="button"
        className="setup-wizard__action"
        onClick={handleStart}
        disabled={starting || disabled || cloneableRoots.length === 0}
      >
        {starting ? 'Starting…' : 'Clone repository'}
      </button>
    </div>
  );
}

/**
 * The shared consent wording for the explicit initial commit. Both entry
 * points — the unborn clone-success offer and the later opt-in beside an
 * unborn catalog row — present exactly this explanation.
 */
const INITIALIZE_CONSENT_COPY =
  "Create initial commit makes one empty local commit on the repository's current branch using Agentico's identity. The origin remote and the branch are kept, existing files are untouched, and nothing is pushed.";

/**
 * The controller for one initialize offer: whether an attempt is pending,
 * its scoped canonical error, and the explicit actions. Clicking Create
 * initial commit is the explicit consent the wording explains.
 */
export interface InitializeOfferController {
  pending: boolean;
  /** The owner's data is stale: the offer stays visible but cannot be used. */
  paused?: boolean;
  error: CanonicalError | null;
  onInitialize(): void;
  onDecline(): void;
}

/**
 * The shared initialize offer: the consent explanation plus the two
 * explicit actions. Hosts scope pending/error to the repository action and
 * decide visibility (an offer declined with Not now is hidden by its host,
 * never by this component).
 */
export function InitializeOffer({
  idPrefix,
  controller,
}: {
  /** Element-id prefix so mounted offers never collide. */
  idPrefix: string;
  controller: InitializeOfferController;
}) {
  return (
    <div className="settings-panel__clone-initialize" data-initialize-offer="">
      <p className="settings-panel__clone-initialize-copy" id={`${idPrefix}-initialize-copy`}>
        {INITIALIZE_CONSENT_COPY}
      </p>
      {controller.error !== null ? (
        <ErrorSurface error={controller.error} variant="compact" />
      ) : null}
      <div className="settings-panel__clone-initialize-actions">
        <button
          type="button"
          className="settings-panel__clone-action"
          disabled={controller.pending || controller.paused === true}
          aria-describedby={`${idPrefix}-initialize-copy`}
          onClick={controller.onInitialize}
        >
          {controller.pending ? 'Creating…' : 'Create initial commit'}
        </button>
        <button
          type="button"
          className="settings-panel__clone-action settings-panel__clone-action--secondary"
          disabled={controller.pending}
          onClick={controller.onDecline}
        >
          Not now
        </button>
      </div>
    </div>
  );
}

/**
 * One operation's state presentation: destination, state, progress, the
 * published key, failure/cleanup issues, and the live recovery actions.
 * `initialize` drives the explicit-initialization offer for an unborn
 * success; the host owns visibility (declined offers pass null).
 */
export function CloneOperationView({
  operation,
  serverLabel,
  actionPending,
  actionsPaused = false,
  onAction,
  initialize = null,
}: {
  operation: CloneOperation;
  serverLabel: string;
  actionPending: string | null;
  /** The owner's data is stale: Cancel, cleanup and Retry wait for a fresh read. */
  actionsPaused?: boolean;
  onAction(action: 'cancel' | 'cleanup' | 'retry', operation: CloneOperation): void;
  /** The initialize offer controller for an unborn success, when offered. */
  initialize?: InitializeOfferController | null;
}) {
  return (
    <div className="settings-panel__clone-operation">
      <div className="settings-panel__clone-operation-head">
        <b className="settings-panel__clone-operation-destination">{operation.destination}</b>
        <span className="settings-panel__clone-operation-path">
          <code>{operation.destinationPath}</code>
        </span>
        <span
          className={`settings-panel__clone-operation-state is-${operation.state}`}
          data-state={operation.state}
        >
          {CLONE_STATE_LABELS[operation.state]}
        </span>
      </div>
      {CLONE_ACTIVE_STATES.includes(operation.state) ? (
        <div
          className="settings-panel__clone-progress-bar"
          role="progressbar"
          aria-label={`Clone progress for ${operation.destination}`}
          aria-valuetext={operation.progress || CLONE_STATE_LABELS[operation.state]}
        >
          <span />
        </div>
      ) : null}
      {operation.stage !== undefined && CLONE_ACTIVE_STATES.includes(operation.state) ? (
        <p className="settings-panel__clone-operation-progress" role="status">
          {operation.progress !== undefined && operation.progress !== ''
            ? operation.progress
            : CLONE_STATE_LABELS[operation.state]}
        </p>
      ) : null}
      {operation.state === 'succeeded' && operation.cancelRequested ? (
        <p className="settings-panel__clone-operation-issue">
          The clone finished before it could be cancelled; the repository exists. Nothing was
          removed — select it yourself if you want it.
        </p>
      ) : null}
      {operation.state === 'succeeded' && operation.published !== undefined ? (
        <p className="settings-panel__clone-operation-progress">
          Published as {operation.published.repoKey}
          {operation.published.hasHead
            ? ''
            : ' — no commits yet; an initial commit is required before feature use'}
        </p>
      ) : null}
      {initialize !== null &&
      operation.state === 'succeeded' &&
      operation.published !== undefined &&
      !operation.published.hasHead ? (
        <InitializeOffer idPrefix={`operation-${operation.id}`} controller={initialize} />
      ) : null}
      {operation.state === 'cleanup_pending' ? (
        <p className="settings-panel__clone-operation-issue">
          {operation.cleanupIssue ?? 'Cleanup could not be proved safe yet.'} The staged data is
          kept untouched on {serverLabel} until a cleanup recheck proves it is safe to remove.
        </p>
      ) : null}
      {operation.error !== undefined && operation.state !== 'cleanup_pending' ? (
        <p className="settings-panel__clone-operation-issue">
          {operation.error.title}: {operation.error.summary}
        </p>
      ) : null}
      <div className="settings-panel__clone-operation-actions">
        {CLONE_ACTIVE_STATES.includes(operation.state) ? (
          <button
            type="button"
            className="settings-panel__clone-action"
            disabled={actionsPaused || actionPending !== null || operation.cancelRequested}
            onClick={() => onAction('cancel', operation)}
          >
            {operation.cancelRequested ? 'Cancelling…' : 'Cancel clone'}
          </button>
        ) : null}
        {operation.state === 'cleanup_pending' ? (
          <button
            type="button"
            className="settings-panel__clone-action"
            disabled={actionsPaused || actionPending !== null}
            onClick={() => onAction('cleanup', operation)}
          >
            Retry cleanup
          </button>
        ) : null}
        {RETRYABLE_STATES.includes(operation.state) ? (
          <button
            type="button"
            className="settings-panel__clone-action"
            disabled={actionsPaused || actionPending !== null}
            onClick={() => onAction('retry', operation)}
          >
            Retry clone
          </button>
        ) : null}
      </div>
    </div>
  );
}
