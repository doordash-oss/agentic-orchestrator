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
 * Settings › Providers: the connected server's provider readiness with a
 * Recheck beside each provider. A recheck also returns a fresh model
 * catalogue, which the host keeps for the Workspace defaults pane.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, ModelCatalogue, ReadinessSnapshot } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { SettingsPaneFrame } from './SettingsPaneFrame';
import { useSettingsConnection, useSettingsTarget } from './settingsTarget';

export interface ProvidersPaneProps {
  /** Receives the catalogue a recheck returned, for the model pickers elsewhere. */
  onCatalogueRefreshed?: (catalogue: ModelCatalogue) => void;
}

export function ProvidersPane({ onCatalogueRefreshed }: ProvidersPaneProps) {
  const connection = useSettingsConnection();
  const target = useSettingsTarget();
  const [readiness, setReadiness] = useState<ReadinessSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [refreshingProviders, setRefreshingProviders] = useState<Set<string>>(() => new Set());
  const request = useRef(0);

  const refresh = useCallback(() => {
    const id = ++request.current;
    setLoading(true);
    void window.agentico
      .getReadiness()
      .then((snap) => {
        if (id !== request.current) return;
        setReadiness(snap);
        setError(null);
      })
      .catch((e: unknown) => {
        if (id === request.current) setError(parseIpcError(e));
      })
      .finally(() => {
        if (id === request.current) setLoading(false);
      });
  }, []);

  const runtimeReady = connection.status === 'ready';
  useEffect(() => {
    setReadiness(null);
    setError(null);
    if (runtimeReady) refresh();
    else setLoading(false);
    return () => {
      request.current += 1;
    };
  }, [runtimeReady, connection.serverKey, refresh]);

  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (
          event.type === 'invalidated' &&
          (event.kind === 'resync' || event.kind.startsWith('config'))
        ) {
          refresh();
        }
      }),
    [refresh],
  );

  const handleRecheckProvider = useCallback(
    async (provider: string) => {
      try {
        setRefreshingProviders((current) => new Set(current).add(provider));
        const result = await window.agentico.refreshProviderModels(provider);
        setReadiness(result.readiness);
        onCatalogueRefreshed?.(result.catalogue);
        setError(null);
      } catch (e: unknown) {
        setError(parseIpcError(e));
      } finally {
        setRefreshingProviders((current) => {
          const next = new Set(current);
          next.delete(provider);
          return next;
        });
      }
    },
    [onCatalogueRefreshed],
  );

  const providers = readiness?.providers ?? [];

  return (
    <SettingsPaneFrame
      pane="providers"
      target={target}
      description="Provider readiness determines which workflow actions are available. Recheck a provider to refresh its readiness and available models."
    >
      {error !== null ? (
        <ErrorSurface error={error} variant="compact" localAction={retryAction(refresh)} />
      ) : null}
      <section className="settings-panel__section" aria-label="Provider readiness">
        {readiness === null && loading ? (
          <p className="settings-panel__provider-empty" role="status">
            Loading providers…
          </p>
        ) : providers.length === 0 ? (
          <p className="settings-panel__provider-empty">No providers registered.</p>
        ) : (
          <ul className="settings-panel__providers">
            {providers.map((p) => (
              <li
                key={p.name}
                className={`settings-panel__provider ${p.ready ? '' : 'is-degraded'}`}
                data-ready={p.ready}
              >
                <div className="settings-panel__provider-header">
                  <span className="settings-panel__provider-name">{p.name}</span>
                  <span
                    className={`settings-panel__provider-status ${p.ready ? 'is-ready' : 'is-degraded'}`}
                  >
                    {p.ready ? 'Ready' : 'Not ready'}
                  </span>
                </div>
                {!p.ready && p.issue && (
                  // The degraded provider's issue renders through the same
                  // compact surface as the wizard's provider rows, with
                  // Recheck as the surface's local action. Ready rows (no
                  // surface) keep the standalone row button.
                  <ErrorSurface
                    error={p.issue}
                    variant="compact"
                    localAction={
                      refreshingProviders.has(p.name)
                        ? { label: 'Recheck', disabledReason: 'Rechecking…' }
                        : { label: 'Recheck', onAction: () => void handleRecheckProvider(p.name) }
                    }
                  />
                )}
                {p.warning && (
                  // Advisory endpoint warning (e.g. VPN down): the provider
                  // stays ready, but its sessions will fail to connect.
                  <ErrorSurface error={p.warning} variant="compact" />
                )}
                {p.installed && p.version && (
                  <p className="settings-panel__provider-version">v{p.version}</p>
                )}
                {(p.ready || !p.issue) && (
                  <button
                    type="button"
                    className="setup-wizard__action"
                    onClick={() => void handleRecheckProvider(p.name)}
                    disabled={refreshingProviders.has(p.name)}
                  >
                    {refreshingProviders.has(p.name) ? 'Rechecking…' : 'Recheck'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </SettingsPaneFrame>
  );
}
