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
 * The one place a delivery dialog is mounted for a feature, whichever entry
 * point chose it: the summary, the compact Delivery menu, the palette, the
 * native Feature menu, the inspector or a repository error card. Each opens
 * with the owner context and effect the reader saw when choosing, so a later
 * change is reviewed again rather than silently retargeted.
 */
import type { FeatureSnapshot } from '../../../../shared/ipc';
import type { DeliveryVerb } from './deliveryRepos';
import type { DeliveredOutcome } from './deliverySheet';
import { PublishSheet } from './PublishSheet';
import { MergeSheet } from './MergeSheet';
import { MarkDoneSheet } from './MarkDoneSheet';
import { CleanupSheet } from './CleanupSheet';

export interface DeliveryDialogState {
  verb: DeliveryVerb;
  /** `featureCommandContextOf` when chosen. */
  context: string;
  /** The verb model's effect when chosen; null for a single-repository retry. */
  effect: string | null;
  /** Publish only: review and retry exactly this repository. */
  retryRepo?: string;
  /** A per-open key so reopening always starts a fresh review. */
  key: number;
}

export function DeliveryDialogs({
  dialog,
  serverKey,
  snapshot,
  rebaseAvailable,
  onStartRebase,
  onDismiss,
  onDelivered,
  onRefresh,
}: {
  dialog: DeliveryDialogState | null;
  serverKey: string;
  snapshot: FeatureSnapshot;
  rebaseAvailable: boolean;
  onStartRebase(): void;
  onDismiss(): void;
  onDelivered(outcome: DeliveredOutcome): void;
  onRefresh(): Promise<void>;
}) {
  if (dialog === null) return null;
  const common = {
    key: dialog.key,
    serverKey,
    snapshot,
    openedContext: dialog.context,
    openedEffect: dialog.effect,
    onDismiss,
    onDelivered,
    onRefresh,
  };
  switch (dialog.verb) {
    case 'publish':
      return (
        <PublishSheet
          {...common}
          {...(dialog.retryRepo === undefined ? {} : { target: { repo: dialog.retryRepo } })}
        />
      );
    case 'merge':
      return (
        <MergeSheet {...common} rebaseAvailable={rebaseAvailable} onStartRebase={onStartRebase} />
      );
    case 'mark-done':
      return <MarkDoneSheet {...common} />;
    case 'cleanup':
      return <CleanupSheet {...common} />;
  }
}
