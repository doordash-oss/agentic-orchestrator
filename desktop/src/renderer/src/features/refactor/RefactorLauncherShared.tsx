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
 * The refactor launcher's shared-settings review and the post-creation
 * settings check. See refactorShared for why these settings are shared.
 */
import { rememberPassReceipt } from './passSession';
import {
  parentShared,
  settingDiscrepancies,
  type Overlap,
  type SharedChange,
  type SharedSettings,
} from './refactorShared';

export function SharedChangesReview({
  parentName,
  changes,
  overlaps,
  acknowledged,
  onAcknowledge,
  onResolve,
}: {
  parentName: string;
  changes: readonly SharedChange[];
  overlaps: readonly Overlap[];
  acknowledged: boolean;
  onAcknowledge(next: boolean): void;
  onResolve(overlap: Overlap, keep: 'mine' | 'latest'): void;
}): React.ReactElement {
  return (
    <section className="refactor-shared" aria-label={`Changes to ${parentName}`}>
      <h3 className="config-editor__group-title">Changes to {parentName}</h3>
      <p className="config-editor__group-desc">
        Review settings are saved to both {parentName} and the pass and stay on {parentName} even if
        the pass is discarded. Stages and checkpoints this pipeline skips keep {parentName}’s
        current values.
      </p>
      {overlaps.length > 0 ? (
        <ul className="refactor-shared__overlaps" aria-label="Settings changed by someone else">
          {overlaps.map((overlap) => (
            <li key={overlap.key}>
              <span>
                <b>{overlap.label}</b> · yours: {overlap.mine} · now on {parentName}:{' '}
                {overlap.latest}
              </span>
              <button type="button" onClick={() => onResolve(overlap, 'mine')}>
                Keep mine
              </button>
              <button type="button" onClick={() => onResolve(overlap, 'latest')}>
                Use latest
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {changes.length === 0 ? (
        <p className="refactor-shared__none">{parentName}’s settings stay as they are.</p>
      ) : (
        <>
          <table className="refactor-shared__table">
            <thead>
              <tr>
                <th scope="col">Setting</th>
                <th scope="col">Now</th>
                <th scope="col">After launch</th>
              </tr>
            </thead>
            <tbody>
              {changes.map((change) => (
                <tr key={change.key}>
                  <th scope="row">{change.label}</th>
                  <td>{change.before}</td>
                  <td>{change.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="delivery-sheet__ack">
            <label>
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => onAcknowledge(event.target.checked)}
              />
              <span>
                I understand {changes.length === 1 ? 'this change stays' : 'these changes stay'} on{' '}
                {parentName} even if the pass is discarded.
              </span>
            </label>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * After creation, reads the pass's stored settings and keeps a receipt on it:
 * verified, or the settings that differ from what was reviewed.
 */
export async function verifyCreatedSettings(
  serverKey: string,
  childId: string,
  pipeline: string,
  reviewed: SharedSettings,
): Promise<void> {
  try {
    const [config, child] = await Promise.all([
      window.agentico.getFeatureConfig(childId),
      window.agentico.getFeature(childId),
    ]);
    const differences = settingDiscrepancies(pipeline, reviewed, parentShared(config, child));
    rememberPassReceipt(serverKey, childId, {
      text:
        differences.length === 0
          ? 'Settings verified: the pass stored the reviewed settings.'
          : `Settings differ from your review: ${differences
              .map((change) => `${change.label} is ${change.after}, reviewed ${change.before}`)
              .join('; ')}.`,
    });
  } catch {
    rememberPassReceipt(serverKey, childId, {
      text: 'The pass’s stored settings couldn’t be read to verify them.',
    });
  }
}
