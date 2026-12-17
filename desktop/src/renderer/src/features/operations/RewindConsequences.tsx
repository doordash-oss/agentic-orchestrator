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
 * The one rewind consequence summary the preview and the confirmation
 * share: scope and counts first, then preserved history apart from the
 * working copies at risk. Long name lists sit behind keyboard disclosures.
 */
import type { ReactNode } from 'react';
import type { RewindPreviewView } from '../../../../shared/ipc';
import { displayPhaseLabel } from '../featureView';
import { ConsequenceGroup, type ConsequenceEntry } from './OperationSheet';
import { consequenceCounts, rewindLedger } from './rewindModel';

const LONG_LIST = 4;

function samePhase(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** A ledger group whose long lists sit behind a keyboard disclosure. */
function LedgerGroup({
  heading,
  rail,
  entries,
  empty,
  children,
}: {
  heading: string;
  rail: 'removed' | 'kept' | 'neutral' | 'warning';
  entries: ConsequenceEntry[];
  empty: string;
  children?: ReactNode;
}) {
  const present = entries.filter((entry) => entry.mark !== 'removed').length;
  const title = `${heading} (${present})`;
  if (entries.length <= LONG_LIST) {
    return (
      <ConsequenceGroup heading={title} rail={rail} entries={entries} empty={empty}>
        {children}
      </ConsequenceGroup>
    );
  }
  // Movement stays visible; the full list is one keystroke away.
  const marked = entries.filter((entry) => entry.mark !== undefined);
  return (
    <ConsequenceGroup
      heading={title}
      rail={rail}
      {...(marked.length > 0 ? { entries: marked } : {})}
    >
      <details className="operation-ledger__more">
        <summary>{`Show all ${entries.length}`}</summary>
        <ul className="operation-ledger__list">
          {entries.map((entry) => (
            <li key={entry.key} className="operation-ledger__entry" data-mark={entry.mark}>
              <span className="operation-ledger__gutter" aria-hidden="true" />
              <span className="operation-ledger__primary">{entry.primary}</span>
              {entry.secondary !== undefined ? (
                <span className="operation-ledger__secondary">{entry.secondary}</span>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
      {children}
    </ConsequenceGroup>
  );
}

export function RewindConsequences({
  preview,
  baseline,
  currentPipeline,
}: {
  preview: RewindPreviewView;
  /** The preview last reviewed; differences from it are marked. */
  baseline: RewindPreviewView | null;
  currentPipeline: string;
}) {
  const ledger = rewindLedger(preview, baseline);
  const source = preview.sourceRunNumber;
  const from = preview.carriedFromRun ?? source;
  const roadmapPhase =
    preview.roadmapPhase !== undefined && preview.roadmapPhase > 0
      ? preview.roadmapPhase
      : undefined;
  const effective = displayPhaseLabel(preview.effectivePhase);
  const changedStart =
    preview.effectivePhase !== '' && !samePhase(preview.effectivePhase, preview.targetPhase);
  const upgrade = preview.upgradePipeline ?? '';
  const resets = ledger.resets.filter((entry) => entry.mark !== 'removed');
  return (
    <div className="rewind-sheet__consequences" data-eligible={preview.eligible}>
      <p className="rewind-sheet__scope">
        Seals Run {source} and starts a new run from {effective}
        {roadmapPhase === undefined ? '' : `, roadmap phase ${roadmapPhase} onward`}.
      </p>
      <p className="rewind-sheet__counts">{consequenceCounts(preview)}</p>
      <ConsequenceGroup
        heading="Preserved history"
        rail="kept"
        entries={[
          {
            key: 'source',
            primary: `Run ${source} is sealed and stays readable`,
            secondary: 'Its sessions, documents and logs remain as history',
            ...(ledger.facts.sourceRun === undefined ? {} : { mark: ledger.facts.sourceRun }),
          },
        ]}
      />
      <ConsequenceGroup
        heading="What changes"
        rail="neutral"
        entries={[
          {
            key: 'stops',
            primary: `Work in Run ${source} stops`,
            secondary: 'Running sessions end; their transcripts stay readable',
          },
          {
            key: 'start',
            primary: `The new run starts from ${effective}`,
            ...(changedStart
              ? {
                  secondary: `You chose ${displayPhaseLabel(preview.targetPhase)}; the server starts earlier because the pipeline has phases before it that never ran`,
                }
              : {}),
            ...(ledger.facts.effectivePhase === undefined
              ? {}
              : { mark: ledger.facts.effectivePhase }),
          },
          {
            key: 'pipeline',
            primary:
              upgrade === ''
                ? `Stays on the ${currentPipeline} pipeline`
                : `Upgrades the pipeline to ${upgrade}`,
          },
        ]}
      />
      <LedgerGroup
        heading={`Carried forward from Run ${from}`}
        rail="kept"
        entries={ledger.carried}
        empty="Nothing is carried forward; every phase runs again."
      />
      <LedgerGroup
        heading="Pull requests to close"
        rail="removed"
        entries={ledger.pullRequests}
        empty="No pull requests are closed."
      />
      <LedgerGroup
        heading="Backup branches planned"
        rail="kept"
        entries={ledger.backups}
        empty="No backup branches are planned."
      >
        <p className="operation-ledger__empty">
          A backup branch keeps a repository&apos;s commits before its working copy resets. Creating
          one can fail; the outcome names any that did.
        </p>
      </LedgerGroup>
      <LedgerGroup
        heading="Working copies at risk"
        rail="removed"
        entries={ledger.resets}
        empty="No working copies are reset."
      >
        {resets.length > 0 ? (
          <p className="operation-ledger__empty rewind-sheet__risk">
            Uncommitted changes in{' '}
            {resets.length === 1 ? 'this working copy are' : 'these working copies are'} lost in the
            reset. Backups protect commits only, so commit or copy anything you need first.
          </p>
        ) : null}
      </LedgerGroup>
    </div>
  );
}
