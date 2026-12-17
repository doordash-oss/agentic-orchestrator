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
 * After a forced departure (navigation, a server switch, a window reload of
 * the cockpit) a feature's unsaved configuration edits stay parked in memory.
 * Returning to the feature offers Resume or Discard. Resume reopens the
 * editor, which verifies identity, run, pairing and fresh values before
 * anything is applied; a draft made for another run can only be discarded.
 */
import { settingsDrafts, useSettingsDrafts } from '../settings/settingsDrafts';

export interface ParkedConfigNoticeProps {
  serverKey: string;
  featureId: string;
  /** The feature's live run. */
  activeRun: number;
  onResume(): void;
}

export function ParkedConfigNotice({
  serverKey,
  featureId,
  activeRun,
  onResume,
}: ParkedConfigNoticeProps) {
  const parked = useSettingsDrafts(serverKey).filter(
    (entry) => entry.key.editor === 'feature-config' && entry.key.featureId === featureId,
  );
  if (parked.length === 0) return null;
  const current = parked.find((entry) => entry.key.runId === String(activeRun));
  const discardAll = () => {
    for (const entry of parked) settingsDrafts.discard(entry.key);
  };
  return (
    <div className="config-parked" role="group" aria-label="Unsaved configuration changes">
      <p className="config-parked__text">
        {current !== undefined
          ? 'You left unsaved configuration changes for this feature. Resume checks them against the current values first.'
          : `You left unsaved configuration changes made for run ${parked[0]?.key.runId ?? '?'}. This feature is now on run ${activeRun}, so they can only be discarded.`}
      </p>
      <div className="config-parked__actions">
        {current === undefined ? null : (
          <button type="button" className="config-editor__btn" onClick={onResume}>
            Resume editing
          </button>
        )}
        <button type="button" className="config-editor__btn" onClick={discardAll}>
          Discard
        </button>
      </div>
    </div>
  );
}
