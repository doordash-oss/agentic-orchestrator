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
 * Everything the Workspace roots pane shows for one server: its folders,
 * the add/initialize flow (local) or folder lookup (remote), and the shared
 * clone, create and repository sections. The pane remounts this per server
 * so no row, review, error or announcement outlives its owner.
 *
 * Root mutation follows the target's locality, not the connection's
 * readiness: a remote server's roots stay administrator-managed even while
 * it is disconnected, so local folder controls never appear in its place.
 * Results from the shared sections apply only while the target they were
 * requested for is still current, so only the matching catalogue refreshes.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, ReadinessSnapshot } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { ConsentDialog } from '../../components/wizard/ConsentDialog';
import { parseIpcError } from '../../wizard/ipcError';
import { CloneRepositorySection } from '../CloneRepositorySection';
import { CreateRepositorySection } from '../CreateRepositorySection';
import { FolderReview, useReviewedFolderSave } from '../FolderReview';
import {
  initializeLocalFolder,
  recheckTemporaryParent,
  removeTemporaryParent,
  type CleanupStatus,
  type InitializationOutcome,
} from '../folderInitialization';
import {
  classifyFolderDiscovery,
  computerLabel,
  planInitialization,
  readyServerKey,
} from '../folderPreparation';
import { WorkspaceRepositoriesSection } from '../WorkspaceRepositoriesSection';
import { ServerFolderLookup } from './ServerFolderLookup';
import {
  sameSettingsOwner,
  useSettingsConnection,
  useTargetBoundRequest,
  type SettingsTarget,
} from './settingsTarget';
import { WorkspaceRootList } from './WorkspaceRootList';

export interface WorkspaceRootsContentProps {
  readiness: ReadinessSnapshot;
  target: SettingsTarget;
  /** The owner as people read it ("Laptop", "far (ab12cd)"). */
  owner: string;
  /** Fresh matching data on a ready target: changes may be sent. */
  writable: boolean;
  /** Applies a verified snapshot for the current target. */
  onFresh(snapshot: ReadinessSnapshot): void;
  refresh(): void;
}

export function WorkspaceRootsContent({
  readiness,
  target,
  owner,
  writable,
  onFresh,
  refresh,
}: WorkspaceRootsContentProps) {
  const connection = useSettingsConnection();
  const bound = useTargetBoundRequest();
  const targetRef = useRef(target);
  targetRef.current = target;
  const remote = target.kind === 'remote';
  const local = target.kind === 'local';

  const [addingRoot, setAddingRoot] = useState(false);
  const [rootReview, setRootReview] = useState<string | null>(null);
  const [pickError, setPickError] = useState<CanonicalError | null>(null);
  // A saved root whose fresh discovery shows nothing at or below it.
  const [emptyRoot, setEmptyRoot] = useState<string | null>(null);
  const [initConsentOpen, setInitConsentOpen] = useState(false);
  const [initPending, setInitPending] = useState(false);
  const initStartedRef = useRef(false);
  const [initOutcome, setInitOutcome] = useState<InitializationOutcome | null>(null);
  const [cleanupWarning, setCleanupWarning] = useState<Extract<
    CleanupStatus,
    { kind: 'unverified' }
  > | null>(null);
  const [cleanupPending, setCleanupPending] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [listBusy, setListBusy] = useState(false);
  const addRootRef = useRef<HTMLButtonElement | null>(null);
  const pickAttemptRef = useRef(0);

  /**
   * Applies a snapshot only while the target it was requested for is still
   * current. Sections attach this callback when they send a request, so the
   * closure carries that moment's target: a reply landing after a switch or
   * reconnect is dropped instead of refreshing another catalogue.
   */
  const applyForTarget = useCallback(
    (snapshot: ReadinessSnapshot) => {
      if (bound.isCurrent(target)) onFresh(snapshot);
    },
    [bound, onFresh, target],
  );

  const workspaceRoots = readiness.workspaceRoots;
  const rootSave = useReviewedFolderSave({
    connection,
    onSaved: (snapshot, savedPath) => {
      onFresh(snapshot);
      setRootReview(null);
      const discovery = classifyFolderDiscovery(snapshot.repositories, savedPath);
      if (discovery.kind === 'none') {
        setEmptyRoot(savedPath);
        setAnnouncement(`Added ${savedPath}. It holds no Git repository yet.`);
        return;
      }
      setEmptyRoot(null);
      const n = discovery.kind === 'several' ? discovery.repositories.length : 1;
      setAnnouncement(
        `Added ${savedPath}. Discovery found ${n} ${n === 1 ? 'repository' : 'repositories'} in it.`,
      );
      addRootRef.current?.focus();
    },
  });
  const resetRootSave = rootSave.reset;
  const serverKey = readyServerKey(connection);
  useEffect(() => {
    pickAttemptRef.current += 1;
    resetRootSave();
  }, [serverKey, resetRootSave]);

  /** Opens the chooser; nothing is saved until the review's explicit Add. */
  const handleAddRoot = useCallback(async () => {
    const attempt = ++pickAttemptRef.current;
    const start = targetRef.current;
    try {
      setAddingRoot(true);
      setPickError(null);
      const picked = await window.agentico.pickWorkspaceDirectory();
      if (attempt !== pickAttemptRef.current || !sameSettingsOwner(targetRef.current, start)) {
        return;
      }
      // Cancelling the chooser keeps every root and the previous review.
      if (picked.path === null) return;
      resetRootSave();
      setEmptyRoot(null);
      setInitOutcome(null);
      setAnnouncement('');
      setRootReview(picked.path);
    } catch (e: unknown) {
      if (attempt !== pickAttemptRef.current) return;
      const parsed = parseIpcError(e);
      if (parsed.code !== 'E_SERVER_SWITCHED' && parsed.code !== 'E_REQUIRES_LOCAL_SERVER') {
        setPickError(parsed);
      }
    } finally {
      if (attempt === pickAttemptRef.current) setAddingRoot(false);
    }
  }, [resetRootSave]);

  const cancelRootReview = useCallback(() => {
    resetRootSave();
    setRootReview(null);
    addRootRef.current?.focus();
  }, [resetRootSave]);

  /** One confirmed initialization; repeats while it runs are inert. */
  const handleInitializeRoot = useCallback(
    (initTarget: string) => {
      if (initStartedRef.current) return;
      initStartedRef.current = true;
      const start = targetRef.current;
      setInitPending(true);
      void initializeLocalFolder(initTarget).then((outcome) => {
        initStartedRef.current = false;
        setInitPending(false);
        setInitConsentOpen(false);
        if (!sameSettingsOwner(targetRef.current, start)) return;
        if (outcome.snapshot !== null) onFresh(outcome.snapshot);
        else refresh();
        setInitOutcome(outcome);
        if (outcome.cleanup.kind === 'unverified') setCleanupWarning(outcome.cleanup);
        if (outcome.result === 'initialized') {
          setEmptyRoot(null);
          setAnnouncement(
            `Initialized ${outcome.target} on ${computerLabel(connection)}. It has one empty Agentico commit on Git’s initial branch; nothing was pushed.`,
          );
        }
      });
    },
    [connection, onFresh, refresh],
  );

  const handleCleanup = useCallback(
    (action: 'recheck' | 'remove') => {
      if (cleanupWarning === null || cleanupPending) return;
      const parent = cleanupWarning.parent;
      const start = targetRef.current;
      setCleanupPending(true);
      void (
        action === 'recheck' ? recheckTemporaryParent(parent) : removeTemporaryParent(parent)
      ).then((status) => {
        setCleanupPending(false);
        if (!sameSettingsOwner(targetRef.current, start)) return;
        if (status.kind === 'unverified') {
          setCleanupWarning(status);
          return;
        }
        setCleanupWarning(null);
        setAnnouncement(`Removed the temporary workspace root ${parent}.`);
        refresh();
      });
    },
    [cleanupWarning, cleanupPending, refresh],
  );

  // One root change at a time across the list, the add flow and init.
  const rootChangeBusy = rootSave.state.phase === 'saving' || initPending || cleanupPending;
  const changesPaused = !writable || listBusy || rootChangeBusy;
  const focusAdd = useCallback(() => addRootRef.current?.focus(), []);
  return (
    <>
      <section className="settings-panel__section" aria-labelledby="settings-roots-folders-title">
        <h2 id="settings-roots-folders-title" className="settings-panel__section-title">
          Folders
        </h2>
        {pickError !== null ? <ErrorSurface error={pickError} variant="compact" /> : null}
        <WorkspaceRootList
          roots={workspaceRoots}
          repositories={readiness.repositories}
          workspace={target.displayName}
          manageable={local}
          writable={writable}
          externalBusy={rootChangeBusy}
          bound={bound}
          onFresh={onFresh}
          onAnnounce={setAnnouncement}
          onBusyChange={setListBusy}
          focusFallback={focusAdd}
        />
        {remote ? (
          <>
            <p className="settings-panel__root-readonly-notice">
              Workspace roots are managed by the server administrator. Adding, removing and
              reordering roots stay with them; ask them to configure a writable, non-repository
              folder as a workspace root.
            </p>
            <ServerFolderLookup
              owner={owner}
              ready={target.status === 'ready'}
              bound={bound}
              onFresh={onFresh}
            />
          </>
        ) : null}
        {local ? (
          <>
            <div className="settings-panel__root-add">
              <button
                ref={addRootRef}
                type="button"
                className="setup-wizard__action"
                onClick={() => void handleAddRoot()}
                disabled={addingRoot || changesPaused}
              >
                {addingRoot ? 'Choosing…' : 'Add workspace root'}
              </button>
              <p className="settings-field__hint">
                Choose a folder on this computer and review it before it is added. Cancelling
                changes nothing.
              </p>
            </div>
            {rootReview !== null ? (
              <FolderReview
                idPrefix="settings-roots"
                path={rootReview}
                serverLabel={computerLabel(connection)}
                confirmLabel="Add this folder"
                state={rootSave.state}
                onConfirm={() => {
                  if (writable && !listBusy) rootSave.save(rootReview);
                }}
                onRecheck={() => rootSave.recheck(rootReview)}
                onChooseAnother={() => void handleAddRoot()}
                onCancel={cancelRootReview}
              />
            ) : null}
            {emptyRoot !== null ? (
              <section className="folder-next" aria-labelledby="settings-empty-root-title">
                <h3 id="settings-empty-root-title" className="folder-next__title">
                  No repository in this folder
                </h3>
                <p className="folder-next__body">
                  <code>{emptyRoot}</code> is saved as a workspace root, but discovery found no Git
                  repository at or below it. Initialize the folder as a new repository, choose
                  another folder, or create or clone a repository into a root below.
                </p>
                {initOutcome !== null && initOutcome.result !== 'initialized' ? (
                  initOutcome.result === 'unclear' ? (
                    <p className="folder-next__body" role="status">
                      Agentico couldn’t confirm whether {initOutcome.target} was initialized. The
                      list was refreshed; check it before trying again.
                    </p>
                  ) : initOutcome.error !== null ? (
                    <ErrorSurface
                      error={initOutcome.error}
                      variant="compact"
                      caption="The folder was not initialized"
                    />
                  ) : null
                ) : null}
                <div className="folder-next__actions">
                  <button
                    type="button"
                    className="creation-sheet__button"
                    disabled={initPending || changesPaused}
                    onClick={() => setInitConsentOpen(true)}
                  >
                    Initialize it as a repository…
                  </button>
                  <button
                    type="button"
                    className="creation-sheet__button"
                    disabled={initPending || changesPaused}
                    onClick={() => void handleAddRoot()}
                  >
                    Choose another folder…
                  </button>
                </div>
              </section>
            ) : null}
          </>
        ) : null}
        {cleanupWarning !== null ? (
          <section className="preparation-warning" aria-labelledby="settings-cleanup-title">
            <h3 id="settings-cleanup-title" className="preparation-warning__title">
              Temporary workspace root may still be configured
            </h3>
            <p className="preparation-warning__body">
              Agentico added <code>{cleanupWarning.parent}</code> only to initialize a folder inside
              it and couldn’t confirm that it was removed. Other repositories in it may appear in
              discovery until it is.
            </p>
            <div className="preparation-warning__actions">
              <button
                type="button"
                className="creation-sheet__button"
                disabled={cleanupPending}
                onClick={() => handleCleanup('recheck')}
              >
                Check again
              </button>
              <button
                type="button"
                className="creation-sheet__button"
                disabled={cleanupPending || !writable}
                onClick={() => handleCleanup('remove')}
              >
                Remove {cleanupWarning.parent}
              </button>
            </div>
          </section>
        ) : null}
        <p className="settings-panel__clone-announcement" role="status" aria-live="polite">
          {announcement}
        </p>
        {initConsentOpen && emptyRoot !== null ? (
          <ConsentDialog
            path={emptyRoot}
            computer={computerLabel(connection)}
            temporaryParent={(() => {
              const plan = planInitialization(
                emptyRoot,
                workspaceRoots.map((root) => root.path),
              );
              return plan.kind === 'temporary-parent' ? plan.parent : null;
            })()}
            busy={initPending}
            onConfirm={() => {
              if (writable) handleInitializeRoot(emptyRoot);
            }}
            onCancel={() => setInitConsentOpen(false)}
          />
        ) : null}
      </section>

      <CloneRepositorySection
        readiness={readiness}
        connection={connection}
        ownerKey={target.serverKey}
        readGeneration={target.status === 'ready' ? target.generation : null}
        writable={writable}
        onReadinessChanged={applyForTarget}
      />
      <CreateRepositorySection
        readiness={readiness}
        connection={connection}
        writable={writable}
        onReadinessChanged={applyForTarget}
      />
      <WorkspaceRepositoriesSection
        readiness={readiness}
        connection={connection}
        writable={writable}
        onReadinessChanged={applyForTarget}
      />
    </>
  );
}
