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
 * Per-server creation draft sessions. The creation sheet unmounts whenever
 * the app leaves the ready state (a temporary disconnect or a deliberate
 * server switch), so the draft's live state is captured into this store on
 * unmount and rehydrated when its server is ready again. One live draft
 * exists per server; nothing is copied between servers. The store lives in
 * memory only — drafts are never written to disk, browser persistent
 * storage, or the server, so closing or relaunching the application never
 * restores them. A window reload hands them to the main process's memory
 * and back (`exportHandoff` / `importHandoff`).
 *
 * Retirement: an explicit discard or a successful creation removes the
 * server's entry; nested dialogs, Settings navigation, and
 * connection/readiness transitions never do.
 */
import { createContext, useContext, useRef, useSyncExternalStore } from 'react';
import {
  SessionCreationDraftSchema,
  type CanonicalError,
  type CreationDefaults,
  type RepositoryFileRef,
  type RepositoryIdentity,
  type RepositorySourceExpectation,
  type SessionCreationDraft,
  type WorkspaceRootState,
} from '../../../shared/ipc';
import {
  interruptUploads,
  UPLOAD_INTERRUPTED_BY_RELOAD,
  type ComposerUploadItem,
} from './stagedItems';
import type { Pipeline } from './runContract';
import type { CheckpointOverrides, InheritedChange } from './creationContract';
import { retainableSubmission, type SubmissionRecord } from './creationSubmission';
import type { RepoSelection } from './repoSelections';
import type { SourceUpdateUncertainty } from './sourceUpdates';
import type { EffortLevel } from '../../../shared/ipc';
import type { PhaseKey } from './ConfigEditor';

export const CREATION_STEPS = ['Repositories', 'Describe', 'Depth', 'Contract'] as const;
export const CONTRACT_STEP = CREATION_STEPS.length - 1;

/** A creation sheet's whole user-owned state, captureable and rehydratable. */
export interface CreationDraftState {
  /**
   * True once the draft has been live in a sheet: on restore the sheet keeps
   * every user-owned choice and only refreshes the catalog, instead of
   * re-applying server defaults over the user's values.
   */
  restored: boolean;
  creationKey: string;
  defaultsState:
    | { phase: 'loading' }
    | { phase: 'error'; error: CanonicalError }
    | { phase: 'loaded'; defaults: CreationDefaults };
  stepIndex: number;
  name: string;
  description: string;
  repoSelections: readonly RepoSelection[];
  repoQuery: string;
  useCurrentBranch: boolean;
  pipeline: Pipeline;
  /** Explicit checkpoint changes over the inherited values. */
  checkpointOverrides: CheckpointOverrides;
  modelChoices: Partial<Record<PhaseKey, string>>;
  effortChoices: Partial<Record<PhaseKey, EffortLevel>>;
  riskLevel: 'low' | 'medium' | 'high';
  inquireness: 'none' | 'medium' | 'high';
  exitCriteria: string;
  images: readonly string[];
  attachments: readonly string[];
  imageUploads: readonly ComposerUploadItem[];
  attachmentUploads: readonly ComposerUploadItem[];
  repositoryFiles: readonly RepositoryFileRef[];
  autoStart: boolean;
  folderCandidate: string | null;
  folderHoldsNoRepository: boolean;
  folderNotice: string;
  /** The folder whose discoveries narrow the list; null shows every repository. */
  folderScope: string | null;
  /** A temporary parent root whose removal could not be verified. */
  cleanupParent: string | null;
  /** Clone operations whose initial-commit offer was declined with Not now. */
  declinedInitializeOperations: readonly string[];
  workspaceRoots: readonly string[];
  consentOpen: boolean;
  discardOpen: boolean;
  folderDraft: string;
  folderError: string | null;
  nameError: string | null;
  repoError: string | null;
  formError: CanonicalError | null;
  catalogRefreshError: CanonicalError | null;
  /** Whether the nested clone view is open (restored with the draft). */
  cloneOpen: boolean;
  /**
   * All configured workspace roots from the last catalog snapshot; the
   * destination controls filter them to clone-eligible entries.
   */
  cloneableRoots: readonly WorkspaceRootState[];
  /** The picker-initiated clone operation associated with this draft. */
  cloneAssociation: CloneAssociation | null;
  /** Whether the nested create view is open (restored with the draft). */
  createOpen: boolean;
  /**
   * The picker-initiated repository creation this draft is waiting to
   * adopt. `identity` is null while the request is in flight; a restored
   * draft never keeps an unresolved in-flight marker.
   */
  pendingCreate: PendingCreate | null;
  /**
   * The picker-initiated explicit initialization this draft is waiting to
   * adopt. `identity` is null while the request is in flight; a restored
   * draft never keeps an unresolved in-flight marker.
   */
  pendingInitialize: PendingInitialize | null;
  /**
   * Source-update attempts whose outcome is unknown, keyed by their
   * originating server (always this draft's server) and repository
   * identity. They survive navigation and reconnection within the live
   * session, block acceptance of their source until settled by a
   * reconciliation on this server, and retire with the draft.
   */
  sourceUpdateUncertainty: readonly SourceUpdateUncertainty[];
  /** The sources the user last reviewed on Contract, for detecting moves. */
  reviewedSources: readonly RepositorySourceExpectation[] | null;
  /** Sources that moved since review; their Describe rows show both commits. */
  sourceChanges: ReadonlyArray<{ repoKey: string; before: string; after: string | null }>;
  /** Inherited values that changed while confirming, shown old and new. */
  defaultsChanges: readonly InheritedChange[];
  /** The sent creation, from first activation to a definite outcome. */
  submission: SubmissionRecord | null;
  /**
   * True once a send with this draft's key had an unknown outcome: the
   * server may hold the key, so a key conflict means existing work.
   */
  creationKeyUsed: boolean;
  /** Narrow layouts: whether the repository picker is open for editing. */
  repoEditing: boolean;
  /** The sheet body's scroll offset. */
  scrollTop: number;
  /** The id of the element that held focus, restored when it still exists. */
  focusId: string | null;
}

/**
 * The picker-initiated repository creation associated with this draft. The
 * idempotency key is recorded before the request flies; the server-resolved
 * identity of the published repository lands when the response returns, and
 * adoption (selection by identity) happens exactly once.
 */
export interface PendingCreate {
  idempotencyKey: string;
  /** Server-resolved identity of the published repository; null in flight. */
  identity: RepositoryIdentity | null;
}

/**
 * The picker-initiated explicit initialization associated with this draft.
 * The catalog key is recorded before the request flies (it also suppresses
 * duplicate actions for that repository); the server-resolved identity of
 * the refreshed repository lands when the response returns, and adoption
 * (selection by identity) happens exactly once. The historical clone
 * record may still report its publication as unborn — that flag never
 * blocks adoption after initialization.
 */
export interface PendingInitialize {
  /** Catalog key at request time; used only to scope in-flight suppression. */
  repoKey: string;
  /** Server-resolved identity of the refreshed repository; null in flight. */
  identity: RepositoryIdentity | null;
}

/**
 * The picker-initiated clone operation this draft is waiting on. The
 * idempotency key is recorded before the start request flies, so a lost
 * acceptance is recovered by key; `adopted` makes selection-on-success
 * exactly-once. The association lives and retires with its draft.
 */
export interface CloneAssociation {
  idempotencyKey: string;
  operationId: string | null;
  adopted: boolean;
  /**
   * True once the author chose to create without this clone: automatic
   * inclusion ends while the server work continues.
   */
  leftOut?: boolean;
  /**
   * True once the author explicitly cancelled the clone: automatic
   * selection stops immediately, even if publication wins the race.
   */
  cancelRequested?: boolean;
  /** Earlier attempts of this draft (newest last), kept visible after a retry. */
  history?: readonly string[];
  /**
   * True while the start request itself is in flight: a keyed lookup must
   * not conclude anything yet, because the server may not have accepted.
   * Always false in a retained draft (a detached start is dead, and the
   * key is exactly what recovers its acceptance).
   */
  startInFlight: boolean;
}

/** One server's draft entry: whether the sheet is open and its live state. */
interface CreationDraftEntry {
  open: boolean;
  state: CreationDraftState;
}

const UPLOAD_INTERRUPTED = 'Upload was interrupted while the server was away. Retry.';

/**
 * Normalizes a live sheet state into its retainable form: in-flight
 * submissions end (the creation idempotency key makes a retry safe), and an
 * upload that was in flight when its sheet unmounted surfaces as failed and
 * retryable instead of blocking the draft forever.
 */
export function retainableDraft(state: CreationDraftState): CreationDraftState {
  const interrupt = (items: readonly ComposerUploadItem[]) =>
    items.map((item) =>
      item.state === 'uploading'
        ? { ...item, state: 'failed' as const, message: UPLOAD_INTERRUPTED }
        : item,
    );
  return {
    ...state,
    restored: true,
    imageUploads: interrupt(state.imageUploads),
    attachmentUploads: interrupt(state.attachmentUploads),
    cloneAssociation:
      state.cloneAssociation === null ? null : { ...state.cloneAssociation, startInFlight: false },
    // An in-flight creation is dead once its sheet unmounts (the response
    // closure belongs to the unmounted instance); a resolved identity is
    // kept so a restored draft can still adopt from the refreshed catalog.
    pendingCreate:
      state.pendingCreate === null
        ? null
        : state.pendingCreate.identity === null
          ? null
          : { ...state.pendingCreate },
    // An in-flight initialization is dead once its sheet unmounts (the
    // response closure belongs to the unmounted instance); a resolved
    // identity is kept so a restored draft can still adopt from the
    // refreshed catalog.
    pendingInitialize:
      state.pendingInitialize === null
        ? null
        : state.pendingInitialize.identity === null
          ? null
          : { ...state.pendingInitialize },
    // A send in flight is lost with its sheet; the record stays read-only
    // until the user settles it, and continuity is never assumed after.
    submission: retainableSubmission(state.submission),
  };
}

export function freshCreationDraft(): CreationDraftState {
  return {
    restored: false,
    creationKey: crypto.randomUUID(),
    defaultsState: { phase: 'loading' },
    stepIndex: 0,
    name: '',
    description: '',
    repoSelections: [],
    repoQuery: '',
    useCurrentBranch: false,
    pipeline: 'medium',
    checkpointOverrides: {},
    modelChoices: {},
    effortChoices: {},
    riskLevel: 'medium',
    inquireness: 'medium',
    exitCriteria: '',
    images: [],
    attachments: [],
    imageUploads: [],
    attachmentUploads: [],
    repositoryFiles: [],
    autoStart: true,
    folderCandidate: null,
    folderHoldsNoRepository: false,
    folderNotice: '',
    folderScope: null,
    cleanupParent: null,
    declinedInitializeOperations: [],
    workspaceRoots: [],
    consentOpen: false,
    discardOpen: false,
    folderDraft: '',
    folderError: null,
    nameError: null,
    repoError: null,
    formError: null,
    catalogRefreshError: null,
    cloneOpen: false,
    cloneableRoots: [],
    cloneAssociation: null,
    createOpen: false,
    pendingCreate: null,
    pendingInitialize: null,
    sourceUpdateUncertainty: [],
    reviewedSources: null,
    sourceChanges: [],
    defaultsChanges: [],
    submission: null,
    creationKeyUsed: false,
    repoEditing: false,
    scrollTop: 0,
    focusId: null,
  };
}

/**
 * In-memory, per-server draft sessions. Notifies subscribers on every
 * change so mounted shells can follow their server's entry.
 */
export class CreationDraftsStore {
  private readonly entries = new Map<string, CreationDraftEntry>();
  /**
   * The mounted sheet's latest state per server, kept apart from `entries`:
   * a reload never runs the sheet's detach, so the handoff reads this instead
   * of the state captured at the last unmount. Writing it re-renders nothing.
   */
  private readonly live = new Map<string, CreationDraftState>();
  private readonly listeners = new Set<() => void>();
  private readonly handoffListeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Follows every change a handoff would carry, including live sheet state. */
  subscribeHandoff = (listener: () => void): (() => void) => {
    this.handoffListeners.add(listener);
    return () => this.handoffListeners.delete(listener);
  };

  private notify(): void {
    for (const listener of this.listeners) listener();
    this.notifyHandoff();
  }

  private notifyHandoff(): void {
    for (const listener of this.handoffListeners) listener();
  }

  /** Records the mounted sheet's current state for the handoff. */
  noteLive(serverKey: string, state: CreationDraftState): void {
    if (this.entries.get(serverKey)?.open !== true) return;
    this.live.set(serverKey, state);
    this.notifyHandoff();
  }

  /**
   * Every open draft in its handoff form: retainable (no in-flight
   * operation, uploads in flight failed and retryable) and without the
   * catalog, which the restored sheet re-reads. A draft that does not fit
   * the bounded schema stays behind rather than costing the others.
   */
  exportHandoff(): SessionCreationDraft[] {
    const drafts: SessionCreationDraft[] = [];
    for (const [serverKey, entry] of this.entries) {
      if (!entry.open) continue;
      const current = this.live.get(serverKey) ?? entry.state;
      const state = retainableDraft({
        ...current,
        imageUploads: interruptUploads(current.imageUploads, UPLOAD_INTERRUPTED_BY_RELOAD),
        attachmentUploads: interruptUploads(
          current.attachmentUploads,
          UPLOAD_INTERRUPTED_BY_RELOAD,
        ),
      });
      const parsed = SessionCreationDraftSchema.safeParse({
        serverKey,
        state: {
          ...state,
          defaultsState:
            state.defaultsState.phase === 'loaded'
              ? { phase: 'loaded', defaults: state.defaultsState.defaults.defaults }
              : state.defaultsState,
        },
      });
      if (parsed.success) drafts.push(parsed.data);
    }
    return drafts;
  }

  /** Restores handed-off drafts, open, before any sheet mounts. */
  importHandoff(drafts: readonly SessionCreationDraft[]): void {
    for (const {
      serverKey,
      state: { settingsExpanded, ...state },
    } of drafts) {
      this.entries.set(serverKey, {
        open: true,
        state: {
          ...state,
          // The second step in the old sheet was the run contract.
          stepIndex:
            settingsExpanded !== undefined && state.stepIndex === 1
              ? CONTRACT_STEP
              : state.stepIndex,
          defaultsState:
            state.defaultsState.phase === 'loaded'
              ? {
                  phase: 'loaded',
                  defaults: {
                    repositories: [],
                    workspaceRoots: [],
                    defaults: state.defaultsState.defaults,
                  },
                }
              : state.defaultsState,
        },
      });
    }
    if (drafts.length > 0) this.notify();
  }

  entry(serverKey: string): CreationDraftEntry | undefined {
    return this.entries.get(serverKey);
  }

  /** Opens the server's sheet, creating a fresh draft when none is retained. */
  openDraft(serverKey: string): void {
    const current = this.entries.get(serverKey);
    if (current === undefined) {
      this.entries.set(serverKey, { open: true, state: freshCreationDraft() });
      this.notify();
      return;
    }
    if (!current.open) {
      this.entries.set(serverKey, { ...current, open: true });
      this.notify();
    }
  }

  /** Captures the live state of an unmounted-but-retained sheet. */
  persist(serverKey: string, state: CreationDraftState): void {
    const current = this.entries.get(serverKey);
    if (current === undefined || !current.open) return;
    this.live.delete(serverKey);
    this.entries.set(serverKey, { open: true, state });
    this.notify();
  }

  /** Retires the server's draft: explicit discard or successful creation. */
  retire(serverKey: string): void {
    this.live.delete(serverKey);
    if (this.entries.delete(serverKey)) this.notify();
  }
}

export const CreationDraftsContext = createContext<CreationDraftsStore | null>(null);

/**
 * The app-session draft store. The provider (App) supplies the store that
 * survives connection flips; without one, a private per-mount store keeps
 * standalone renders (tests, story surfaces) self-contained.
 */
export function useCreationDrafts(): CreationDraftsStore {
  const provided = useContext(CreationDraftsContext);
  const fallback = useRef<CreationDraftsStore | null>(null);
  if (provided !== null) return provided;
  if (fallback.current === null) fallback.current = new CreationDraftsStore();
  return fallback.current;
}

/** Reactively reads one server's draft entry. */
export function useCreationDraftEntry(
  store: CreationDraftsStore,
  serverKey: string,
): CreationDraftEntry | undefined {
  return (
    useSyncExternalStore(
      store.subscribe,
      () => store.entry(serverKey) ?? null,
      () => null,
    ) ?? undefined
  );
}
