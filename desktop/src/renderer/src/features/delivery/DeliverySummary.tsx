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

/** Delivery decisions and evidence share one column, with passes and history alongside. */
import { ChevronRightIcon } from '../../components/icons';
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import type {
  CanonicalError,
  CompletionPreflightResult,
  FeatureSnapshot,
  RelationshipChildView,
  RunDetailView,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { AftercareSymbol } from '../AftercareSymbol';
import type { AftercareAction } from '../postImplementationModel';
import { DeliveryEvidence } from './DeliveryEvidence';
import type { DeliveryVerbModel } from './deliveryGate';
import { classifyRepos, type DeliveryVerb } from './deliveryRepos';
import type { ConfirmedStep } from './deliverySession';
import { DeliveryStepRecord } from './DeliveryStepRecord';
import {
  deliverySummaryModel,
  followUpPasses,
  type ManifestRow,
  type PreflightState,
} from './deliverySummaryModel';
import { EMPTY_DELIVERY_EVIDENCE, type DeliveryEvidenceHandle } from './useDeliveryEvidence';

const IDLE_EVIDENCE: DeliveryEvidenceHandle = {
  ...EMPTY_DELIVERY_EVIDENCE,
  retryRepo: () => undefined,
  retryReview: () => undefined,
  reload: () => undefined,
};

export interface DeliverySummaryProps {
  snapshot: FeatureSnapshot;
  run: RunDetailView | null;
  preflight: CompletionPreflightResult | null;
  preflightState: PreflightState;
  /** The canonical error of a failed preflight read, when one is known. */
  preflightError?: CanonicalError | null;
  /** Re-reads the preflight (read-only). */
  onRetryPreflight(): void;
  /** `deliveryVerbModels(...)` for this feature — the one availability rule. */
  verbs: readonly DeliveryVerbModel[];
  /** A verb whose sheet or command is in flight; its button renders busy. */
  busyVerb?: DeliveryVerb;
  /** `confirmedSteps(serverKey, featureId, run)`; re-read on `subscribeConfirmedSteps`. */
  steps: readonly ConfirmedStep[];
  /** From `useDeliveryEvidence`; its retries are read-only. */
  evidence?: DeliveryEvidenceHandle;
  /** A pass launcher dispatching a one-click launch; its row renders busy. */
  busyAction?: { id: AftercareAction['id']; label: string };
  actionError?: { action: string; error: CanonicalError } | null;
  /**
   * The result of a delivery just confirmed. Rendered as a visible line (the
   * cockpit announces it once, elsewhere); with
   * `stepIndex`, that session step's record opens as `#delivery-step-<index>`
   * so the cockpit can focus it.
   */
  outcome?: { message: string; stepIndex?: number } | null;
  onVerb(verb: DeliveryVerb): void;
  /** Retries publishing one failed repository (the single-repository Publish review). */
  onRetryRepo(repo: string): void;
  onPassAction(action: AftercareAction): void;
  onOpenRunRecord(): void;
  onOpenChanges(): void;
  onOpenConfiguration(): void;
  /** Opens a pull request through `window.agentico.openExternal`. */
  onOpenPullRequest(url: string): void;
  onLoadFullChildHistory?: () => Promise<readonly RelationshipChildView[]>;
  /**
   * Set while a pass holds the parent: the summary stays readable, names the
   * pass, offers Return to pass and never offers delivery or a second launch.
   */
  lock?: PassLock | null;
  /** A pass that just settled while the reader watched it or discarded it. */
  passResult?: PassResult | null;
  /** The session's launch receipt for a settled pass. */
  passReceiptFor?: (childId: string) => string | undefined;
  /** Opens pass history on this entry. */
  focusPassHistoryId?: string | null;
}

export interface PassLock {
  passName: string;
  /** "Rebase pass", "Refactor pass", … */
  passKind: string;
  /** The pass's own status in words. */
  passStatus: string;
  onReturnToPass(): void;
}

export interface PassResult {
  childId: string;
  name: string;
  outcome: 'completed' | 'discarded' | 'closed';
  warnings: number;
  onOpenHistory(): void;
  onDismiss(): void;
}

export function DeliverySummary(props: DeliverySummaryProps): React.ReactElement {
  const {
    snapshot,
    run,
    preflight,
    preflightState,
    preflightError = null,
    verbs,
    busyVerb,
    steps,
    evidence = IDLE_EVIDENCE,
    busyAction,
    actionError = null,
    outcome = null,
    lock = null,
    passResult = null,
  } = props;
  const model = useMemo(
    () => deliverySummaryModel({ snapshot, run, preflight, preflightState, verbs, steps }),
    [snapshot, run, preflight, preflightState, verbs, steps],
  );
  const repos = useMemo(
    () => (preflightState === 'ready' ? classifyRepos(preflight) : []),
    [preflight, preflightState],
  );
  // A locked parent never offers a second launch.
  const passes =
    lock === null
      ? followUpPasses(snapshot).filter(
          (action) => snapshot.status !== 'Done' || action.disabledReason === undefined,
        )
      : [];
  // Keep the reason beside work that is actually on hold. Irrelevant verbs
  // remain discoverable (with their reasons) in the command palette.
  const controls =
    lock === null
      ? model.verbs
          .filter(
            (verb) =>
              verb.enabled ||
              verb.pendingWork ||
              busyVerb === verb.verb ||
              (verb.verb === 'mark-done' &&
                snapshot.status !== 'Done' &&
                preflightState === 'ready' &&
                model.primary !== null),
          )
          .sort((a, b) => Number(a.primary) - Number(b.primary))
      : [];
  const deliveredWithoutLink = model.delivered.filter(
    (row) => row.destination?.kind !== 'pull-request',
  );
  const attention =
    preflightState === 'failed' || model.outstanding.some((group) => group.id === 'attention');
  const settled = !model.checking && model.outstanding.length === 0 && !attention;
  const hasRail = passes.length > 0 || model.steps.length > 0;
  const publish = controls.find((verb) => verb.verb === 'publish');
  const feedback = passes.find(
    (action) => action.id === 'review-feedback' && action.disabledReason === undefined,
  );
  const ids = { outstanding: useId(), notDelivered: useId(), steps: useId() };

  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(new Set());
  const outcomeStep = outcome?.stepIndex;
  useEffect(() => {
    if (outcomeStep === undefined) return;
    setOpenSteps((previous) => new Set([...previous, `delivery-step-${outcomeStep}`]));
  }, [outcomeStep]);
  const toggleStep = (id: string) =>
    setOpenSteps((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Keep the focused receipt near the heading after a delivery. On a return
  // visit, give follow-up actions the first position in the side column.
  const passList =
    passes.length === 0 ? null : (
      <section className="delivery-summary__passes" aria-label="Follow-up actions">
        <h3 className="delivery-summary__section-title">Follow-up passes</h3>
        <ul className="delivery-summary__pass-rows">
          {passes.map((action) => {
            const busy = busyAction?.id === action.id;
            const blocked = action.disabledReason !== undefined;
            return (
              <li key={action.id}>
                <button
                  type="button"
                  className="delivery-summary__pass"
                  disabled={busy || blocked}
                  aria-busy={busy || undefined}
                  onClick={() => props.onPassAction(action)}
                >
                  <AftercareSymbol id={action.id} />
                  <span className="delivery-summary__pass-body">
                    <strong>{busy ? `${busyAction?.label ?? action.label}…` : action.label}</strong>
                    <small>{action.disabledReason ?? action.description}</small>
                  </span>
                  {blocked ? null : <ChevronRightIcon />}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    );

  return (
    <section
      className="post-workspace aftercare-workspace delivery-summary"
      aria-label="Feature aftercare"
    >
      <div className="delivery-summary__main">
        <header className="delivery-summary__header">
          <DeliveryMark state={attention ? 'attention' : settled ? 'settled' : 'pending'} />
          <div className="delivery-summary__identity">
            {/* Focusable so a "delivery summary" route can land on it. */}
            <h2 className="aftercare-workspace__headline delivery-summary__headline" tabIndex={-1}>
              {model.headline}
            </h2>
            <p className="delivery-summary__subline" role={model.checking ? 'status' : undefined}>
              {model.subline}
            </p>
          </div>
          {lock === null ? (
            <div className="delivery-summary__verbs" role="group" aria-label="Delivery actions">
              {controls.map((verb) => (
                <VerbControl
                  key={verb.verb}
                  verb={verb}
                  busy={busyVerb === verb.verb}
                  onVerb={props.onVerb}
                />
              ))}
            </div>
          ) : null}
        </header>

        {outcome === null ? null : (
          // Visible only: the cockpit's one polite line announces it, once.
          <p className="delivery-summary__outcome">{outcome.message}</p>
        )}

        {preflightState === 'failed' ? (
          preflightError === null ? (
            <p className="delivery-summary__blocker">
              Delivery status couldn’t be read.{' '}
              <button
                type="button"
                className="delivery-summary__link"
                onClick={props.onRetryPreflight}
              >
                Refresh delivery status
              </button>
            </p>
          ) : (
            <ErrorSurface
              error={preflightError}
              variant="compact"
              caption="Delivery status couldn’t be read"
              localAction={{ label: 'Refresh delivery status', onAction: props.onRetryPreflight }}
            />
          )
        ) : null}

        {model.blocker === null || lock !== null || preflightState !== 'ready' ? null : (
          <p className="delivery-summary__blocker" data-tone="attention">
            <span aria-hidden="true">⊘ </span>
            {model.blocker}
          </p>
        )}

        {lock === null ? null : (
          <section className="pass-lock" aria-label="Active pass">
            <p>
              <span className="pass-lock__glyph" aria-hidden="true">
                ⊘
              </span>{' '}
              <strong>
                {lock.passKind} · {lock.passName}
              </strong>{' '}
              is {lock.passStatus.toLowerCase()}. Delivery and new passes are on hold until it
              closes.
            </p>
            <button type="button" className="pass-lock__return" onClick={lock.onReturnToPass}>
              Return to pass
            </button>
          </section>
        )}

        {passResult === null ? null : <PassResultNote result={passResult} />}

        {actionError === null ? null : (
          <ErrorSurface
            error={actionError.error}
            variant="compact"
            caption={`${actionError.action} was rejected`}
          />
        )}

        <div className="delivery-summary__columns" data-split={hasRail}>
          <div className="delivery-summary__column">
            {model.outstanding.length === 0 ? null : (
              <section className="delivery-summary__section" aria-labelledby={ids.outstanding}>
                <h3 className="delivery-summary__section-title" id={ids.outstanding}>
                  Still to deliver
                </h3>
                {model.outstanding.map((group) => (
                  <div key={group.id} className="delivery-summary__group">
                    <h4 className="delivery-summary__group-title">{group.title}</h4>
                    <ul className="delivery-summary__slips" aria-label={group.title}>
                      {group.rows.map((row) => (
                        <SlipRow
                          key={row.repo}
                          row={row}
                          owner={{ featureId: snapshot.id, featureName: snapshot.name }}
                          onOpenPullRequest={props.onOpenPullRequest}
                          retry={
                            row.state !== 'failed'
                              ? undefined
                              : publish?.enabled === true
                                ? { onAction: () => props.onRetryRepo(row.repo) }
                                : { disabledReason: publish?.reason ?? 'Publish isn’t available.' }
                          }
                        />
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            )}

            {deliveredWithoutLink.length === 0 ? null : (
              <section className="delivery-summary__section" aria-label="Delivered">
                <h3 className="delivery-summary__section-title">Delivered</h3>
                <ul className="delivery-summary__slips" aria-label="Delivered">
                  {deliveredWithoutLink.map((row) => (
                    <SlipRow key={row.repo} row={row} onOpenPullRequest={props.onOpenPullRequest} />
                  ))}
                </ul>
              </section>
            )}

            <DeliveryEvidence
              snapshot={snapshot}
              run={run}
              repos={repos}
              evidence={evidence}
              onRetryRepo={evidence.retryRepo}
              onRetryReview={evidence.retryReview}
              {...(feedback ? { onReviewComments: () => props.onPassAction(feedback) } : {})}
              onOpenRunRecord={props.onOpenRunRecord}
              onOpenChanges={props.onOpenChanges}
              onOpenConfiguration={props.onOpenConfiguration}
              onOpenPullRequest={props.onOpenPullRequest}
              {...(props.onLoadFullChildHistory === undefined
                ? {}
                : { onLoadFullChildHistory: props.onLoadFullChildHistory })}
              {...(props.passReceiptFor === undefined
                ? {}
                : { passReceiptFor: props.passReceiptFor })}
              focusPassHistoryId={props.focusPassHistoryId ?? null}
            />

            {model.notDelivered.length === 0 ? null : (
              <section
                className="delivery-summary__section delivery-summary__section--quiet"
                aria-labelledby={ids.notDelivered}
              >
                <h3 className="delivery-summary__section-title" id={ids.notDelivered}>
                  Not delivered
                </h3>
                <ul className="delivery-summary__slips" aria-label="Not delivered">
                  {model.notDelivered.map((row) => (
                    <SlipRow key={row.repo} row={row} onOpenPullRequest={props.onOpenPullRequest} />
                  ))}
                </ul>
              </section>
            )}
          </div>
          {hasRail ? (
            <div className="delivery-summary__column delivery-summary__rail">
              {outcomeStep === undefined ? passList : null}
              {model.steps.length === 0 ? null : (
                <section className="delivery-summary__section" aria-labelledby={ids.steps}>
                  <h3 className="delivery-summary__section-title" id={ids.steps}>
                    Completed steps
                  </h3>
                  <ul className="delivery-summary__steps">
                    {model.steps.map((step) => {
                      const open = openSteps.has(step.id);
                      return (
                        <li
                          key={step.id}
                          className="delivery-summary__step"
                          data-accepted={step.accepted}
                        >
                          <button
                            type="button"
                            className="delivery-summary__step-toggle"
                            aria-expanded={open}
                            {...(open ? { 'aria-controls': step.id } : {})}
                            onClick={() => toggleStep(step.id)}
                          >
                            <span className="delivery-summary__node" aria-hidden="true">
                              {step.accepted ? (
                                <svg viewBox="0 0 16 16" width="14" height="14">
                                  <path
                                    d="m4 8 2.5 2.5L12 5"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.8"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                              ) : (
                                '!'
                              )}
                            </span>
                            <span>{step.title}</span>
                            {step.source === 'reconstructed' ? (
                              <span className="delivery-summary__quiet">Partial record</span>
                            ) : step.confirmedAt ? (
                              <time aria-hidden="true" dateTime={step.confirmedAt}>
                                {new Date(step.confirmedAt).toLocaleTimeString(undefined, {
                                  hour: 'numeric',
                                  minute: '2-digit',
                                })}
                              </time>
                            ) : null}
                            <ChevronRightIcon />
                          </button>
                          {open ? (
                            <DeliveryStepRecord
                              step={step}
                              onOpenPullRequest={props.onOpenPullRequest}
                            />
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              {outcomeStep === undefined ? null : passList}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** A small branch diagram ends at the current decision, never a remote merge claim. */
function DeliveryMark({ state }: { state: 'pending' | 'settled' | 'attention' }) {
  return (
    <svg
      className="delivery-mark"
      data-state={state}
      viewBox="0 0 84 54"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 27H55" />
      <path d="M15 8h9c15 0 9 19 26 19M23 46h4c13 0 10-19 25-19" />
      <g fill="var(--content)">
        <circle cx="5" cy="27" r="3" />
        <circle cx="15" cy="8" r="3" />
        <circle cx="23" cy="46" r="3" />
        <circle cx="24" cy="27" r="3" />
      </g>
      <g className="delivery-mark__end">
        <circle cx="65" cy="27" r="18" fill="currentColor" fillOpacity=".1" stroke="none" />
        <circle cx="65" cy="27" r="13" fill="var(--content)" />
        <path
          strokeWidth="2.5"
          d={
            state === 'attention'
              ? 'M65 21v7m0 5v.1'
              : state === 'settled'
                ? 'm59.5 27 3.5 3.5 7.5-8'
                : 'M60 27h10m-5-5 5 5-5 5'
          }
        />
      </g>
    </svg>
  );
}

const RESULT_TITLE: Readonly<Record<PassResult['outcome'], string>> = {
  completed: 'completed and merged back',
  discarded: 'was discarded',
  closed: 'closed',
};

/**
 * The short, focused result when a pass settles under the reader. The next
 * verified action is the summary's own primary verb just below; this note
 * only names what happened and links to the read-only history entry.
 */
function PassResultNote({ result }: { result: PassResult }): React.ReactElement {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [result.childId]);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      className="pass-result"
      data-outcome={result.outcome}
      aria-label="Pass result"
    >
      <p>
        <strong>
          {result.name} {RESULT_TITLE[result.outcome]}.
        </strong>{' '}
        {result.outcome === 'discarded'
          ? 'Its work is gone; the delivery record below is unchanged.'
          : 'The delivery record below is refreshed from the server.'}
        {result.warnings > 0
          ? ` ${result.warnings} ${result.warnings === 1 ? 'warning is' : 'warnings are'} kept on its history entry.`
          : ''}
      </p>
      <div className="pass-result__actions">
        <button type="button" className="delivery-summary__link" onClick={result.onOpenHistory}>
          View in pass history
        </button>
        <button type="button" className="delivery-summary__link" onClick={result.onDismiss}>
          Dismiss
        </button>
      </div>
    </section>
  );
}

function VerbControl({
  verb,
  busy,
  onVerb,
}: {
  verb: DeliveryVerbModel;
  busy: boolean;
  onVerb(verb: DeliveryVerb): void;
}): React.ReactElement {
  const reasonId = useId();
  const showReason = !verb.enabled && verb.reason !== undefined;
  return (
    <div
      className="delivery-summary__verb"
      data-verb={verb.verb}
      data-primary={verb.primary || undefined}
    >
      <button
        type="button"
        className={
          verb.primary
            ? 'delivery-summary__button delivery-summary__button--primary'
            : 'delivery-summary__button'
        }
        disabled={!verb.enabled || busy}
        aria-busy={busy || undefined}
        {...(showReason ? { 'aria-describedby': reasonId } : {})}
        onClick={() => onVerb(verb.verb)}
      >
        {verb.verb === 'cleanup' ? (
          <svg
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m11 9 6-7m-6 7 3 3-4 5H2c2-1 3-3 4-6l2-4zM6 11l6 4" />
          </svg>
        ) : null}
        {busy ? `${verb.label}…` : verb.label}
      </button>
      {showReason ? (
        <span className="delivery-summary__reason" id={reasonId}>
          {verb.reason}
        </span>
      ) : null}
    </div>
  );
}

function SlipRow({
  row,
  retry,
  owner,
  onOpenPullRequest,
}: {
  row: ManifestRow;
  retry?: { onAction(): void } | { disabledReason: string };
  /** The feature owning a repository failure: registers its card for chip and inbox routes. */
  owner?: { featureId: string; featureName: string };
  onOpenPullRequest(url: string): void;
}): React.ReactElement {
  const destination = row.destination;
  return (
    <li className="delivery-slip" data-tone={row.mark.tone}>
      <span className="delivery-slip__mark">
        <span aria-hidden="true">{row.mark.glyph}</span> {row.mark.word}
      </span>
      <div className="delivery-slip__body">
        <div className="delivery-slip__route">
          <code className="delivery-slip__repo">{row.repo}</code>
          {destination === undefined ? null : (
            <span className="delivery-slip__path">
              {row.branch ?? 'branch not reported'} <span aria-hidden="true">→</span>
              <span className="sr-only">to</span>{' '}
              {destination.kind === 'pull-request' ? (
                <a
                  className="delivery-summary__link"
                  href={destination.url}
                  onClick={(event: MouseEvent<HTMLAnchorElement>) => {
                    event.preventDefault();
                    onOpenPullRequest(destination.url);
                  }}
                >
                  pull request {destination.label}
                </a>
              ) : (
                destination.label
              )}
            </span>
          )}
          {row.work === undefined ? null : <span className="delivery-slip__work">{row.work}</span>}
        </div>
        {row.issue === undefined || row.error !== undefined ? null : (
          <p className="delivery-slip__issue">{row.issue}</p>
        )}
        {row.remedy === undefined || row.error !== undefined ? null : (
          <p className="delivery-slip__remedy">{row.remedy}</p>
        )}
        {row.error === undefined ? null : (
          <ErrorSurface
            error={row.error}
            variant="compact"
            caption={`Publishing ${row.repo} failed`}
            {...(owner === undefined
              ? {}
              : {
                  explain: {
                    reference: {
                      scope: 'repository' as const,
                      code: row.error.code,
                      featureId: owner.featureId,
                      repository: row.repo,
                    },
                    featureName: owner.featureName,
                  },
                })}
            {...(retry === undefined
              ? {}
              : {
                  localAction:
                    'onAction' in retry
                      ? { label: 'Retry publish', onAction: retry.onAction }
                      : { label: 'Retry publish', disabledReason: retry.disabledReason },
                })}
          />
        )}
      </div>
    </li>
  );
}
