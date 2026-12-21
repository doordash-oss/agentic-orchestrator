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
 * The run's file lists, shared by current-run Files and sealed-run evidence:
 * artifacts in pipeline order and logs bucketed by channel, each opening the
 * same named viewer.
 */
import { useId, useState } from 'react';
import type { RunArtifactsListResult, RunLogView } from '../../../../shared/ipc';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type RunArtifact = RunArtifactsListResult['artifacts'][number];

function artifactSortKey(id: string): [number, number, string] {
  const normalized = id.trim().toLowerCase();
  switch (normalized) {
    case 'inquire':
      return [10, 0, normalized];
    case 'research':
      return [20, 0, normalized];
    case 'look':
      return [25, 0, normalized];
    case 'design':
      return [30, 0, normalized];
    case 'roadmap':
      return [40, 0, normalized];
    case 'plan':
    case 'phase-plan':
      return [50, 0, normalized];
    default: {
      const phasePlan = /^phase-(\d+)-plan$/.exec(normalized);
      if (phasePlan !== null) {
        return [60, Number(phasePlan[1]), normalized];
      }
      return [100, 0, normalized];
    }
  }
}

export function orderRunArtifacts(artifacts: readonly RunArtifact[]): RunArtifact[] {
  return [...artifacts].sort((a, b) => {
    const left = artifactSortKey(a.id);
    const right = artifactSortKey(b.id);
    return (
      left[0] - right[0] ||
      left[1] - right[1] ||
      left[2].localeCompare(right[2], undefined, { numeric: true, sensitivity: 'base' })
    );
  });
}

/** Friendly pipeline-stage label for an artifact id; falls back to the raw id. */
export function artifactStageLabel(id: string): string {
  const normalized = id.trim().toLowerCase();
  switch (normalized) {
    case 'inquire':
      return 'Inquire';
    case 'research':
      return 'Research';
    case 'look':
      return 'Approved look';
    case 'design':
      return 'Design';
    case 'roadmap':
      return 'Roadmap';
    case 'plan':
    case 'phase-plan':
      return 'Plan';
    default: {
      const phasePlan = /^phase-(\d+)-plan$/.exec(normalized);
      return phasePlan !== null ? `Phase ${Number(phasePlan[1])}` : id;
    }
  }
}

export interface LogChannel {
  /** Directory prefix (with trailing slash), or '' for root-level logs. */
  channel: string;
  logs: RunLogView[];
}

/**
 * Logs are a stream, not a list: bucket the flat paths by their directory so
 * hundreds of `phase-06/verification-events/*` entries collapse into one
 * countable channel the reader can triage before drilling in.
 */
export function groupLogsByChannel(logs: readonly RunLogView[]): LogChannel[] {
  const buckets = new Map<string, RunLogView[]>();
  for (const log of logs) {
    const slash = log.path.lastIndexOf('/');
    const channel = slash >= 0 ? log.path.slice(0, slash + 1) : '';
    const bucket = buckets.get(channel);
    if (bucket === undefined) buckets.set(channel, [log]);
    else bucket.push(log);
  }
  return [...buckets.entries()]
    .map(([channel, channelLogs]) => ({ channel, logs: channelLogs }))
    .sort((a, b) => b.logs.length - a.logs.length || a.channel.localeCompare(b.channel));
}

/** Split a channel into a dim parent path and its highlighted trailing segment. */
function splitChannel(channel: string): { parent: string; leaf: string } {
  const trimmed = channel.endsWith('/') ? channel.slice(0, -1) : channel;
  if (trimmed === '') return { parent: '', leaf: '(root)' };
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0
    ? { parent: trimmed.slice(0, slash + 1), leaf: trimmed.slice(slash + 1) }
    : { parent: '', leaf: trimmed };
}

/**
 * One collapsible log channel: a share-metered header (count + proportion of
 * the run's total) that expands to the individual files beneath it. A lone
 * channel opens by default — there is nothing to triage.
 */
export function LogChannelGroup({
  channel,
  logs,
  share,
  defaultExpanded,
  disabled,
  onOpen,
}: {
  channel: string;
  logs: RunLogView[];
  share: number;
  defaultExpanded: boolean;
  disabled: boolean;
  onOpen(log: RunLogView): void;
}): React.ReactElement {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const contentId = useId();
  const { parent, leaf } = splitChannel(channel);
  const noun = logs.length === 1 ? 'file' : 'files';
  return (
    <li className="current-inspection__channel">
      <button
        type="button"
        className="current-inspection__channel-toggle"
        aria-expanded={expanded}
        aria-controls={contentId}
        aria-label={`${parent}${leaf} channel — ${logs.length} ${noun}`}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="current-inspection__channel-caret" aria-hidden="true" />
        <span className="current-inspection__channel-name">
          {parent === '' ? null : <span className="current-inspection__channel-dim">{parent}</span>}
          <span className="current-inspection__channel-leaf">{leaf}</span>
        </span>
        <span className="current-inspection__channel-count" aria-hidden="true">
          {logs.length}
        </span>
        <span className="current-inspection__channel-meter" aria-hidden="true">
          <span className="current-inspection__channel-fill" style={{ width: `${share}%` }} />
        </span>
      </button>
      {expanded ? (
        <ul id={contentId} className="current-inspection__channel-logs">
          {logs.map((log) => (
            <li key={log.id}>
              <button
                type="button"
                className="current-inspection__channel-log"
                data-evidence-row={log.id}
                disabled={disabled}
                aria-label={`Open log ${log.path}`}
                title={`${log.path} · ${formatBytes(log.size)}`}
                onClick={() => onOpen(log)}
              >
                <span className="current-inspection__channel-log-name">
                  {log.path.slice(channel.length) || log.path}
                </span>
                <span className="current-inspection__channel-log-size">
                  {formatBytes(log.size)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
