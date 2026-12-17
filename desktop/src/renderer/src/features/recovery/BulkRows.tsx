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
 * The bulk preview's rows and its reconciliation. Eligible features carry a
 * labelled checkbox and, once the queue has them, their own result; excluded
 * features keep their reason in view throughout. The summary accounts for
 * every selected row exactly once, as an equation the user can check.
 */
import type { Ref } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import type { QueueRowResult, QueueStage, QueueStopCause, QueueTally } from './bulkQueue';
import { bulkName, humanAction, type BulkCandidate, type BulkExclusion } from './recoveryModel';

/** One row's place in a running or finished queue. */
export type RowProgress =
  | { kind: 'unselected' }
  | { kind: 'waiting' }
  | { kind: 'active'; stage: QueueStage }
  | { kind: 'settled'; result: QueueRowResult };

const RESULT_MARK: Record<QueueRowResult['kind'], string> = {
  succeeded: '✓',
  failed: '✕',
  ineligible: '⊘',
  'not-started': '–',
};

const RESULT_TEXT: Record<QueueRowResult['kind'], string> = {
  succeeded: 'Succeeded',
  failed: 'Failed',
  ineligible: 'Ineligible',
  'not-started': 'Not started',
};

export function EligibleRow({
  row,
  checked,
  selectable,
  progress,
  onToggle,
}: {
  row: BulkCandidate;
  checked: boolean;
  selectable: boolean;
  progress: RowProgress | null;
  onToggle(): void;
}) {
  const name = bulkName(row);
  const action = humanAction(row.action);
  const state =
    progress === null ? 'idle' : progress.kind === 'settled' ? progress.result.kind : progress.kind;
  return (
    <li className="bulk-row" data-state={state}>
      <label className="bulk-row__select">
        <input
          type="checkbox"
          checked={checked}
          disabled={!selectable}
          onChange={onToggle}
          aria-label={`Select ${name} to ${action.toLowerCase()}`}
        />
        <span className="bulk-row__name">{name}</span>
      </label>
      <span className="bulk-row__action" data-action={row.action}>
        {action}
      </span>
      <span className="bulk-row__repos">
        {row.repos.length === 0 ? 'No repository' : row.repos.join(', ')}
      </span>
      {progress !== null ? <RowStatus progress={progress} action={action} /> : null}
    </li>
  );
}

function RowStatus({ progress, action }: { progress: RowProgress; action: string }) {
  if (progress.kind === 'unselected') {
    return <span className="bulk-row__status">Not selected</span>;
  }
  if (progress.kind === 'waiting') {
    return <span className="bulk-row__status">Waiting</span>;
  }
  if (progress.kind === 'active') {
    return (
      <span className="bulk-row__status" data-active="true">
        {progress.stage === 'checking' ? 'Checking…' : `Sending ${action}…`}
      </span>
    );
  }
  const { result } = progress;
  return (
    <div className="bulk-row__result" data-result={result.kind}>
      <span className="bulk-row__status">
        <span aria-hidden="true" className="bulk-row__mark">
          {RESULT_MARK[result.kind]}
        </span>
        {RESULT_TEXT[result.kind]}
        {result.kind === 'failed' && result.unconfirmed ? ' · outcome unconfirmed' : ''}
      </span>
      {result.kind === 'ineligible' ? <p className="bulk-row__reason">{result.reason}</p> : null}
      {result.kind === 'succeeded' && result.message !== undefined ? (
        <p className="bulk-row__reason">{result.message}</p>
      ) : null}
      {result.kind === 'failed' ? (
        <ErrorSurface
          error={result.error}
          variant="compact"
          caption={
            result.unconfirmed
              ? `${action} may or may not have taken effect. It was not retried; check the feature before trying again.`
              : `${action} was not accepted.`
          }
        />
      ) : null}
    </div>
  );
}

export function ExcludedRow({
  row,
  onShowOrphan,
}: {
  row: BulkExclusion;
  onShowOrphan?: (key: string) => void;
}) {
  return (
    <li className="bulk-row bulk-row--excluded" data-state="excluded">
      <span className="bulk-row__name">{bulkName(row)}</span>
      <span className="bulk-row__repos">
        {row.repos.length === 0 ? 'No repository' : row.repos.join(', ')}
      </span>
      <p className="bulk-row__reason">
        <span aria-hidden="true" className="bulk-row__mark">
          ⊘
        </span>
        {row.reason}
      </p>
      {row.orphan !== undefined && onShowOrphan !== undefined ? (
        <button
          type="button"
          className="recovery-section__button recovery-section__button--quiet"
          onClick={() => onShowOrphan(row.orphan!.key)}
        >
          Show session
        </button>
      ) : null}
    </li>
  );
}

const CAUSE_TEXT: Record<QueueStopCause, string> = {
  completed: 'Finished. Every selected feature was handled.',
  cancelled: 'Cancelled after the current feature. Nothing else was sent.',
  'scan-failed':
    'Stopped before sending: the check for live orphan sessions failed, so nothing more was sent.',
  'checks-unread':
    'Stopped before sending: saved operation checks for this server could not be read, so nothing more was sent.',
  'connection-lost':
    'Stopped: the connection to the server changed. Nothing more was sent, and nothing will be replayed when it reconnects.',
  unconfirmed:
    'Stopped: a request did not confirm its outcome. Check that feature before running anything else.',
};

export function QueueSummary({
  headingRef,
  tally,
  selected,
  unselected,
  excluded,
  cause,
  stopError,
}: {
  headingRef: Ref<HTMLHeadingElement>;
  tally: QueueTally;
  selected: number;
  unselected: number;
  excluded: number;
  cause: QueueStopCause;
  stopError?: CanonicalError;
}) {
  const cells: { key: string; mark: string; label: string; value: number; note?: string }[] = [
    { key: 'succeeded', mark: '✓', label: 'Succeeded', value: tally.succeeded },
    {
      key: 'failed',
      mark: '✕',
      label: 'Failed',
      value: tally.failed,
      ...(tally.unconfirmed > 0 ? { note: `${tally.unconfirmed} unconfirmed` } : {}),
    },
    { key: 'ineligible', mark: '⊘', label: 'Ineligible', value: tally.ineligible },
    { key: 'not-started', mark: '–', label: 'Not started', value: tally.notStarted },
  ];
  return (
    <section className="bulk-summary" aria-labelledby="bulk-summary-heading" data-cause={cause}>
      <h4 ref={headingRef} id="bulk-summary-heading" className="bulk-summary__title" tabIndex={-1}>
        Outcome
      </h4>
      <p className="bulk-summary__cause">{CAUSE_TEXT[cause]}</p>
      {stopError !== undefined && cause !== 'unconfirmed' ? (
        <ErrorSurface error={stopError} variant="compact" />
      ) : null}
      <div
        className="bulk-summary__equation"
        role="group"
        aria-label="Selected features by outcome"
      >
        <span className="bulk-summary__total">
          <strong>{selected}</strong> selected
        </span>
        <span className="bulk-summary__equals" aria-hidden="true">
          =
        </span>
        <dl className="bulk-summary__tally">
          {cells.map((cell) => (
            <div key={cell.key} className="bulk-summary__cell" data-result={cell.key}>
              <dt>
                <span aria-hidden="true" className="bulk-row__mark">
                  {cell.mark}
                </span>
                {cell.label}
              </dt>
              <dd>
                {cell.value}
                {cell.note !== undefined ? (
                  <span className="bulk-summary__note">{cell.note}</span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="bulk-summary__aside">
        Not selected: {unselected} · Excluded before running: {excluded}
      </p>
    </section>
  );
}

export function QueueProgress({
  total,
  active,
  activeRow,
  cancelRequested,
  onCancel,
}: {
  total: number;
  active: { index: number; stage: QueueStage } | null;
  activeRow: BulkCandidate | undefined;
  cancelRequested: boolean;
  onCancel(): void;
}) {
  const plural = total === 1 ? 'action' : 'actions';
  const text = cancelRequested
    ? `Cancelling — ${activeRow === undefined ? 'finishing the current check' : `finishing ${bulkName(activeRow)}`}. Nothing after it will start.`
    : active === null || activeRow === undefined
      ? `Running ${total} ${plural}…`
      : `${active.stage === 'checking' ? 'Checking' : 'Sending'} ${active.index + 1} of ${total} · ${bulkName(activeRow)} · ${humanAction(activeRow.action)}`;
  return (
    <div className="bulk-progress">
      <p className="bulk-progress__text">{text}</p>
      <p className="bulk-progress__lock">Recovery stays open until the queue settles.</p>
      <button
        type="button"
        className="recovery-section__button"
        data-tone="warning"
        onClick={onCancel}
        disabled={cancelRequested}
      >
        {cancelRequested ? 'Cancelling after current…' : 'Cancel after current'}
      </button>
    </div>
  );
}
