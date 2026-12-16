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
 * Deterministic Phase 18 scenes: the connection shell following an attempt,
 * the startup picker with duplicate names, a failed link launch, a failed
 * switch, an automatic restart in progress and a lost remote whose re-probe
 * stopped. `variant` picks the fixture; the window.agentico overrides make
 * every state reproducible without a gateway.
 */
import React from 'react';
import { ConnectionShell } from '../../../src/renderer/src/components/ConnectionShell';
import { buildCanonicalError } from '../../../src/shared/errors';
import type { ConnectionState, ServerListSnapshot } from '../../../src/shared/ipc';

const ALPHA = {
  serverKey: 'a1f4c09b2e7d4410',
  kind: 'local' as const,
  name: 'alpha',
  runtimeDir: '/Users/dev/.agentico/alpha',
};
const BETA = {
  serverKey: 'b7e2d1c0f3a94b21',
  kind: 'remote' as const,
  name: 'beta',
  health: 'healthy' as const,
};
const BUILD_BOX = {
  serverKey: 'c03d9e4ab1f2c7e8',
  kind: 'remote' as const,
  name: 'build-box',
  health: 'unreachable' as const,
};

function connectionVariant(): string {
  return new URLSearchParams(window.location.search).get('variant') ?? 'connecting';
}

function connectionState(variant: string): ConnectionState {
  switch (variant) {
    case 'choose':
      return {
        status: 'awaiting-server-choice',
        stage: 'connect',
        detail: 'Several Agentico servers are running. Choose one to continue.',
        ownership: 'none',
        candidates: [
          {
            serverKey: 'd1e2f3a4b5c6d7e8',
            kind: 'local',
            name: 'agentico',
            runtimeDir: '/opt/agentico/runtime',
          },
          {
            serverKey: 'd1e9a0b4c5d6e7f8',
            kind: 'local',
            name: 'agentico',
            runtimeDir: '/Users/dev/src/agentico/.runtime',
          },
          ALPHA,
        ],
      };
    case 'link-failed':
      return {
        status: 'error',
        stage: 'connect',
        detail: 'The server in the launch link could not be reached.',
        ownership: 'none',
        target: BUILD_BOX,
        startupLink: true,
        error: buildCanonicalError('E_REMOTE_UNREACHABLE'),
      };
    case 'switch-failed':
      return {
        status: 'error',
        stage: 'authenticate',
        detail: 'beta rejected the stored token.',
        ownership: 'none',
        target: BETA,
        switchContext: { attempted: BETA, previous: ALPHA },
        error: buildCanonicalError('E_REMOTE_STORED_TOKEN_REJECTED'),
      };
    case 'crash-scheduled':
      return {
        status: 'crashed',
        stage: 'connect',
        detail: 'The app-managed runtime exited. Restarting it.',
        ownership: 'app-owned',
        target: { ...ALPHA, name: null },
        retryScope: 'discovery',
        recovery: { owner: 'app-managed', state: 'scheduled', attempt: 2, limit: 3 },
        error: buildCanonicalError('E_SERVER_CRASHED', {
          params: { outcome: 'exited with code 1' },
        }),
      };
    case 'remote-lost':
      return {
        status: 'error',
        stage: 'connect',
        detail: 'beta stopped responding.',
        ownership: 'external',
        target: BETA,
        retryScope: 'remote',
        recovery: { owner: 'remote', state: 'exhausted', attempt: 9 },
        error: buildCanonicalError('E_REMOTE_SERVER_LOST'),
      };
    default:
      return {
        status: 'connecting',
        stage: 'authenticate',
        detail: 'Authenticating with build-box.',
        ownership: 'external',
        target: { ...BUILD_BOX, health: 'healthy' },
      };
  }
}

function serverList(): ServerListSnapshot {
  return {
    rows: [
      { ...ALPHA, current: false, health: 'healthy' },
      { ...BETA, current: false },
      { ...BUILD_BOX, current: false },
      {
        serverKey: 'e5a7c2d9f0b1e3a4',
        kind: 'remote',
        name: null,
        current: false,
        health: 'probing',
      },
    ],
    bundled: { serverKey: ALPHA.serverKey, runtimeDir: ALPHA.runtimeDir, running: true },
  };
}

export function installConnectionFixture(): void {
  const state = connectionState(connectionVariant());
  const api = window.agentico as unknown as Record<string, unknown>;
  // Actions keep the captured state: the scenes show layout, not the outcome.
  const hold = () => new Promise<ConnectionState>(() => {});
  api['getConnectionStatus'] = () => Promise.resolve(state);
  api['retryConnection'] = hold;
  api['switchConnectionServer'] = hold;
  api['chooseConnectionServer'] = hold;
  api['startLocalRuntime'] = hold;
  api['listServers'] = () => Promise.resolve(serverList());
  api['probeServers'] = () => Promise.resolve(serverList());
}

export function ConnectionScene() {
  return (
    <div className="app-frame">
      <ConnectionShell />
    </div>
  );
}
