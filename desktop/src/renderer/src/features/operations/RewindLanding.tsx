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
 * The rewind outcome on the new run: what was sealed, what is current, the
 * work actually carried, the backups recorded and the server's warnings.
 * It is the only success surface — the dialog hands over to it directly.
 *
 * It labels a run "current" only when the feature says so, takes focus
 * once (only when the dialog still held it) and offers the sealed run's
 * read-only evidence through the run switcher's own selection. A missing
 * detail offers a read retry; nothing here repeats the rewind.
 */
import { useEffect, useRef, useState } from 'react';
import { ErrorSurface } from '../../components/ErrorSurface';
import { displayPhaseLabel } from '../featureView';
import type { RewindOutcome } from './rewindAttempt';

export function RewindLanding({
  outcome,
  activeRun,
  focusOnMount,
  onFocused,
  onOpenSource,
  onRetryDetail,
  onDismiss,
}: {
  outcome: RewindOutcome;
  /** The feature's current run as last read; a later run is never mislabeled. */
  activeRun: number;
  focusOnMount: boolean;
  /** Focus was taken; later mounts (another view) must not take it again. */
  onFocused(): void;
  onOpenSource(runNumber: number): void;
  /** Reads the new run's detail again; resolves false when it is still unavailable. */
  onRetryDetail(): Promise<boolean>;
  onDismiss(): void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const focusRef = useRef(focusOnMount);
  const onFocusedRef = useRef(onFocused);
  onFocusedRef.current = onFocused;
  useEffect(() => {
    if (!focusRef.current) return;
    focusRef.current = false;
    headingRef.current?.focus();
    onFocusedRef.current();
  }, []);

  const { sourceRunNumber: source, newRunNumber: created, detail, warnings } = outcome;
  const isCurrent = activeRun === created;
  const carried = detail?.carriedPhases ?? [];
  const backups = detail?.backupBranchRepos ?? [];
  const carriedFrom = detail?.carriedFromRun ?? source;

  return (
    <section className="rewind-landing" aria-labelledby="rewind-landing-heading">
      <div className="rewind-landing__header">
        <h3
          id="rewind-landing-heading"
          ref={headingRef}
          tabIndex={-1}
          className="rewind-landing__title"
        >
          {isCurrent
            ? `Rewind complete: Run ${created} is current`
            : activeRun > created
              ? `Rewind created Run ${created}; Run ${activeRun} has replaced it since`
              : `Rewind created Run ${created}`}
        </h3>
        <button type="button" className="operation-sheet__button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      <p className="rewind-landing__line">
        Run {source} is sealed and stays readable.{' '}
        <button type="button" className="rewind-landing__link" onClick={() => onOpenSource(source)}>
          {`Open sealed Run ${source}`}
        </button>
      </p>
      {detail === null ? (
        <p className="rewind-landing__line" role="status">
          {retryFailed
            ? `Run ${created}'s details still could not be read. `
            : `Run ${created}'s carried work and backups could not be read. `}
          <button
            type="button"
            className="operation-sheet__button"
            aria-busy={retrying}
            disabled={retrying}
            onClick={() => {
              setRetrying(true);
              void onRetryDetail().then((ok) => {
                setRetrying(false);
                setRetryFailed(!ok);
              });
            }}
          >
            Read details again
          </button>
        </p>
      ) : (
        <>
          <p className="rewind-landing__line">
            {carried.length === 0
              ? 'Nothing was carried forward; every phase runs again.'
              : `Carried forward from Run ${carriedFrom}: ${carried.map(displayPhaseLabel).join(', ')}.`}
          </p>
          <p className="rewind-landing__line">
            {backups.length === 0
              ? 'No backup branches were recorded.'
              : `Backup branches recorded for ${backups.join(', ')}.`}
          </p>
        </>
      )}
      {warnings === null ? (
        <p className="rewind-landing__line rewind-landing__unknown">
          The server&apos;s reply was lost, so its warnings about pull requests, backups and working
          copies are unavailable. Check those repositories directly.
        </p>
      ) : (
        warnings.map((warning, index) => (
          <ErrorSurface key={`${warning.code}:${index}`} error={warning} variant="compact" />
        ))
      )}
    </section>
  );
}
