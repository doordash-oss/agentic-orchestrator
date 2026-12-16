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
 * One line that says whose data a pane is showing and how current it is,
 * with the action that recovers it. Silent when the data is fresh.
 */
import { formatReadTime, type SettingsFreshness, type StaleReason } from './settingsFreshness';

export interface FreshnessNoteProps {
  freshness: SettingsFreshness;
  staleReason?: StaleReason | null;
  /** Who the data came from, e.g. "build-box (ab12cd)". */
  owner: string;
  /** Completion time of the last successful read, for `stale`. */
  readAt?: number | null;
  /** The recovery action (Reconnect, Retry); omitted when none applies. */
  onRecover?: () => void;
  /** Defaults to "Retry" for failed reads and "Reconnect" for lost connections. */
  recoverLabel?: string;
  /** What the pane is reading, for the loading line ("workspace roots"). */
  subject?: string;
}

function message({
  freshness,
  staleReason,
  owner,
  readAt,
  subject,
}: FreshnessNoteProps): string | null {
  const when = readAt === null || readAt === undefined ? '' : ` at ${formatReadTime(readAt)}`;
  switch (freshness) {
    case 'loading':
      return `Reading ${subject ?? 'settings'} from ${owner}…`;
    case 'refreshing':
      return `Refreshing from ${owner}…`;
    case 'stale':
      if (staleReason === 'read-failed') {
        return `Showing what ${owner} returned${when}. The latest read failed — retry to edit.`;
      }
      if (staleReason === 'connecting') {
        return `Last read from ${owner}${when}. Reconnecting — editing resumes when it is back.`;
      }
      return `Last read from ${owner}${when} — reconnect to edit.`;
    case 'failed':
      return `Couldn’t read ${subject ?? 'settings'} from ${owner}.`;
    case 'empty':
    case 'ready':
      return null;
  }
}

export function FreshnessNote(props: FreshnessNoteProps) {
  const text = message(props);
  if (text === null) return null;
  const { freshness, staleReason, onRecover } = props;
  const recoverLabel =
    props.recoverLabel ??
    (freshness === 'failed' || staleReason === 'read-failed' ? 'Retry' : 'Reconnect');
  const showAction = onRecover !== undefined && (freshness === 'stale' || freshness === 'failed');
  return (
    <p
      className="settings-freshness"
      role="status"
      data-freshness={freshness}
      data-tone={freshness === 'failed' ? 'bad' : freshness === 'stale' ? 'attention' : 'neutral'}
    >
      <span className="settings-freshness__text">{text}</span>
      {showAction ? (
        <button type="button" className="settings-panel__root-btn" onClick={onRecover}>
          {recoverLabel}
        </button>
      ) : null}
    </p>
  );
}
