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
 * The review-pause choice that rides with a launch. It starts from the
 * parent's Roadmap review setting; until that is known the reader can still
 * choose either way, and a deliberate choice is never overridden by a late
 * settings response.
 */

export interface GateState {
  value: boolean | null;
  /** Where the value came from; `chosen` outranks any later settings read. */
  source: 'loading' | 'inherited' | 'unavailable' | 'chosen';
}

const EXPLANATION =
  'Pauses the new pass twice for your approval: at the roadmap, and again at each phase plan before implementation. The setting applies to this feature and the new pass together.';

export function LaunchGate({
  gate,
  disabled,
  onChoose,
  onRetry,
}: {
  gate: GateState;
  disabled: boolean;
  onChoose(value: boolean): void;
  onRetry(): void;
}): React.ReactElement {
  if (gate.value === null) {
    return (
      <fieldset className="review-feedback-gate" data-state={gate.source}>
        <legend className="review-feedback-gate__title">
          Pause for Roadmap and Phase plan review
        </legend>
        <p className="review-feedback-gate__explain">{EXPLANATION}</p>
        <p className="review-feedback-gate__status" role="status">
          {gate.source === 'loading'
            ? 'Reading this feature’s review setting…'
            : 'Couldn’t read this feature’s review setting.'}
          {gate.source === 'unavailable' ? (
            <button type="button" className="review-feedback-gate__retry" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </p>
        <div className="review-feedback-gate__choices">
          <label>
            <input
              type="radio"
              name="review-feedback-gate"
              disabled={disabled}
              onChange={() => onChoose(true)}
            />
            <span>Pause at both reviews</span>
          </label>
          <label>
            <input
              type="radio"
              name="review-feedback-gate"
              disabled={disabled}
              onChange={() => onChoose(false)}
            />
            <span>Don&rsquo;t pause</span>
          </label>
        </div>
      </fieldset>
    );
  }
  return (
    <label className="config-editor__gate review-feedback-workspace__gate">
      <input
        type="checkbox"
        checked={gate.value}
        disabled={disabled}
        onChange={(event) => onChoose(event.target.checked)}
      />
      <span className="config-editor__gate-text">
        <b>Pause for Roadmap and Phase plan review</b>
        <span>{EXPLANATION}</span>
        <span className="review-feedback-gate__source">
          {gate.source === 'chosen' ? 'Your choice for this pass' : 'From this feature’s settings'}
        </span>
      </span>
    </label>
  );
}
