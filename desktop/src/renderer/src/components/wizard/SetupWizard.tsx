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
 * Runtime readiness wizard. It has two hosts: the full page, shown while no
 * provider is ready, with an escape to the shell for recovery, and a sheet the
 * shell opens on demand while setup is still incomplete (the banner's "Open setup", the Setup… command, the `setup`
 * route). The sheet is the Recovery sheet's presentation — scrim, sheet
 * classes, and the shared modal-dismiss hook — and never opens on its own.
 * Every step derives entirely from the latest authoritative readiness
 * snapshot (deriveWizardState); the only local state is transient
 * presentation (announcements, a revealed command). "Check again" is the
 * gate's one shared check (useReadinessCheck), so the page, the sheet and the
 * banner agree on what is pending and which result is shown. Provider
 * remediation is an external flow: the server-supplied CLI command is shown
 * for copying — the app never runs provider auth itself and never sees
 * provider credentials — and the wizard says where that command must run.
 */
import { AgenticoMonogram } from '../icons';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ProviderReadiness,
  ReadinessIssue,
  RuntimeReadinessSnapshot,
} from '../../../../shared/ipc';
import { useNarrowViewport } from '../../hooks';
import { deriveWizardState, type WizardStepId } from '../../wizard/deriveWizardState';
import { useReadinessCheck, type ReadinessCheck } from '../../wizard/useReadinessCheck';
import { PhaseRailTrack } from '../../features/PhaseRailRow';
import { stepSegments } from '../../features/phaseRail';
import { ErrorSurface } from '../../components/ErrorSurface';
import { useModalDismiss } from '../useModalDismiss';
import {
  providerAuthenticationLabel,
  providerExecutableLabel,
  providerRemedyCommand,
  providerStateLabel,
} from './providerReadiness';

const STEP_LABELS: Record<WizardStepId, string> = {
  providers: 'Providers',
  models: 'Models',
  ready: 'Ready',
};

/** The connected server, as far as setup commands are concerned. */
export interface SetupServerPlace {
  kind: 'local' | 'remote';
  name: string | null;
}

/** Where provider commands must run: always the connected server's own account. */
export function commandPlaceText(server: SetupServerPlace | null): string {
  const named = server?.name != null && server.name !== '' ? `“${server.name}”` : null;
  if (server?.kind === 'remote') {
    return `Run setup commands on the remote host that runs ${named ?? 'the connected server'}, not on this computer, as the account and environment that server runs under.`;
  }
  if (server?.kind === 'local') {
    return `Run setup commands in a terminal on this computer, as the same account and environment that runs ${named ?? 'the connected Agentico server'}.`;
  }
  return 'Run setup commands where the connected server runs, as the same account and environment it uses.';
}

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

interface SetupWizardProps {
  snapshot: RuntimeReadinessSnapshot;
  /** Receives every fresh authoritative snapshot produced by an action. */
  onSnapshot(next: RuntimeReadinessSnapshot): void;
  /**
   * The gate's shared check. Without one (a standalone wizard) the wizard
   * runs its own, which ends with it.
   */
  check?: ReadinessCheck;
  /** When the shown snapshot was received, for the "Last checked" line. */
  checkedAt?: number | null;
  /** The connected server, so the wizard can say where commands must run. */
  server?: SetupServerPlace | null;
  /** `page` (default) fills the window; `sheet` descends over the shell. */
  host?: 'page' | 'sheet';
  /** Leave the first-launch page without changing runtime readiness. */
  onDefer?(): void;
  /** Sheet host only: Escape, a scrim press, and the Close button call it. */
  onClose?(): void;
}

const noop = (): void => {};

export function SetupWizard({
  snapshot,
  onSnapshot,
  host = 'page',
  onDefer,
  onClose = noop,
  check: sharedCheck,
  checkedAt = null,
  server = null,
}: SetupWizardProps) {
  const derived = deriveWizardState(snapshot);
  const narrow = useNarrowViewport();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  useModalDismiss(sheetRef, onClose, host === 'sheet');

  const ownCheck = useReadinessCheck(onSnapshot);
  const check = sharedCheck ?? ownCheck;
  const { pending: refreshing, error } = check;
  const [announcement, setAnnouncement] = useState('');
  const [helpCollapsed, setHelpCollapsed] = useState(false);
  const helpTouched = useRef(false);
  const [manualCopy, setManualCopy] = useState<{ command: string; label: string } | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const manualCopyRef = useRef<HTMLInputElement | null>(null);

  // Presentation prefs only; corrupt or missing settings fall back to defaults,
  // and a toggle made before they load is never overwritten by them.
  useEffect(() => {
    let alive = true;
    void window.agentico
      .getSettings()
      .then((settings) => {
        if (alive && !helpTouched.current) setHelpCollapsed(settings.wizard.collapsedHelp);
      })
      .catch(() => {
        // Defaults stand — the wizard never depends on local preferences.
      });
    return () => {
      alive = false;
    };
  }, []);

  /** Focus moves only while the user is still in setup (or focus was lost). */
  const focusStillInSetup = useCallback((): boolean => {
    const root = host === 'sheet' ? sheetRef.current : pageRef.current;
    const active = document.activeElement;
    return active === null || active === document.body || root?.contains(active) === true;
  }, [host]);

  // A failed check moves focus to its actionable error region.
  useEffect(() => {
    if (error !== null && focusStillInSetup()) errorRef.current?.focus();
  }, [error, focusStillInSetup]);

  // Each fresh result is announced once and lands focus on the (possibly new)
  // step heading; a check still running when this view mounts announces it.
  const seenResults = useRef(check.resultCount);
  useEffect(() => {
    if (check.resultCount === seenResults.current) return;
    seenResults.current = check.resultCount;
    setAnnouncement('Readiness rechecked against the runtime.');
    if (!focusStillInSetup()) return;
    const root = host === 'sheet' ? sheetRef.current : pageRef.current;
    root?.querySelector<HTMLElement>('.setup-step__title')?.focus();
  }, [check.resultCount, focusStillInSetup, host]);
  useEffect(() => {
    if (refreshing) setAnnouncement('Checking runtime readiness…');
  }, [refreshing]);

  useEffect(() => {
    if (manualCopy === null) return;
    manualCopyRef.current?.focus();
    manualCopyRef.current?.select();
  }, [manualCopy]);

  const checkAgain = check.run;

  const persistCollapsedHelp = useCallback((collapsedHelp: boolean) => {
    void window.agentico
      .getSettings()
      .then((settings) =>
        window.agentico.updateSettings({ wizard: { ...settings.wizard, collapsedHelp } }),
      )
      .catch(() => {
        // Never block setup on preference persistence.
      });
  }, []);

  // Copies exactly the supplied remedy and never runs it. When the clipboard
  // refuses, the command is revealed as selected text to copy by hand.
  const copyCommand = useCallback((command: string, providerName: string) => {
    const reveal = (): void => {
      setManualCopy({ command, label: providerName });
      setAnnouncement(`Copy failed — the ${providerName} command is selected below to copy.`);
    };
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (clipboard === undefined) {
      reveal();
      return;
    }
    clipboard.writeText(command).then(() => {
      setManualCopy(null);
      setAnnouncement(`Copied the ${providerName} command.`);
    }, reveal);
  }, []);

  const toggleHelp = useCallback(() => {
    helpTouched.current = true;
    setHelpCollapsed((current) => {
      persistCollapsedHelp(!current);
      return !current;
    });
  }, [persistCollapsedHelp]);

  const freshness = refreshing
    ? 'Checking again — showing the previous result until it arrives.'
    : error !== null
      ? 'The check failed — showing the previous result.'
      : null;

  const helpToggle = (
    <button
      type="button"
      className="setup-wizard__help-toggle"
      aria-expanded={!helpCollapsed}
      onClick={toggleHelp}
    >
      {helpCollapsed ? 'Show help' : 'Hide help'}
    </button>
  );

  const body = (
    <>
      <PhaseRailTrack
        segments={stepSegments(
          derived.steps.map((id) => ({ id, label: STEP_LABELS[id] })),
          derived.activeIndex,
        )}
        tone={derived.configurationIssue !== null ? 'error' : 'progress'}
        label="Setup progress"
      />

      <p className="setup-wizard__where">{commandPlaceText(server)}</p>

      {derived.configurationIssue !== null ? (
        // The invalid-configuration gate is the canonical readiness issue:
        // code, catalog title, summary, and the configuration remedy as the
        // remediation hint all come from the object.
        <ErrorSurface error={derived.configurationIssue} variant="compact" />
      ) : null}

      <p className="setup-wizard__announcement" role="status" aria-live="polite">
        {announcement}
      </p>

      {manualCopy !== null ? (
        <label className="setup-wizard__manual-copy">
          <span className="setup-wizard__manual-copy-label">{`The ${manualCopy.label} command`}</span>
          <input
            ref={manualCopyRef}
            className="form-field__input setup-wizard__manual-copy-input"
            readOnly
            spellCheck={false}
            value={manualCopy.command}
          />
        </label>
      ) : null}

      {error !== null ? (
        <ErrorSurface error={error} variant="compact" rootRef={errorRef} rootTabIndex={-1} />
      ) : null}

      {checkedAt !== null || freshness !== null ? (
        <p className="setup-wizard__freshness" data-stale={freshness !== null ? 'true' : undefined}>
          {freshness !== null ? (
            <>
              <span aria-hidden="true">↻ </span>
              {freshness}{' '}
            </>
          ) : null}
          {checkedAt !== null ? (
            <>
              Last checked{' '}
              <time dateTime={new Date(checkedAt).toISOString()}>
                {timeFormat.format(checkedAt)}
              </time>
              .
            </>
          ) : null}
        </p>
      ) : null}

      {derived.activeStep === 'providers' ? (
        <ProvidersStep
          providers={snapshot.providers}
          helpCollapsed={helpCollapsed}
          onCopy={copyCommand}
        />
      ) : null}

      {derived.activeStep === 'models' ? (
        <ModelsStep snapshot={snapshot} helpCollapsed={helpCollapsed} onCopy={copyCommand} />
      ) : null}

      {derived.activeStep === 'ready' ? (
        <FinishStep snapshot={snapshot} configurationIssue={derived.configurationIssue} />
      ) : null}

      {/* One recheck for every step, at body level so it can stay pinned
       * above the scrolling content however far the step starts below. */}
      <CheckAgainButton refreshing={refreshing} onCheckAgain={checkAgain} />
    </>
  );

  if (host === 'sheet') {
    return (
      <div className="sheet-scrim" onMouseDown={onClose}>
        <div
          ref={sheetRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-busy={refreshing || undefined}
          className="sheet setup-sheet"
          tabIndex={-1}
          onMouseDown={(event) => event.stopPropagation()}
          {...(narrow ? { 'data-narrow': 'true' } : {})}
        >
          <header className="setup-sheet__header">
            <h2 id={titleId} className="setup-sheet__title">
              Set up Agentico
            </h2>
            <div className="setup-sheet__header-actions">
              {helpToggle}
              <button type="button" className="sheet__footer-secondary" onClick={onClose}>
                Close
              </button>
            </div>
          </header>
          <div className="sheet__body setup-sheet__body">{body}</div>
        </div>
      </div>
    );
  }

  return (
    <section
      ref={pageRef}
      className="shell-card setup-wizard"
      aria-label="First-launch setup"
      aria-busy={refreshing || undefined}
      {...(narrow ? { 'data-narrow': 'true' } : {})}
    >
      <header className="shell-card__identity">
        <h1 className="shell-card__title">
          <AgenticoMonogram width={36} height={36} />
          Set up Agentico
        </h1>
        <div className="setup-wizard__header-actions">
          {helpToggle}
          {onDefer !== undefined ? (
            <button type="button" className="sheet__footer-secondary" onClick={onDefer}>
              Set up later
            </button>
          ) : null}
        </div>
      </header>
      <div className="setup-wizard__body">{body}</div>
    </section>
  );
}

// --- Providers ----------------------------------------------------------------

interface ProvidersStepProps {
  providers: readonly ProviderReadiness[];
  helpCollapsed: boolean;
  onCopy(command: string, providerName: string): void;
}

function ProvidersStep({ providers, helpCollapsed, onCopy }: ProvidersStepProps) {
  return (
    <div className="setup-step" aria-labelledby="setup-step-providers">
      <h2 id="setup-step-providers" className="setup-step__title" tabIndex={-1}>
        Connect a provider
      </h2>
      {!helpCollapsed ? (
        <p className="setup-step__help">
          Agentico checks provider CLIs on the connected server. Run the commands in a terminal on
          that server, using the same account and environment as Agentico, then check again.
        </p>
      ) : null}
      {providers.length === 0 ? (
        <p className="setup-step__empty">
          The server reported no providers, so there is nothing to sign in to yet. Check the
          server&rsquo;s provider configuration, then check again.
        </p>
      ) : (
        <ul className="provider-list">
          {providers.map((provider) => (
            <ProviderRow key={provider.name} provider={provider} onCopy={onCopy} />
          ))}
        </ul>
      )}
    </div>
  );
}

interface ProviderRowProps {
  provider: ProviderReadiness;
  onCopy(command: string, providerName: string): void;
}

function ProviderRow({ provider, onCopy }: ProviderRowProps) {
  const issue = provider.issue;
  const remedy = providerRemedyCommand(provider);
  const executable = providerExecutableLabel(provider);
  const authentication = providerAuthenticationLabel(provider);
  return (
    <li className="provider-row" data-ready={provider.ready}>
      <div className="provider-row__head">
        <span className="provider-row__name">{provider.name}</span>
        <span className="provider-row__state" data-ready={provider.ready}>
          <span aria-hidden="true">{provider.ready ? '●' : '✕'}</span>{' '}
          {providerStateLabel(provider)}
        </span>
      </div>
      <dl className="provider-row__facts">
        <div className="provider-row__fact">
          <dt>Executable</dt>
          <dd>{executable}</dd>
        </div>
        <div className="provider-row__fact">
          <dt>Version</dt>
          <dd>{provider.version ?? '—'}</dd>
        </div>
        <div className="provider-row__fact">
          <dt>Authentication</dt>
          <dd>{authentication}</dd>
        </div>
        {provider.endpointReachable !== undefined ? (
          <div className="provider-row__fact">
            <dt>Endpoint</dt>
            <dd>{provider.endpointReachable ? 'reachable' : 'unreachable'}</dd>
          </div>
        ) : null}
      </dl>
      {issue !== undefined ? (
        <>
          {/* The readiness issue is the canonical error; its remediation
           * hint is the install/upgrade/auth command. The Copy control is a
           * sibling of the surface so the command stays copyable. */}
          <ErrorSurface error={issue} variant="compact" />
          {remedy !== undefined ? (
            <button
              type="button"
              className="provider-row__copy"
              aria-label={`Copy the ${provider.name} command`}
              onClick={() => onCopy(remedy, provider.name)}
            >
              Copy
            </button>
          ) : null}
        </>
      ) : null}
      {/* Advisory: an unreachable endpoint never blocks readiness. */}
      {provider.warning !== undefined ? (
        <ErrorSurface error={provider.warning} variant="compact" />
      ) : null}
    </li>
  );
}

// --- Models ---------------------------------------------------------------------

interface StepWithSnapshotProps {
  snapshot: RuntimeReadinessSnapshot;
  helpCollapsed: boolean;
  onCopy(command: string, providerName: string): void;
}

function ModelsStep({ snapshot, helpCollapsed, onCopy }: StepWithSnapshotProps) {
  const models = snapshot.models;
  const issue = models.issue;
  const remedy = issue?.remediation?.hint;
  return (
    <div className="setup-step" aria-labelledby="setup-step-models">
      <h2 id="setup-step-models" className="setup-step__title" tabIndex={-1}>
        Model availability
      </h2>
      {!helpCollapsed ? (
        <p className="setup-step__help">
          Models are discovered from your authenticated providers by the runtime. If none are
          available yet, finish the provider sign-in in your terminal and check again.
        </p>
      ) : null}
      {models.available && models.models !== undefined && models.models.length > 0 ? (
        <ul className="model-list">
          {models.models.map((model) => (
            <li key={model} className="model-list__item">
              {model}
            </li>
          ))}
        </ul>
      ) : issue !== undefined ? (
        // An unavailable models gate renders its canonical issue through the
        // same compact surface as a provider row; only the no-issue case is
        // an empty state.
        <>
          <ErrorSurface error={issue} variant="compact" />
          {remedy !== undefined ? (
            <button
              type="button"
              className="provider-row__copy"
              aria-label="Copy the models command"
              onClick={() => onCopy(remedy, 'models')}
            >
              Copy
            </button>
          ) : null}
        </>
      ) : models.available ? (
        <p className="setup-step__empty">
          Models are available, but the server did not list them by name.
        </p>
      ) : (
        <p className="setup-step__empty">
          No models are available yet: the server has not discovered any from your ready providers.
        </p>
      )}
    </div>
  );
}

// --- Shared pieces ---------------------------------------------------------------

/**
 * One request at a time: while a check runs the button stays focusable with
 * its steady label, marked busy and unavailable, and a repeat press is a
 * no-op (the shared check ignores it too).
 */
function CheckAgainButton({
  refreshing,
  onCheckAgain,
}: {
  refreshing: boolean;
  onCheckAgain(): void;
}) {
  // Pinned to the bottom of whichever surface scrolls (page or sheet), so a
  // long provider list never pushes the recheck out of reach.
  return (
    <div className="setup-wizard__recheck">
      <button
        type="button"
        className="setup-wizard__action"
        aria-busy={refreshing || undefined}
        aria-disabled={refreshing || undefined}
        onClick={() => {
          if (!refreshing) onCheckAgain();
        }}
      >
        Check again
      </button>
    </div>
  );
}

// --- Finish -----------------------------------------------------------------------

const SETTLED_STEP_CODES: ReadonlySet<string> = new Set([
  'missing_executable',
  'unsupported_version',
  'unauthenticated',
  'models_unavailable',
  'invalid_configuration',
]);

/**
 * Providers and models pass, yet the server is not ready: say what remains —
 * the configuration issue shown above, or the server's own outstanding
 * issues — and offer one more check. A complete snapshot never reaches this
 * step: the gate proceeds at once.
 */
function FinishStep({
  snapshot,
  configurationIssue,
}: {
  snapshot: RuntimeReadinessSnapshot;
  configurationIssue: ReadinessIssue | null;
}) {
  // Other providers' gaps no longer block (one ready provider suffices), and
  // advisories never do: only what still keeps the server unready remains.
  const remaining = snapshot.issues.filter(
    (issue) => !SETTLED_STEP_CODES.has(issue.code) && issue.class !== 'warning',
  );
  return (
    <div className="setup-step" aria-labelledby="setup-step-ready">
      <h2 id="setup-step-ready" className="setup-step__title" tabIndex={-1}>
        Almost there
      </h2>
      <p className="setup-step__help">
        {configurationIssue !== null
          ? 'A provider and models are ready. The configuration issue above still keeps the server from creating features: apply its remedy, then check again.'
          : remaining.length > 0
            ? 'A provider and models are ready. The server still reports the issues below; resolve them, then check again.'
            : 'A provider and models are ready, but the server does not report itself ready to create features yet. Check again in a moment.'}
      </p>
      {configurationIssue === null
        ? remaining.map((issue, index) => (
            <ErrorSurface key={`${issue.code}-${index}`} error={issue} variant="compact" />
          ))
        : null}
    </div>
  );
}
