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
 * What a Stop affects and whether that changed under the reader: the live
 * sessions of the current run, each named so two alike can be told apart,
 * and the set difference against the list the reader last consented to.
 */
import { featureCommandViews, type FeatureCommandView } from '../../../../shared/commands';
import type { FeatureSnapshot, SessionSummary } from '../../../../shared/ipc';
import { featureCommandContextOf, featureCommandOwnerOf } from '../featureCommands';
import type { ConsequenceEntry } from './OperationSheet';

function humanize(value: string): string {
  const spaced = value.replace(/[_-]+/g, ' ').trim();
  return spaced.length === 0 ? value : spaced[0]!.toUpperCase() + spaced.slice(1);
}

/**
 * Ledger entries for live sessions: the label first, then phase, repository
 * or kind; a short id only when two entries would otherwise read the same.
 * `previous` marks arrivals; departures are appended struck through.
 */
export function stopSessionEntries(
  sessions: readonly SessionSummary[],
  previous: readonly SessionSummary[] | null = null,
): ConsequenceEntry[] {
  const describe = (session: SessionSummary) => {
    const primary = session.label ?? humanize(session.kind);
    return {
      primary,
      // Never repeat the label (a "Phase" session is not "Inquire · Phase").
      secondary: [humanize(session.phase), session.repo, humanize(session.kind)]
        .filter((part): part is string => part !== undefined && part !== '')
        .filter((part) => part.toLowerCase() !== primary.toLowerCase())
        .filter((part, index, all) => all.indexOf(part) === index)
        .join(' · '),
    };
  };
  const before = new Set(previous?.map((session) => session.id) ?? []);
  const now = new Set(sessions.map((session) => session.id));
  const departed = previous === null ? [] : previous.filter((session) => !now.has(session.id));
  const rows = [
    ...sessions.map((session) => ({
      session,
      mark: previous !== null && !before.has(session.id) ? ('added' as const) : undefined,
    })),
    ...departed.map((session) => ({ session, mark: 'removed' as const })),
  ];
  const signatures = rows.map(({ session }) => {
    const { primary, secondary } = describe(session);
    return `${primary}\u0000${secondary}`;
  });
  return rows.map(({ session, mark }, index) => {
    const { primary, secondary } = describe(session);
    const ambiguous = signatures.filter((signature) => signature === signatures[index]).length > 1;
    const detail = ambiguous ? `${secondary} · ${session.id.slice(0, 8)}` : secondary;
    return {
      key: session.id,
      primary,
      ...(detail === '' ? {} : { secondary: detail }),
      ...(mark === undefined ? {} : { mark }),
    };
  });
}

/** True when the set of sessions differs, even at the same count. */
export function membershipChanged(
  previous: readonly SessionSummary[],
  next: readonly SessionSummary[],
): boolean {
  if (previous.length !== next.length) return true;
  const ids = new Set(previous.map((session) => session.id));
  return next.some((session) => !ids.has(session.id));
}

/** The visible owner's verb as every entry point presents it. */
export function commandFor(
  snapshot: FeatureSnapshot,
  id: FeatureCommandView['id'],
): FeatureCommandView | undefined {
  return featureCommandViews(snapshot.actions, featureCommandOwnerOf(snapshot), {
    hasSelection: true,
  }).find((view) => view.id === id);
}

export type OwnerCheck = { ok: true } | { ok: false; reason: string };

/**
 * Rechecks that a fresh snapshot still matches the target the confirmation
 * was opened for and that the verb still has the effect it promised. The
 * open confirmation is never retargeted: any difference refuses.
 */
export function recheckOwner(
  serverKey: string,
  openedContext: string,
  snapshot: FeatureSnapshot,
  id: FeatureCommandView['id'],
  effect: string,
): OwnerCheck {
  if (featureCommandContextOf(serverKey, snapshot) !== openedContext) {
    return {
      ok: false,
      reason:
        'The feature changed since this opened — its run, pass or schedule is different. Close and review it again.',
    };
  }
  const command = commandFor(snapshot, id);
  if (command === undefined || command.effect !== effect) {
    return {
      ok: false,
      reason: 'This action now has a different effect. Close and choose it again.',
    };
  }
  if (!command.enabled) {
    return { ok: false, reason: command.reason ?? 'This action is no longer available.' };
  }
  return { ok: true };
}
