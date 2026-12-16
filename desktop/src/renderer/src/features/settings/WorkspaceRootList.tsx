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
 * The ordered workspace folders with their validity, repository counts and
 * discovery role, plus the local-only Move up, Move down and inline Remove
 * review.
 *
 * Every change is verified rather than assumed: a move first rechecks that
 * the server still has exactly the order it was planned against, and every
 * reply is read back. When a reply is lost the outcome is settled by
 * reading the current list before another change is offered, so a timeout
 * never turns into a second, competing write. Only one change runs at a
 * time; the other actions stay focusable but inert (`aria-disabled`) so
 * keyboard focus never drops while one is in flight.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanonicalError,
  ReadinessSnapshot,
  RepositoryState,
  WorkspaceRootState,
} from '../../../../shared/ipc';
import { FieldError } from '../../components/FieldError';
import { parseIpcError } from '../../wizard/ipcError';
import {
  eligibleDestinationRoots,
  moveWorkspaceRoot,
  repositoriesUnder,
  samePathOrder,
  withoutTrailingSeparators,
} from '../folderPreparation';
import type { TargetBoundRequest } from './settingsTarget';

type Outcome = 'applied' | 'unchanged' | 'other';

interface RootChange {
  action: 'move' | 'remove';
  path: string;
  /** Classifies a fresh root list against what this change intended. */
  verify(paths: readonly string[]): Outcome;
  /** Announces and places focus once the change is proved. */
  succeed(snapshot: ReadinessSnapshot): void;
}

type Problem =
  /** The list moved under us; the fresh list is shown and nothing was written. */
  | { kind: 'changed'; text: string }
  /** The server refused, or a read-back proved nothing changed. */
  | { kind: 'refused'; text: string; error: CanonicalError | null }
  /** Nothing could prove the outcome; reading again is the only next step. */
  | { kind: 'uncertain'; text: string; change: RootChange };

function count(n: number): string {
  return `${n} ${n === 1 ? 'repository' : 'repositories'}`;
}

function pathsOf(snapshot: ReadinessSnapshot): string[] {
  return snapshot.workspaceRoots.map((root) => root.path);
}

export interface WorkspaceRootListProps {
  roots: readonly WorkspaceRootState[];
  repositories: readonly RepositoryState[];
  /** The workspace's name as people read it ("Laptop"). */
  workspace: string;
  /** Local servers only: remote roots stay administrator-managed. */
  manageable: boolean;
  /** Fresh matching data for a ready target; otherwise changes pause. */
  writable: boolean;
  /** Another root change (add, initialize) is running elsewhere in the pane. */
  externalBusy: boolean;
  bound: TargetBoundRequest;
  onFresh(snapshot: ReadinessSnapshot): void;
  onAnnounce(text: string): void;
  onBusyChange(busy: boolean): void;
  /** Where focus goes when the last folder is removed. */
  focusFallback(): void;
}

export function WorkspaceRootList({
  roots,
  repositories,
  workspace,
  manageable,
  writable,
  externalBusy,
  bound,
  onFresh,
  onAnnounce,
  onBusyChange,
  focusFallback,
}: WorkspaceRootListProps) {
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [focusRequest, setFocusRequest] = useState<{ key: string; fallback: string } | null>(null);
  const reviewHeading = useRef<HTMLHeadingElement | null>(null);

  const paths = roots.map((root) => root.path);
  const defaultDestination = eligibleDestinationRoots(roots)[0]?.path ?? null;
  const blocked = !writable || externalBusy || busyPath !== null || problem?.kind === 'uncertain';

  const setBusy = useCallback(
    (path: string | null) => {
      busyRef.current = path !== null;
      setBusyPath(path);
      onBusyChange(path !== null);
    },
    [onBusyChange],
  );

  // Focus lands after the list re-renders in its new order.
  useEffect(() => {
    if (focusRequest === null) return;
    const wanted = buttons.current.get(focusRequest.key);
    const target =
      wanted !== undefined && !wanted.disabled
        ? wanted
        : buttons.current.get(focusRequest.fallback);
    if (target !== undefined) target.focus();
    else focusFallback();
    setFocusRequest(null);
  }, [focusRequest, roots, focusFallback]);

  useEffect(() => {
    if (reviewing !== null) reviewHeading.current?.focus();
  }, [reviewing]);

  /** Reads the current list and settles `change` from it. */
  const reconcile = useCallback(
    async (change: RootChange, error: CanonicalError | null) => {
      const read = await bound.run('roots:read-back', () => window.agentico.getReadiness());
      if (read.status === 'current') {
        onFresh(read.value);
        const outcome = change.verify(pathsOf(read.value));
        setBusy(null);
        if (outcome === 'applied') {
          setProblem(null);
          change.succeed(read.value);
        } else if (outcome === 'unchanged') {
          setProblem({
            kind: 'refused',
            text: `${change.path} was not ${change.action === 'move' ? 'moved' : 'removed'}.`,
            error,
          });
        } else {
          setProblem({
            kind: 'changed',
            text: `The folder list on ${workspace} changed while ${change.path} was being ${change.action === 'move' ? 'moved' : 'removed'}. Review the current list before changing it again.`,
          });
        }
        return;
      }
      setBusy(null);
      setProblem({
        kind: 'uncertain',
        text: `Agentico couldn’t confirm whether ${change.path} ${change.action === 'move' ? 'moved' : 'was removed'}. Check again before making another change.`,
        change,
      });
    },
    [bound, onFresh, setBusy, workspace],
  );

  /** Sends one change and verifies its reply (or reconciles a lost one). */
  const dispatch = useCallback(
    async (change: RootChange, send: () => Promise<ReadinessSnapshot>) => {
      const sent = await bound.run('roots:change', send);
      if (sent.status === 'current') {
        onFresh(sent.value);
        const outcome = change.verify(pathsOf(sent.value));
        if (outcome === 'applied') {
          setBusy(null);
          setProblem(null);
          change.succeed(sent.value);
          return;
        }
        // The reply disagrees with the request: settle it from a fresh read.
        await reconcile(change, null);
        return;
      }
      if (sent.status === 'unavailable') {
        setBusy(null);
        return;
      }
      await reconcile(change, sent.status === 'failed' ? parseIpcError(sent.error) : null);
    },
    [bound, onFresh, reconcile, setBusy],
  );

  const handleMove = useCallback(
    async (path: string, direction: 'up' | 'down') => {
      if (busyRef.current || blocked) return;
      const shown = paths;
      const desired = moveWorkspaceRoot(shown, path, direction);
      if (desired === null) return;
      setBusy(path);
      setProblem(null);
      setReviewing(null);

      // Recheck: the move is planned against the list on screen, so the
      // server must still hold exactly that list before anything is sent.
      const fresh = await bound.run('roots:recheck', () => window.agentico.getReadiness());
      if (fresh.status !== 'current') {
        setBusy(null);
        if (fresh.status === 'failed') {
          setProblem({
            kind: 'refused',
            text: `Agentico couldn’t read the current folder order from ${workspace}, so ${path} was not moved.`,
            error: parseIpcError(fresh.error),
          });
        }
        return;
      }
      onFresh(fresh.value);
      if (!samePathOrder(pathsOf(fresh.value), shown)) {
        setBusy(null);
        setProblem({
          kind: 'changed',
          text: `The folder list on ${workspace} changed since it was shown, so nothing was moved. Review the current order and try again.`,
        });
        return;
      }

      const change: RootChange = {
        action: 'move',
        path,
        verify: (now) =>
          samePathOrder(now, desired)
            ? 'applied'
            : samePathOrder(now, shown)
              ? 'unchanged'
              : 'other',
        succeed: (snapshot) => {
          const order = pathsOf(snapshot);
          const position = order.indexOf(path) + 1;
          onAnnounce(`Moved ${path} to position ${position} of ${order.length}.`);
          setFocusRequest({
            key: `${path}\0${direction}`,
            fallback: `${path}\0${direction === 'up' ? 'down' : 'up'}`,
          });
        },
      };
      await dispatch(change, () => window.agentico.reorderWorkspaceRoots(desired));
    },
    [blocked, bound, dispatch, onAnnounce, onFresh, paths, setBusy, workspace],
  );

  const handleRemove = useCallback(
    async (path: string, repositoryCount: number) => {
      if (busyRef.current || blocked) return;
      const index = paths.indexOf(path);
      const neighbour = paths[index + 1] ?? paths[index - 1] ?? null;
      setBusy(path);
      setProblem(null);
      const wanted = withoutTrailingSeparators(path);
      const present = (now: readonly string[]) =>
        now.some((candidate) => withoutTrailingSeparators(candidate) === wanted);
      const change: RootChange = {
        action: 'remove',
        path,
        verify: (now) => (present(now) ? 'unchanged' : 'applied'),
        succeed: () => {
          setReviewing(null);
          onAnnounce(
            `Removed ${path} from ${workspace}. Its ${count(repositoryCount)} left the workspace list; files and existing features are unchanged.`,
          );
          setFocusRequest(
            neighbour === null
              ? { key: '', fallback: '' }
              : { key: `${neighbour}\0remove`, fallback: `${neighbour}\0remove` },
          );
        },
      };
      await dispatch(change, () => window.agentico.removeWorkspaceRoot(path));
    },
    [blocked, dispatch, onAnnounce, paths, setBusy, workspace],
  );

  const handleCheckAgain = useCallback(async () => {
    if (problem?.kind !== 'uncertain' || busyRef.current) return;
    const { change } = problem;
    setBusy(change.path);
    await reconcile(change, null);
  }, [problem, reconcile, setBusy]);

  const register = (key: string) => (element: HTMLButtonElement | null) => {
    if (element === null) buttons.current.delete(key);
    else buttons.current.set(key, element);
  };

  return (
    <>
      <ol className="settings-panel__roots" aria-label="Workspace folders in order">
        {roots.length === 0 ? (
          <li className="settings-panel__root-empty">
            {manageable
              ? 'No workspace folders yet. Add one so Agentico can discover its repositories.'
              : 'No workspace folders are configured on this server.'}
          </li>
        ) : (
          roots.map((root, index) => {
            const repositoryCount = repositoriesUnder(repositories, root.path).length;
            const reviewOpen = reviewing === root.path;
            const reviewId = `settings-root-review-${index}`;
            const first = index === 0;
            const last = index === roots.length - 1;
            const busy = busyPath === root.path;
            return (
              <li
                key={root.path}
                className={`settings-panel__root${root.valid ? '' : ' is-invalid'}`}
                data-root-path={root.path}
                data-state={busy ? 'busy' : reviewOpen ? 'reviewing' : undefined}
              >
                <div className="settings-panel__root-row">
                  <span className="settings-panel__root-position" aria-hidden="true">
                    {index + 1}
                  </span>
                  <div className="settings-panel__root-body">
                    <code title={root.path}>{root.path}</code>
                    <span className="settings-panel__root-meta">
                      <span className="settings-panel__root-count">{count(repositoryCount)}</span>
                      {!root.valid ? null : root.path === defaultDestination ? (
                        <span className="settings-panel__root-role">Default destination</span>
                      ) : !root.cloneEligible ? (
                        <span className="settings-panel__root-role">
                          Discovery only
                          {root.cloneIssue === undefined ? '' : ` — ${root.cloneIssue.summary}`}
                        </span>
                      ) : null}
                    </span>
                    {!root.valid && root.issue ? (
                      <FieldError
                        id={`settings-root-issue-${index}`}
                        message={root.issue.summary}
                      />
                    ) : null}
                  </div>
                  {manageable ? (
                    <div className="settings-panel__root-actions">
                      <button
                        ref={register(`${root.path}\0up`)}
                        aria-label={`Move up ${root.path}`}
                        type="button"
                        className="settings-panel__root-btn"
                        disabled={first}
                        aria-disabled={blocked && !first ? true : undefined}
                        onClick={() => void handleMove(root.path, 'up')}
                      >
                        Move up
                      </button>
                      <button
                        ref={register(`${root.path}\0down`)}
                        aria-label={`Move down ${root.path}`}
                        type="button"
                        className="settings-panel__root-btn"
                        disabled={last}
                        aria-disabled={blocked && !last ? true : undefined}
                        onClick={() => void handleMove(root.path, 'down')}
                      >
                        Move down
                      </button>
                      <button
                        ref={register(`${root.path}\0remove`)}
                        aria-label={`Remove ${root.path}`}
                        type="button"
                        className="settings-panel__root-btn settings-panel__root-btn--danger"
                        aria-disabled={blocked ? true : undefined}
                        aria-expanded={reviewOpen}
                        aria-controls={reviewOpen ? reviewId : undefined}
                        onClick={() => {
                          if (blocked) return;
                          setProblem(null);
                          setReviewing((current) => (current === root.path ? null : root.path));
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  ) : null}
                </div>
                {manageable && reviewOpen ? (
                  <section
                    id={reviewId}
                    className="settings-panel__root-review"
                    aria-labelledby={`${reviewId}-title`}
                    data-state={busy ? 'removing' : 'idle'}
                  >
                    <h3
                      id={`${reviewId}-title`}
                      ref={reviewHeading}
                      tabIndex={-1}
                      className="settings-panel__root-review-title"
                    >
                      Remove {root.path} from {workspace}?
                    </h3>
                    <p className="settings-panel__root-review-body">
                      {workspace} stops discovering repositories in this folder.{' '}
                      {repositoryCount === 0
                        ? 'No repository is under it, so the workspace list stays the same.'
                        : `${count(repositoryCount)} under it leave the workspace list.`}{' '}
                      Their files stay on disk and existing features keep working. You can add the
                      folder again later.
                    </p>
                    <div className="settings-panel__root-review-actions">
                      <button
                        type="button"
                        className="creation-sheet__button settings-panel__root-btn--danger"
                        aria-disabled={blocked ? true : undefined}
                        onClick={() => void handleRemove(root.path, repositoryCount)}
                      >
                        {busy ? 'Removing…' : 'Remove folder'}
                      </button>
                      <button
                        type="button"
                        className="creation-sheet__button"
                        aria-disabled={busy ? true : undefined}
                        onClick={() => {
                          if (busy) return;
                          setReviewing(null);
                          buttons.current.get(`${root.path}\0remove`)?.focus();
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </section>
                ) : null}
              </li>
            );
          })
        )}
      </ol>
      {problem === null ? null : (
        <div
          className="settings-panel__root-problem"
          role={problem.kind === 'uncertain' ? 'status' : 'alert'}
          data-kind={problem.kind}
        >
          <p>
            {problem.text}
            {problem.kind === 'refused' && problem.error !== null
              ? ` ${problem.error.summary}`
              : ''}
          </p>
          {problem.kind === 'uncertain' ? (
            <button
              type="button"
              className="settings-panel__root-btn"
              aria-disabled={busyPath !== null || !writable ? true : undefined}
              onClick={() => {
                if (busyPath !== null || !writable) return;
                void handleCheckAgain();
              }}
            >
              Check again
            </button>
          ) : null}
        </div>
      )}
    </>
  );
}
