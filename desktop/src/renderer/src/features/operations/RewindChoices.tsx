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
 * The rewind's three decisions — where to start again, how much of a
 * multi-phase Implement to redo, and (under Advanced) which pipeline — with
 * nothing preselected. Each unavailable choice says why; server findings sit
 * at the choice they concern.
 */
import type { RewindPreviewView } from '../../../../shared/ipc';
import { buildCanonicalError } from '../../../../shared/errors';
import { ErrorSurface } from '../../components/ErrorSurface';
import { FieldError } from '../../components/FieldError';
import { displayPhaseLabel } from '../featureView';
import type { RewindInputs } from './rewindModel';

export interface PipelineOptions {
  phases: NonNullable<RewindPreviewView['validPhases']>;
  upgrades: string[];
}

const PHASE_ORDER = ['inquire', 'research', 'design', 'plan', 'implement', 'final-review'];

export function samePhase(left: string | null | undefined, right: string): boolean {
  return left != null && left.toLowerCase() === right.toLowerCase();
}

function orderedPhases(lists: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Map<string, string>();
  for (const list of lists) {
    for (const phase of list) {
      if (!seen.has(phase.toLowerCase())) seen.set(phase.toLowerCase(), phase);
    }
  }
  const rank = (phase: string) => {
    const index = PHASE_ORDER.indexOf(phase.toLowerCase());
    return index === -1 ? PHASE_ORDER.length : index;
  };
  return [...seen.values()].sort((left, right) => rank(left) - rank(right));
}

function findingList(findings: readonly string[], idPrefix: string, label: string) {
  if (findings.length === 0) return null;
  return (
    <ul className="rewind-sheet__findings" aria-label={label}>
      {findings.map((finding, index) => (
        <li key={finding}>
          <FieldError id={`${idPrefix}-${index}`} message={finding} />
        </li>
      ))}
    </ul>
  );
}

function describedBy(findings: readonly string[], idPrefix: string): string | undefined {
  return findings.length === 0
    ? undefined
    : findings.map((_finding, index) => `${idPrefix}-${index}`).join(' ');
}

export function RewindChoices({
  inputs,
  onChange,
  catalogue,
  baseOptions,
  pipelineOptions,
  roadmapValid,
  scopeNeeded,
  totalRoadmapPhases,
  currentRoadmapPhase,
  currentPipeline,
  targetFindings,
  scopeFindings,
  noTargets,
  advancedOpen,
  onAdvancedToggle,
  startChange,
}: {
  inputs: RewindInputs;
  onChange(change: (current: RewindInputs) => RewindInputs): void;
  /** The action catalogue's targets, offered until the server answers. */
  catalogue: readonly string[];
  /** Phases and upgrades of the current pipeline, once read. */
  baseOptions: PipelineOptions | undefined;
  /** Phases of the selected pipeline, once read. */
  pipelineOptions: PipelineOptions | undefined;
  /** Roadmap phases with a saved starting point for the selected pipeline. */
  roadmapValid: number[] | undefined;
  scopeNeeded: boolean;
  totalRoadmapPhases: number;
  currentRoadmapPhase: number | undefined;
  currentPipeline: string;
  targetFindings: readonly string[];
  scopeFindings: readonly string[];
  noTargets: boolean;
  advancedOpen: boolean;
  onAdvancedToggle(open: boolean): void;
  /** Requested → effective, when the server starts earlier than chosen. */
  startChange: { requested: string; effective: string } | null;
}) {
  const pipeline = inputs.upgrade === '' ? currentPipeline : inputs.upgrade;
  const baseUpgrades = baseOptions?.upgrades ?? [];
  const upgradeOnlyRoute =
    baseOptions !== undefined && baseOptions.phases.length === 0 && baseUpgrades.length > 0;
  const phases = orderedPhases([
    catalogue,
    (baseOptions?.phases ?? []).map((choice) => choice.phase),
    (pipelineOptions?.phases ?? []).map((choice) => choice.phase),
  ]);

  return (
    <>
      <fieldset className="rewind-sheet__field">
        <legend className="rewind-sheet__legend">Start again from</legend>
        <div
          className="rewind-sheet__options"
          role="radiogroup"
          aria-label="Target phase"
          aria-describedby={describedBy(targetFindings, 'rewind-finding')}
        >
          {phases.map((phase) => {
            const choice = pipelineOptions?.phases.find((item) => samePhase(item.phase, phase));
            const available =
              pipelineOptions === undefined
                ? inputs.upgrade === '' && catalogue.some((item) => samePhase(item, phase))
                : choice !== undefined;
            const reason = available
              ? undefined
              : pipelineOptions === undefined
                ? `Checking the ${pipeline} pipeline…`
                : inputs.upgrade === ''
                  ? 'Not available from the current state'
                  : `Not available on the ${pipeline} pipeline`;
            const noteId = `rewind-phase-note-${phase.toLowerCase()}`;
            const note =
              reason ??
              (choice?.overridePhase !== undefined && choice.overridePhase !== ''
                ? `Starts from ${displayPhaseLabel(choice.overridePhase)} instead: the pipeline has earlier phases that never ran`
                : choice?.escalatesTo !== undefined && choice.escalatesTo !== ''
                  ? `Needs the ${choice.escalatesTo} pipeline`
                  : undefined);
            return (
              <div key={phase} className="rewind-sheet__option" data-unavailable={!available}>
                <label>
                  <input
                    type="radio"
                    name="rewind-target-phase"
                    value={phase}
                    checked={samePhase(inputs.targetPhase, phase)}
                    disabled={!available}
                    {...(note === undefined ? {} : { 'aria-describedby': noteId })}
                    onChange={() =>
                      onChange((current) => ({ ...current, targetPhase: phase, scope: null }))
                    }
                  />
                  <span>{displayPhaseLabel(phase)}</span>
                </label>
                {note !== undefined ? (
                  <span id={noteId} className="rewind-sheet__option-note">
                    {note}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
        {noTargets ? (
          <ErrorSurface
            error={buildCanonicalError('E_REWIND_TARGETS_UNAVAILABLE')}
            variant="compact"
          />
        ) : null}
        {findingList(targetFindings, 'rewind-finding', 'Validation findings')}
        {startChange !== null ? (
          <p className="rewind-sheet__hint">
            You chose {displayPhaseLabel(startChange.requested)}; the server starts from{' '}
            {displayPhaseLabel(startChange.effective)} because the pipeline has phases before it
            that never ran.
          </p>
        ) : null}
      </fieldset>

      {scopeNeeded ? (
        <fieldset className="rewind-sheet__field">
          <legend className="rewind-sheet__legend">Implement scope</legend>
          <p className="rewind-sheet__hint">
            Choose how much of Implement to redo. Nothing is chosen for you.
          </p>
          <div
            className="rewind-sheet__options"
            role="radiogroup"
            aria-label="Implement scope"
            aria-describedby={describedBy(scopeFindings, 'rewind-scope-finding')}
          >
            <div className="rewind-sheet__option">
              <label>
                <input
                  type="radio"
                  name="rewind-implement-scope"
                  value="all"
                  checked={inputs.scope === 'all'}
                  aria-describedby="rewind-scope-note-all"
                  onChange={() => onChange((current) => ({ ...current, scope: 'all' }))}
                />
                <span>All of Implement</span>
              </label>
              <span id="rewind-scope-note-all" className="rewind-sheet__option-note">
                Every roadmap phase runs again from the base branch
              </span>
            </div>
            {Array.from({ length: totalRoadmapPhases }, (_unused, index) => index + 1).map(
              (phase) => {
                const available = roadmapValid?.includes(phase) === true;
                const noteId = `rewind-scope-note-${phase}`;
                const note =
                  roadmapValid === undefined
                    ? 'Checking which phases have a saved starting point…'
                    : !available
                      ? `No saved commit from the end of phase ${phase - 1}, so it cannot start here on its own`
                      : phase === 1
                        ? 'Starts from the base branch'
                        : `Starts from the saved commit at the end of phase ${phase - 1}`;
                return (
                  <div key={phase} className="rewind-sheet__option" data-unavailable={!available}>
                    <label>
                      <input
                        type="radio"
                        name="rewind-implement-scope"
                        value={phase}
                        checked={inputs.scope === phase}
                        disabled={!available}
                        aria-describedby={noteId}
                        onChange={() => onChange((current) => ({ ...current, scope: phase }))}
                      />
                      <span>
                        Phase {phase}
                        {phase === currentRoadmapPhase ? ' (current)' : ''}
                      </span>
                    </label>
                    <span id={noteId} className="rewind-sheet__option-note">
                      {note}
                    </span>
                  </div>
                );
              },
            )}
          </div>
          {findingList(scopeFindings, 'rewind-scope-finding', 'Scope findings')}
        </fieldset>
      ) : null}

      <details
        className="rewind-sheet__advanced"
        open={advancedOpen}
        onToggle={(event) => onAdvancedToggle(event.currentTarget.open)}
      >
        <summary className="rewind-sheet__advanced-summary">
          Advanced
          {baseUpgrades.length > 0 ? (
            <span className="rewind-sheet__advanced-hint">
              {baseUpgrades.length === 1
                ? ' · A pipeline upgrade is available'
                : ` · ${baseUpgrades.length} pipeline upgrades are available`}
            </span>
          ) : null}
        </summary>
        <div className="rewind-sheet__advanced-body">
          {upgradeOnlyRoute ? (
            <p className="rewind-sheet__hint">
              No phase can be rewound on the {currentPipeline} pipeline from here. Upgrading the
              pipeline is the only way to rewind.
            </p>
          ) : null}
          {baseUpgrades.length > 0 ? (
            <div className="rewind-sheet__options" role="radiogroup" aria-label="Pipeline">
              <label className="rewind-sheet__option rewind-sheet__option--plain">
                <input
                  type="radio"
                  name="rewind-pipeline"
                  value=""
                  checked={inputs.upgrade === ''}
                  onChange={() => onChange((current) => ({ ...current, upgrade: '' }))}
                />
                <span>Keep the {currentPipeline} pipeline</span>
              </label>
              {baseUpgrades.map((upgrade) => (
                <label key={upgrade} className="rewind-sheet__option rewind-sheet__option--plain">
                  <input
                    type="radio"
                    name="rewind-pipeline"
                    value={upgrade}
                    checked={inputs.upgrade === upgrade}
                    onChange={() => onChange((current) => ({ ...current, upgrade }))}
                  />
                  <span>Upgrade to {upgrade}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="rewind-sheet__hint">
              {baseOptions === undefined
                ? 'Checking for pipeline upgrades…'
                : 'No pipeline upgrades are available.'}
            </p>
          )}
        </div>
      </details>
    </>
  );
}
