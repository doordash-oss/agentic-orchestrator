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
 * Settings › Providers: the connected server's provider readiness in setup's
 * words, each row carrying its own blocking issue (with the command to copy),
 * any advisory endpoint warning, and a Recheck.
 *
 * Reads and rechecks are bound to the workspace's server and connection
 * generation. A recheck that returns after a switch or reconnect is dropped;
 * a failed one keeps the last result and says it is the last result, so a
 * row never reads healthy (or empty) on evidence the server did not give.
 * A successful recheck also returns the server's model catalogue, which the
 * host keeps for the Workspace defaults pane; main tells the other window to
 * re-read its readiness and model options.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  CanonicalError,
  ModelCatalogue,
  ProviderReadiness,
  ReadinessSnapshot,
} from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { commandPlaceText } from '../../components/wizard/SetupWizard';
import {
  providerAuthenticationLabel,
  providerExecutableLabel,
  providerRemedyCommand,
  providerStateLabel,
} from '../../components/wizard/providerReadiness';
import { parseIpcError } from '../../wizard/ipcError';
import { FreshnessNote } from './FreshnessNote';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { formatReadTime, settingsWritesAllowed, useSettingsRead } from './settingsFreshness';
import { useTargetBoundRequest, type SettingsTarget } from './settingsTarget';

export interface ProvidersPaneProps {
  /** Receives the catalogue a recheck returned, for the model pickers elsewhere. */
  onCatalogueRefreshed?: (catalogue: ModelCatalogue) => void;
}

/** The invalidation main broadcasts after a recheck; this pane already has the result. */
const OWN_RECHECK_KIND = 'config.providers.rechecked';

/** Who the rows came from, as the freshness line names it. */
function ownerLabel(target: SettingsTarget): string {
  return target.shortId === null ? target.displayName : `${target.displayName} (${target.shortId})`;
}

interface RecheckFailure {
  error: CanonicalError;
  /** When the result still shown was read. */
  readAt: number | null;
}

const loadReadiness = (): Promise<ReadinessSnapshot> => window.agentico.getReadiness();
const isEmptyReadiness = (snapshot: ReadinessSnapshot): boolean => snapshot.providers.length === 0;

export function ProvidersPane({ onCatalogueRefreshed }: ProvidersPaneProps) {
  const read = useSettingsRead('providers', loadReadiness, { isEmpty: isEmptyReadiness });
  const { target, run } = useTargetBoundRequest();
  const { freshness, staleReason, lastRead, refresh, replace } = read;
  // Provider name → token of the recheck running for it.
  const [rechecking, setRechecking] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [failures, setFailures] = useState<ReadonlyMap<string, RecheckFailure>>(() => new Map());
  const [announcement, setAnnouncement] = useState('');
  const recheckToken = useRef(0);
  const catalogueSink = useRef(onCatalogueRefreshed);
  catalogueSink.current = onCatalogueRefreshed;

  // A new owner or connection drops the previous one's progress and errors.
  useEffect(() => {
    setRechecking(new Map());
    setFailures(new Map());
    setAnnouncement('');
  }, [target.serverKey, target.generation]);

  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (event.type !== 'invalidated' || event.kind === OWN_RECHECK_KIND) return;
        if (event.kind === 'resync' || event.kind.startsWith('config')) refresh();
      }),
    [refresh],
  );

  const writesAllowed = settingsWritesAllowed(freshness, target);

  const recheck = useCallback(
    (provider: string) => {
      if (!writesAllowed || rechecking.has(provider)) return;
      const token = ++recheckToken.current;
      const shownReadAt = lastRead?.readAt ?? null;
      setRechecking((current) => new Map(current).set(provider, token));
      setFailures((current) => {
        const next = new Map(current);
        next.delete(provider);
        return next;
      });
      setAnnouncement(`Rechecking ${provider}…`);
      void run(`recheck:${provider}`, () => window.agentico.refreshProviderModels(provider)).then(
        (result) => {
          setRechecking((current) => {
            if (current.get(provider) !== token) return current;
            const next = new Map(current);
            next.delete(provider);
            return next;
          });
          if (result.status === 'current') {
            replace(result.value.readiness);
            catalogueSink.current?.(result.value.catalogue);
            setAnnouncement(`${provider} rechecked.`);
            return;
          }
          if (result.status === 'failed') {
            const error = parseIpcError(result.error);
            // Main discarded a result that outlived its server: nothing to show.
            if (error.code === 'E_SERVER_SWITCHED') {
              setAnnouncement('');
              return;
            }
            setFailures((current) =>
              new Map(current).set(provider, { error, readAt: shownReadAt }),
            );
            setAnnouncement(`Couldn’t recheck ${provider}.`);
          }
        },
      );
    },
    [lastRead?.readAt, rechecking, replace, run, writesAllowed],
  );

  const providers = lastRead?.value.providers ?? [];
  const owner = ownerLabel(target);
  const lost = target.status === 'lost';

  return (
    <SettingsPaneFrame
      pane="providers"
      target={target}
      state={freshness}
      description="Provider readiness decides which workflow actions are available. Recheck a provider after installing, upgrading or signing in to refresh its readiness and the models it offers."
    >
      <FreshnessNote
        freshness={freshness}
        staleReason={staleReason}
        owner={owner}
        readAt={lastRead?.readAt ?? null}
        subject="providers"
        {...(target.status === 'connecting'
          ? {}
          : lost
            ? {
                onRecover: () => void window.agentico.retryConnection().catch(() => undefined),
                recoverLabel: 'Reconnect',
              }
            : { onRecover: refresh })}
      />
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      <section className="settings-providers" aria-label="Provider readiness">
        {lastRead !== null && providers.length === 0 ? (
          <p className="settings-providers__empty">
            The server reported no providers, so there is nothing to sign in to yet. Check the
            server’s provider configuration, then check again.
          </p>
        ) : null}
        {providers.length > 0 ? (
          <ul className="settings-providers__list">
            {providers.map((provider) => (
              <ProviderRow
                key={provider.name}
                provider={provider}
                target={target}
                rechecking={rechecking.has(provider.name)}
                writesAllowed={writesAllowed}
                failure={failures.get(provider.name) ?? null}
                onRecheck={recheck}
              />
            ))}
          </ul>
        ) : null}
      </section>
    </SettingsPaneFrame>
  );
}

interface ProviderRowProps {
  provider: ProviderReadiness;
  target: SettingsTarget;
  rechecking: boolean;
  writesAllowed: boolean;
  failure: RecheckFailure | null;
  onRecheck(provider: string): void;
}

function ProviderRow({
  provider,
  target,
  rechecking,
  writesAllowed,
  failure,
  onRecheck,
}: ProviderRowProps) {
  const id = useId();
  const remedy = providerRemedyCommand(provider);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const unavailable = rechecking || !writesAllowed;

  const copy = (command: string): void => {
    const clipboard: Clipboard | undefined = navigator.clipboard;
    const failed = (): void => setCopyNotice('Copy failed — select the command above to copy it.');
    if (clipboard === undefined) {
      failed();
      return;
    }
    clipboard
      .writeText(command)
      .then(() => setCopyNotice(`Copied the ${provider.name} command.`), failed);
  };

  return (
    <li
      className="settings-provider"
      data-ready={provider.ready}
      aria-labelledby={`${id}-name`}
      aria-busy={rechecking}
    >
      <div className="settings-provider__head">
        <span id={`${id}-name`} className="settings-provider__name">
          {provider.name}
        </span>
        <span className="settings-provider__state" data-ready={provider.ready}>
          {providerStateLabel(provider)}
        </span>
        <button
          type="button"
          className="settings-panel__root-btn settings-provider__recheck"
          // aria-disabled keeps focus on the button through the check.
          aria-disabled={unavailable}
          aria-describedby={`${id}-name`}
          onClick={() => {
            if (!unavailable) onRecheck(provider.name);
          }}
        >
          {rechecking ? 'Rechecking…' : 'Recheck'}
        </button>
      </div>
      <dl className="settings-provider__facts">
        <div>
          <dt>Executable</dt>
          <dd>{providerExecutableLabel(provider)}</dd>
        </div>
        <div>
          <dt>Version</dt>
          <dd>{provider.version ?? '—'}</dd>
        </div>
        <div>
          <dt>Authentication</dt>
          <dd>{providerAuthenticationLabel(provider)}</dd>
        </div>
        {provider.endpointReachable === undefined ? null : (
          <div>
            <dt>Endpoint</dt>
            <dd>{provider.endpointReachable ? 'reachable' : 'unreachable'}</dd>
          </div>
        )}
      </dl>
      {provider.issue === undefined ? null : (
        <div className="settings-provider__issue" role="group" aria-label="Blocking issue">
          <ErrorSurface error={provider.issue} variant="compact" />
          {remedy === undefined ? null : (
            <div className="settings-provider__command">
              <code>{remedy}</code>
              <button
                type="button"
                className="settings-panel__root-btn"
                aria-label={`Copy the ${provider.name} command`}
                onClick={() => copy(remedy)}
              >
                Copy
              </button>
            </div>
          )}
          {remedy === undefined ? null : (
            <p className="settings-provider__hint">
              {commandPlaceText(
                target.kind === null ? null : { kind: target.kind, name: target.displayName },
              )}{' '}
              Then recheck.
            </p>
          )}
          {copyNotice === null ? null : (
            <p className="settings-provider__hint" role="status">
              {copyNotice}
            </p>
          )}
        </div>
      )}
      {provider.warning === undefined ? null : (
        <div className="settings-provider__advisory" role="group" aria-label="Advisory">
          <p className="settings-provider__hint">
            Advisory — this does not block readiness, but sessions may fail to connect.
          </p>
          <ErrorSurface error={provider.warning} variant="compact" />
        </div>
      )}
      {failure === null ? null : (
        <div className="settings-provider__failure" role="group" aria-label="Recheck failed">
          <ErrorSurface error={failure.error} variant="compact" />
          <p className="settings-provider__hint">
            {failure.readAt === null
              ? 'The provider’s state above is still the last result.'
              : `The provider’s state above is still the result read at ${formatReadTime(failure.readAt)}.`}
          </p>
        </div>
      )}
    </li>
  );
}
