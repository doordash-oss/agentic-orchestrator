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
 * The Changes comparison: one read-only snapshot of a repository's changed
 * files and the selected patch, read on demand. Live updates never re-read
 * it; they only mark newer work, and Refresh compares again from the same
 * place. Repository picker, file identity, counts, mode and Previous/Next
 * stay pinned above the independently scrolling patch. The comparison
 * reports where the reader is (repository, file, mode, offsets, line and
 * focused part, plus each visited file's place) so a return can resume it.
 */
import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { retryAction, useConnectionState, useMediaQuery } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { ErrorSurface } from '../../components/ErrorSurface';
import { buildCanonicalError } from '../../../../shared/errors';
import { isMacPlatform } from '../../../../shared/commands';
import { defined } from '../../../../shared/defined';
import { PrLinkButton, STATUS_LABELS } from './completionShared';
import type {
  CanonicalError,
  ChangesFilePosition,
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
  findFilePosition,
  findRememberedFile,
  nearestHunkElement,
  rememberFilePosition,
  rememberRepoFile,
  revealsMultipleFiles,
  visibleHunk,
} from './changesView';
import { useReviewSpace } from '../sidebar/reviewSpace';
import { useElementWidth } from '../reviewDocument/useElementWidth';
import { decideChangesLayout, type ChangesLayoutDecision, type ChangesMode } from './changesLayout';
import { PatchView, rowForLine, visibleLine } from './PatchView';
import { ChangedFileDrawer, ChangedFileRail, lineCounts, operationLabel } from './ChangedFileList';

type FocusPart = NonNullable<FeatureChangesView['focus']>;

/** Explains what a return changed; Retry re-reads a list that was only partly read. */
interface ChangesNotice {
  text: string;
  retry?: boolean;
}

/** What the selected file's read produced. */
type FileContent =
  | { kind: 'patch'; text: string; truncated: boolean }
  | { kind: 'binary' }
  | { kind: 'unavailable' }
  | { kind: 'empty' }
  /** The patch was read at another revision than the list: never shown as current. */
  | { kind: 'mismatch' };

/** A remembered place waiting for its file to render. */
interface PendingPosition {
  view: Partial<ChangesFilePosition> & Partial<FeatureChangesView>;
  changed: boolean;
  /** A session revisit keeps the list and focus where the reader has them. */
  revisit: boolean;
}

/** The worktree action's outcome, always attributed to its repository. */
interface WorktreeOutcome {
  repo: string;
  notice?: string;
  error?: CanonicalError;
  caption?: string;
  /** Shown for manual copying when the clipboard refused the path. */
  manualPath?: string;
}

/** Quiet time after the last scroll before the comparison is reported. */
const REMEMBER_DELAY_MS = 200;
const DRAWER_OPENER_ID = 'changes-files-opener';
const DIFF_REGION_ID = 'changes-file-diff';

/** Focuses an element unless the reader has already put focus somewhere. */
function focusIfIdle(element: HTMLElement | null): void {
  if (element === null) return;
  const active = document.activeElement;
  if (active !== null && active !== document.body) return;
  element.focus({ preventScroll: true });
}

function scrollRowToTop(container: HTMLElement, row: HTMLElement): void {
  container.scrollTop = Math.max(
    0,
    container.scrollTop + row.getBoundingClientRect().top - container.getBoundingClientRect().top,
  );
}

export interface FeedbackForFile {
  available: boolean;
  /** Why feedback is unavailable, shown beside the disabled control. */
  reason?: string;
  onOpen(target: { repo: string; path: string; oldPath?: string }): void;
}

interface ChangesSurfaceProps {
  featureId: string;
  preflight: CompletionPreflightResult | null;
  loading: boolean;
  /** The preflight fetch's parsed canonical error. */
  error: CanonicalError | null;
  /** Re-reads the repository manifest (preflight). */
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
  /** The run this comparison belongs to; memory from another run never applies. */
  runNumber?: number;
  /**
   * Changes whenever the run is known to have moved on (phase, iteration,
   * status). A change after the snapshot was read marks newer work; it never
   * re-reads on its own.
   */
  workMarker?: string;
  /** In-run snapshot wording: the run keeps working while this is read. */
  inRun?: boolean;
  /** Feedback for the selected file, when the feature's feedback action exists. */
  feedbackForFile?: FeedbackForFile;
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
  runNumber,
  workMarker,
  inRun = false,
  feedbackForFile,
  initialView: rawInitialView,
  onViewChange,
}: ChangesSurfaceProps): React.ReactElement {
  // Another run's comparison is not this one's.
  const [initialView] = useState(() =>
    rawInitialView !== undefined &&
    runNumber !== undefined &&
    rawInitialView.runNumber !== undefined &&
    rawInitialView.runNumber !== runNumber
      ? undefined
      : rawInitialView,
  );
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [diff, setDiff] = useState<RepositoryDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<{ repo: string; error: CanonicalError } | null>(null);
  // The reader's deliberate mode, shared by every repository in the run. The
  // effective mode follows the room; the preference outlives it.
  const [preference, setPreference] = useState<ChangesMode | null>(initialView?.layout ?? null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [content, setContent] = useState<FileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<CanonicalError | null>(null);
  const [notice, setNotice] = useState<ChangesNotice | null>(null);
  const [newerWork, setNewerWork] = useState(false);
  const [drawer, setDrawer] = useState<{ initialActive: string | null } | null>(null);
  /** The remembered comparison still to be matched against the fresh manifest. */
  const restoreRef = useRef<FeatureChangesView | null>(initialView ?? null);
  /** The matched file's remembered place, applied once its patch renders. */
  const positionsRef = useRef<PendingPosition | null>(null);
  /** False after a return found its file gone: no substitute opens on its own. */
  const autoSelectRef = useRef(true);
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
  const lastFocusRef = useRef<FocusPart | undefined>(initialView?.focus);
  /** Visited files' places and each repository's last file, most recent first. */
  const filePositionsRef = useRef<ChangesFilePosition[]>(initialView?.positions ?? []);
  const repoFilesRef = useRef<{ repo: string; path: string; oldPath?: string }[]>(
    initialView?.repoFiles ?? [],
  );
  /** What the snapshot was read against, to tell newer work apart. */
  const readAgainstRef = useRef<{
    preflight: CompletionPreflightResult | null;
    marker: string | undefined;
  } | null>(null);
  const fileListRef = useRef<HTMLDivElement>(null);
  const fileDiffRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const drawerActiveRef = useRef<string | null>(null);
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const repoDiffRequestRef = useRef(0);
  const fileDiffRequestRef = useRef(0);
  const constrainedFallback = useMediaQuery('(max-width: 900px)');
  const connection = useConnectionState();
  const remote = connection.status === 'ready' && connection.kind === 'remote';
  const [worktreePending, setWorktreePending] = useState<string | null>(null);
  const [worktreeOutcome, setWorktreeOutcome] = useState<WorktreeOutcome | null>(null);

  // Mode and list placement from the measured workspace width. Before a
  // measurement exists (or where layout is unavailable) the window width
  // decides, and the list stays docked.
  const workspace = useElementWidth();
  const decisionRef = useRef<ChangesLayoutDecision | undefined>(undefined);
  const decision: ChangesLayoutDecision =
    workspace.width === null
      ? {
          mode: preference ?? (constrainedFallback ? 'unified' : 'side-by-side'),
          list: 'rail',
        }
      : decideChangesLayout({
          width: workspace.width,
          preference,
          ...defined('previous', decisionRef.current),
        });
  decisionRef.current = decision;
  const mode = decision.mode;
  const pressedMode = preference ?? mode;

  // Review space: once the selected repository reveals two or more files,
  // the comparison keeps its room until this visit to Changes ends — through
  // file changes, retries and a switch to a single-file repository.
  const [multiFileFeature, setMultiFileFeature] = useState<string | null>(null);
  const multiFile = revealsMultipleFiles(diff, featureId, selectedRepo);
  useLayoutEffect(() => {
    if (multiFile) setMultiFileFeature(featureId);
  }, [featureId, multiFile]);
  useReviewSpace(multiFile || multiFileFeature === featureId, `changes:${featureId}`);

  const preflightRef = useRef(preflight);
  preflightRef.current = preflight;
  const workMarkerRef = useRef(workMarker);
  workMarkerRef.current = workMarker;

  const loadRepoDiff = useCallback(
    async (repo: string) => {
      const request = ++repoDiffRequestRef.current;
      fileDiffRequestRef.current += 1;
      setDiffLoading(true);
      setDiff(null);
      setDiffError(null);
      setSelectedFile(null);
      setContent(null);
      setFileError(null);
      setNewerWork(false);
      const against = { preflight: preflightRef.current, marker: workMarkerRef.current };
      try {
        const result = await getRepositoryDiff(featureId, repo);
        if (request !== repoDiffRequestRef.current) return;
        readAgainstRef.current = against;
        setDiff(result);
      } catch (err) {
        if (request !== repoDiffRequestRef.current) return;
        setDiffError({ repo, error: parseIpcError(err) });
      } finally {
        if (request === repoDiffRequestRef.current) {
          setDiffLoading(false);
        }
      }
    },
    [featureId, getRepositoryDiff],
  );

  const listRevisionRef = useRef<string | undefined>(undefined);
  listRevisionRef.current = diff?.sourceRevision;

  const loadFileDiff = useCallback(
    async (repo: string, filePath: string) => {
      const request = ++fileDiffRequestRef.current;
      setFileLoading(true);
      setContent(null);
      setFileError(null);
      try {
        const result = await getRepositoryDiff(featureId, repo, filePath);
        if (request !== fileDiffRequestRef.current) return;
        const listRevision = listRevisionRef.current;
        if (
          listRevision !== undefined &&
          result.sourceRevision !== undefined &&
          result.sourceRevision !== listRevision
        ) {
          positionsRef.current = null;
          setContent({ kind: 'mismatch' });
        } else if (result.fileDiff) {
          setContent({
            kind: 'patch',
            text: result.fileDiff,
            truncated: result.fileTruncated === true,
          });
        } else {
          positionsRef.current = null;
          setContent({
            kind: result.fileBinary ? 'binary' : result.fileUnavailable ? 'unavailable' : 'empty',
          });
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

  // What a return reopens: recorded on every move, scroll and focus change
  // once the remembered comparison has been applied.
  const latestRef = useRef({ selectedRepo, selectedFile, diff, preference, mode, content });
  latestRef.current = { selectedRepo, selectedFile, diff, preference, mode, content };

  /**
   * True while a return is still being applied: until then the reader's
   * place is the remembered one, not whatever is on screen. A session
   * revisit is the reader's own choice and does not hold reports back.
   */
  const restorePending = useCallback(
    () =>
      restoreRef.current !== null ||
      (positionsRef.current !== null && !positionsRef.current.revisit),
    [],
  );

  /** The selected file's place as rendered now, or null while it has none. */
  const currentPosition = useCallback((): ChangesFilePosition | null => {
    const latest = latestRef.current;
    if (latest.selectedRepo === null || latest.selectedFile === null) return null;
    if (latest.diff?.repo !== latest.selectedRepo) return null;
    const file = latest.diff.files.find((entry) => entry.path === latest.selectedFile);
    if (file === undefined) return null;
    const container = fileDiffRef.current;
    const list = fileListRef.current;
    const measured = container !== null && latest.content?.kind === 'patch';
    const hunk = measured ? visibleHunk(container) : undefined;
    const line = measured ? visibleLine(container) : undefined;
    return {
      repo: latest.selectedRepo,
      path: file.path,
      ...defined('oldPath', file.oldPath),
      ...defined('fingerprint', file.fingerprint),
      ...defined('sourceRevision', latest.diff.sourceRevision),
      ...(list === null ? {} : { listTop: Math.round(list.scrollTop) }),
      ...(measured
        ? {
            mode: latest.mode,
            diffTop: Math.round(container.scrollTop),
            diffLeft: Math.round(container.scrollLeft),
          }
        : {}),
      ...defined('hunk', hunk),
      ...defined('line', line),
      ...defined('focus', lastFocusRef.current),
    };
  }, []);

  /** Files the current place into memory before the reader moves on. */
  const captureCurrent = useCallback(() => {
    if (restorePending()) return;
    const position = currentPosition();
    if (position === null) return;
    if (position.diffTop !== undefined) {
      filePositionsRef.current = rememberFilePosition(filePositionsRef.current, position);
    }
    repoFilesRef.current = rememberRepoFile(repoFilesRef.current, {
      repo: position.repo,
      path: position.path,
      ...defined('oldPath', position.oldPath),
    });
  }, [currentPosition, restorePending]);

  const buildView = useCallback((): FeatureChangesView | null => {
    if (restorePending()) return null;
    const latest = latestRef.current;
    if (latest.selectedRepo === null) return null;
    const position = currentPosition();
    const positions =
      position === null || position.diffTop === undefined
        ? filePositionsRef.current
        : rememberFilePosition(filePositionsRef.current, position);
    const repoFiles =
      position === null
        ? repoFilesRef.current
        : rememberRepoFile(repoFilesRef.current, {
            repo: position.repo,
            path: position.path,
            ...defined('oldPath', position.oldPath),
          });
    return {
      ...defined('runNumber', runNumber),
      repo: latest.selectedRepo,
      ...(position === null
        ? {}
        : {
            file: {
              path: position.path,
              ...defined('oldPath', position.oldPath),
              ...defined('fingerprint', position.fingerprint),
            },
          }),
      ...defined('sourceRevision', latest.diff?.sourceRevision),
      ...defined('layout', latest.preference ?? undefined),
      ...defined('mode', position?.mode),
      ...defined('listTop', position?.listTop),
      ...defined('diffTop', position?.diffTop),
      ...defined('diffLeft', position?.diffLeft),
      ...defined('hunk', position?.hunk),
      ...defined('line', position?.line),
      ...defined('focus', lastFocusRef.current),
      ...(repoFiles.length === 0 ? {} : { repoFiles }),
      ...(positions.length === 0 ? {} : { positions }),
    };
  }, [currentPosition, restorePending, runNumber]);

  // The newest built view; a delayed report always sends this one, so an
  // older scroll can never overwrite a later choice.
  const latestViewRef = useRef<FeatureChangesView | null>(null);
  const recordView = useCallback(() => {
    const view = buildView();
    if (view === null) return;
    latestViewRef.current = view;
    onViewChangeRef.current?.(view);
  }, [buildView]);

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
      captureCurrent();
      endRestoration();
      setSelectedRepo(repo);
      // The repository's last file reopens at its place; a new one starts at the top.
      const last = repoFilesRef.current.find((entry) => entry.repo === repo);
      if (last !== undefined) {
        const position = findFilePosition(filePositionsRef.current, last);
        restoreRef.current = {
          ...(position === undefined
            ? {}
            : {
                ...defined('sourceRevision', position.sourceRevision),
                ...defined('mode', position.mode),
                ...defined('diffTop', position.diffTop),
                ...defined('diffLeft', position.diffLeft),
                ...defined('hunk', position.hunk),
                ...defined('line', position.line),
              }),
          repo,
          file: {
            path: last.path,
            ...defined('oldPath', last.oldPath),
            ...defined('fingerprint', position?.fingerprint),
          },
        };
      }
      void loadRepoDiff(repo);
    },
    [captureCurrent, endRestoration, loadRepoDiff],
  );

  const handleFileSelect = useCallback(
    (filePath: string) => {
      captureCurrent();
      endRestoration();
      setSelectedFile(filePath);
      const current = latestRef.current.diff;
      const file = current?.files.find((entry) => entry.path === filePath);
      if (selectedRepo !== null && current !== null && file !== undefined) {
        const position = findFilePosition(filePositionsRef.current, {
          repo: selectedRepo,
          path: file.path,
          ...defined('oldPath', file.oldPath),
        });
        if (position !== undefined) {
          positionsRef.current = {
            view: position,
            changed: fileContentChanged(
              {
                repo: position.repo,
                file: { path: position.path, ...defined('fingerprint', position.fingerprint) },
                ...defined('sourceRevision', position.sourceRevision),
              },
              current,
              file,
            ),
            revisit: true,
          };
        }
      }
      if (selectedRepo) {
        void loadFileDiff(selectedRepo, filePath);
      }
    },
    [captureCurrent, endRestoration, loadFileDiff, selectedRepo],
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
        // The top-level place belongs to this file; otherwise its own entry does.
        const own =
          restore.diffTop !== undefined
            ? undefined
            : findFilePosition(restore.positions ?? filePositionsRef.current, {
                repo: selectedRepo,
                path: file.path,
                ...defined('oldPath', file.oldPath),
              });
        positionsRef.current = {
          view: {
            ...(own ?? restore),
            ...defined('focus', restore.focus),
            ...defined('listTop', restore.listTop),
          },
          changed: fileContentChanged(restore, diff, file),
          revisit: false,
        };
        setSelectedFile(file.path);
        void loadFileDiff(selectedRepo, file.path);
        return;
      }
      if (remembered !== undefined) {
        autoSelectRef.current = false;
        if (diff.error === undefined && diff.truncated !== true) {
          const closest = closestSurvivingFile(diff.files, remembered.path);
          setNotice({ text: `${remembered.path} no longer has changes in ${selectedRepo}.` });
          if (closest !== undefined && decisionRef.current?.list === 'drawer') {
            // The nearest survivor is revealed in the drawer, not opened.
            setDrawer({ initialActive: closest.path });
          } else {
            setPendingFocusId(
              closest === undefined
                ? changesRepoDomId(selectedRepo)
                : changesFileDomId(selectedRepo, closest.path),
            );
          }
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
  }, [pendingFocusId, diff, decision.list]);

  // Positions apply only to the file they were read on, once its patch has
  // rendered; changed content lands on the surviving or nearest hunk. A
  // place measured in another mode is found again by its line.
  useLayoutEffect(() => {
    const pending = positionsRef.current;
    if (pending === null || fileLoading || content?.kind !== 'patch') return;
    positionsRef.current = null;
    const { view, changed, revisit } = pending;
    const list = fileListRef.current;
    if (!revisit && list !== null && view.listTop !== undefined) list.scrollTop = view.listTop;
    const container = fileDiffRef.current;
    if (container !== null && !changed) {
      const sameMode = view.mode === undefined || view.mode === latestRef.current.mode;
      const row = view.line === undefined ? null : rowForLine(container, view.line);
      if (!sameMode && row !== null) {
        scrollRowToTop(container, row);
      } else {
        container.scrollTop = view.diffTop ?? 0;
        container.scrollLeft = view.diffLeft ?? 0;
      }
    } else if (container !== null) {
      const hunk = nearestHunkElement(container, view.hunk);
      if (hunk === undefined) container.scrollTop = 0;
      else scrollRowToTop(container, hunk);
      setNotice({
        text:
          hunk === undefined
            ? 'This file changed since you last viewed it.'
            : 'This file changed since you last viewed it. Showing the nearest change.',
      });
    }
    if (revisit || view.focus === undefined) return;
    const targets: Record<FocusPart, () => HTMLElement | null> = {
      file: () =>
        selectedRepo === null || selectedFile === null
          ? null
          : (document.getElementById(changesFileDomId(selectedRepo, selectedFile)) ??
            document.getElementById(DRAWER_OPENER_ID)),
      repository: () =>
        selectedRepo === null ? null : document.getElementById(changesRepoDomId(selectedRepo)),
      layout: () =>
        sectionRef.current?.querySelector<HTMLElement>('.changes-mode [aria-pressed="true"]') ??
        null,
      diff: () => container,
    };
    // After layout, without scrolling, and never over the reader's own focus.
    focusIfIdle(targets[view.focus]());
  }, [content, fileLoading, selectedFile, selectedRepo]);

  // A mode change (chosen, or forced by the room) keeps the passage in view.
  const previousModeRef = useRef(mode);
  useLayoutEffect(() => {
    if (previousModeRef.current === mode) return;
    previousModeRef.current = mode;
    const container = fileDiffRef.current;
    const line = latestViewRef.current?.line;
    if (container === null || line === undefined || positionsRef.current !== null) return;
    const row = rowForLine(container, line);
    if (row !== null) scrollRowToTop(container, row);
  }, [mode]);

  /** Compare again from the same place: the list, then the same file. */
  const refreshComparison = useCallback(() => {
    if (selectedRepo === null) return;
    const view = buildView();
    endRestoration();
    if (view !== null) {
      const { focus: _focus, listTop: _listTop, ...place } = view;
      restoreRef.current = place;
    }
    onRetry();
    void loadRepoDiff(selectedRepo);
  }, [buildView, endRestoration, loadRepoDiff, onRetry, selectedRepo]);

  const retryRestore = useCallback(() => {
    if (selectedRepo === null) return;
    setNotice(null);
    void loadRepoDiff(selectedRepo);
  }, [loadRepoDiff, selectedRepo]);

  // Newer work is only marked, never fetched: a later manifest at another
  // revision, or a run that moved on after the snapshot was read.
  useEffect(() => {
    const against = readAgainstRef.current;
    if (diff === null || against === null) return;
    const freshManifest =
      preflight !== null &&
      preflight !== against.preflight &&
      diff.sourceRevision !== undefined &&
      preflight.sourceRevision !== diff.sourceRevision;
    const runMoved = workMarker !== undefined && workMarker !== against.marker;
    if (freshManifest || runMoved) setNewerWork(true);
  }, [diff, preflight, workMarker]);

  useEffect(() => {
    recordView();
  }, [recordView, selectedRepo, selectedFile, diff, preference, content, mode]);

  useEffect(() => {
    const section = sectionRef.current;
    if (section === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      if (latestViewRef.current !== null) onViewChangeRef.current?.(latestViewRef.current);
    };
    const onScroll = () => {
      // Measured at scroll time: by unmount the scrolled elements are gone.
      const view = buildView();
      if (view === null) return;
      latestViewRef.current = view;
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

  // The list's presentation follows the room. Focus in the list travels with
  // it: into the drawer as its active entry, or back to the docked row.
  const previousListRef = useRef(decision.list);
  useEffect(() => {
    if (previousListRef.current === decision.list) return;
    const from = previousListRef.current;
    previousListRef.current = decision.list;
    if (from === 'rail' && selectedRepo !== null && diff !== null) {
      const focused = document.activeElement?.closest<HTMLElement>('[data-changes-focus="file"]');
      const path =
        focused == null
          ? undefined
          : diff.files.find((file) => changesFileDomId(selectedRepo, file.path) === focused.id)
              ?.path;
      if (path !== undefined) setDrawer({ initialActive: path });
    } else if (from === 'drawer' && drawer !== null) {
      setDrawer(null);
      if (selectedRepo !== null && drawerActiveRef.current !== null) {
        setPendingFocusId(changesFileDomId(selectedRepo, drawerActiveRef.current));
      }
    }
  }, [decision.list, diff, drawer, selectedRepo]);

  const activeRepo = preflight?.repos.find((repo) => repo.repo === selectedRepo);
  const files = selectedRepo !== null && diff?.repo === selectedRepo ? diff.files : [];
  const fileIndex = files.findIndex((file) => file.path === selectedFile);
  const currentFile = fileIndex === -1 ? undefined : files[fileIndex];
  const revealLabel = isMacPlatform(navigator.platform)
    ? 'Reveal in Finder'
    : 'Show in file manager';

  /**
   * One control, two verbs by locality. Local: reveal the worktree in the OS
   * file manager. Remote: there is nothing to reveal, so the server path is
   * copied to this machine's clipboard through main, and shown for manual
   * copying when the clipboard refuses. Outcomes name their repository.
   */
  const handleWorktreeAction = useCallback(
    async (repo: string) => {
      setWorktreeOutcome(null);
      setWorktreePending(repo);
      const caption = remote
        ? `Could not copy the worktree path for ${repo}`
        : `Could not open the worktree for ${repo}`;
      try {
        const result = await revealPath(featureId, repo);
        if (!remote) {
          if (!result.ok) {
            setWorktreeOutcome({
              repo,
              error: buildCanonicalError('E_WORKTREE_PATH_MISSING'),
              caption,
            });
          }
          return;
        }
        const serverPath = result.path;
        if (!result.ok || serverPath === undefined) {
          setWorktreeOutcome({
            repo,
            error: buildCanonicalError('E_WORKTREE_PATH_MISSING'),
            caption,
          });
          return;
        }
        const copied = await copyText(serverPath).catch(() => ({ ok: false }));
        if (!copied.ok) {
          setWorktreeOutcome({
            repo,
            error: buildCanonicalError('E_CLIPBOARD_WRITE_FAILED'),
            caption,
            manualPath: serverPath,
          });
          return;
        }
        setWorktreeOutcome({
          repo,
          notice: `Copied — this path is on the server host, not this machine: ${serverPath}`,
        });
      } catch (err) {
        setWorktreeOutcome({ repo, error: parseIpcError(err), caption });
      } finally {
        setWorktreePending(null);
      }
    },
    [featureId, remote, revealPath, copyText],
  );

  const closeDrawer = (choice?: string) => {
    setDrawer(null);
    document.getElementById(DRAWER_OPENER_ID)?.focus();
    if (choice !== undefined && choice !== selectedFile) handleFileSelect(choice);
  };
  const chooseMode = (choice: ChangesMode) => {
    endRestoration();
    setPreference(choice);
  };

  const outcome = worktreeOutcome?.repo === selectedRepo ? worktreeOutcome : null;
  const repoError = diffError?.repo === selectedRepo ? diffError.error : null;
  const previousFile = fileIndex > 0 ? files[fileIndex - 1] : undefined;
  const nextFile =
    fileIndex !== -1 && fileIndex < files.length - 1 ? files[fileIndex + 1] : undefined;

  return (
    <section
      ref={sectionRef}
      className="changes"
      aria-label="Changes"
      data-list={decision.list}
      data-mode={mode}
    >
      <header className="changes__intro">
        <h3>Change manifest</h3>
        <p>
          {inRun
            ? 'A read-only snapshot of the working copy. The run keeps going while you read.'
            : 'Review the files this feature changed before delivering them.'}
        </p>
      </header>

      {error !== null ? (
        <ErrorSurface
          error={error}
          variant="compact"
          caption="Repositories could not be read"
          localAction={retryAction(onRetry)}
        />
      ) : null}
      {loading && preflight === null ? <ChangesManifestSkeleton /> : null}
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
      {newerWork ? (
        <div className="changes__newer" role="status">
          <p>Newer work is available. This snapshot stays as it is until you refresh.</p>
          <button type="button" className="changes__action" onClick={refreshComparison}>
            Refresh
          </button>
        </div>
      ) : null}

      {preflight !== null ? (
        <div className="changes__repo-bar">
          <RepositoryTabs
            repos={preflight.repos}
            selected={selectedRepo}
            onSelect={(repo) => {
              if (repo !== selectedRepo) handleRepoSelect(repo);
            }}
          />
          {selectedRepo !== null ? (
            <div className="changes__repo-summary">
              <span className="changes__inspecting">
                Inspecting <strong>{selectedRepo}</strong>
              </span>
              {activeRepo === undefined ? null : (
                <span className="changes__chip" data-status={activeRepo.status}>
                  {STATUS_LABELS[activeRepo.status] ?? activeRepo.status}
                </span>
              )}
              {diff !== null && diff.repo === selectedRepo ? (
                <span className="changes__count">
                  {diff.files.length}
                  {diff.truncated === true ? '+' : ''}{' '}
                  {diff.files.length === 1 ? 'changed file' : 'changed files'}
                </span>
              ) : null}
              <div className="changes__repo-actions">
                {activeRepo?.prUrl === undefined ? null : (
                  <PrLinkButton url={activeRepo.prUrl} openExternal={openExternal} />
                )}
                <button
                  type="button"
                  className="changes__action"
                  disabled={worktreePending === selectedRepo}
                  onClick={() => void handleWorktreeAction(selectedRepo)}
                >
                  {remote
                    ? worktreePending === selectedRepo
                      ? 'Copying…'
                      : 'Copy path'
                    : revealLabel}
                </button>
              </div>
            </div>
          ) : null}
          {outcome?.notice !== undefined ? (
            <p className="changes__note" role="status">
              {outcome.notice}
            </p>
          ) : null}
          {outcome?.error !== undefined ? (
            <ErrorSurface
              error={outcome.error}
              variant="compact"
              {...defined('caption', outcome.caption)}
            />
          ) : null}
          {outcome?.manualPath !== undefined ? (
            <label className="changes__manual-path">
              <span>Copy the {outcome.repo} path manually. It is on the server host:</span>
              <input
                type="text"
                readOnly
                value={outcome.manualPath}
                onFocus={(event) => event.currentTarget.select()}
              />
            </label>
          ) : null}
        </div>
      ) : null}

      {repoError !== null && selectedRepo !== null ? (
        <ErrorSurface
          error={repoError}
          variant="compact"
          caption={`Could not read the changes in ${selectedRepo}`}
          localAction={retryAction(() => void loadRepoDiff(selectedRepo))}
        />
      ) : null}

      {selectedRepo !== null && diffLoading ? <DiffSkeleton /> : null}

      {selectedRepo !== null && diff !== null && diff.error !== undefined ? (
        <ErrorSurface
          error={diff.error}
          variant="compact"
          caption={
            diff.files.length === 0
              ? `${selectedRepo} could not be inspected`
              : `Only part of ${selectedRepo} could be inspected`
          }
        />
      ) : null}

      {selectedRepo !== null && diff !== null ? (
        <div className="changes__workspace" ref={workspace.ref}>
          {decision.list === 'rail' ? (
            <aside className="changes-files" aria-label="Changed files">
              <div className="changes-files__heading">
                <span>Files</span>
                <strong>{diff.files.length}</strong>
              </div>
              {diff.truncated === true ? (
                <p className="changes-files__partial">
                  Showing the first {diff.files.length} files. The list was cut short.
                </p>
              ) : null}
              <ChangedFileRail
                repo={selectedRepo}
                files={diff.files}
                selected={selectedFile}
                onSelect={handleFileSelect}
                listRef={fileListRef}
              />
              {diff.files.length === 0 && !diff.error ? (
                <p className="changes-files__empty">No local changes in this repository.</p>
              ) : null}
            </aside>
          ) : null}

          <section className="changes-preview" aria-label="File difference">
            <header className="changes-preview__bar">
              {decision.list === 'drawer' ? (
                <button
                  id={DRAWER_OPENER_ID}
                  type="button"
                  className="changes__action"
                  data-changes-focus="file"
                  aria-haspopup="dialog"
                  aria-expanded={drawer !== null}
                  onClick={() => setDrawer({ initialActive: null })}
                >
                  Files ({diff.files.length}
                  {diff.truncated === true ? '+' : ''})
                </button>
              ) : null}
              <div className="changes-preview__step" role="group" aria-label="File navigation">
                <StepButton
                  label="Previous file"
                  glyph="‹"
                  target={previousFile}
                  boundary={`This is the first file in ${selectedRepo}.`}
                  onStep={handleFileSelect}
                />
                <StepButton
                  label="Next file"
                  glyph="›"
                  target={nextFile}
                  boundary={`This is the last file in ${selectedRepo}.`}
                  onStep={handleFileSelect}
                />
              </div>
              <FileIdentity
                file={currentFile}
                fallback={selectedFile}
                position={fileIndex + 1}
                total={files.length}
              />
              <div className="changes-preview__controls">
                {diff.truncated === true ? (
                  <span className="changes__chip" data-tone="warn">
                    List truncated
                  </span>
                ) : null}
                <div
                  role="group"
                  aria-label="Diff layout"
                  className="changes-mode"
                  data-changes-focus="layout"
                >
                  <button
                    type="button"
                    className="changes__toggle"
                    aria-pressed={pressedMode === 'unified'}
                    onClick={() => chooseMode('unified')}
                  >
                    Unified
                  </button>
                  <button
                    type="button"
                    className="changes__toggle"
                    aria-pressed={pressedMode === 'side-by-side'}
                    onClick={() => chooseMode('side-by-side')}
                  >
                    Split
                  </button>
                </div>
                {feedbackForFile !== undefined && currentFile !== undefined ? (
                  <FeedbackButton
                    feedback={feedbackForFile}
                    repo={selectedRepo}
                    file={currentFile}
                  />
                ) : null}
              </div>
              {decision.fallback === true ? (
                <p className="changes-preview__mode-note" role="status">
                  Split needs more room, so Unified is showing. Split returns when there is space.
                </p>
              ) : null}
            </header>

            {selectedFile !== null && fileLoading ? (
              <div className="changes-preview__loading" aria-busy="true" aria-label="Loading patch">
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

            {selectedFile !== null && !fileLoading && content?.kind === 'patch' ? (
              <div className="changes-preview__body">
                {content.truncated ? (
                  <p className="changes-preview__state" data-tone="warn">
                    This patch is too large to show in full. Only its first part is below.
                  </p>
                ) : null}
                <div
                  ref={fileDiffRef}
                  id={DIFF_REGION_ID}
                  className="changes-preview__code"
                  role="region"
                  tabIndex={0}
                  aria-label={`Changes in ${selectedFile}`}
                  data-changes-focus="diff"
                >
                  <PatchView text={content.text} mode={mode} />
                </div>
              </div>
            ) : null}

            {selectedFile !== null &&
            !fileLoading &&
            content !== null &&
            content.kind !== 'patch' ? (
              <FileState kind={content.kind} onCompareAgain={refreshComparison} />
            ) : null}

            {selectedFile === null ? (
              <div className="changes-preview__empty">
                <p>
                  {diff.files.length === 0
                    ? 'Nothing to compare in this repository.'
                    : 'Select a changed file to inspect its patch.'}
                </p>
              </div>
            ) : null}
          </section>
          {drawer !== null && decision.list === 'drawer' ? (
            <ChangedFileDrawer
              repo={selectedRepo}
              files={diff.files}
              selected={selectedFile}
              initialActive={drawer.initialActive}
              onActiveChange={(path) => {
                drawerActiveRef.current = path;
              }}
              onSelect={(path) => closeDrawer(path)}
              onClose={() => closeDrawer()}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function RepositoryTabs({
  repos,
  selected,
  onSelect,
}: {
  repos: CompletionPreflightResult['repos'];
  selected: string | null;
  onSelect(repo: string): void;
}) {
  // Manual activation: arrows, Home and End move between repositories;
  // Enter, Space or a click opens one.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
    const at = tabs.indexOf(document.activeElement as HTMLElement);
    if (at === -1) return;
    const to =
      event.key === 'ArrowRight'
        ? (at + 1) % tabs.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : null;
    if (to === null) return;
    event.preventDefault();
    tabs[to]?.focus();
  };
  const tabStop = selected ?? repos[0]?.repo;
  return (
    <div className="changes-repos" role="tablist" aria-label="Repositories" onKeyDown={onKeyDown}>
      {repos.map((repo) => (
        <button
          key={repo.repo}
          id={changesRepoDomId(repo.repo)}
          data-changes-focus="repository"
          type="button"
          role="tab"
          aria-selected={selected === repo.repo}
          tabIndex={repo.repo === tabStop ? 0 : -1}
          className="changes-repos__tab"
          onClick={() => onSelect(repo.repo)}
        >
          <span className="changes-repos__name">{repo.repo}</span>
          <span className="changes-repos__status" data-status={repo.status}>
            {STATUS_LABELS[repo.status] ?? repo.status}
          </span>
        </button>
      ))}
    </div>
  );
}

function FileIdentity({
  file,
  fallback,
  position,
  total,
}: {
  file:
    | {
        path: string;
        oldPath?: string;
        operation: string;
        addedLines?: number;
        removedLines?: number;
      }
    | undefined;
  fallback: string | null;
  position: number;
  total: number;
}) {
  if (file === undefined) {
    return (
      <div className="changes-preview__identity">
        <strong className="changes-preview__path">{fallback ?? 'Choose a file'}</strong>
      </div>
    );
  }
  const counts = lineCounts(file);
  const full = file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`;
  return (
    <div className="changes-preview__identity">
      <span className="changes-preview__position">
        {position} of {total}
      </span>
      <span className="changes__chip" data-op={file.operation}>
        {operationLabel(file.operation)}
      </span>
      <strong className="changes-preview__path" title={full}>
        {file.oldPath === undefined ? null : (
          <span className="changes-preview__old-path">{file.oldPath} → </span>
        )}
        {file.path}
      </strong>
      {counts === null ? null : (
        <span
          className="changes-preview__counts"
          aria-label={`${file.addedLines} added, ${file.removedLines} removed`}
        >
          {counts}
        </span>
      )}
    </div>
  );
}

function StepButton({
  label,
  glyph,
  target,
  boundary,
  onStep,
}: {
  label: string;
  glyph: string;
  target: { path: string } | undefined;
  boundary: string;
  onStep(path: string): void;
}) {
  // Stays focusable at the repository boundary so its reason can be read.
  return (
    <button
      type="button"
      className="changes__step"
      aria-label={label}
      aria-disabled={target === undefined}
      title={target === undefined ? boundary : `${label}: ${target.path}`}
      onClick={() => {
        if (target !== undefined) onStep(target.path);
      }}
    >
      <span aria-hidden="true">{glyph}</span>
      {target === undefined ? <span className="sr-only">{boundary}</span> : null}
    </button>
  );
}

function FeedbackButton({
  feedback,
  repo,
  file,
}: {
  feedback: FeedbackForFile;
  repo: string;
  file: { path: string; oldPath?: string };
}) {
  return (
    <span className="changes-preview__feedback">
      <button
        type="button"
        className="changes__action"
        aria-disabled={!feedback.available}
        aria-describedby={
          !feedback.available && feedback.reason !== undefined
            ? 'changes-feedback-reason'
            : undefined
        }
        onClick={() => {
          if (!feedback.available) return;
          feedback.onOpen({ repo, path: file.path, ...defined('oldPath', file.oldPath) });
        }}
      >
        Feedback for this file
      </button>
      {!feedback.available && feedback.reason !== undefined ? (
        <span id="changes-feedback-reason" className="changes-preview__reason">
          {feedback.reason}
        </span>
      ) : null}
    </span>
  );
}

function FileState({
  kind,
  onCompareAgain,
}: {
  kind: 'binary' | 'unavailable' | 'empty' | 'mismatch';
  onCompareAgain(): void;
}) {
  if (kind === 'mismatch') {
    return (
      <div className="changes-preview__state" data-tone="warn">
        <p>
          This file changed after the file list was read, so they no longer match. Compare again to
          see both at the same point.
        </p>
        <button type="button" className="changes__action" onClick={onCompareAgain}>
          Compare again
        </button>
      </div>
    );
  }
  const text = {
    binary: 'Binary file — there is no text patch to show.',
    unavailable: 'This file’s content is unavailable.',
    empty: 'No patch content is available for this file.',
  }[kind];
  return (
    <div className="changes-preview__state">
      <p>{text}</p>
    </div>
  );
}

function ChangesManifestSkeleton(): React.ReactElement {
  return (
    <div className="changes__skeleton" aria-label="Loading change manifest" role="status">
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
    <div
      className="changes__diff-skeleton"
      aria-busy="true"
      aria-label="Loading repository changes"
    >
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
