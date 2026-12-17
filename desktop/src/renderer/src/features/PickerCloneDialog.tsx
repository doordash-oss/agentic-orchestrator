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
 * The creation sheet's nested clone view. It embeds the same shared clone
 * form and operation-state presentation as Settings. The owning sheet
 * tracks the associated operation and adopts usable results into its own
 * draft; this view only presents state and drives the existing server
 * actions (cancel, cleanup, fresh retry).
 *
 * Close only detaches the view: the clone keeps running on the server, the
 * association stays with the draft, and background completion still adopts.
 * Escape is handled here, never by the enclosing sheet.
 */
import { useEffect, useRef, useState } from 'react';
import { ErrorSurface } from '../components/ErrorSurface';
import { parseIpcError } from '../wizard/ipcError';
import { useModalDismiss } from '../components/useModalDismiss';
import type {
  CanonicalError,
  CloneOperation,
  ConnectionState,
  ReadinessSnapshot,
  WorkspaceRootState,
} from '../../../shared/ipc';
import {
  CloneOperationView,
  CloneRepositoryForm,
  CLONE_STATE_LABELS,
  RETRYABLE_STATES,
  serverDescriptor,
  type CloneStartInput,
  type InitializeOfferController,
} from './cloneViews';
import type { CloneAssociation } from './creationDrafts';

interface PickerCloneDialogProps {
  connection: ConnectionState;
  workspaceRoots: readonly WorkspaceRootState[];
  association: CloneAssociation | null;
  /** The authoritative snapshot of the associated operation, from the sheet. */
  operation: CloneOperation | null;
  /** Records association mutations (pre-flight, recovered id, fresh retry). */
  onAssociate(association: CloneAssociation): void;
  /** Re-resolves the tracked operation after an action. */
  onRefresh(): void;
  /** Applies an authoritative readiness snapshot (e.g. after a root addition). */
  onReadinessChanged?(snapshot: ReadinessSnapshot): void;
  /**
   * The initialize offer controller for an unborn success, from the owning
   * sheet (it owns the pending state and the draft adoption). Null when
   * the offer is not shown (declined, or the publication has no provable
   * identity).
   */
  initializeOffer?: InitializeOfferController | null;
  /** Close detaches the view; the draft and association stay. */
  onClose(): void;
}

export function PickerCloneDialog({
  connection,
  workspaceRoots,
  association,
  operation,
  onAssociate,
  onRefresh,
  onReadinessChanged,
  initializeOffer = null,
  onClose,
}: PickerCloneDialogProps) {
  const [actionError, setActionError] = useState<CanonicalError | null>(null);
  const [actionPending, setActionPending] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // The nested dialog owns its full focus lifecycle: initial focus, Tab
  // containment, Escape, and restoration to the invoking control on close.
  useModalDismiss(dialogRef, onClose);

  // Earlier attempts of this draft stay listed after a new one starts.
  const history = [
    ...(association?.history ?? []),
    ...(association !== null &&
    association.operationId !== null &&
    operation !== null &&
    RETRYABLE_STATES.includes(operation.state)
      ? [association.operationId]
      : []),
  ];
  const earlier = useEarlierAttempts(association?.history ?? []);

  const handleStart = (input: CloneStartInput): Promise<void> => {
    const kept = history.slice(-16);
    // Record the association before the flight: a lost acceptance is
    // recovered later by idempotency key (the sheet's resolver does that).
    onAssociate({
      idempotencyKey: input.idempotencyKey,
      operationId: null,
      adopted: false,
      startInFlight: true,
      history: kept,
    });
    setAnnouncement(
      `Clone started into ${input.rootPath}/${input.destination} on ${serverDescriptor(connection)}. It keeps running on the server when this view closes.`,
    );
    return window.agentico.startClone(input).then(
      (started) => {
        onAssociate({
          idempotencyKey: input.idempotencyKey,
          operationId: started.id,
          adopted: false,
          startInFlight: false,
          history: kept,
        });
      },
      (err: unknown) => {
        // The acceptance is unknown: switch to recovering it by key.
        onAssociate({
          idempotencyKey: input.idempotencyKey,
          operationId: null,
          adopted: false,
          startInFlight: false,
          history: kept,
        });
        throw err;
      },
    );
  };

  const handleAction = (action: 'cancel' | 'cleanup' | 'retry', tracked: CloneOperation): void => {
    if (actionPending !== null || association === null) return;
    setActionPending(tracked.id);
    if (action === 'cancel') {
      // Explicit Cancel ends automatic selection at once, before the server
      // settles: a publication that wins the race is never adopted.
      onAssociate({ ...association, cancelRequested: true });
    }
    const call =
      action === 'cancel'
        ? window.agentico.cancelCloneOperation(tracked.id)
        : action === 'cleanup'
          ? window.agentico.retryCloneCleanup(tracked.id)
          : window.agentico.retryCloneOperation(tracked.id);
    void call
      .then((fresh) => {
        setActionPending(null);
        setAnnouncement(
          action === 'cancel'
            ? `Cancellation requested for ${tracked.destination}.`
            : action === 'cleanup'
              ? `Cleanup rechecked for ${tracked.destination}.`
              : `Fresh retry started for ${tracked.destination}.`,
        );
        if (action === 'retry') {
          // A fresh attempt gets a new operation and idempotency key while
          // remaining associated with the same live draft.
          onAssociate({
            idempotencyKey: fresh.idempotencyKey,
            operationId: fresh.id,
            adopted: false,
            startInFlight: false,
            history: [...(association.history ?? []), tracked.id].slice(-16),
          });
        }
        onRefresh();
      })
      .catch((e: unknown) => {
        setActionPending(null);
        setActionError(parseIpcError(e));
      });
  };

  const tracking = operation !== null;
  const showForm = operation === null || RETRYABLE_STATES.includes(operation.state);

  return (
    <div className="impact-dialog__backdrop creation-clone__backdrop">
      <div
        ref={dialogRef}
        className="impact-dialog creation-clone"
        role="dialog"
        aria-modal="true"
        aria-label="Clone a repository"
        tabIndex={-1}
      >
        <h2>Clone a repository</h2>
        <p className="creation-clone__desc">
          The connected server clones into one of its workspace roots and the finished repository is
          selected here. Work keeps running on {serverDescriptor(connection)} after this view
          closes; explicit Cancel stops it.
        </p>

        {showForm ? (
          <CloneRepositoryForm
            workspaceRoots={workspaceRoots}
            connection={connection}
            idPrefix="picker-clone"
            onStart={handleStart}
            onReadinessChanged={onReadinessChanged}
          />
        ) : null}

        {tracking ? (
          <div className="creation-clone__operation">
            <CloneOperationView
              operation={operation as CloneOperation}
              serverLabel={serverDescriptor(connection)}
              actionPending={actionPending}
              onAction={handleAction}
              initialize={initializeOffer}
            />
          </div>
        ) : null}

        {earlier.length > 0 ? (
          <section className="creation-clone__history" aria-label="Earlier attempts in this draft">
            <h3 className="creation-clone__history-title">Earlier attempts in this draft</h3>
            <ul>
              {earlier.map((attempt) => (
                <li key={attempt.id}>
                  <code>
                    {attempt.rootPath.replace(/\/+$/, '')}/{attempt.destination}
                  </code>{' '}
                  — {CLONE_STATE_LABELS[attempt.state]}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {actionError !== null ? (
          <ErrorSurface
            error={actionError}
            variant="compact"
            localAction={{ label: 'Retry', onAction: () => onRefresh() }}
          />
        ) : null}

        <p className="creation-clone__help">
          Close leaves the clone running on {serverDescriptor(connection)}; Cancel clone stops it
          and cleans up only the server's own incomplete data.
        </p>

        {announcement !== null ? (
          <p role="status" aria-live="polite">
            {announcement}
          </p>
        ) : null}

        <div className="impact-dialog__actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** Reads this draft's earlier attempts once per change of the id list. */
function useEarlierAttempts(ids: readonly string[]): CloneOperation[] {
  const [attempts, setAttempts] = useState<CloneOperation[]>([]);
  const key = ids.join(',');
  useEffect(() => {
    if (key === '') {
      setAttempts([]);
      return;
    }
    let live = true;
    const wanted = key.split(',');
    void window.agentico.listCloneOperations().then(
      (list) => {
        if (!live) return;
        setAttempts(
          wanted
            .map((id) => list.operations.find((candidate) => candidate.id === id))
            .filter((candidate): candidate is CloneOperation => candidate !== undefined),
        );
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [key]);
  return attempts;
}
