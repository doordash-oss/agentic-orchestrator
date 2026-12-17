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
 * A read-only lookup for remote servers: type a folder exactly as the
 * server sees it and see which repositories in the server's authorized
 * catalogue sit at or below it. The path only filters a fresh catalogue
 * read; it is never sent to the server, so it cannot add, remove or reorder
 * the administrator's folders.
 */
import { useRef, useState, type FormEvent } from 'react';
import type { CanonicalError, ReadinessSnapshot, RepositoryState } from '../../../../shared/ipc';
import { fieldAriaDescribedBy, fieldAriaInvalid, FieldError } from '../../components/FieldError';
import { buildCanonicalError } from '../../../../shared/errors';
import { parseIpcError } from '../../wizard/ipcError';
import { checkServerPath, repositoriesUnder, repositoryBlocker } from '../folderPreparation';
import type { TargetBoundRequest } from './settingsTarget';

type Lookup =
  | { phase: 'checking'; path: string }
  | { phase: 'done'; path: string; matches: RepositoryState[] }
  /** The catalogue could not be read: not the same as finding nothing. */
  | { phase: 'failed'; path: string; error: CanonicalError };

export function ServerFolderLookup({
  owner,
  ready,
  bound,
  onFresh,
}: {
  /** The server as people read it, e.g. "build-box (ab12cd)". */
  owner: string;
  /** Lookups need a fresh read, so they wait for a ready connection. */
  ready: boolean;
  bound: TargetBoundRequest;
  onFresh(snapshot: ReadinessSnapshot): void;
}) {
  const [draft, setDraft] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const fieldRef = useRef<HTMLInputElement | null>(null);

  const inspect = (path: string): void => {
    setLookup({ phase: 'checking', path });
    void bound
      .run('roots:lookup', () => window.agentico.getReadiness())
      .then((result) => {
        if (result.status === 'superseded') return;
        if (result.status === 'current') {
          onFresh(result.value);
          setLookup({
            phase: 'done',
            path,
            matches: repositoriesUnder(result.value.repositories, path),
          });
          return;
        }
        setLookup({
          phase: 'failed',
          path,
          error:
            result.status === 'failed'
              ? parseIpcError(result.error)
              : buildCanonicalError('E_NOT_CONNECTED'),
        });
      });
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const checked = checkServerPath(draft);
    if (!checked.ok) {
      setFieldError(checked.message);
      setLookup(null);
      return;
    }
    setFieldError(null);
    inspect(checked.path);
  };

  const clear = (): void => {
    setDraft('');
    setFieldError(null);
    setLookup(null);
    fieldRef.current?.focus();
  };

  const fieldId = 'settings-roots-lookup';
  const busy = lookup?.phase === 'checking';
  return (
    <form
      className="settings-panel__root-lookup"
      role="search"
      aria-label="Find repositories by server folder"
      onSubmit={submit}
    >
      <div className="settings-panel__clone-field">
        <label htmlFor={fieldId}>Folder path on the server</label>
        <div className="settings-panel__root-lookup-row">
          <input
            ref={fieldRef}
            id={fieldId}
            type="text"
            value={draft}
            placeholder="/srv/work"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setDraft(event.target.value);
              setFieldError(null);
            }}
            aria-invalid={fieldAriaInvalid(fieldError !== null)}
            aria-describedby={fieldAriaDescribedBy(`${fieldId}-error`, fieldError !== null)}
          />
          <button type="submit" className="settings-panel__root-btn" disabled={!ready || busy}>
            {busy ? 'Looking…' : 'Show repositories'}
          </button>
          {draft !== '' || lookup !== null ? (
            <button type="button" className="settings-panel__root-btn" onClick={clear}>
              Clear
            </button>
          ) : null}
        </div>
        <FieldError id={`${fieldId}-error`} message={fieldError} />
        <p className="settings-field__hint">
          Type the full path as the server sees it, starting with /. Repositories in that folder and
          below it are listed. Looking up never changes the server’s folders.
        </p>
      </div>
      {lookup === null || lookup.phase === 'checking' ? null : (
        <div className="settings-panel__root-lookup-result" data-phase={lookup.phase}>
          {lookup.phase === 'failed' ? (
            <p className="settings-panel__root-problem" role="status" data-kind="refused">
              Couldn’t inspect the catalogue on {owner}. {lookup.error.summary}
            </p>
          ) : lookup.matches.length === 0 ? (
            <p role="status">No repository in the catalogue is at or below {lookup.path}.</p>
          ) : (
            <>
              <p role="status">
                {lookup.matches.length}{' '}
                {lookup.matches.length === 1 ? 'repository is' : 'repositories are'} at or below{' '}
                <code>{lookup.path}</code>.
              </p>
              <ul
                className="settings-panel__repositories"
                aria-label={`Repositories at or below ${lookup.path}`}
              >
                {lookup.matches.map((repository) => (
                  <li key={repository.path} className="settings-panel__repository">
                    <span className="settings-panel__repository-body">
                      <b className="settings-panel__repository-name">{repository.name}</b>
                      <code className="settings-panel__repository-path">{repository.path}</code>
                      <span className="settings-panel__repository-issue">
                        {repositoryBlocker(repository) ?? 'Ready for feature work.'}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <button
            type="button"
            className="settings-panel__root-btn"
            disabled={!ready}
            onClick={() => inspect(lookup.path)}
          >
            Refresh
          </button>
        </div>
      )}
    </form>
  );
}
