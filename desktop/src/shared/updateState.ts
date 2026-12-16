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

import type { UpdateDraftHoldKind, UpdateImpact, UpdateState } from './ipc';

export function canInstallInApp(update: UpdateState | null): boolean {
  return (
    update !== null &&
    update.packageFormat !== 'deb' &&
    update.signatureStatus === 'verified' &&
    (update.status === 'ready' || update.status === 'scheduled')
  );
}

export function hasActiveWork(update: UpdateState | null): boolean {
  return update?.activeWorkSummary !== undefined && update.activeWorkSummary.trim() !== '';
}

export function installWhenIdleLabel({
  scheduling,
  scheduled,
}: {
  scheduling: boolean;
  scheduled: boolean;
}): string {
  if (scheduling) return 'Scheduling…';
  if (scheduled) return 'Scheduled for Idle';
  return 'Install When Idle';
}

/** The desktop target's status word; no state reads as success unless it is. */
export function desktopStatusLabel(update: UpdateState | null): string {
  if (update === null) return 'Unknown';
  switch (update.status) {
    case 'idle':
      return 'Not checked';
    case 'checking':
      return 'Checking…';
    case 'current':
      return 'Up to date';
    case 'available':
      return 'Available';
    case 'downloading':
      return 'Downloading';
    case 'ready':
      return 'Ready';
    case 'scheduled':
      return 'Waiting for idle';
    case 'installing':
      return 'Installing';
    case 'failed':
      return 'Failed';
  }
}

export function desktopStatusTone(update: UpdateState | null): string {
  if (update === null) return 'neutral';
  if (update.status === 'failed') return 'error';
  if (update.status === 'ready' || update.status === 'scheduled' || update.status === 'available') {
    return 'ready';
  }
  if (['checking', 'downloading', 'installing'].includes(update.status)) return 'progress';
  return 'neutral';
}

/** Whole percent of actual transfer progress, or null when the size is unknown. */
export function downloadPercent(update: UpdateState | null): number | null {
  const progress = update?.progress;
  if (progress?.totalBytes === undefined) return null;
  return Math.min(100, Math.floor((progress.downloadedBytes / progress.totalBytes) * 100));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What a desktop restart would touch, in one sentence. */
export function desktopRestartEffect(impact: UpdateImpact | undefined): string {
  switch (impact?.runtime) {
    case 'external':
      return 'Restarting replaces this app only. The external server keeps running, with its work and any accepted server update.';
    case 'background-bundled':
      return 'The bundled runtime still runs behind the external connection. Switch back to it before installing.';
    case 'unknown':
      return 'Agentico could not tell which runtime a restart would affect. Nothing installs until it can.';
    case 'app-owned':
      return 'Restarting replaces this app and the bundled runtime it runs. Server work on other machines is not affected.';
    default:
      return 'Restarting replaces this app. What it would interrupt is checked when an update is ready, before anything installs.';
  }
}

/** Whether a desktop restart would end a live supervisor this app runs. */
export function desktopRestartEndsSupervisor(update: UpdateState | null): boolean {
  // The supervisor copy itself checks the live lifecycle; this only rules out
  // an external server, whose supervisor a desktop restart never touches.
  return update?.impact?.runtime !== 'external';
}

/** The interruption a desktop restart would cause, one line per kind of work. */
export function desktopImpactLines(impact: UpdateImpact | undefined): string[] {
  if (impact === undefined || impact.runtime === 'external') return [];
  if (!impact.verified) return ['Activity could not be read. Retry before installing.'];
  const lines: string[] = [];
  if (impact.workflows > 0) {
    lines.push(
      `${impact.workflows} workflow${impact.workflows === 1 ? '' : 's'} would be asked to stop.`,
    );
  }
  if (impact.supervisor === 'busy') {
    lines.push('The supervisor is starting or running; installing waits for it.');
  } else if (impact.supervisor === 'waiting') {
    lines.push('The supervisor is waiting for your answer; installing ends that request.');
  }
  if (impact.protectedOperations > 0) {
    lines.push(
      `${impact.protectedOperations} repository operation${impact.protectedOperations === 1 ? '' : 's'} must finish first.`,
    );
  }
  return lines;
}

const HOLD_KIND_LABELS: Record<UpdateDraftHoldKind, string> = {
  'supervisor-message': 'Unsent supervisor message',
  'supervisor-queue': 'Queued supervisor messages',
  'attention-answer': 'Unsent answer',
  'creation-form': 'New feature form',
  'configuration-form': 'Unsaved configuration',
  'review-edit': 'Unsaved review edit',
};

export function holdKindLabel(kind: UpdateDraftHoldKind): string {
  return HOLD_KIND_LABELS[kind];
}
