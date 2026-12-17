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
 * One orphan session row: its process fact in words, feature, scope and
 * phase, the canonical needs-action card carrying Resume and Kill, a bounded
 * log disclosure and, once acted on, the outcome beside the row.
 */
import type { MouseEvent } from 'react';
import type { CanonicalError, RecoveryItemView } from '../../../../shared/ipc';
import { ErrorSurface, type ErrorSurfaceAction } from '../../components/ErrorSurface';
import { featureLabel, phaseLabel, processLabel, scopeLabel } from './recoveryModel';
import type { PublishedScan } from './recoveryScans';

export interface OrphanOutcome {
  key: string;
  action: 'resume' | 'kill';
  state: 'sending' | 'accepted' | 'failed';
  message?: string;
  error?: CanonicalError;
}

export interface OrphanLogEntry {
  state: 'loading' | 'loaded' | 'failed';
  text?: string;
  truncated?: boolean;
  error?: CanonicalError;
}

export function orphanRowId(key: string): string {
  return `recovery-orphan-${key}`;
}

export function OrphanRow({
  item,
  scan,
  current,
  outcome,
  blockedReason,
  queueActive,
  expanded,
  log,
  onToggleLog,
  onRetryLog,
  onResume,
  onKill,
  onNavigate,
}: {
  item: RecoveryItemView;
  scan: PublishedScan;
  current: boolean;
  outcome: OrphanOutcome | undefined;
  blockedReason: string | null;
  queueActive: boolean;
  expanded: boolean;
  log: OrphanLogEntry | undefined;
  onToggleLog(): void;
  onRetryLog(): void;
  onResume(): void;
  onKill(event: MouseEvent<HTMLButtonElement>): void;
  onNavigate?: () => void;
}) {
  const rowId = orphanRowId(item.key);
  const phase = phaseLabel(item);
  const name = featureLabel(item);
  const resumeAction = (actionId: string): ErrorSurfaceAction | undefined => {
    if (actionId !== 'resume') return undefined;
    if (!item.allowedActions.includes('resume')) {
      return {
        enabled: false,
        label: 'Resume',
        disabledReason: 'Resume is not offered for this session.',
      };
    }
    if (blockedReason !== null) {
      return { enabled: false, label: 'Resume', disabledReason: blockedReason };
    }
    return {
      enabled: true,
      label: 'Resume',
      detail: item.processAlive
        ? 'Stops the running process, then relaunches the current phase. Interrupted work may restart.'
        : 'Clears the stopped session, then relaunches the current phase. Interrupted work may restart.',
    };
  };
  return (
    <li
      id={rowId}
      className="orphan-row"
      data-alive={item.processAlive}
      data-outcome={outcome?.state ?? 'none'}
      tabIndex={-1}
      aria-labelledby={`${rowId}-name`}
    >
      <div className="orphan-row__head">
        <span className="orphan-row__process" data-alive={item.processAlive}>
          <span className="orphan-row__process-mark" aria-hidden="true">
            {item.processAlive ? '●' : '○'}
          </span>
          {processLabel(item)}
        </span>
        <h4 id={`${rowId}-name`} className="orphan-row__name">
          {onNavigate !== undefined ? (
            <button type="button" className="orphan-row__link" onClick={onNavigate}>
              {name}
            </button>
          ) : (
            name
          )}
        </h4>
        <dl className="orphan-row__facts">
          <div>
            <dt>Scope</dt>
            <dd>{scopeLabel(item)}</dd>
          </div>
          {phase !== null ? (
            <div>
              <dt>Phase</dt>
              <dd>{phase}</dd>
            </div>
          ) : null}
        </dl>
      </div>
      <ErrorSurface
        error={item.error}
        variant="compact"
        resolveAction={resumeAction}
        onAction={(actionId) => {
          if (actionId === 'resume') onResume();
        }}
        secondaryAction={
          item.allowedActions.includes('kill')
            ? blockedReason === null
              ? { label: 'Kill', onAction: onKill }
              : { label: 'Kill', disabledReason: blockedReason }
            : undefined
        }
        explain={{
          // Only the current scan resolves on the server; a stale row still
          // explains from its own title and code.
          ...(current && !queueActive
            ? {
                reference: {
                  scope: 'recovery' as const,
                  code: item.error.code,
                  snapshotId: scan.snapshot.snapshotId,
                  key: item.key,
                },
              }
            : {}),
          featureName: name,
        }}
      />
      {item.logAvailable === true ? (
        <div className="orphan-row__logs">
          <button
            type="button"
            className="orphan-row__log-toggle"
            aria-expanded={expanded}
            aria-controls={`${rowId}-log`}
            onClick={onToggleLog}
          >
            {expanded ? 'Hide recent log' : 'Show recent log'}
          </button>
          {expanded ? (
            <div id={`${rowId}-log`} className="orphan-row__log">
              <LogBody
                name={`${name}, ${scopeLabel(item)}`}
                current={current}
                log={log}
                onRetry={onRetryLog}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {outcome !== undefined ? <RowOutcome rowId={rowId} outcome={outcome} /> : null}
    </li>
  );
}

function LogBody({
  name,
  current,
  log,
  onRetry,
}: {
  name: string;
  current: boolean;
  log: OrphanLogEntry | undefined;
  onRetry(): void;
}) {
  if (!current && log === undefined) {
    return <p className="orphan-row__log-note">Logs need a current scan. Run Fresh scan.</p>;
  }
  if (log === undefined || log.state === 'loading') {
    return <p className="orphan-row__log-note">Loading recent log…</p>;
  }
  if (log.state === 'failed') {
    return (
      <ErrorSurface
        error={log.error!}
        variant="compact"
        caption="Couldn't read the recent log."
        localAction={
          current
            ? { label: 'Retry', onAction: onRetry }
            : { label: 'Retry', disabledReason: 'Run Fresh scan, then try again.' }
        }
      />
    );
  }
  if ((log.text ?? '') === '') {
    return <p className="orphan-row__log-note">This session has not written to its log.</p>;
  }
  return (
    <>
      <pre className="orphan-row__log-text" tabIndex={0} aria-label={`Recent log for ${name}`}>
        {log.text}
      </pre>
      {log.truncated === true ? (
        <p className="orphan-row__log-note">
          Showing a bounded part of the log, with secrets redacted.
        </p>
      ) : null}
    </>
  );
}

function RowOutcome({ rowId, outcome }: { rowId: string; outcome: OrphanOutcome }) {
  const verb = outcome.action === 'resume' ? 'Resume' : 'Kill';
  if (outcome.state === 'failed' && outcome.error !== undefined) {
    return (
      <div
        id={`${rowId}-outcome`}
        className="orphan-row__outcome"
        data-state="failed"
        tabIndex={-1}
      >
        <ErrorSurface
          error={outcome.error}
          variant="compact"
          caption={`${verb} failed. Cleanup may already have happened, so nothing is retried automatically. Run Fresh scan before choosing again.`}
        />
      </div>
    );
  }
  return (
    <p
      id={`${rowId}-outcome`}
      className="orphan-row__outcome"
      data-state={outcome.state}
      tabIndex={-1}
    >
      <span className="orphan-row__outcome-mark" aria-hidden="true">
        {outcome.state === 'sending' ? '…' : '✓'}
      </span>
      <span>
        {outcome.state === 'sending'
          ? `${verb} sending…`
          : outcome.action === 'resume'
            ? 'Resume accepted — the server is relaunching the phase. It is not verified running yet; check the feature or run Fresh scan.'
            : 'Kill accepted — the session is being cleaned up. Nothing was relaunched.'}
      </span>
      {outcome.state === 'accepted' && outcome.message !== undefined && outcome.message !== '' ? (
        <span className="orphan-row__outcome-detail">Server reply: {outcome.message}</span>
      ) : null}
    </p>
  );
}
