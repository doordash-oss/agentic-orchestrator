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
 * The one availability rule for Publish, Merge, Mark done and Clean up.
 *
 * Every entry point — the summary, the compact menu, the palette, the native
 * Feature menu, the inspector and repository error cards — reads these
 * models, so they agree on the label, whether the verb can run and the first
 * reason it cannot. The feature command (server catalogue plus the window's
 * gates) is consulted first: no amount of repository eligibility can enable a
 * command the server or a gate holds. The preflight then narrows it, and a
 * Publish that timed out in this app process locks publishing last.
 */
import type { CompletionPreflightResult } from '../../../../shared/ipc';
import type { FeatureCommandId, FeatureCommandView } from '../../../../shared/commands';
import {
  DELIVERY_VERBS,
  mergeTargets,
  publishTargets,
  type DeliveryVerb,
  type RepoDelivery,
} from './deliveryRepos';

export const PUBLISH_LOCKED_REASON =
  'Publish may still be running. Quit and reopen Agentico before publishing again.';
export const PREFLIGHT_UNAVAILABLE_REASON =
  'Delivery status could not be read. Refresh to check what can be delivered.';
export const PREFLIGHT_LOADING_REASON = 'Checking what can be delivered…';

export interface DeliveryVerbModel {
  verb: DeliveryVerb;
  commandId: FeatureCommandId;
  /** The same label on every entry point. */
  label: string;
  /** The effect the label promises; a delayed click carries it. */
  effect: string;
  enabled: boolean;
  /** First reason it cannot run, in the order the reader can act on. */
  reason?: string;
  /** The single eligible next move, in Publish → Merge → Mark done → Clean up order. */
  primary: boolean;
  /**
   * Work this verb would deliver exists even though the verb is held — for
   * example updates left after Done. The summary keeps that work visible
   * beside the reason.
   */
  pendingWork: boolean;
}

const COMMAND_ID: Readonly<Record<DeliveryVerb, FeatureCommandId>> = {
  publish: 'feature.publish',
  merge: 'feature.merge',
  'mark-done': 'feature.mark-done',
  cleanup: 'feature.cleanup',
};

export interface DeliveryGateInput {
  /** The window's command views for the visible owner (catalogue + gates). */
  commands: readonly FeatureCommandView[] | null;
  preflight: CompletionPreflightResult | null;
  /** Classified repositories (see `classifyRepos`). */
  repos: readonly RepoDelivery[];
  preflightState: 'loading' | 'ready' | 'failed';
  publishLocked: boolean;
}

export function deliveryVerbModels(input: DeliveryGateInput): DeliveryVerbModel[] {
  const { newPullRequests, updates } = publishTargets(input.repos);
  const merges = mergeTargets(input.repos);
  const firstMerges = merges.filter((repo) => repo.state === 'ready-merge');
  const models = DELIVERY_VERBS.map((verb): DeliveryVerbModel => {
    const command = input.commands?.find((view) => view.id === COMMAND_ID[verb]);
    const presentation = labelOf(verb, {
      newPullRequests: newPullRequests.length,
      updates: updates.length,
      firstMerges: firstMerges.length,
      merges: merges.length,
    });
    const pendingWork =
      verb === 'publish'
        ? newPullRequests.length + updates.length > 0
        : verb === 'merge'
          ? merges.length > 0
          : false;
    const base = {
      verb,
      commandId: COMMAND_ID[verb],
      label: presentation.label,
      effect: presentation.effect,
      primary: false,
      pendingWork,
    };
    // 1. The feature command: the catalogue and the window's own gates.
    if (command === undefined) {
      return { ...base, enabled: false, reason: 'This feature is still loading.' };
    }
    if (!command.enabled) {
      return { ...base, enabled: false, reason: command.reason ?? 'Action is not available.' };
    }
    // 2. The preflight: never enable from a read that has not arrived or failed.
    if (input.preflightState !== 'ready' || input.preflight === null) {
      return {
        ...base,
        enabled: false,
        reason:
          input.preflightState === 'failed'
            ? PREFLIGHT_UNAVAILABLE_REASON
            : PREFLIGHT_LOADING_REASON,
      };
    }
    const preflightReason = preflightBlock(verb, input.preflight, {
      publish: newPullRequests.length + updates.length,
      merge: merges.length,
    });
    if (preflightReason !== undefined) {
      return { ...base, enabled: false, reason: preflightReason };
    }
    // 3. A timed-out Publish in this app process.
    if (verb === 'publish' && input.publishLocked) {
      return { ...base, enabled: false, reason: PUBLISH_LOCKED_REASON };
    }
    return { ...base, enabled: true };
  });
  const primary = models.find((model) => model.enabled);
  if (primary !== undefined) primary.primary = true;
  return models;
}

function labelOf(
  verb: DeliveryVerb,
  counts: { newPullRequests: number; updates: number; firstMerges: number; merges: number },
): { label: string; effect: string } {
  switch (verb) {
    case 'publish':
      return counts.newPullRequests === 0 && counts.updates > 0
        ? { label: 'Publish updates', effect: 'publish:updates' }
        : { label: 'Publish', effect: 'publish:publish' };
    case 'merge':
      return counts.firstMerges === 0 && counts.merges > 0
        ? { label: 'Merge updates', effect: 'merge:updates' }
        : { label: 'Merge', effect: 'merge:merge' };
    case 'mark-done':
      return { label: 'Mark done', effect: 'mark-done' };
    case 'cleanup':
      return { label: 'Clean up', effect: 'cleanup' };
  }
}

function preflightBlock(
  verb: DeliveryVerb,
  preflight: CompletionPreflightResult,
  counts: { publish: number; merge: number },
): string | undefined {
  switch (verb) {
    case 'publish':
      return counts.publish > 0 ? undefined : 'No repository has work to publish.';
    case 'merge':
      return counts.merge > 0 ? undefined : 'No repository has work to merge.';
    case 'mark-done':
      return preflight.canMarkDone
        ? undefined
        : sentence(preflight.markDoneBlocker ?? 'Mark done is not available.');
    case 'cleanup':
      return undefined;
  }
}

function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/**
 * The window's command views with the delivery verbs replaced by their gated
 * models, so the palette and native menu show exactly what the page shows.
 */
export function withDeliveryCommands(
  commands: readonly FeatureCommandView[] | null,
  models: readonly DeliveryVerbModel[] | null,
): FeatureCommandView[] | null {
  if (commands === null) return null;
  if (models === null) return [...commands];
  return commands.map((view) => {
    const model = models.find((candidate) => candidate.commandId === view.id);
    if (model === undefined) return view;
    const { reason: _reason, ...rest } = view;
    return {
      ...rest,
      label: model.label,
      effect: model.effect,
      enabled: model.enabled,
      ...(model.reason === undefined ? {} : { reason: model.reason }),
    };
  });
}
