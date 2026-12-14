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
 * The feature list's own state, kept local to navigation so chat and the
 * open feature stay usable: a first failure with Retry, an out-of-date list
 * (the last rows of this server, kept visible) with Retry and how opening
 * works while it lasts, the result of checking a row before opening it, and
 * a quiet note when a read came back incomplete.
 */
import type { CanonicalError } from '../../../../shared/api/parse';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction } from '../../hooks';

export type OpenCheck =
  | { featureId: string; name: string; state: 'checking' }
  | { featureId: string; name: string; state: 'failed'; error: CanonicalError };

export function ListStatus({
  failure,
  stale,
  incomplete,
  check,
  onRetry,
}: {
  /** The first read failed: nothing to show. */
  failure: CanonicalError | null;
  /** A refresh failed: the rows on screen are the last ones this server sent. */
  stale: CanonicalError | null;
  /** The last read carried warnings: some features may be missing. */
  incomplete: boolean;
  check: OpenCheck | null;
  onRetry(): void;
}) {
  if (failure !== null) {
    return (
      <div className="sidebar__status">
        <ErrorSurface error={failure} variant="compact" localAction={retryAction(onRetry)} />
      </div>
    );
  }
  if (stale === null && !incomplete) return null;
  return (
    <div className="sidebar__status">
      {stale !== null ? (
        <div className="sidebar__stale" role="status" data-testid="feature-list-stale">
          <div className="sidebar__stale-text">
            <p className="sidebar__stale-title">List out of date</p>
            <p className="sidebar__stale-hint">
              {check?.state === 'checking'
                ? `Checking ${check.name}…`
                : 'Arrows move without opening. Enter to open after a fresh check.'}
            </p>
          </div>
          <button type="button" className="sidebar__stale-retry" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : null}
      {check?.state === 'failed' ? (
        <div className="sidebar__check-failure">
          <p className="sidebar__stale-hint">{`Couldn't open ${check.name}.`}</p>
          <ErrorSurface error={check.error} variant="compact" />
        </div>
      ) : null}
      {incomplete && stale === null ? (
        <p className="sidebar__incomplete" role="note">
          Some features could not be read. The list may be incomplete.
        </p>
      ) : null}
    </div>
  );
}
