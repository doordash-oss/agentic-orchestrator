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
 * Setup's readiness language for one provider, shared by the setup wizard
 * and Settings › Providers so both say the same thing about the same row.
 * Authentication is reported only as far as readiness evidences it: the
 * server never names an account, so neither does the app.
 */
import type { ProviderReadiness } from '../../../../shared/ipc';

/** "installed" or "not found": whether the server found the provider's CLI. */
export function providerExecutableLabel(provider: ProviderReadiness): string {
  return provider.installed ? 'installed' : 'not found';
}

/**
 * "signed in" only when the provider is ready, "not signed in" only when the
 * server says so; anything else is unknown ("—").
 */
export function providerAuthenticationLabel(provider: ProviderReadiness): string {
  if (!provider.installed) return '—';
  if (provider.issue?.code === 'unauthenticated') return 'not signed in';
  return provider.ready ? 'signed in' : '—';
}

/** The headline state setup shows beside the provider name. */
export function providerStateLabel(provider: ProviderReadiness): string {
  return provider.ready ? 'Ready' : 'Needs attention';
}

/** The install, upgrade or sign-in command the blocking issue offers, if any. */
export function providerRemedyCommand(provider: ProviderReadiness): string | undefined {
  return provider.issue?.remediation?.hint;
}
