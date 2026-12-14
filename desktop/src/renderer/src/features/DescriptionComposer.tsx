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
 * Shared description composer for the creation and refactor wizards: one
 * textarea that accepts pasted or dropped images and documents, an attach
 * menu, removable file chips, and @-mention search over repository files.
 *
 * Conversational hosts (the Supervisor page) reuse it through the optional
 * props: an Enter-to-send submit handler with its own blocked state, a
 * placeholder override, a hidden label, uploads switched off, and a footer
 * slot for the host's own controls, and a focus handle so a routed draft
 * can land the caret in the textarea. Every optional prop defaults to the
 * wizard behaviour, so the creation and refactor flows are unchanged.
 */
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import {
  CREATION_ATTACHMENT_LIMIT,
  CREATION_IMAGE_LIMIT,
  CREATION_REPOSITORY_FILE_LIMIT,
  sameRepositoryIdentity,
  type CreationFileKind,
  type CreationFileSearchRepository,
  type RepositoryFileRef,
} from '../../../shared/ipc';
import { parseIpcError } from '../wizard/ipcError';
import type { CanonicalError } from '../../../shared/ipc';
import { useConnectionState } from '../hooks';
import { FILE_SEARCH_REQUIRES_LOCAL_SERVER } from '../localServerCopy';
import {
  failPendingUploads,
  isStagedOnOtherServer,
  pendingUploadItems,
  reconcileUploadResults,
  STAGED_ON_OTHER_SERVER,
  type ComposerUploadItem,
} from './stagedItems';

interface MentionToken {
  /** Index of the "@" character in the description. */
  start: number;
  query: string;
}

/** An "@token" immediately before the caret, at start-of-text or after whitespace. */
function detectMention(text: string, caret: number): MentionToken | null {
  const match = /(^|[\s([{])@([^\s@]*)$/.exec(text.slice(0, caret));
  if (match === null) return null;
  const query = match[2] ?? '';
  return { start: caret - query.length - 1, query };
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? 'Selected file';
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

/**
 * A reference stays resolved while its repository is still among the
 * searchable selections by identity (or, for feature-inherited references
 * without identity, by key). Missing or replaced repositories surface as
 * visibly unresolved instead of silently dropping or redirecting.
 */
function isResolvedReference(
  file: RepositoryFileRef,
  searchRepositories: readonly CreationFileSearchRepository[],
): boolean {
  return searchRepositories.some((expected) =>
    expected.identity !== undefined && file.identity !== undefined
      ? sameRepositoryIdentity(expected.identity, file.identity)
      : file.identity === undefined && expected.key === file.repoKey,
  );
}

/** The programmatic handle a host holds through `composerRef`. */
export interface DescriptionComposerHandle {
  /** Focuses the textarea with the caret after its last character. */
  focus(): void;
  /** The draft's selection and scroll, for a host that leaves and comes back. */
  capture(): ComposerPlace | null;
  /** Focuses the textarea at a captured place, clamped to the current text. */
  restore(place: ComposerPlace): void;
}

/** Where the person was in the draft: the selection and the textarea's scroll. */
export interface ComposerPlace {
  selectionStart: number;
  selectionEnd: number;
  direction: 'forward' | 'backward' | 'none';
  scrollTop: number;
}

export interface ComposerSlashCommand {
  /** Command name including the leading slash, such as `/model`. */
  name: string;
  description: string;
  onExecute(argument: string): void;
}

/** Also used by host-owned Send buttons, which submit outside the textarea. */
export function runComposerSlashCommand(
  value: string,
  commands: readonly ComposerSlashCommand[],
): boolean {
  const match = /^(\/[a-z][a-z0-9-]*)(?:[ \t]+([^\r\n]*))?$/i.exec(value.trim());
  if (match === null) return false;
  const command = commands.find((candidate) => candidate.name === match[1]);
  if (command === undefined) return false;
  command.onExecute((match[2] ?? '').trim());
  return true;
}

interface DescriptionComposerProps {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  /**
   * Repositories the @-mention search covers, each bound to its expected
   * server-resolved identity (feature-inherited repositories carry only a
   * key). The search — and every reference it produces — stays associated
   * with the repository it was issued against across discovery changes.
   */
  searchRepositories: readonly CreationFileSearchRepository[];
  /** Local-path attachments (local connections; remote refuses these at submit). */
  images: readonly string[];
  attachments: readonly string[];
  /** Server-staged attachments in every state (uploading/ready/failed). */
  imageUploads: readonly ComposerUploadItem[];
  attachmentUploads: readonly ComposerUploadItem[];
  repositoryFiles: readonly RepositoryFileRef[];
  onValueChange(value: string): void;
  onImagesChange(update: (items: readonly string[]) => readonly string[]): void;
  onAttachmentsChange(update: (items: readonly string[]) => readonly string[]): void;
  onImageUploadsChange(
    update: (items: readonly ComposerUploadItem[]) => readonly ComposerUploadItem[],
  ): void;
  onAttachmentUploadsChange(
    update: (items: readonly ComposerUploadItem[]) => readonly ComposerUploadItem[],
  ): void;
  onRepositoryFilesChange(
    update: (files: readonly RepositoryFileRef[]) => readonly RepositoryFileRef[],
  ): void;
  onError(error: CanonicalError): void;
  /**
   * Enter (without Shift, outside an open @-mention list and IME
   * composition) submits through this handler; Shift+Enter keeps inserting a
   * newline. Omitted, Enter types a newline as before.
   */
  onSubmit?(): void;
  /** Optional commands offered when the draft starts with `/`. */
  slashCommands?: readonly ComposerSlashCommand[];
  /** Blocks the Enter submit while typing stays allowed. */
  submitDisabled?: boolean;
  /** Disables the textarea itself. */
  disabled?: boolean;
  /** Replaces `placeholder` while set (e.g. a reason the host cannot send yet). */
  placeholderOverride?: string;
  /** Keeps the label as the textarea's accessible name without showing it. */
  hideLabel?: boolean;
  /** False hides the attach affordances and ignores pasted or dropped files. */
  allowUploads?: boolean;
  /**
   * What the attach hint calls the drop target ("anywhere in the …"): the
   * feature-description surfaces keep the default, a conversation host says
   * "message".
   */
  attachmentTargetNoun?: string;
  /** Short numbered tokens beside the attach button, preserving room for the draft. */
  compactAttachments?: boolean;
  /** Host-owned controls rendered beneath the textarea (e.g. a Send button). */
  footer?: ReactNode;
  rows?: number;
  maxLength?: number;
  /** Receives the focus handle (e.g. for a host routing a draft in). */
  composerRef?: Ref<DescriptionComposerHandle>;
}

export function DescriptionComposer({
  id,
  label,
  placeholder,
  value,
  searchRepositories,
  images,
  attachments,
  imageUploads,
  attachmentUploads,
  repositoryFiles,
  onValueChange,
  onImagesChange,
  onAttachmentsChange,
  onImageUploadsChange,
  onAttachmentUploadsChange,
  onRepositoryFilesChange,
  onError,
  onSubmit,
  slashCommands = [],
  submitDisabled = false,
  disabled = false,
  placeholderOverride,
  hideLabel = false,
  allowUploads = true,
  attachmentTargetNoun = 'description',
  compactAttachments = false,
  footer,
  rows = 6,
  maxLength = 10000,
  composerRef,
}: DescriptionComposerProps) {
  const [mention, setMention] = useState<MentionToken | null>(null);
  const [mentionResults, setMentionResults] = useState<readonly RepositoryFileRef[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionStatus, setMentionStatus] = useState<'idle' | 'searching'>('idle');
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  useImperativeHandle(
    composerRef,
    () => ({
      focus() {
        const element = textareaRef.current;
        if (element === null) return;
        element.focus();
        const end = element.value.length;
        element.setSelectionRange(end, end);
      },
      capture() {
        const element = textareaRef.current;
        if (element === null) return null;
        return {
          selectionStart: element.selectionStart,
          selectionEnd: element.selectionEnd,
          direction: element.selectionDirection ?? 'none',
          scrollTop: element.scrollTop,
        };
      },
      restore(place) {
        const element = textareaRef.current;
        if (element === null) return;
        const length = element.value.length;
        element.focus({ preventScroll: true });
        element.setSelectionRange(
          Math.min(place.selectionStart, length),
          Math.min(place.selectionEnd, length),
          place.direction,
        );
        element.scrollTop = place.scrollTop;
      },
    }),
    [],
  );
  // Locality follows the live connection: remote connections stage files
  // through the upload channel; only the @-mention repository search stays
  // local-only (its copy lives in localServerCopy).
  const connection = useConnectionState();
  const remote = connection.status === 'ready' && connection.kind === 'remote';
  const serverKey = connection.status === 'ready' ? (connection.serverKey ?? null) : null;

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!attachMenuRef.current?.contains(event.target as Node)) setAttachMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [attachMenuOpen]);

  useEffect(() => {
    // Remote connections never search: the popover explains the limitation
    // instead of spinning on an endpoint the server cannot serve.
    if (remote || mention === null || mention.query === '' || searchRepositories.length === 0) {
      setMentionResults([]);
      setMentionStatus('idle');
      return;
    }
    const requestId = crypto.randomUUID();
    let dispatched = false;
    const timer = window.setTimeout(() => {
      dispatched = true;
      setMentionStatus('searching');
      window.agentico
        .searchCreationFiles({
          requestId,
          repositories: [...searchRepositories],
          query: mention.query,
        })
        .then((result) => {
          if (!result.cancelled) {
            setMentionResults(result.files);
            setMentionIndex(0);
            setMentionStatus('idle');
          }
        })
        .catch((err: unknown) => onError(parseIpcError(err)));
    }, 120);
    return () => {
      window.clearTimeout(timer);
      if (dispatched) void window.agentico.cancelCreationFileSearch(requestId);
    };
  }, [remote, mention, onError, searchRepositories]);

  /**
   * Stages picked/dropped/pasted local paths on the connected server. The
   * pending chips land immediately (uploading state), then flip per-file to
   * ready or failed — the renderer's per-item progress surface.
   */
  const stageRemotely = (kind: CreationFileKind, paths: readonly string[]): void => {
    if (paths.length === 0) return;
    const apply = kind === 'image' ? onImageUploadsChange : onAttachmentUploadsChange;
    const limit = kind === 'image' ? CREATION_IMAGE_LIMIT : CREATION_ATTACHMENT_LIMIT;
    const pending = pendingUploadItems(kind, paths);
    apply((items) => {
      const known = new Set(items.map((item) => item.sourcePath));
      const additions = pending.filter((item) => !known.has(item.sourcePath));
      return [...items, ...additions].slice(0, limit);
    });
    window.agentico
      .uploadCreationFiles(kind, paths)
      .then((result) => {
        apply((items) => reconcileUploadResults(items, pending, result.results));
      })
      .catch((err: unknown) => {
        const message = parseIpcError(err).summary;
        apply((items) => failPendingUploads(items, pending, message));
      });
  };

  const retryUpload = (item: ComposerUploadItem): void => {
    const apply = item.kind === 'image' ? onImageUploadsChange : onAttachmentUploadsChange;
    apply((items) => items.filter((candidate) => candidate.id !== item.id));
    stageRemotely(item.kind, [item.sourcePath]);
  };

  const removeUploadItem = (item: ComposerUploadItem): void => {
    const apply = item.kind === 'image' ? onImageUploadsChange : onAttachmentUploadsChange;
    apply((items) => items.filter((candidate) => candidate.id !== item.id));
  };

  const importFiles = (files: FileList | readonly File[]): number => {
    const list = Array.from(files);
    let importedCount = 0;
    const photos = list.filter((file) => file.type.startsWith('image/'));
    const documents = list.filter((file) => !file.type.startsWith('image/'));
    if (photos.length > 0) {
      const imported = window.agentico.importDroppedCreationFiles('image', photos);
      importedCount += imported.paths.length;
      if (remote) {
        stageRemotely('image', imported.paths);
      } else {
        onImagesChange((items) =>
          unique([...items, ...imported.paths]).slice(0, CREATION_IMAGE_LIMIT),
        );
      }
    }
    if (documents.length > 0) {
      const imported = window.agentico.importDroppedCreationFiles('attachment', documents);
      importedCount += imported.paths.length;
      if (remote) {
        stageRemotely('attachment', imported.paths);
      } else {
        onAttachmentsChange((items) =>
          unique([...items, ...imported.paths]).slice(0, CREATION_ATTACHMENT_LIMIT),
        );
      }
    }
    return importedCount;
  };

  const pickFiles = async (kind: 'image' | 'attachment'): Promise<void> => {
    setAttachMenuOpen(false);
    try {
      const result = await window.agentico.pickCreationFiles(kind);
      if (remote) {
        stageRemotely(kind, result.paths);
      } else if (kind === 'image')
        onImagesChange((current) =>
          unique([...current, ...result.paths]).slice(0, CREATION_IMAGE_LIMIT),
        );
      else
        onAttachmentsChange((current) =>
          unique([...current, ...result.paths]).slice(0, CREATION_ATTACHMENT_LIMIT),
        );
    } catch (err) {
      onError(parseIpcError(err));
    }
  };

  const syncMention = (element: HTMLTextAreaElement): void => {
    setMention(detectMention(element.value, element.selectionStart));
  };

  const syncSlash = (element: HTMLTextAreaElement): void => {
    const beforeCaret = element.value.slice(0, element.selectionStart);
    setSlashQuery(/^\/[a-z0-9-]*$/i.test(beforeCaret) ? beforeCaret.toLowerCase() : null);
    setSlashIndex(0);
  };

  const matchingSlashCommands =
    slashQuery === null || slashDismissed
      ? []
      : slashCommands.filter((command) => command.name.toLowerCase().startsWith(slashQuery));

  const applySlashCommand = (command: ComposerSlashCommand): void => {
    onValueChange(`${command.name} `);
    setSlashQuery(null);
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (element !== null) {
        element.focus();
        element.setSelectionRange(element.value.length, element.value.length);
      }
    });
  };

  const applyMention = (file: RepositoryFileRef): void => {
    if (mention === null) return;
    const reference = `@${file.repoKey}/${file.path}`;
    const tokenEnd = mention.start + mention.query.length + 1;
    onValueChange(`${value.slice(0, mention.start)}${reference} ${value.slice(tokenEnd)}`);
    onRepositoryFilesChange((files) =>
      files.some((item) => item.repoKey === file.repoKey && item.path === file.path)
        ? files
        : [...files, file].slice(0, CREATION_REPOSITORY_FILE_LIMIT),
    );
    const caret = mention.start + reference.length + 1;
    setMention(null);
    setMentionResults([]);
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (element !== null) {
        element.focus();
        element.setSelectionRange(caret, caret);
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!event.nativeEvent.isComposing && matchingSlashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex((index) => (index + 1) % matchingSlashCommands.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex(
          (index) => (index - 1 + matchingSlashCommands.length) % matchingSlashCommands.length,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const command = matchingSlashCommands[slashIndex];
        if (command !== undefined) applySlashCommand(command);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    if (mention === null || mentionResults.length === 0) {
      if (
        onSubmit !== undefined &&
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing
      ) {
        event.preventDefault();
        // A held Enter submits once; its repeats never send or queue again.
        if (event.repeat) return;
        if (runComposerSlashCommand(value, slashCommands)) onValueChange('');
        else if (!submitDisabled) onSubmit();
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setMentionIndex((index) => (index + 1) % mentionResults.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setMentionIndex((index) => (index - 1 + mentionResults.length) % mentionResults.length);
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const file = mentionResults[mentionIndex];
      if (file !== undefined) applyMention(file);
    } else if (event.key === 'Escape') {
      // Claimed here, so a host's own Escape (the Supervisor's Stop) stays out.
      event.preventDefault();
      setMention(null);
      setMentionResults([]);
    }
  };

  const onPaste = (event: ClipboardEvent): void => {
    if (!allowUploads) return;
    const hasImage = Array.from(event.clipboardData.items ?? []).some((item) =>
      item.type.startsWith('image/'),
    );
    if (!hasImage && event.clipboardData.files.length === 0) return;
    event.preventDefault();
    const importedCount = importFiles(event.clipboardData.files);
    if (hasImage && importedCount === 0) {
      void window.agentico
        .readClipboardImage()
        .then((result) => {
          if (remote) {
            stageRemotely('image', result.paths);
          } else {
            onImagesChange((items) =>
              unique([...items, ...result.paths]).slice(0, CREATION_IMAGE_LIMIT),
            );
          }
        })
        .catch((err: unknown) => onError(parseIpcError(err)));
    }
  };

  const onDrop = (event: DragEvent): void => {
    event.preventDefault();
    if (!allowUploads || event.dataTransfer.files.length === 0) return;
    importFiles(event.dataTransfer.files);
  };

  const attachmentChips =
    images.length > 0 ||
    attachments.length > 0 ||
    imageUploads.length > 0 ||
    attachmentUploads.length > 0 ? (
      <ol
        className={`composer__chips${compactAttachments ? ' composer__chips--inline' : ''}`}
        aria-label="Attached files"
      >
        {images.map((path, index) => (
          <li key={path} className="composer__chip" data-kind="image">
            <span title={basename(path)}>
              {compactAttachments ? `Image ${index + 1}` : `🖼 ${basename(path)}`}
            </span>
            <button
              type="button"
              aria-label={`Remove ${basename(path)}`}
              onClick={() => onImagesChange((items) => items.filter((item) => item !== path))}
            >
              ×
            </button>
          </li>
        ))}
        {attachments.map((path, index) => (
          <li key={path} className="composer__chip" data-kind="attachment">
            <span title={basename(path)}>
              {compactAttachments ? `File ${index + 1}` : `📎 ${basename(path)}`}
            </span>
            <button
              type="button"
              aria-label={`Remove ${basename(path)}`}
              onClick={() => onAttachmentsChange((items) => items.filter((item) => item !== path))}
            >
              ×
            </button>
          </li>
        ))}
        {[...imageUploads, ...attachmentUploads].map((item, index) => (
          <li
            key={item.id}
            className="composer__chip"
            data-kind={item.kind}
            data-state={item.state}
          >
            <span title={item.name}>
              {compactAttachments
                ? item.kind === 'image'
                  ? `Image ${images.length + index + 1}`
                  : `File ${attachments.length + index - imageUploads.length + 1}`
                : `${item.kind === 'image' ? '🖼' : '📎'} ${item.name}`}
            </span>
            {item.state === 'uploading' ? (
              <span className="composer__chip-state">Uploading…</span>
            ) : null}
            {item.state === 'failed' ? (
              <>
                <span className="composer__chip-message" title={item.message}>
                  {item.message ?? 'Upload failed.'}
                </span>
                <button
                  type="button"
                  aria-label={`Retry ${item.name}`}
                  onClick={() => retryUpload(item)}
                >
                  ↻ Retry
                </button>
              </>
            ) : null}
            {isStagedOnOtherServer(item, serverKey) ? (
              <span className="composer__chip-badge">{STAGED_ON_OTHER_SERVER}</span>
            ) : null}
            <button
              type="button"
              aria-label={`Remove ${item.name}`}
              onClick={() => removeUploadItem(item)}
            >
              ×
            </button>
          </li>
        ))}
      </ol>
    ) : null;

  return (
    <div className="composer" onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
      <label className="form-field">
        <span className={hideLabel ? 'form-field__label sr-only' : 'form-field__label'}>
          {label}
        </span>
        <textarea
          ref={textareaRef}
          id={id}
          className="form-field__input form-field__input--multiline"
          value={value}
          maxLength={maxLength}
          rows={rows}
          disabled={disabled}
          placeholder={placeholderOverride ?? placeholder}
          onChange={(event) => {
            onValueChange(event.target.value);
            syncMention(event.target);
            setSlashDismissed(false);
            syncSlash(event.target);
          }}
          onSelect={(event) => {
            syncMention(event.currentTarget);
            if (!slashDismissed) syncSlash(event.currentTarget);
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
      </label>
      {mention !== null && searchRepositories.length > 0 ? (
        <div className="composer__mentions" role="listbox" aria-label="Repository files">
          {remote ? (
            <p className="composer__mentions-hint" role="status">
              {FILE_SEARCH_REQUIRES_LOCAL_SERVER}
            </p>
          ) : mention.query === '' ? (
            <p className="composer__mentions-hint">Keep typing to search repository files…</p>
          ) : mentionStatus === 'searching' && mentionResults.length === 0 ? (
            <p className="composer__mentions-hint" role="status">
              Searching {searchRepositories.map(({ key }) => key).join(', ')}…
            </p>
          ) : mentionResults.length === 0 ? (
            <p className="composer__mentions-hint">No files match “{mention.query}”.</p>
          ) : (
            mentionResults.map((file, index) => (
              <button
                key={`${file.repoKey}:${file.path}`}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                data-active={index === mentionIndex}
                className="composer__mention-option"
                onMouseEnter={() => setMentionIndex(index)}
                onClick={() => applyMention(file)}
              >
                <b>{file.repoKey}</b>
                <span>{file.path}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
      {matchingSlashCommands.length > 0 ? (
        <div className="composer__mentions" role="listbox" aria-label="Commands">
          {matchingSlashCommands.map((command, index) => (
            <button
              key={command.name}
              type="button"
              role="option"
              aria-label={`${command.name} ${command.description}`}
              aria-selected={index === slashIndex}
              data-active={index === slashIndex}
              className="composer__mention-option"
              onMouseEnter={() => setSlashIndex(index)}
              onClick={() => applySlashCommand(command)}
            >
              <b>{command.name}</b>
              <span>{command.description}</span>
            </button>
          ))}
        </div>
      ) : null}
      {allowUploads ? (
        <div className="composer__toolbar">
          <div className="composer__attach" ref={attachMenuRef}>
            <button
              type="button"
              className="composer__attach-button"
              aria-label="Attach files or photos"
              aria-haspopup="menu"
              aria-expanded={attachMenuOpen}
              onClick={() => setAttachMenuOpen((open) => !open)}
            >
              +
            </button>
            {attachMenuOpen ? (
              <div className="composer__attach-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => void pickFiles('image')}>
                  Add photos
                </button>
                <button type="button" role="menuitem" onClick={() => void pickFiles('attachment')}>
                  Add files
                </button>
              </div>
            ) : null}
          </div>
          {compactAttachments && attachmentChips !== null ? (
            attachmentChips
          ) : (
            <span className="composer__hint">
              {remote
                ? `Paste or drop images and documents anywhere in the ${attachmentTargetNoun}; files upload to the server.`
                : `Paste or drop images and documents anywhere in the ${attachmentTargetNoun}.`}
            </span>
          )}
        </div>
      ) : null}
      {!compactAttachments || !allowUploads ? attachmentChips : null}
      {repositoryFiles.length > 0 ? (
        <ol className="composer__chips" aria-label="Referenced repository files">
          {repositoryFiles.map((file) => {
            const unresolved = !isResolvedReference(file, searchRepositories);
            return (
              <li
                key={`${file.repoKey}:${file.path}`}
                className="composer__chip"
                data-kind="reference"
                data-unresolved={unresolved ? 'true' : undefined}
              >
                <span>
                  @{file.repoKey}/{file.path}
                </span>
                {unresolved ? (
                  <span
                    className="composer__chip-badge"
                    title="Reselect the repository and reference the file again."
                  >
                    Needs reselection
                  </span>
                ) : null}
                <button
                  type="button"
                  aria-label={`Remove reference ${file.repoKey}/${file.path}`}
                  onClick={() =>
                    onRepositoryFilesChange((files) =>
                      files.filter(
                        (item) => item.repoKey !== file.repoKey || item.path !== file.path,
                      ),
                    )
                  }
                >
                  ×
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
      {footer !== undefined ? <div className="composer__footer">{footer}</div> : null}
    </div>
  );
}
