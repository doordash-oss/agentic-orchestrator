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
 * presentation (a refresh flag, announcements). Provider remediation is an
 * external flow: the server-supplied CLI command is shown for copying — the
 * app never runs provider auth itself and never sees provider credentials.
 */
import { AgenticoMonogram } from '../icons';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ProviderReadiness, RuntimeReadinessSnapshot } from '../../../../shared/ipc';
import { useNarrowViewport } from '../../hooks';
import { deriveWizardState, type WizardStepId } from '../../wizard/deriveWizardState';
import { parseIpcError } from '../../wizard/ipcError';
import type { CanonicalError } from '../../../../shared/ipc';
import { PhaseRailTrack } from '../../features/PhaseRailRow';
import { stepSegments } from '../../features/phaseRail';
import { ErrorSurface } from '../../components/ErrorSurface';
import { useModalDismiss } from '../useModalDismiss';

const STEP_LABELS: Record<WizardStepId, string> = {
  providers: 'Providers',
  models: 'Models',
  ready: 'Ready',
};

interface SetupWizardProps {
  snapshot: RuntimeReadinessSnapshot;
  /** Receives every fresh authoritative snapshot produced by an action. */
  onSnapshot(next: RuntimeReadinessSnapshot): void;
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
}: SetupWizardProps) {
  const derived = deriveWizardState(snapshot);
  const narrow = useNarrowViewport();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  useModalDismiss(sheetRef, onClose, host === 'sheet');

  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [helpCollapsed, setHelpCollapsed] = useState(false);
  const errorRef = useRef<HTMLDivElement | null>(null);

  // Presentation prefs only; corrupt or missing settings fall back to defaults.
  useEffect(() => {
    let alive = true;
    void window.agentico
      .getSettings()
      .then((settings) => {
        if (alive) setHelpCollapsed(settings.wizard.collapsedHelp);
      })
      .catch(() => {
        // Defaults stand — the wizard never depends on local preferences.
      });
    return () => {
      alive = false;
    };
  }, []);

  // Failed actions move focus to the error region for keyboard/AT users.
  useEffect(() => {
    if (error !== null) {
      errorRef.current?.focus();
    }
  }, [error]);

  const checkAgain = useCallback(() => {
    setRefreshing(true);
    setError(null);
    void window.agentico
      .refreshRuntimeReadiness()
      .then((snapshot) => {
        onSnapshot(snapshot);
        setAnnouncement('Readiness rechecked against the runtime.');
      })
      .catch((err: unknown) => setError(parseIpcError(err)))
      .finally(() => setRefreshing(false));
  }, [onSnapshot]);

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

  const copyCommand = useCallback((command: string, providerName: string) => {
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (clipboard === undefined) {
      setAnnouncement('Copy is unavailable — select the command text manually.');
      return;
    }
    clipboard.writeText(command).then(
      () => setAnnouncement(`Copied the ${providerName} command.`),
      () => setAnnouncement('Copy failed — select the command text manually.'),
    );
  }, []);

  const toggleHelp = useCallback(() => {
    setHelpCollapsed((current) => {
      persistCollapsedHelp(!current);
      return !current;
    });
  }, [persistCollapsedHelp]);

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

      {derived.configurationIssue !== null ? (
        // The invalid-configuration gate is the canonical readiness issue:
        // code, catalog title, summary, and the configuration remedy as the
        // remediation hint all come from the object.
        <ErrorSurface error={derived.configurationIssue} variant="compact" />
      ) : null}

      <p className="setup-wizard__announcement" role="status" aria-live="polite">
        {announcement}
      </p>

      {error !== null ? (
        <ErrorSurface error={error} variant="compact" rootRef={errorRef} rootTabIndex={-1} />
      ) : null}

      {derived.activeStep === 'providers' ? (
        <ProvidersStep
          providers={snapshot.providers}
          helpCollapsed={helpCollapsed}
          refreshing={refreshing}
          onCheckAgain={checkAgain}
          onCopy={copyCommand}
        />
      ) : null}

      {derived.activeStep === 'models' ? (
        <ModelsStep
          snapshot={snapshot}
          helpCollapsed={helpCollapsed}
          refreshing={refreshing}
          onCheckAgain={checkAgain}
          onCopy={copyCommand}
        />
      ) : null}

      {derived.activeStep === 'ready' ? (
        <div className="setup-step">
          <h2 className="setup-step__title">Almost there</h2>
          <p className="setup-step__help">
            Every setup gate is satisfied, but the runtime still reports itself unready. Fix the
            issue above, then check again.
          </p>
          <button
            type="button"
            className="setup-wizard__action"
            onClick={checkAgain}
            disabled={refreshing}
          >
            {refreshing ? 'Checking…' : 'Check again'}
          </button>
        </div>
      ) : null}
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
      className="shell-card setup-wizard"
      aria-label="First-launch setup"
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
  refreshing: boolean;
  onCheckAgain(): void;
  onCopy(command: string, providerName: string): void;
}

function ProvidersStep({
  providers,
  helpCollapsed,
  refreshing,
  onCheckAgain,
  onCopy,
}: ProvidersStepProps) {
  return (
    <div className="setup-step" aria-labelledby="setup-step-providers">
      <h2 id="setup-step-providers" className="setup-step__title">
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
          The runtime reported no providers. Check the runtime configuration, then check again.
        </p>
      ) : (
        <ul className="provider-list">
          {providers.map((provider) => (
            <ProviderRow key={provider.name} provider={provider} onCopy={onCopy} />
          ))}
        </ul>
      )}
      <button
        type="button"
        className="setup-wizard__action"
        onClick={onCheckAgain}
        disabled={refreshing}
      >
        {refreshing ? 'Checking…' : 'Check again'}
      </button>
    </div>
  );
}

interface ProviderRowProps {
  provider: ProviderReadiness;
  onCopy(command: string, providerName: string): void;
}

function ProviderRow({ provider, onCopy }: ProviderRowProps) {
  const issue = provider.issue;
  const remedy = issue?.remediation?.hint;
  const executable = provider.installed ? 'installed' : 'not found';
  const authentication = !provider.installed
    ? '—'
    : issue?.code === 'unauthenticated'
      ? 'not signed in'
      : provider.ready
        ? 'signed in'
        : '—';
  return (
    <li className="provider-row" data-ready={provider.ready}>
      <div className="provider-row__head">
        <span className="provider-row__name">{provider.name}</span>
        <span className="provider-row__state" data-ready={provider.ready}>
          <span aria-hidden="true">{provider.ready ? '●' : '✕'}</span>{' '}
          {provider.ready ? 'Ready' : 'Needs attention'}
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
  refreshing: boolean;
  onCheckAgain(): void;
  onCopy(command: string, providerName: string): void;
}

function ModelsStep({
  snapshot,
  helpCollapsed,
  refreshing,
  onCheckAgain,
  onCopy,
}: StepWithSnapshotProps) {
  const models = snapshot.models;
  const issue = models.issue;
  const remedy = issue?.remediation?.hint;
  return (
    <div className="setup-step" aria-labelledby="setup-step-models">
      <h2 id="setup-step-models" className="setup-step__title">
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
      ) : (
        <p className="setup-step__empty">No models are available yet.</p>
      )}
      <button
        type="button"
        className="setup-wizard__action"
        onClick={onCheckAgain}
        disabled={refreshing}
      >
        {refreshing ? 'Checking…' : 'Check again'}
      </button>
    </div>
  );
}
