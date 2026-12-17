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
 * The shared local-folder review: picking a folder never saves it. The
 * review names the server and the full path, says what saving it as a
 * workspace root means, and saves only on the explicit Add/Use action.
 * Used by Describe, the Settings workspace pane and both destination
 * pickers, so the copy and the save/recheck rules are identical everywhere.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorSurface } from '../components/ErrorSurface';
import { parseIpcError } from '../wizard/ipcError';
import type { CanonicalError, ConnectionState, ReadinessSnapshot } from '../../../shared/ipc';
import { readyServerKey, withoutTrailingSeparators } from './folderPreparation';

export type FolderSaveState =
  | { phase: 'idle' }
  | { phase: 'saving' }
  /** The server refused, or a recheck proved the root was not saved. */
  | { phase: 'failed'; error: CanonicalError }
  /** Neither the save nor a recheck could prove the outcome. */
  | { phase: 'uncertain'; error: CanonicalError };

/** Errors that mean the sequence belongs to another server: dropped silently. */
function isStaleServerError(error: CanonicalError): boolean {
  return error.code === 'E_SERVER_SWITCHED' || error.code === 'E_REQUIRES_LOCAL_SERVER';
}

function rootSaved(snapshot: ReadinessSnapshot, path: string): boolean {
  const wanted = withoutTrailingSeparators(path);
  return snapshot.workspaceRoots.some((root) => withoutTrailingSeparators(root.path) === wanted);
}

/**
 * Saves a reviewed folder as a workspace root, bound to the server that was
 * connected when the save began. A failure is rechecked against fresh
 * readiness before anything is offered again: a root that did land is
 * treated as saved, so a lost reply never leads to a second save. A result
 * from another server (or after the owner unmounted) is discarded.
 */
export function useReviewedFolderSave({
  connection,
  onSaved,
}: {
  connection: ConnectionState;
  onSaved(snapshot: ReadinessSnapshot, path: string): void;
}): {
  state: FolderSaveState;
  save(path: string): void;
  recheck(path: string): void;
  reset(): void;
} {
  const [state, setState] = useState<FolderSaveState>({ phase: 'idle' });
  const serverKeyRef = useRef(readyServerKey(connection));
  serverKeyRef.current = readyServerKey(connection);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const attemptRef = useRef(0);
  const inFlightRef = useRef(false);
  useEffect(
    () => () => {
      attemptRef.current += 1;
    },
    [],
  );

  const settle = useCallback(
    (attempt: number, startKey: string | null, path: string, failure: CanonicalError | null) => {
      void window.agentico.getReadiness().then(
        (snapshot) => {
          if (attempt !== attemptRef.current) return;
          if (serverKeyRef.current !== startKey) {
            // Another server's result: dropped, and the hook is free again.
            inFlightRef.current = false;
            setState({ phase: 'idle' });
            return;
          }
          inFlightRef.current = false;
          if (rootSaved(snapshot, path)) {
            setState({ phase: 'idle' });
            onSavedRef.current(snapshot, path);
            return;
          }
          setState(failure === null ? { phase: 'idle' } : { phase: 'failed', error: failure });
        },
        (err: unknown) => {
          if (attempt !== attemptRef.current) return;
          if (serverKeyRef.current !== startKey) {
            // Another server's result: dropped, and the hook is free again.
            inFlightRef.current = false;
            setState({ phase: 'idle' });
            return;
          }
          inFlightRef.current = false;
          setState({ phase: 'uncertain', error: failure ?? parseIpcError(err) });
        },
      );
    },
    [],
  );

  const save = useCallback(
    (path: string) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const attempt = ++attemptRef.current;
      const startKey = serverKeyRef.current;
      setState({ phase: 'saving' });
      void window.agentico.addWorkspaceRoot(path).then(
        (snapshot) => {
          if (attempt !== attemptRef.current) return;
          if (serverKeyRef.current !== startKey) {
            // Another server's result: dropped, and the hook is free again.
            inFlightRef.current = false;
            setState({ phase: 'idle' });
            return;
          }
          inFlightRef.current = false;
          setState({ phase: 'idle' });
          onSavedRef.current(snapshot, path);
        },
        (err: unknown) => {
          if (attempt !== attemptRef.current) return;
          const parsed = parseIpcError(err);
          if (isStaleServerError(parsed) || serverKeyRef.current !== startKey) {
            inFlightRef.current = false;
            setState({ phase: 'idle' });
            return;
          }
          // Recheck before offering the save again.
          settle(attempt, startKey, path, parsed);
        },
      );
    },
    [settle],
  );

  const recheck = useCallback(
    (path: string) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const attempt = ++attemptRef.current;
      setState({ phase: 'saving' });
      settle(attempt, serverKeyRef.current, path, null);
    },
    [settle],
  );

  const reset = useCallback(() => {
    attemptRef.current += 1;
    inFlightRef.current = false;
    setState({ phase: 'idle' });
  }, []);

  return { state, save, recheck, reset };
}

export function FolderReview({
  idPrefix,
  path,
  serverLabel,
  confirmLabel,
  state,
  onConfirm,
  onRecheck,
  onChooseAnother,
  onCancel,
  extra,
}: {
  idPrefix: string;
  path: string;
  serverLabel: string;
  /** The explicit save verb: “Use this folder” in Describe, “Add this folder” elsewhere. */
  confirmLabel: string;
  state: FolderSaveState;
  onConfirm(): void;
  onRecheck(): void;
  onChooseAnother?(): void;
  onCancel(): void;
  /** Surface-specific note rendered below the persistence explanation. */
  extra?: string;
}) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: false });
  }, [path]);
  const busy = state.phase === 'saving';
  const titleId = `${idPrefix}-folder-review-title`;
  return (
    <section className="folder-review" aria-labelledby={titleId} data-state={state.phase}>
      <h4 id={titleId} ref={headingRef} tabIndex={-1} className="folder-review__title">
        Add this folder to the workspace?
      </h4>
      <dl className="folder-review__facts">
        <div className="folder-review__fact">
          <dt>Server</dt>
          <dd>{serverLabel}</dd>
        </div>
        <div className="folder-review__fact">
          <dt>Folder</dt>
          <dd>
            <code className="folder-review__path">{path}</code>
          </dd>
        </div>
      </dl>
      <p className="folder-review__effect">
        Adding saves this folder as a workspace root on {serverLabel}. Agentico then discovers the
        repositories inside it, now and after every relaunch. The root stays saved even if you
        cancel or a later step fails; you can remove it in Settings › Workspace roots.
      </p>
      {extra === undefined ? null : <p className="folder-review__effect">{extra}</p>}
      {state.phase === 'failed' ? (
        <ErrorSurface error={state.error} variant="compact" caption="The folder was not added" />
      ) : null}
      {state.phase === 'uncertain' ? (
        <div className="folder-review__uncertain" role="status">
          <p>
            Agentico couldn’t confirm whether {path} was added. Check again before adding it a
            second time.
          </p>
          <ErrorSurface error={state.error} variant="compact" />
        </div>
      ) : null}
      <div className="folder-review__actions">
        {state.phase === 'uncertain' ? (
          <button
            type="button"
            className="creation-sheet__button creation-sheet__button--primary"
            onClick={onRecheck}
          >
            Check again
          </button>
        ) : (
          <button
            type="button"
            className="creation-sheet__button creation-sheet__button--primary"
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? 'Adding…' : confirmLabel}
          </button>
        )}
        {onChooseAnother === undefined ? null : (
          <button
            type="button"
            className="creation-sheet__button"
            disabled={busy}
            onClick={onChooseAnother}
          >
            Choose another folder…
          </button>
        )}
        <button type="button" className="creation-sheet__button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}
