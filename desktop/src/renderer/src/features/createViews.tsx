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
 * Shared repository-creation surface: the create form used by both entry
 * points — the Settings workspace pane and the creation sheet's picker. It
 * embeds the same destination-root control as the clone form (native
 * chooser on a local server, administrator-configured roots on a remote
 * one), an editable child folder name, the connected-server/destination
 * preview, and the explicit initial-commit consent the server requires
 * before any filesystem mutation.
 */
import { useEffect, useRef, useState } from 'react';
import { ErrorSurface } from '../components/ErrorSurface';
import { FieldError, fieldAriaDescribedBy, fieldAriaInvalid } from '../components/FieldError';
import { parseIpcError } from '../wizard/ipcError';
import type {
  CanonicalError,
  ConnectionState,
  CreateRepositoryResult,
  ReadinessSnapshot,
  RepositoryState,
  WorkspaceRootState,
} from '../../../shared/ipc';
import { cloneEligibleRoots, DestinationRootControl } from './cloneViews';
import { isUncertainCreationError } from './creationSubmission';
import { computerLabel, readyServerKey, withoutTrailingSeparators } from './folderPreparation';

export interface CreateRepositoryStartInput {
  rootPath: string;
  destination: string;
  idempotencyKey: string;
  consent: true;
}

/** The target an acknowledgment was given for. */
export interface CreateConsentTarget {
  serverKey: string | null;
  rootPath: string;
  destination: string;
}

const CREATE_CONSENT_COPY =
  "Create makes one empty initial commit on the main branch using Agentico's identity, with no origin remote and no push.";

const NAME_LIMIT = 128;

/** The full path a create would produce, or null until both parts exist. */
function previewPath(rootPath: string, destination: string): string | null {
  const name = destination.trim();
  return rootPath !== '' && name !== '' ? `${withoutTrailingSeparators(rootPath)}/${name}` : null;
}

/** Why a child name cannot be used, or null. */
export function childNameProblem(name: string): string | null {
  if (name === '') return 'A repository folder name is required.';
  if (name.length > NAME_LIMIT) return `Use ${NAME_LIMIT} characters or fewer.`;
  if (name === '.' || name === '..' || /[\\/\s]|^\.|\.$|^-/.test(name)) {
    return 'The repository must be a single new folder name (no separators, dots at the edges, or leading dash).';
  }
  return null;
}

/** A lost creation reply and what reading current state has shown since. */
type UncertainCreate =
  | { phase: 'checking'; input: CreateRepositoryStartInput; error: CanonicalError }
  | {
      phase: 'match';
      input: CreateRepositoryStartInput;
      error: CanonicalError;
      repository: RepositoryState;
    }
  | { phase: 'none'; input: CreateRepositoryStartInput; error: CanonicalError }
  | {
      phase: 'check-failed';
      input: CreateRepositoryStartInput;
      error: CanonicalError;
      checkError: CanonicalError;
    };

/**
 * The create form. `onCreate` performs the server-owned creation and
 * rejects with the canonical error when the server refuses; the form maps
 * canonical rejections onto their controls and clears itself on success.
 * Submission requires the explicit consent acknowledgement, which is bound
 * to the server, root and name it was given for: changing any of them
 * clears it. One activation sends one request. A lost reply never clears
 * the form: current state is read, a repository at the reviewed path is
 * offered only as a possible match (its identity cannot be proved), and a
 * retry is offered only deliberately, with the original request key.
 */
export function CreateRepositoryForm({
  workspaceRoots,
  connection,
  idPrefix,
  onCreate,
  onCreated,
  onReadinessChanged,
  repositories = [],
  restoredConsent = null,
  onPossibleMatch,
  onUncertain,
  disabled = false,
}: {
  workspaceRoots: readonly WorkspaceRootState[];
  connection: ConnectionState;
  /** Element-id prefix so two mounted forms never collide. */
  idPrefix: string;
  onCreate(input: CreateRepositoryStartInput): Promise<CreateRepositoryResult>;
  onCreated?(result: CreateRepositoryResult, input: CreateRepositoryStartInput): void;
  onReadinessChanged?(snapshot: ReadinessSnapshot): void;
  /** The current catalog, so an existing destination is explained at the field. */
  repositories?: readonly RepositoryState[];
  /** A prior acknowledgment, honored only for exactly the same target. */
  restoredConsent?: CreateConsentTarget | null;
  /** Manual selection of a repository that may be the lost creation. */
  onPossibleMatch?(repository: RepositoryState): void;
  /** Reports a sent request whose reply was lost. */
  onUncertain?(input: CreateRepositoryStartInput): void;
  disabled?: boolean;
}) {
  const cloneableRoots = cloneEligibleRoots(workspaceRoots);
  const serverKey = readyServerKey(connection);
  const [rootPath, setRootPath] = useState(() => restoredConsent?.rootPath ?? '');
  const [destination, setDestination] = useState(() => restoredConsent?.destination ?? '');
  const [consentTarget, setConsentTarget] = useState<CreateConsentTarget | null>(() =>
    restoredConsent !== null && restoredConsent.serverKey === serverKey ? restoredConsent : null,
  );
  const [rootError, setRootError] = useState<string | null>(null);
  const [destinationError, setDestinationError] = useState<string | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [formError, setFormError] = useState<CanonicalError | null>(null);
  const [creating, setCreating] = useState(false);
  const [uncertain, setUncertain] = useState<UncertainCreate | null>(null);
  const sendingRef = useRef(false);
  const serverKeyRef = useRef(serverKey);
  serverKeyRef.current = serverKey;

  const consent =
    consentTarget !== null &&
    consentTarget.serverKey === serverKey &&
    consentTarget.rootPath === rootPath &&
    consentTarget.destination === destination.trim();

  // Changing server, root or name clears the acknowledgment for good.
  useEffect(() => {
    if (consentTarget !== null && !consent && rootPath !== '') setConsentTarget(null);
  }, [consentTarget, consent, rootPath]);

  // A lost reply belongs to its server; another server never inherits it.
  useEffect(() => {
    setUncertain(null);
  }, [serverKey]);

  const checkOutcome = (input: CreateRepositoryStartInput, error: CanonicalError): void => {
    const startKey = serverKeyRef.current;
    setUncertain({ phase: 'checking', input, error });
    const target = previewPath(input.rootPath, input.destination) ?? '';
    void window.agentico.getReadiness().then(
      (snapshot) => {
        if (serverKeyRef.current !== startKey) return;
        onReadinessChanged?.(snapshot);
        const repository = snapshot.repositories.find(
          (repo) => withoutTrailingSeparators(repo.path) === target,
        );
        setUncertain(
          repository === undefined
            ? { phase: 'none', input, error }
            : { phase: 'match', input, error, repository },
        );
      },
      (err: unknown) => {
        if (serverKeyRef.current !== startKey) return;
        setUncertain({ phase: 'check-failed', input, error, checkError: parseIpcError(err) });
      },
    );
  };

  const send = (input: CreateRepositoryStartInput): void => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    const startKey = serverKeyRef.current;
    setCreating(true);
    setUncertain(null);
    void onCreate(input)
      .then((result) => {
        sendingRef.current = false;
        setCreating(false);
        if (serverKeyRef.current !== startKey) return;
        setDestination('');
        setConsentTarget(null);
        onCreated?.(result, input);
      })
      .catch((e: unknown) => {
        sendingRef.current = false;
        setCreating(false);
        if (serverKeyRef.current !== startKey) return;
        const parsed = parseIpcError(e);
        if (isUncertainCreationError(parsed) && parsed.code !== 'E_SERVER_SWITCHED') {
          // The form stays exactly as sent; current state decides.
          onUncertain?.(input);
          checkOutcome(input, parsed);
          return;
        }
        // Field-associated rejections land on their control; everything
        // else renders once at the form level.
        if (parsed.code === 'clone_root_ineligible') {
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

  const handleCreate = (): void => {
    if (sendingRef.current || uncertain !== null) return;
    setFormError(null);
    const trimmedDestination = destination.trim();
    let valid = true;
    if (rootPath === '') {
      setRootError('Choose a destination root.');
      valid = false;
    } else {
      setRootError(null);
    }
    const nameProblem = childNameProblem(trimmedDestination);
    const target = previewPath(rootPath, trimmedDestination);
    const taken =
      nameProblem === null && target !== null
        ? repositories.some((repo) => withoutTrailingSeparators(repo.path) === target) ||
          workspaceRoots.some((root) => withoutTrailingSeparators(root.path) === target)
        : false;
    if (nameProblem !== null) {
      setDestinationError(nameProblem);
      valid = false;
    } else if (taken) {
      setDestinationError(
        `Something already exists at ${target ?? ''}. Choose a name that is not in use; nothing is overwritten.`,
      );
      valid = false;
    } else {
      setDestinationError(null);
    }
    if (!consent) {
      // The checkbox is the acknowledgement gate; nothing is sent without
      // it, and the server would refuse the request anyway.
      setConsentError('Acknowledge the initial empty commit before creating.');
      valid = false;
    } else {
      setConsentError(null);
    }
    if (!valid) return;
    send({
      rootPath,
      destination: trimmedDestination,
      idempotencyKey: crypto.randomUUID(),
      consent: true,
    });
  };

  const destinationPreview = previewPath(rootPath, destination);
  const locked = creating || uncertain !== null;

  return (
    <div className="settings-panel__clone-form">
      <DestinationRootControl
        idPrefix={`${idPrefix}-root`}
        workspaceRoots={workspaceRoots}
        connection={connection}
        value={rootPath}
        onValueChange={(value) => {
          setRootPath(value);
          setRootError(null);
        }}
        onReadinessChanged={onReadinessChanged}
        serverError={rootError}
        disabled={disabled || locked}
      />

      <div className="settings-panel__clone-field">
        <label htmlFor={`${idPrefix}-destination`}>Repository folder name</label>
        <input
          id={`${idPrefix}-destination`}
          type="text"
          value={destination}
          maxLength={NAME_LIMIT + 1}
          onChange={(event) => {
            setDestination(event.target.value);
            setDestinationError(null);
          }}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled || locked}
          aria-invalid={fieldAriaInvalid(destinationError !== null)}
          aria-describedby={fieldAriaDescribedBy(
            `${idPrefix}-destination-error`,
            destinationError !== null,
          )}
        />
        <FieldError id={`${idPrefix}-destination-error`} message={destinationError} />
      </div>

      <p className="settings-panel__clone-preview">{CREATE_CONSENT_COPY}</p>
      <div className="settings-panel__clone-field">
        <label className="settings-panel__clone-consent" htmlFor={`${idPrefix}-consent`}>
          <input
            id={`${idPrefix}-consent`}
            type="checkbox"
            checked={consent}
            onChange={(event) => {
              setConsentTarget(
                event.target.checked
                  ? { serverKey, rootPath, destination: destination.trim() }
                  : null,
              );
              setConsentError(null);
            }}
            disabled={disabled || locked}
            aria-invalid={fieldAriaInvalid(consentError !== null)}
            aria-describedby={fieldAriaDescribedBy(
              `${idPrefix}-consent-error`,
              consentError !== null,
            )}
          />
          <span>Create the repository with its initial empty commit</span>
        </label>
        <FieldError id={`${idPrefix}-consent-error`} message={consentError} />
      </div>

      {destinationPreview !== null ? (
        <p className="settings-panel__clone-preview">
          Will create at <code>{destinationPreview}</code> on {computerLabel(connection)}.
        </p>
      ) : null}

      {formError !== null ? <ErrorSurface error={formError} variant="compact" /> : null}

      {uncertain !== null ? (
        <UncertainCreatePanel
          uncertain={uncertain}
          onCheckAgain={() => checkOutcome(uncertain.input, uncertain.error)}
          onRetry={() => send(uncertain.input)}
          onPossibleMatch={
            onPossibleMatch === undefined || uncertain.phase !== 'match'
              ? undefined
              : () => {
                  onPossibleMatch(uncertain.repository);
                  setUncertain(null);
                }
          }
          onDismiss={() => setUncertain(null)}
        />
      ) : null}

      <button
        type="button"
        className="setup-wizard__action"
        onClick={handleCreate}
        aria-busy={creating}
        disabled={locked || disabled || !consent || cloneableRoots.length === 0}
      >
        {creating ? 'Creating…' : 'Create repository'}
      </button>
    </div>
  );
}

function UncertainCreatePanel({
  uncertain,
  onCheckAgain,
  onRetry,
  onPossibleMatch,
  onDismiss,
}: {
  uncertain: UncertainCreate;
  onCheckAgain(): void;
  onRetry(): void;
  onPossibleMatch?: () => void;
  onDismiss(): void;
}) {
  const target = previewPath(uncertain.input.rootPath, uncertain.input.destination) ?? '';
  return (
    <div className="preparation-warning" role="status">
      <h4 className="preparation-warning__title">Creation result unknown</h4>
      {uncertain.phase === 'checking' ? (
        <p className="preparation-warning__body">
          Agentico didn’t get a reply. Checking whether the repository was created…
        </p>
      ) : null}
      {uncertain.phase === 'match' ? (
        <p className="preparation-warning__body">
          Possible match: <b>{uncertain.repository.name}</b> at{' '}
          <code>{uncertain.repository.path}</code>. Agentico can’t prove this is the repository your
          request created, so it is not selected automatically.
        </p>
      ) : null}
      {uncertain.phase === 'none' ? (
        <p className="preparation-warning__body">
          Agentico didn’t get a reply, and no repository appears at <code>{target}</code>. You can
          send the same request again; the server recognizes a repeat and never creates twice.
        </p>
      ) : null}
      {uncertain.phase === 'check-failed' ? (
        <>
          <p className="preparation-warning__body">
            Agentico didn’t get a reply and couldn’t read the current repositories either.
          </p>
          <ErrorSurface error={uncertain.checkError} variant="compact" />
        </>
      ) : null}
      <div className="preparation-warning__actions">
        {uncertain.phase === 'match' && onPossibleMatch !== undefined ? (
          <button type="button" className="creation-sheet__button" onClick={onPossibleMatch}>
            Select {uncertain.repository.name}
          </button>
        ) : null}
        {uncertain.phase === 'none' ? (
          <button type="button" className="creation-sheet__button" onClick={onRetry}>
            Try again with the same request
          </button>
        ) : null}
        {uncertain.phase !== 'checking' ? (
          <button type="button" className="creation-sheet__button" onClick={onCheckAgain}>
            Check again
          </button>
        ) : null}
        {uncertain.phase === 'match' ? (
          <button type="button" className="creation-sheet__button" onClick={onDismiss}>
            Done
          </button>
        ) : null}
      </div>
    </div>
  );
}
