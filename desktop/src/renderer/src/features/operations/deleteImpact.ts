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
 * What a Delete removes, built only from fresh reads taken when the sheet
 * opens and again immediately before sending.
 *
 * A child-free feature is summarised from its own snapshot, the session list
 * and the repository inspection; the ordinary absence of a cascade preview
 * never means "no impact". A feature with any active or past pass requires
 * the server's complete deletion preview for this exact parent — anything
 * missing, aimed at another subject or short of the known passes blocks the
 * deletion. Repository warnings name known uncommitted work, distinguish an
 * inspection that could not run and never claim a clean tree.
 */
import type {
  CompletionPreflightResult,
  FeatureActionView,
  FeatureSnapshot,
  SessionSummary,
} from '../../../../shared/ipc';
import { displayPhaseLabel } from '../featureView';
import { isTerminalSessionStatus } from '../liveCohort';
import type { ConsequenceEntry, ConsequenceMark } from './OperationSheet';

/** Category keys the server always ships for a parent cascade preview. */
export const CASCADE_CATEGORY_KEYS = [
  'children',
  'sessions',
  'worktrees',
  'branches',
  'history',
] as const;

/** How many uncommitted paths are listed before the rest go behind a disclosure. */
export const VISIBLE_DIRTY_FILES = 5;

export interface DeleteImpactGroup {
  key: string;
  heading: string;
  rail: 'removed' | 'kept' | 'neutral';
  entries: ConsequenceEntry[];
  /** Text for an explicitly empty group. */
  empty: string;
}

export type RepositoryInspection =
  /** Uncommitted work is known; `files` may be a bounded sample or empty when unlisted. */
  | { kind: 'dirty'; files: readonly string[]; total: number | undefined }
  /** The inspection reported none at that moment — never a promise of cleanliness. */
  | { kind: 'none-reported' }
  | { kind: 'not-inspected'; reason: string };

export interface DeleteRepository {
  name: string;
  branch?: string;
  pendingCommits?: number;
  inspection: RepositoryInspection;
  mark?: ConsequenceMark;
}

export interface DeleteImpact {
  featureId: string;
  featureName: string;
  mode: 'single' | 'cascade';
  /** Passes removed with the feature (cascade only). */
  passCount: number;
  /** Ids of known passes, for admission against conflicting pass operations. */
  passIds: string[];
  groups: DeleteImpactGroup[];
  repositories: DeleteRepository[];
  /** Why deletion is unavailable right now; empty when it may proceed. */
  blockers: string[];
  /** The server's deletion preview is missing, aimed elsewhere or incomplete. */
  projectionProblem: boolean;
  /** The reviewed worktree revision, when the repository inspection produced one. */
  sourceRevision?: string;
}

export interface DeleteReads {
  snapshot: FeatureSnapshot;
  sessions: readonly SessionSummary[];
  /** Null when the repository inspection could not be read. */
  repositories: CompletionPreflightResult | null;
}

function humanize(value: string): string {
  const spaced = value.replace(/[_-]+/g, ' ').trim();
  return spaced.length === 0 ? value : spaced[0]!.toUpperCase() + spaced.slice(1);
}

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** True when the feature has, or ever had, a pass — or is itself one. */
export function hasPassRelationship(snapshot: FeatureSnapshot): boolean {
  return (
    snapshot.parentId !== undefined ||
    snapshot.activeChild !== undefined ||
    (snapshot.childHistory?.length ?? 0) > 0 ||
    (snapshot.childHistoryTotal ?? 0) > 0
  );
}

function deleteActionOf(snapshot: FeatureSnapshot): FeatureActionView | undefined {
  return snapshot.actions.find((action) => action.id === 'delete');
}

/** True when the server offers Delete now with no blocker of its own. */
export function deleteEligible(snapshot: FeatureSnapshot): boolean {
  const action = deleteActionOf(snapshot);
  return action !== undefined && action.enabled && action.disabledReasons.length === 0;
}

function sessionEntries(sessions: readonly SessionSummary[]): ConsequenceEntry[] {
  return sessions.map((session) => ({
    key: `session:${session.id}`,
    primary: session.label ?? humanize(session.kind),
    secondary: [
      `Run ${session.runNumber}`,
      displayPhaseLabel(session.phase),
      session.repo,
      session.id.slice(0, 8),
    ]
      .filter((part): part is string => part !== undefined && part !== '')
      .join(' · '),
  }));
}

/** Distinct keys for repeated server strings, so two equal items stay two rows. */
export function itemEntries(prefix: string, items: readonly string[]): ConsequenceEntry[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const count = (seen.get(item) ?? 0) + 1;
    seen.set(item, count);
    return { key: `${prefix}:${item}:${count}`, primary: item };
  });
}

function recordGroup(snapshot: FeatureSnapshot): DeleteImpactGroup {
  return {
    key: 'record',
    heading: 'Feature record',
    rail: 'removed',
    entries: [
      {
        key: `record:${snapshot.id}`,
        primary: snapshot.name,
        secondary: snapshot.id,
      },
    ],
    empty: 'None',
  };
}

function runGroup(snapshot: FeatureSnapshot): DeleteImpactGroup {
  const runs = snapshot.activeRun;
  return {
    key: 'runs',
    heading: 'Run history',
    rail: 'removed',
    entries:
      runs === 0
        ? []
        : [
            {
              key: `runs:${runs}`,
              primary: runs === 1 ? 'Run 1' : `Runs 1–${runs}`,
              secondary: 'The record of every run of this feature',
            },
          ],
    empty: 'No run has started.',
  };
}

function inputsGroup(snapshot: FeatureSnapshot): DeleteImpactGroup {
  const tasks = snapshot.setup?.tasks;
  return {
    key: 'inputs',
    heading: 'Copied inputs',
    rail: 'removed',
    entries: (tasks ?? [])
      .filter((task) => task.kind === 'image' || task.kind === 'attachment')
      .map((task) => ({
        key: `input:${task.key}`,
        primary: task.label,
        secondary: humanize(task.kind),
      })),
    empty:
      tasks === undefined
        ? 'Unavailable: this feature does not report its copied inputs.'
        : 'No images or attachments were copied.',
  };
}

function singleWorktreeGroups(
  snapshot: FeatureSnapshot,
  repositories: CompletionPreflightResult | null,
): DeleteImpactGroup[] {
  const tasks = snapshot.setup?.tasks ?? [];
  const worktreeTasks = tasks.filter((task) => task.kind === 'worktree');
  const worktrees: ConsequenceEntry[] = snapshot.repos.map((repo) => {
    const task = worktreeTasks.find((candidate) => candidate.repo === repo);
    return {
      key: `worktree:${repo}`,
      primary: repo,
      secondary:
        task === undefined
          ? 'Local worktree not reported; any that exists is removed'
          : task.status === 'done'
            ? 'Local worktree'
            : `Local worktree setup ${humanize(task.status).toLowerCase()}`,
    };
  });
  const branches = new Map<string, string>();
  for (const task of worktreeTasks) {
    if (task.branch !== undefined && task.repo !== undefined) branches.set(task.repo, task.branch);
  }
  for (const repo of repositories?.repos ?? []) {
    if (repo.branch !== undefined && !branches.has(repo.repo)) branches.set(repo.repo, repo.branch);
  }
  const branchesKnown = snapshot.setup !== undefined || repositories !== null;
  return [
    {
      key: 'worktrees',
      heading: 'Local worktrees',
      rail: 'removed',
      entries: worktrees,
      empty: 'No repositories are attached.',
    },
    {
      key: 'branches',
      heading: 'Feature branches',
      rail: 'removed',
      entries: [...branches].map(([repo, branch]) => ({
        key: `branch:${repo}:${branch}`,
        primary: branch,
        secondary: repo,
      })),
      empty: branchesKnown
        ? 'No feature branches are reported.'
        : 'Unavailable: branches could not be read.',
    },
  ];
}

export function repositoryList(
  snapshot: FeatureSnapshot,
  inspection: CompletionPreflightResult | null,
): DeleteRepository[] {
  const names = [...snapshot.repos];
  for (const repo of inspection?.repos ?? []) if (!names.includes(repo.repo)) names.push(repo.repo);
  return names.map((name) => {
    const repo = inspection?.repos.find((candidate) => candidate.repo === name);
    const base = {
      name,
      ...(repo?.branch === undefined ? {} : { branch: repo.branch }),
      ...(repo?.pendingCommits === undefined || repo.pendingCommits === 0
        ? {}
        : { pendingCommits: repo.pendingCommits }),
    };
    if (inspection === null) {
      return {
        ...base,
        inspection: { kind: 'not-inspected', reason: 'The repository check could not be read.' },
      };
    }
    if (repo === undefined || repo.pendingDirty === undefined) {
      return {
        ...base,
        inspection: { kind: 'not-inspected', reason: 'The worktree could not be inspected.' },
      };
    }
    if (repo.pendingDirty) {
      return {
        ...base,
        inspection: {
          kind: 'dirty',
          files: repo.pendingDirtyFiles ?? [],
          total: repo.pendingDirtyFileTotal ?? repo.pendingDirtyFiles?.length,
        },
      };
    }
    return { ...base, inspection: { kind: 'none-reported' } };
  });
}

/** The warning written next to a repository. */
export function repositoryWarning(repository: DeleteRepository): string {
  const commits =
    repository.pendingCommits === undefined
      ? ''
      : ` ${plural(repository.pendingCommits, 'commit')} not yet delivered would also be lost.`;
  switch (repository.inspection.kind) {
    case 'dirty': {
      const total = repository.inspection.total;
      return (
        (total === undefined || total === 0
          ? 'Uncommitted changes would be lost; the files could not be listed.'
          : `${plural(total, 'uncommitted file')} would be lost.`) + commits
      );
    }
    case 'none-reported':
      return (
        'No uncommitted changes were reported when inspected. Anything changed since would be lost.' +
        commits
      );
    case 'not-inspected':
      return `${repository.inspection.reason} Uncommitted work may be lost.${commits}`;
  }
}

function cascadeGroups(
  featureId: string,
  snapshot: FeatureSnapshot,
  preview: NonNullable<FeatureActionView['impactPreview']>,
  blockers: string[],
): { groups: DeleteImpactGroup[]; passCount: number } {
  if (preview.kind !== 'parent_cascade_delete') {
    blockers.push('The server sent a pass discard preview, not a deletion preview for a feature.');
  }
  if (preview.subject.id !== featureId) {
    blockers.push(
      `The deletion preview describes “${preview.subject.name}”, not this feature, so it cannot authorize this deletion.`,
    );
  }
  const byKey = new Map(preview.categories.map((category) => [category.key, category]));
  const missing = CASCADE_CATEGORY_KEYS.filter((key) => !byKey.has(key));
  if (missing.length > 0) {
    blockers.push(
      `The deletion preview is incomplete: it does not account for ${missing.join(', ')}.`,
    );
  }
  const passes = byKey.get('children')?.items ?? [];
  const knownPasses =
    (snapshot.activeChild === undefined ? 0 : 1) +
    Math.max(snapshot.childHistoryTotal ?? 0, snapshot.childHistory?.length ?? 0);
  if (byKey.has('children') && passes.length < knownPasses) {
    blockers.push(
      `The deletion preview lists ${plural(passes.length, 'pass', 'passes')}, but this feature has ${plural(knownPasses, 'pass', 'passes')}. The relationships are incomplete.`,
    );
  }
  const groups: DeleteImpactGroup[] = preview.categories.map((category) => ({
    key: `cascade:${category.key}`,
    heading: category.key === 'children' ? 'Passes deleted (not discarded)' : category.label,
    rail: 'removed',
    entries: itemEntries(category.key, category.items),
    empty: 'None',
  }));
  groups.push({
    key: 'retained',
    heading: 'Kept',
    rail: 'kept',
    entries: itemEntries('retained', preview.retained),
    empty: 'Nothing is kept. No Discarded pass history remains.',
  });
  return { groups, passCount: passes.length };
}

/**
 * Builds the confirmation's consequence summary from fresh reads. Blockers
 * explain why the deletion may not proceed; the summary is still shown.
 */
export function buildDeleteImpact(featureId: string, reads: DeleteReads): DeleteImpact {
  const { snapshot } = reads;
  const blockers: string[] = [];
  if (snapshot.id !== featureId) {
    blockers.push('The server answered for a different feature. Refresh to read this one again.');
  }
  const action = deleteActionOf(snapshot);
  if (action === undefined) {
    blockers.push('The server does not offer Delete for this feature right now.');
  } else if (!action.enabled || action.disabledReasons.length > 0) {
    blockers.push(action.disabledReasons[0]?.message ?? 'Delete is not available right now.');
  }
  const live = reads.sessions.filter(
    (session) => session.featureId === featureId && !isTerminalSessionStatus(session.status),
  );
  const passIds = [
    ...(snapshot.activeChild === undefined ? [] : [snapshot.activeChild.id]),
    ...(snapshot.childHistory ?? []).map((child) => child.id),
  ];
  const repositories = repositoryList(snapshot, reads.repositories);
  const revision = reads.repositories?.sourceRevision;
  const common = {
    featureId,
    featureName: snapshot.name,
    passIds,
    repositories,
    ...(revision === undefined || revision === '' ? {} : { sourceRevision: revision }),
  };

  if (!hasPassRelationship(snapshot)) {
    return {
      ...common,
      mode: 'single',
      passCount: 0,
      groups: [
        recordGroup(snapshot),
        runGroup(snapshot),
        inputsGroup(snapshot),
        {
          key: 'sessions',
          heading: 'Sessions stopped',
          rail: 'removed',
          entries: sessionEntries(live),
          empty: 'No sessions are running for this feature.',
        },
        ...singleWorktreeGroups(snapshot, reads.repositories),
      ],
      blockers,
      projectionProblem: false,
    };
  }

  const preview = action?.impactPreview;
  if (snapshot.parentId !== undefined) {
    blockers.push(
      'This is a pass. Delete its parent feature to remove it, or discard the pass from its own page.',
    );
  } else if (preview === undefined) {
    blockers.push(
      'The server did not send the deletion preview for this feature and its passes, so what would be deleted cannot be shown.',
    );
  }
  if (preview === undefined || snapshot.parentId !== undefined) {
    return {
      ...common,
      mode: 'cascade',
      passCount: passIds.length,
      groups: [recordGroup(snapshot), runGroup(snapshot)],
      blockers,
      projectionProblem: true,
    };
  }
  const before = blockers.length;
  const cascade = cascadeGroups(featureId, snapshot, preview, blockers);
  return {
    ...common,
    mode: 'cascade',
    passCount: cascade.passCount,
    groups: [recordGroup(snapshot), runGroup(snapshot), ...cascade.groups],
    blockers,
    projectionProblem: blockers.length > before,
  };
}

/** The destructive button names the whole scope. */
export function deleteButtonLabel(impact: DeleteImpact | null, continuing: boolean): string {
  if (continuing) return 'Continue deletion';
  if (impact === null || impact.passCount === 0) return 'Delete feature';
  return `Delete feature and ${plural(impact.passCount, 'pass', 'passes')}`;
}

/** Scope, counts by consequence — the lead line before a long ledger. */
export function impactHeadline(impact: DeleteImpact): string {
  const count = (key: string) =>
    impact.groups.find((group) => group.key === key || group.key === `cascade:${key}`)?.entries
      .length ?? 0;
  const scope =
    impact.passCount === 0
      ? `Deletes ${impact.featureName}`
      : `Deletes ${impact.featureName} and ${plural(impact.passCount, 'pass', 'passes')}`;
  const parts = [
    plural(count('sessions'), 'session') + ' stopped',
    plural(count('worktrees'), 'worktree') + ' removed',
    plural(count('branches'), 'branch', 'branches') + ' removed',
  ];
  const atRisk = impact.repositories.filter(
    (repository) => repository.inspection.kind !== 'none-reported',
  ).length;
  if (atRisk > 0) parts.push(`${plural(atRisk, 'repository', 'repositories')} with work at risk`);
  return `${scope}: ${parts.join(', ')}.`;
}

function repositoryFingerprint(repository: DeleteRepository): string {
  const { inspection } = repository;
  return JSON.stringify([
    repository.branch ?? '',
    repository.pendingCommits ?? 0,
    inspection.kind,
    inspection.kind === 'dirty' ? [inspection.total ?? -1, ...inspection.files] : [],
  ]);
}

/** Everything the reader consents to; any difference withdraws consent. */
export function impactSignature(impact: DeleteImpact): string {
  return JSON.stringify({
    mode: impact.mode,
    passCount: impact.passCount,
    groups: impact.groups.map((group) => [
      group.key,
      group.entries.map((entry) => [entry.key, entry.primary, entry.secondary ?? '']),
    ]),
    repositories: impact.repositories.map((repository) => [
      repository.name,
      repositoryFingerprint(repository),
    ]),
  });
}

/**
 * Marks what moved between the summary the reader saw and a fresh one:
 * arrivals, departures (kept, struck through) and changed entries.
 */
export function markImpactChanges(previous: DeleteImpact, next: DeleteImpact): DeleteImpact {
  const groups = next.groups.map((group) => {
    const before = previous.groups.find((candidate) => candidate.key === group.key);
    if (before === undefined) {
      return {
        ...group,
        entries: group.entries.map((entry) => ({ ...entry, mark: 'added' as const })),
      };
    }
    const nextKeys = new Set(group.entries.map((entry) => entry.key));
    const entries: ConsequenceEntry[] = group.entries.map((entry) => {
      const old = before.entries.find((candidate) => candidate.key === entry.key);
      if (old === undefined) return { ...entry, mark: 'added' };
      if (old.primary !== entry.primary || old.secondary !== entry.secondary) {
        return { ...entry, mark: 'changed' };
      }
      return { ...entry };
    });
    for (const old of before.entries) {
      if (!nextKeys.has(old.key)) entries.push({ ...old, mark: 'removed' });
    }
    return { ...group, entries };
  });
  const repositories: DeleteRepository[] = next.repositories.map((repository) => {
    const old = previous.repositories.find((candidate) => candidate.name === repository.name);
    const plain: DeleteRepository = {
      name: repository.name,
      ...(repository.branch === undefined ? {} : { branch: repository.branch }),
      ...(repository.pendingCommits === undefined
        ? {}
        : { pendingCommits: repository.pendingCommits }),
      inspection: repository.inspection,
    };
    if (old === undefined) return { ...plain, mark: 'added' };
    return repositoryFingerprint(old) === repositoryFingerprint(repository)
      ? plain
      : { ...plain, mark: 'changed' };
  });
  for (const old of previous.repositories) {
    if (!next.repositories.some((repository) => repository.name === old.name)) {
      repositories.push({ ...old, mark: 'removed' });
    }
  }
  return { ...next, groups, repositories };
}
