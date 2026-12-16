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
 * Deterministic Phase 18 setup scenes the packaged journeys cannot reach on
 * demand: a remote host with many providers and long commands, the models
 * step, and the sheet over a configuration remedy. `variant` picks the
 * fixture; Check again is held pending so the busy state can be captured.
 */
import React, { useState } from 'react';
import { SetupWizard } from '../../../src/renderer/src/components/wizard/SetupWizard';
import type { CanonicalError } from '../../../src/shared/errors';
import type { RuntimeReadinessSnapshot } from '../../../src/shared/ipc';

function issue(code: string, title: string, summary: string, hint?: string): CanonicalError {
  return {
    code,
    class: 'blocking',
    title,
    summary,
    ...(hint === undefined ? {} : { remediation: { hint } }),
  } as CanonicalError;
}

const LONG_HINT =
  'npm install --global --prefix "$HOME/.local/share/agentico-providers" @openai/codex@latest && codex login --with-api-key';

function snapshot(variant: string): RuntimeReadinessSnapshot {
  const unauth = issue(
    'unauthenticated',
    'Unauthenticated',
    'A provider CLI is installed but its authentication flow has not been completed.',
    'claude auth login',
  );
  const missing = issue(
    'missing_executable',
    'Missing executable',
    'A provider CLI is not installed.',
    LONG_HINT,
  );
  const noModels = issue(
    'models_unavailable',
    'Models unavailable',
    'No usable provider exposes any model.',
    'claude models refresh',
  );
  if (variant === 'models') {
    return {
      ready: false,
      providers: [{ name: 'claude', installed: true, version: '2.99.0', ready: true }],
      models: { available: false, issue: noModels },
      configuration: { valid: true },
      issues: [noModels],
    };
  }
  if (variant === 'sheet-config') {
    const config = issue(
      'invalid_configuration',
      'Invalid configuration',
      'The runtime configuration is unusable.',
      'Fix the configuration and restart the runtime.',
    );
    return {
      ready: false,
      providers: [{ name: 'claude', installed: true, version: '2.99.0', ready: true }],
      models: { available: true, models: ['claude-sonnet', 'claude-opus'] },
      configuration: { valid: false, issue: config },
      issues: [config],
    };
  }
  return {
    ready: false,
    providers: [
      {
        name: 'claude',
        installed: true,
        version: '2.99.0 (Claude Code)',
        ready: false,
        issue: unauth,
      },
      { name: 'codex', installed: false, ready: false, issue: missing },
      { name: 'gemini', installed: false, ready: false, issue: missing },
      { name: 'opencode-enterprise-provider', installed: false, ready: false, issue: missing },
    ],
    models: { available: false, issue: noModels },
    configuration: { valid: true },
    issues: [unauth, missing, noModels],
  };
}

function setupVariant(): string {
  return new URLSearchParams(window.location.search).get('variant') ?? 'providers-remote';
}

export function installSetupFixture(): void {
  const api = window.agentico as unknown as Record<string, unknown>;
  // Check again stays pending: the scene captures the busy state, not a result.
  api['refreshRuntimeReadiness'] = () => new Promise<RuntimeReadinessSnapshot>(() => {});
}

export function SetupScene() {
  const variant = setupVariant();
  const [current, setCurrent] = useState(() => snapshot(variant));
  const remote = variant === 'providers-remote';
  return (
    <div className="app-frame">
      <SetupWizard
        snapshot={current}
        onSnapshot={setCurrent}
        host={variant === 'sheet-config' ? 'sheet' : 'page'}
        checkedAt={Date.UTC(2026, 11, 16, 9, 30)}
        server={
          remote
            ? { kind: 'remote', name: 'build-box-eu-west-shared-runners' }
            : { kind: 'local', name: 'alpha' }
        }
      />
    </div>
  );
}
