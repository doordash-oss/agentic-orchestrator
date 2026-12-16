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

import type { ServerUpdateState } from './ipc';

const OPERATION_ACTIVE = new Set([
  'downloading',
  'verified',
  'scheduled',
  'draining',
  'restarting',
]);
const CANCELLABLE = new Set(['downloading', 'verified', 'scheduled']);

/** A failed operation the server still holds; it needs cancelling before fresh choices. */
export function serverUpdateRetainedFailure(state: ServerUpdateState | null): boolean {
  return state !== null && state.status === 'failed' && state.method !== undefined;
}

export function serverUpdateStatusLabel(state: ServerUpdateState | null): string {
  if (state === null) return 'Unknown';
  switch (state.status) {
    case 'up_to_date':
      return 'Up to date';
    case 'draining':
      return 'Stopping work';
    case 'restarting':
      return 'Restarting…';
    case 'scheduled':
      return state.scheduledFor === undefined ? 'Waiting for idle' : 'Waiting for window';
    case 'idle':
      return 'Not checked';
    case 'confirmed':
      return confirmedByReceipt(state) ? 'Updated' : 'Finishing';
    case 'failed':
      return state.rolledBack === true ? 'Rolled back' : 'Failed';
    case 'disabled':
      return 'Updates off';
    default:
      return state.status.charAt(0).toUpperCase() + state.status.slice(1);
  }
}

export function serverUpdateTone(state: ServerUpdateState | null): string {
  if (state === null) return 'neutral';
  if (state.status === 'failed') return 'error';
  if (state.status === 'unsupported') return 'attention';
  if (state.status === 'available' || state.status === 'verified' || state.status === 'scheduled') {
    return 'ready';
  }
  if (['checking', 'downloading', 'draining', 'restarting'].includes(state.status)) {
    return 'progress';
  }
  return 'neutral';
}

export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Only a fresh receipt naming the running version confirms health. */
function confirmedByReceipt(state: ServerUpdateState): boolean {
  return state.receipt?.outcome === 'confirmed' && state.receipt.toVersion === state.currentVersion;
}

/** One sentence describing where the server's update stands. */
export function serverUpdateSummary(state: ServerUpdateState | null): string {
  if (state === null) return 'Server update state has not loaded yet.';
  switch (state.status) {
    case 'disabled':
      return 'Updates are turned off by this server’s startup policy. Change the policy where the server is started to check for releases.';
    case 'unsupported':
      return state.remediation ?? 'This installation cannot update itself.';
    case 'idle':
      return 'No release check has run yet.';
    case 'checking':
      return 'Checking GitHub Releases for a newer server.';
    case 'up_to_date':
      return 'The server is running the latest release.';
    case 'available':
      // Policy alone never promises a schedule: only an operation does.
      return state.policy === 'auto'
        ? `Version ${state.latestVersion ?? ''} is available. Automatic policy installs it once the server is idle; nothing is scheduled yet.`
        : `Version ${state.latestVersion ?? ''} is available to install.`;
    case 'downloading':
      return `Downloading and verifying version ${state.targetVersion ?? ''}.`;
    case 'verified':
      return `Version ${state.targetVersion ?? ''} is verified and about to install.`;
    case 'scheduled':
      return state.scheduledFor === undefined
        ? `Version ${state.targetVersion ?? ''} installs as soon as the server is idle. There is no deadline.`
        : `Version ${state.targetVersion ?? ''} installs in the maintenance window after ${formatLocalTime(state.scheduledFor)}, once the server is idle.`;
    case 'draining':
      return 'Stopping work before the server restarts. The install can no longer be cancelled.';
    case 'restarting':
      return 'The server is restarting into the new version. This window reconnects on its own.';
    case 'confirmed':
      return confirmedByReceipt(state)
        ? `The server updated to ${state.currentVersion} and confirmed healthy.`
        : `The server reports version ${state.currentVersion}; its health check has not been confirmed yet.`;
    case 'failed':
      if (state.rolledBack === true) {
        return `Version ${state.receipt?.toVersion ?? state.latestVersion ?? ''} was rolled back. The server stays on ${state.currentVersion} and skips it until a newer release.`;
      }
      return serverUpdateRetainedFailure(state)
        ? 'The last update attempt failed and the server still holds it. Cancel it before choosing again.'
        : 'The last update attempt failed.';
  }
}

export function serverUpdatePolicyLabel(state: ServerUpdateState | null): string {
  if (state === null) return 'Unknown';
  switch (state.policy) {
    case 'auto':
      return 'Installs automatically when idle';
    case 'notify':
      return 'Notify only';
    case 'off':
      return 'Off';
  }
}

export interface ServerUpdateVerbs {
  check: boolean;
  /** Why Check is unavailable while the server's retry deadline holds. */
  checkBlockedReason?: string;
  installWhenIdle: boolean;
  installNow: boolean;
  /** Install now must stop live work first and needs a consent dialog. */
  installNowStopsWork: boolean;
  /** Why Install now is withheld although a release is installable. */
  installNowBlockedReason?: string;
  /** A scheduled idle wait can move to now, after confirmation. */
  moveToNow: boolean;
  cancel: boolean;
  /** Cancelling under automatic policy may skip the release; confirm first. */
  cancelMaySkip: boolean;
}

/**
 * The actions a reading permits. Structured counts from the same snapshot
 * decide: protected repository work and unread activity withhold an
 * immediate install, a suppressed rollback is never installable, and a
 * retry deadline withholds Check.
 */
export function serverUpdateVerbs(
  state: ServerUpdateState | null,
  now: number = Date.now(),
): ServerUpdateVerbs {
  const none: ServerUpdateVerbs = {
    check: false,
    installWhenIdle: false,
    installNow: false,
    installNowStopsWork: false,
    moveToNow: false,
    cancel: false,
    cancelMaySkip: false,
  };
  if (state === null || state.status === 'disabled' || state.status === 'unsupported') return none;
  const retained = serverUpdateRetainedFailure(state);
  const settledFailure = state.status === 'failed' && !retained;
  const retryAt = state.retryNotBefore === undefined ? NaN : Date.parse(state.retryNotBefore);
  const deadline = !Number.isNaN(retryAt) && retryAt > now;
  const checkable =
    ['idle', 'up_to_date', 'available', 'confirmed'].includes(state.status) || settledFailure;
  const newer =
    state.latestVersion !== undefined &&
    state.latestVersion !== state.currentVersion &&
    state.rolledBack !== true;
  const installable = (state.status === 'available' || settledFailure) && newer;
  const activity = state.activity;
  const known = activity !== undefined && !activity.detectionFailed;
  // Held admissions may be stoppable feature work; the server refuses the
  // protected ones itself, so they only call for a stop decision here.
  const protectedWork = known && activity.repository > 0;
  const stoppable =
    known && (activity.features > 0 || activity.supervisorActive || activity.pendingAdmissions > 0);
  const blockedReason = !known
    ? 'Server activity could not be read. Retry to refresh it before installing.'
    : protectedWork
      ? 'Repository operations on the server must finish before an immediate install.'
      : undefined;
  const scheduledIdle = state.status === 'scheduled' && state.method === 'idle';
  return {
    check: checkable && !deadline,
    ...(checkable && deadline
      ? {
          checkBlockedReason: `The server accepts another check after ${formatLocalTime(state.retryNotBefore!)}.`,
        }
      : {}),
    installWhenIdle: installable && state.policy !== 'auto' && known,
    installNow: installable && known && !protectedWork,
    installNowStopsWork: stoppable,
    ...((installable || scheduledIdle) && blockedReason !== undefined
      ? { installNowBlockedReason: blockedReason }
      : {}),
    moveToNow: scheduledIdle && known && !protectedWork,
    cancel: CANCELLABLE.has(state.status) || retained,
    cancelMaySkip: state.policy === 'auto' && (CANCELLABLE.has(state.status) || retained),
  };
}

/** True while an operation is in flight on the server. */
export function serverUpdateOperationActive(state: ServerUpdateState | null): boolean {
  return state !== null && OPERATION_ACTIVE.has(state.status);
}
