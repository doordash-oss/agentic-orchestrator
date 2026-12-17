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
 * The contract between the feature view and each delivery dialog (Publish,
 * Merge, Mark done, Clean up). The feature view owns where focus returns, the
 * single announcement and the step record; a dialog owns its fresh review,
 * consent and the single send.
 */
import type { FeatureSnapshot } from '../../../../shared/ipc';
import type { ConfirmedStep } from './deliverySession';
import type { DeliveryVerb } from './deliveryRepos';

export interface DeliveredOutcome {
  verb: DeliveryVerb;
  /** One sentence, announced once by the feature view ("Published api and web."). */
  message: string;
  step: ConfirmedStep;
}

export interface DeliverySheetProps {
  serverKey: string;
  /** The feature as shown when the verb was chosen; names the target only. */
  snapshot: FeatureSnapshot;
  /** `featureCommandContextOf(serverKey, snapshot)` when the verb was chosen. */
  openedContext: string;
  /** The verb model's effect when chosen (`publish:updates`…); null accepts any. */
  openedEffect: string | null;
  /**
   * Close the view. Before dispatch this cancels and changes nothing; after
   * dispatch it only hides the view — the command keeps running and its
   * outcome still reaches `onDelivered` or the feature's check.
   */
  onDismiss(): void;
  /**
   * A confirmed success whose refresh has been read. The feature view closes
   * the dialog, announces `message` once and focuses the step's record on the
   * delivery summary (or, when the reader is elsewhere, leaves an accessible
   * result there).
   */
  onDelivered(outcome: DeliveredOutcome): void;
  /**
   * Refresh the feature and its delivery status behind the dialog (after a
   * rejection, a partial result or an unknown outcome). Resolves once read;
   * never rejects.
   */
  onRefresh(): Promise<void>;
}
