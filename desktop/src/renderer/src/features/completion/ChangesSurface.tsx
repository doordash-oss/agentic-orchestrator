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

import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { retryAction, useConnectionState, useMediaQuery } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { ErrorSurface } from '../../components/ErrorSurface';
import { buildCanonicalError } from '../../../../shared/errors';
import { defined } from '../../../../shared/defined';
import {
  DiffViewer,
  PrLinkButton,
  STATUS_LABELS,
  FILE_OP_GLYPH,
  type DiffLayout,
} from './completionShared';
import type {
  CanonicalError,
  CompletionPreflightResult,
  FeatureChangesView,
  RepositoryDiffResult,
  RevealPathResult,
} from '../../../../shared/ipc';
import {
  changesFileDomId,
  changesRepoDomId,
  closestSurvivingFile,
  fileContentChanged,
  findRememberedFile,
  nearestHunkElement,
  revealsMultipleFiles,
  visibleHunk,
} from './changesView';
import { useReviewSpace } from '../sidebar/reviewSpace';

type FocusPart = NonNullable<FeatureChangesView['focus']>;

/** Explains what a return changed; Retry re-reads a list that was only partly read. */
interface ChangesNotice {
  text: string;
  retry?: boolean;
}

/** Quiet time after the last scroll before the comparison is remembered. */
const REMEMBER_DELAY_MS = 200;

/** Focuses an element unless the reader has already put focus somewhere. */
function focusIfIdle(element: HTMLElement | null): void {
  if (element === null) return;
  const active = document.activeElement;
  if (active !== null && active !== document.body) return;
  element.focus({ preventScroll: true });
}

interface ChangesSurfaceProps {
  featureId: string;
  preflight: CompletionPreflightResult | null;
  loading: boolean;
  /** The preflight fetch's parsed canonical error. */
  error: CanonicalError | null;
  onRetry: () => void;
  getRepositoryDiff: (
    featureId: string,
    repo: string,
    filePath?: string,
  ) => Promise<RepositoryDiffResult>;
  openExternal: (url: string) => Promise<{ ok: boolean }>;
  revealPath: (featureId: string, repo: string) => Promise<RevealPathResult>;
  /** Main-process clipboard write (the renderer holds no clipboard permission). */
  copyText: (text: string) => Promise<{ ok: boolean }>;
  /** The comparison last read here, restored once after the manifest and file load. */
  initialView?: FeatureChangesView;
  /** Reports the comparison as the reader moves through it. */
  onViewChange?(view: FeatureChangesView): void;
}

export function ChangesSurface({
  featureId,
  preflight,
  loading,
  error,
  onRetry,
  getRepositoryDiff,
  openExternal,
  revealPath,
  copyText,
  initialView,
  onViewChange,
}: ChangesSurfaceProps): React.ReactElement {
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [diff, setDiff] = useState<RepositoryDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<CanonicalError | null>(null);
  // The explicitly chosen mode outlives constrained widths; only the default
  // follows the width.
  const [diffLayoutOverride, setDiffLayoutOverride] = useState<DiffLayout | null>(
    initialView?.layout ?? null,
  );
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<string | null>(null);
  const [fileTruncated, setFileTruncated] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<CanonicalError | null>(null);
  const [notice, setNotice] = useState<ChangesNotice | null>(null);
  /** The remembered comparison still to be matched against the fresh manifest. */
  const restoreRef = useRef<FeatureChangesView | null>(initialView ?? null);
  /** The matched file's remembered positions, applied once its diff renders. */
  const positionsRef = useRef<{ view: FeatureChangesView; changed: boolean } | null>(null);
  /** False after a return found its file gone: no substitute opens on its own. */
  const autoSelectRef = useRef(true);
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
  const lastFocusRef = useRef<FocusPart | undefined>(initialView?.focus);
  const fileListRef = useRef<HTMLDivElement>(null);
  const fileDiffRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const repoDiffRequestRef = useRef(0);
  const fileDiffRequestRef = useRef(0);
  const constrainedLayout = useMediaQuery('(max-width: 900px)');
  // Locality drives the affordance, so it follows the live connection state:
  // a server switch relabels the action in place, without remounting.
  const connection = useConnectionState();
  const remote = connection.status === 'ready' && connection.kind === 'remote';
  const [worktreeActionPending, setWorktreeActionPending] = useState(false);
  const [worktreeNotice, setWorktreeNotice] = useState<string | null>(null);
  const [worktreeActionError, setWorktreeActionError] = useState<CanonicalError | null>(null);
  const diffLayout: DiffLayout =
    diffLayoutOverride ?? (constrainedLayout ? 'unified' : 'side-by-side');

  // Review space: once the selected repository reveals two or more files,
  // the comparison keeps its room until this visit to Changes ends — through
  // file changes, retries and a switch to a single-file repository.
  const [multiFileFeature, setMultiFileFeature] = useState<string | null>(null);
  const multiFile = revealsMultipleFiles(diff, featureId, selectedRepo);
  useLayoutEffect(() => {
    if (multiFile) setMultiFileFeature(featureId);
  }, [featureId, multiFile]);
  useReviewSpace(multiFile || multiFileFeature === featureId, `changes:${featureId}`);

  const loadRepoDiff = useCallback(
    async (repo: string) => {
      const request = ++repoDiffRequestRef.current;
      fileDiffRequestRef.current += 1;
      setDiffLoading(true);
      setDiff(null);
      setDiffError(null);
      setSelectedFile(null);
      setFileDiff(null);
      setFileError(null);
      try {
        const result = await getRepositoryDiff(featureId, repo);
        if (request !== repoDiffRequestRef.current) return;
        setDiff(result);
      } catch (err) {
        if (request !== repoDiffRequestRef.current) return;
        setDiffError(parseIpcError(err));
      } finally {
        if (request === repoDiffRequestRef.current) {
          setDiffLoading(false);
        }
      }
    },
    [featureId, getRepositoryDiff],
  );

  const loadFileDiff = useCallback(
    async (repo: string, filePath: string) => {
      const request = ++fileDiffRequestRef.current;
      setFileLoading(true);
      setFileDiff(null);
      setFileTruncated(false);
      setFileError(null);
      try {
        const result = await getRepositoryDiff(featureId, repo, filePath);
        if (request !== fileDiffRequestRef.current) return;
        setFileTruncated(result.fileTruncated === true);
        if (result.fileDiff) {
          setFileDiff(result.fileDiff);
        } else if (result.fileBinary) {
          positionsRef.current = null;
          setFileDiff('Binary file — diff content unavailable');
        } else if (result.fileUnavailable) {
          positionsRef.current = null;
          setFileDiff('File content unavailable');
        }
      } catch (err) {
        if (request !== fileDiffRequestRef.current) return;
        // A failed read says nothing about the file's existence: it keeps its
        // place and offers Retry; positions wait for a successful read.
        setFileError(parseIpcError(err));
      } finally {
        if (request === fileDiffRequestRef.current) {
          setFileLoading(false);
        }
      }
    },
    [featureId, getRepositoryDiff],
  );

  /** The reader acted: nothing remembered may move them any more. */
  const endRestoration = useCallback(() => {
    restoreRef.current = null;
    positionsRef.current = null;
    autoSelectRef.current = true;
    setNotice(null);
    setPendingFocusId(null);
  }, []);

  const handleRepoSelect = useCallback(
    (repo: string) => {
      endRestoration();
      setSelectedRepo(repo);
      void loadRepoDiff(repo);
    },
    [endRestoration, loadRepoDiff],
  );

  const handleFileSelect = useCallback(
    (filePath: string) => {
      endRestoration();
      setSelectedFile(filePath);
      if (selectedRepo) {
        void loadFileDiff(selectedRepo, filePath);
      }
    },
    [endRestoration, loadFileDiff, selectedRepo],
  );

  useEffect(() => {
    const repos = preflight?.repos ?? [];
    const firstRepo = repos[0]?.repo;
    if (firstRepo === undefined || selectedRepo !== null) return;
    const restore = restoreRef.current;
    if (restore !== null) {
      if (repos.some((repo) => repo.repo === restore.repo)) {
        setSelectedRepo(restore.repo);
        void loadRepoDiff(restore.repo);
        return;
      }
      // The repository left the manifest: show current work and hand focus
      // to the repository selector.
      restoreRef.current = null;
      setNotice({ text: `${restore.repo} is no longer part of these changes.` });
      setPendingFocusId(changesRepoDomId(firstRepo));
    }
    setSelectedRepo(firstRepo);
    void loadRepoDiff(firstRepo);
  }, [loadRepoDiff, preflight, selectedRepo]);

  useEffect(() => {
    if (diff === null || selectedFile !== null || selectedRepo === null) return;
    const restore = restoreRef.current;
    if (restore !== null && restore.repo === selectedRepo) {
      restoreRef.current = null;
      const remembered = restore.file;
      const file =
        remembered === undefined ? undefined : findRememberedFile(diff.files, remembered);
      if (file !== undefined) {
        positionsRef.current = { view: restore, changed: fileContentChanged(restore, diff, file) };
        setSelectedFile(file.path);
        void loadFileDiff(selectedRepo, file.path);
        return;
      }
      if (remembered !== undefined) {
        autoSelectRef.current = false;
        if (diff.error === undefined && diff.truncated !== true) {
          const closest = closestSurvivingFile(diff.files, remembered.path);
          setNotice({ text: `${remembered.path} no longer has changes in ${selectedRepo}.` });
          setPendingFocusId(
            closest === undefined
              ? changesRepoDomId(selectedRepo)
              : changesFileDomId(selectedRepo, closest.path),
          );
        } else {
          // A partial list never confirms a deletion: keep the view for Retry.
          restoreRef.current = restore;
          setNotice({
            text: `${remembered.path} is not in the part of the file list that loaded.`,
            retry: true,
          });
        }
        return;
      }
    }
    const firstFile = diff.files[0]?.path;
    if (firstFile === undefined || !autoSelectRef.current) return;
    setSelectedFile(firstFile);
    void loadFileDiff(selectedRepo, firstFile);
  }, [diff, loadFileDiff, selectedFile, selectedRepo]);

  useEffect(() => {
    if (pendingFocusId === null) return;
    const element = document.getElementById(pendingFocusId);
    if (element === null) return;
    setPendingFocusId(null);
    focusIfIdle(element);
  }, [pendingFocusId, diff]);

  // Positions apply only to the file they were read on, once its diff has
  // rendered; changed content lands on the surviving or nearest hunk.
  useLayoutEffect(() => {
    const pending = positionsRef.current;
    if (pending === null || fileLoading || fileDiff === null) return;
    positionsRef.current = null;
    const { view, changed } = pending;
    const list = fileListRef.current;
    if (list !== null && view.listTop !== undefined) list.scrollTop = view.listTop;
    const container = fileDiffRef.current;
    if (container !== null && !changed) {
      container.scrollTop = view.diffTop ?? 0;
      const horizontal = container.querySelector<HTMLElement>('pre');
      if (horizontal !== null) horizontal.scrollLeft = view.diffLeft ?? 0;
    } else if (container !== null) {
      const hunk = nearestHunkElement(container, view.hunk);
      container.scrollTop =
        hunk === undefined
          ? 0
          : Math.max(
              0,
              container.scrollTop +
                hunk.getBoundingClientRect().top -
                container.getBoundingClientRect().top,
            );
      setNotice({
        text:
          hunk === undefined
            ? 'This file changed since you last viewed it.'
            : 'This file changed since you last viewed it. Showing the nearest change.',
      });
    }
    const focusTargets: Record<FocusPart, () => HTMLElement | null> = {
      file: () =>
        view.file === undefined
          ? null
          : document.getElementById(changesFileDomId(view.repo, view.file.path)),
      repository: () => document.getElementById(changesRepoDomId(view.repo)),
      layout: () =>
        sectionRef.current?.querySelector<HTMLElement>(
          '.changes-manifest__layout [aria-pressed="true"]',
        ) ?? null,
      diff: () => container,
    };
    if (view.focus !== undefined) focusIfIdle(focusTargets[view.focus]());
  }, [fileDiff, fileLoading]);

  const retryRestore = useCallback(() => {
    if (selectedRepo === null) return;
    setNotice(null);
    void loadRepoDiff(selectedRepo);
  }, [loadRepoDiff, selectedRepo]);

  // What a return reopens: recorded on every move, scroll and focus change
  // once the remembered comparison has been applied.
  const latestRef = useRef({ selectedRepo, selectedFile, diff, diffLayoutOverride });
  latestRef.current = { selectedRepo, selectedFile, diff, diffLayoutOverride };
  const buildView = useCallback((): FeatureChangesView | null => {
    if (restoreRef.current !== null || positionsRef.current !== null) return null;
    const latest = latestRef.current;
    if (latest.selectedRepo === null) return null;
    const file =
      latest.diff?.repo === latest.selectedRepo && latest.selectedFile !== null
        ? latest.diff.files.find((entry) => entry.path === latest.selectedFile)
        : undefined;
    const list = fileListRef.current;
    const container = fileDiffRef.current;
    const hunk = container === null ? undefined : visibleHunk(container);
    return {
      repo: latest.selectedRepo,
      ...(file === undefined
        ? {}
        : {
            file: {
              path: file.path,
              ...defined('oldPath', file.oldPath),
              ...defined('fingerprint', file.fingerprint),
            },
          }),
      ...defined('sourceRevision', latest.diff?.sourceRevision),
      ...defined('layout', latest.diffLayoutOverride ?? undefined),
      ...(list === null ? {} : { listTop: Math.round(list.scrollTop) }),
      ...(container === null
        ? {}
        : {
            diffTop: Math.round(container.scrollTop),
            diffLeft: Math.round(container.querySelector('pre')?.scrollLeft ?? 0),
          }),
      ...defined('hunk', hunk),
      ...defined('focus', lastFocusRef.current),
    };
  }, []);
  const recordView = useCallback(() => {
    const view = buildView();
    if (view !== null) onViewChangeRef.current?.(view);
  }, [buildView]);

  useEffect(() => {
    recordView();
  }, [recordView, selectedRepo, selectedFile, diff, diffLayoutOverride, fileDiff]);

  useEffect(() => {
    const section = sectionRef.current;
    if (section === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Measured at scroll time: by unmount the scrolled elements are gone.
    let pending: FeatureChangesView | null = null;
    const flush = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (pending !== null) onViewChangeRef.current?.(pending);
      pending = null;
    };
    const onScroll = () => {
      pending = buildView();
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, REMEMBER_DELAY_MS);
    };
    const onFocusIn = (event: FocusEvent) => {
      const part = (event.target as HTMLElement | null)
        ?.closest<HTMLElement>('[data-changes-focus]')
        ?.getAttribute('data-changes-focus');
      if (part === 'repository' || part === 'file' || part === 'layout' || part === 'diff') {
        lastFocusRef.current = part;
        recordView();
      }
    };
    section.addEventListener('scroll', onScroll, true);
    section.addEventListener('focusin', onFocusIn);
    return () => {
      section.removeEventListener('scroll', onScroll, true);
      section.removeEventListener('focusin', onFocusIn);
      flush();
    };
  }, [buildView, recordView]);

  const activeRepo = preflight?.repos.find((repo) => repo.repo === selectedRepo);

  /**
   * One control, two verbs by locality. Local: reveal the worktree in the OS
   * file manager exactly as before. Remote: there is nothing to reveal, so
   * the same narrow server-path call returns the worktree path verbatim and
   * it goes to this machine's clipboard. Either side surfaces failures as a
   * compact ErrorSurface rather than swallowing them.
   */
  const handleWorktreeAction = useCallback(
    async (repo: string) => {
      setWorktreeNotice(null);
      setWorktreeActionError(null);
      if (!remote) {
        await revealPath(featureId, repo).catch(() => {
          // Local reveal stays fire-and-forget, unchanged from before.
        });
        return;
      }
      setWorktreeActionPending(true);
      try {
        const result = await revealPath(featureId, repo);
        const serverPath = result.path;
        if (!result.ok || serverPath === undefined) {
          setWorktreeActionError(buildCanonicalError('E_WORKTREE_PATH_MISSING'));
          return;
        }
        const copied = await copyText(serverPath);
        if (!copied.ok) {
          setWorktreeActionError(buildCanonicalError('E_CLIPBOARD_WRITE_FAILED'));
          setWorktreeNotice(serverPath);
          return;
        }
        setWorktreeNotice(
          `Copied — this path is on the server host, not this machine: ${serverPath}`,
        );
      } catch (err) {
        setWorktreeActionError(parseIpcError(err));
      } finally {
        setWorktreeActionPending(false);
      }
    },
    [featureId, remote, revealPath, copyText],
  );

  return (
    <section ref={sectionRef} className="changes-manifest" aria-label="Changes">
      <header className="changes-manifest__intro">
        <div>
          <p className="cockpit__caption">Repository delta</p>
          <h3>Change manifest</h3>
          <p>
            Review the files produced by this feature before opening the worktree or pull request.
          </p>
        </div>
        <div className="changes-manifest__summary" aria-label="Change summary">
          <strong>{preflight?.repos.length ?? '—'}</strong>
          <span>{preflight?.repos.length === 1 ? 'repository' : 'repositories'}</span>
          <strong>{diff?.files.length ?? '—'}</strong>
          <span>{diff?.files.length === 1 ? 'changed file' : 'changed files'}</span>
        </div>
      </header>

      {error !== null ? (
        <ErrorSurface
          error={error}
          variant="compact"
          caption="Completion preflight failed"
          localAction={retryAction(onRetry)}
        />
      ) : null}
      {loading ? <ChangesManifestSkeleton /> : null}
      {notice !== null ? (
        <div className="history-notice" role="status">
          <p className="history-notice__text">{notice.text}</p>
          {notice.retry === true ? (
            <button type="button" className="history-notice__dismiss" onClick={retryRestore}>
              Retry
            </button>
          ) : (
            <button
              type="button"
              className="history-notice__dismiss"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          )}
        </div>
      ) : null}
      {diffError !== null ? (
        <ErrorSurface
          error={diffError}
          variant="compact"
          {...(selectedRepo === null
            ? {}
            : { localAction: retryAction(() => void loadRepoDiff(selectedRepo)) })}
        />
      ) : null}
      {preflight !== null ? (
        <div className="changes-manifest__repositories" role="tablist" aria-label="Repositories">
          {preflight.repos.map((repo) => (
            <button
              key={repo.repo}
              id={changesRepoDomId(repo.repo)}
              data-changes-focus="repository"
              type="button"
              role="tab"
              aria-selected={selectedRepo === repo.repo}
              className="changes-manifest__repository"
              onClick={() => handleRepoSelect(repo.repo)}
            >
              <span className="changes-manifest__repository-mark" aria-hidden="true" />
              <span className="completion-workspace__repo-name">{repo.repo}</span>
              <span className="completion-workspace__repo-status" data-status={repo.status}>
                {STATUS_LABELS[repo.status] ?? repo.status}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {selectedRepo !== null ? (
        <div className="changes-manifest__repository-bar">
          <div>
            <span>Inspecting</span>
            <strong>{selectedRepo}</strong>
          </div>
          <div className="changes-manifest__repository-actions">
            {activeRepo?.prUrl === undefined ? null : (
              <PrLinkButton url={activeRepo.prUrl} openExternal={openExternal} />
            )}
            <button
              type="button"
              className="completion-workspace__reveal"
              disabled={worktreeActionPending}
              onClick={() => void handleWorktreeAction(selectedRepo)}
            >
              {remote ? (worktreeActionPending ? 'Copying…' : 'Copy Path') : 'Reveal in Finder'}
            </button>
          </div>
          {worktreeNotice !== null ? (
            <p className="completion-workspace__notice" role="status">
              {worktreeNotice}
            </p>
          ) : null}
          {worktreeActionError !== null ? (
            <ErrorSurface
              error={worktreeActionError}
              variant="compact"
              caption="Could not copy the worktree path"
            />
          ) : null}
        </div>
      ) : null}

      {selectedRepo !== null && diffLoading ? <DiffSkeleton /> : null}

      {selectedRepo !== null && diff !== null && diff.error !== undefined ? (
        <ErrorSurface error={diff.error} variant="compact" />
      ) : null}

      {selectedRepo !== null && diff !== null ? (
        <div className="changes-manifest__workspace">
          <aside className="changes-manifest__files" aria-label="Changed files">
            <div className="changes-manifest__files-heading">
              <span>Files</span>
              <strong>{diff.files.length}</strong>
            </div>
            <div className="completion-workspace__files" ref={fileListRef}>
              {diff.files.map((file) => (
                <button
                  key={file.path + (file.oldPath ?? '')}
                  id={changesFileDomId(selectedRepo, file.path)}
                  data-changes-focus="file"
                  type="button"
                  className={`completion-workspace__file ${selectedFile === file.path ? 'is-selected' : ''}`}
                  onClick={() => handleFileSelect(file.path)}
                >
                  <span className="completion-workspace__file-op" data-op={file.operation}>
                    {FILE_OP_GLYPH[file.operation] ?? 'M'}
                  </span>
                  <span className="completion-workspace__file-path">{file.path}</span>
                  {file.addedLines !== undefined && file.removedLines !== undefined ? (
                    <span className="completion-workspace__file-lines">
                      +{file.addedLines} −{file.removedLines}
                    </span>
                  ) : null}
                  {file.binary ? (
                    <span className="completion-workspace__file-binary">binary</span>
                  ) : null}
                </button>
              ))}
              {diff.files.length === 0 && !diff.error ? (
                <p className="completion-workspace__no-changes">
                  No local changes in this repository.
                </p>
              ) : null}
            </div>
          </aside>

          <section className="changes-manifest__preview" aria-label="File difference">
            <header className="changes-manifest__preview-toolbar">
              <div>
                <span>Selected file</span>
                <strong>{selectedFile ?? 'Choose a file'}</strong>
              </div>
              <div className="changes-manifest__preview-controls">
                {diff.truncated ? (
                  <span className="completion-workspace__truncated">Truncated</span>
                ) : null}
                {fileTruncated ? (
                  <span className="completion-workspace__truncated">File truncated</span>
                ) : null}
                <div
                  role="group"
                  aria-label="Diff layout"
                  className="changes-manifest__layout"
                  data-changes-focus="layout"
                >
                  <button
                    type="button"
                    aria-pressed={diffLayout === 'unified'}
                    onClick={() => {
                      endRestoration();
                      setDiffLayoutOverride('unified');
                    }}
                  >
                    Unified
                  </button>
                  <button
                    type="button"
                    aria-pressed={diffLayout === 'side-by-side'}
                    onClick={() => {
                      endRestoration();
                      setDiffLayoutOverride('side-by-side');
                    }}
                  >
                    Split
                  </button>
                </div>
              </div>
            </header>

            {selectedFile !== null && fileLoading ? (
              <div className="changes-manifest__file-loading">
                <span />
                <span />
                <span />
              </div>
            ) : null}

            {selectedFile !== null && !fileLoading && fileError !== null ? (
              <ErrorSurface
                error={fileError}
                variant="compact"
                caption="Could not read this file's changes"
                localAction={retryAction(() => {
                  if (selectedRepo !== null) void loadFileDiff(selectedRepo, selectedFile);
                })}
              />
            ) : null}

            {selectedFile !== null && !fileLoading && fileDiff !== null ? (
              <div
                ref={fileDiffRef}
                id="changes-file-diff"
                className="completion-workspace__file-diff"
                role="region"
                tabIndex={0}
                aria-label={`Changes in ${selectedFile}`}
                data-changes-focus="diff"
              >
                <DiffViewer diffText={fileDiff} renderSideBySide={diffLayout === 'side-by-side'} />
              </div>
            ) : null}

            {selectedFile !== null && !fileLoading && fileDiff === null && fileError === null ? (
              <div className="completion-workspace__file-placeholder">
                No diff content is available for this file.
              </div>
            ) : null}

            {selectedFile === null ? (
              <div className="changes-manifest__empty-preview">
                <span aria-hidden="true">↳</span>
                <p>Select a changed file to inspect its patch.</p>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
    </section>
  );
}

function ChangesManifestSkeleton(): React.ReactElement {
  return (
    <div className="changes-manifest__skeleton" aria-label="Loading change manifest" role="status">
      <span />
      <div>
        <span />
        <span />
      </div>
    </div>
  );
}

function DiffSkeleton(): React.ReactElement {
  return (
    <div className="changes-manifest__diff-skeleton" aria-label="Loading repository changes">
      <div>
        {Array.from({ length: 5 }, (_, index) => (
          <span key={index} />
        ))}
      </div>
      <div>
        {Array.from({ length: 8 }, (_, index) => (
          <span key={index} />
        ))}
      </div>
    </div>
  );
}
