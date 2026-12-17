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

import { useId, useState, type ReactNode } from 'react';
import { HandoffMark } from '../components/HandoffMark';
import { usePrefersReducedMotion } from '../hooks';
import type { RailHold, RailSegment, TrioEntry } from './phaseRail';
import { formatWaitingDuration } from './phaseRail';

interface PhaseRailTrackProps {
  segments: readonly RailSegment[];
  /** Accessible name for the labelled group; callers scope it to their surface. */
  label?: string;
  /**
   * Visual tone. 'error' colors only the current segment (a failed/broken
   * run). 'sealed' applies to every segment — archive mode's sealed runs
   * have no current segment (they render fully at rest), so the quiet
   * treatment has to reach completed/upcoming bars too, not just a current
   * one that will never exist.
   */
  tone?: 'progress' | 'error' | 'sealed';
  /**
   * Rendered above the current segment while a hold is open. Omitted by
   * every bare-track consumer (connection shell, setup wizard) — the track
   * itself never invents a held dot, it only has a slot for one.
   */
  dot?: ReactNode;
  /**
   * Id of the segment the run just arrived at during this mount; its
   * handoff mark draws once. Only `PhaseRail` passes it.
   */
  arrivedId?: string | null;
}

/**
 * The segment track alone: one equal-width bar per phase regardless of how
 * long it took, 3px gaps, geometry (thin vs filled) and weight distinguish
 * completed/current/upcoming so the states read without relying on color.
 * Reused bare — no trio, no held dot — by the connection shell's lifecycle
 * and the setup wizard's step indicator.
 */
export function PhaseRailTrack({
  segments,
  label = 'Run phases',
  tone = 'progress',
  dot,
  arrivedId = null,
}: PhaseRailTrackProps): React.ReactElement {
  return (
    <ol className="phase-rail__track" role="group" aria-label={label}>
      {segments.map((segment, index) => {
        const isCurrent = segment.state === 'current';
        // Sealed history stays still and unmarked whatever it carries; bare
        // step lists never carry a cue in the first place.
        const cue = tone === 'sealed' ? undefined : segment.cue;
        const arrived = segment.id === arrivedId ? 'true' : undefined;
        // The strokes meet where the previous phase handed over to this one.
        const meets = cue !== undefined && isCurrent && index > 0;
        return (
          <li
            key={segment.id}
            className="phase-rail__segment"
            data-state={segment.state}
            data-held={segment.held}
            data-tone={isCurrent || tone === 'sealed' ? tone : 'progress'}
            aria-label={segment.accessibleName}
            title={segment.accessibleName}
            {...(isCurrent ? { 'aria-current': 'step' as const } : {})}
          >
            {isCurrent ? dot : null}
            {meets ? (
              <span className="phase-rail__handoff" data-arrived={arrived}>
                <HandoffMark kind="meet" />
              </span>
            ) : null}
            <span
              className="phase-rail__bar"
              data-step={segment.state === 'completed' ? '✓' : index + 1}
              aria-hidden="true"
            />
            <span className="phase-rail__label" aria-hidden="true">
              {cue === undefined ? null : (
                <span
                  className="phase-rail__cue"
                  data-arrived={cue === 'complete' ? arrived : undefined}
                >
                  <HandoffMark kind={cue} />
                </span>
              )}
              {segment.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Where the live run stands: its current phase, or the phase it completed through. */
function runPosition(segments: readonly RailSegment[]): RailSegment | null {
  return (
    segments.find((segment) => segment.state === 'current') ??
    segments.find((segment) => segment.cue === 'complete') ??
    null
  );
}

function positionKey(segment: RailSegment | null): string | null {
  if (segment === null) return null;
  return segment.state === 'current' ? `current:${segment.id}` : `complete:${segment.id}`;
}

/**
 * Tracks the run's position across renders of one mount. Only a real move
 * — to a new current phase, or to a confirmed completion — yields an
 * arrival (drawn once, unless reduced motion is on) and one announcement.
 * The position a rail mounts on, or a refresh carrying the same snapshot,
 * yields neither, so remounts and polling never replay the handoff.
 */
function usePhaseArrival(
  segments: readonly RailSegment[],
  sealed: boolean,
): { arrivedId: string | null; announcement: string } {
  const reducedMotion = usePrefersReducedMotion();
  const position = sealed ? null : runPosition(segments);
  const key = positionKey(position);
  const [seenKey, setSeenKey] = useState(key);
  const [arrival, setArrival] = useState<{ id: string; announcement: string } | null>(null);
  if (seenKey !== key) {
    // Adjusting state during render (React's documented pattern for
    // reacting to a prop change) keeps the arrival in the same commit.
    setSeenKey(key);
    setArrival(
      position === null
        ? null
        : {
            id: position.id,
            announcement:
              position.state === 'current'
                ? `Now in ${position.label}`
                : `Completed through ${position.label}`,
          },
    );
  }
  return {
    arrivedId: arrival === null || reducedMotion ? null : arrival.id,
    announcement: arrival?.announcement ?? '',
  };
}

/** Native-tooltip copy for the held dot; omits the duration when unknown. */
function heldTooltip(hold: RailHold): string {
  const duration = formatWaitingDuration(hold.waitingSince);
  return duration === null ? 'Held for your answer' : `Held ${duration} for your answer`;
}

interface PhaseRailProps {
  segments: readonly RailSegment[];
  trio: readonly TrioEntry[];
  hold: RailHold | null;
  /** Visual tone; see `PhaseRailTrackProps.tone` — 'sealed' is archive mode's at-rest treatment. */
  tone?: 'progress' | 'error' | 'sealed';
  label?: string;
}

/**
 * The full quiet row rendered under the toolbar: the segment track plus,
 * right-aligned, the mono Elapsed/Cost/Context trio (substituted by
 * Waiting/Paused while held). A hairline — not a filled background —
 * separates it from the content below (see `.phase-rail` in app.css).
 */
export function PhaseRail({
  segments,
  trio,
  hold,
  tone = 'progress',
  label = 'Run phases',
}: PhaseRailProps): React.ReactElement {
  const { arrivedId, announcement } = usePhaseArrival(segments, tone === 'sealed');
  const [expanded, setExpanded] = useState(false);
  const detailsId = `phase-rail-${useId().replace(/:/g, '')}`;
  const dot =
    hold === null ? undefined : (
      <span className="phase-rail__dot" aria-hidden="true" title={heldTooltip(hold)} />
    );
  // A sealed history stays the still, full track at every width.
  const summary = tone === 'sealed' ? null : compactSummary(segments, trio);
  return (
    <div
      className="phase-rail"
      data-compact={summary === null ? undefined : 'true'}
      data-expanded={expanded ? 'true' : undefined}
    >
      {summary === null ? null : (
        // Compact widths only (see app.css): the current phase and its place
        // in the actual pipeline lead; the track and metrics open on demand.
        <div className="phase-rail__summary">
          <p className="phase-rail__summary-text">
            <span className="phase-rail__summary-phase">{summary.phase}</span>
            <span className="phase-rail__summary-position">{summary.position}</span>
            {summary.hold === null ? null : (
              <span className="phase-rail__summary-hold">{summary.hold}</span>
            )}
          </p>
          <button
            type="button"
            className="phase-rail__more"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? 'Hide phases' : 'Phases'}
          </button>
        </div>
      )}
      {tone === 'sealed' ? null : (
        // Not role="status": the cockpit already owns those. Polite, and
        // only ever set by a real transition, so a refresh stays silent.
        <span className="phase-rail__announcement sr-only" aria-live="polite">
          {announcement}
        </span>
      )}
      <div className="phase-rail__details" id={detailsId}>
        <PhaseRailTrack
          segments={segments}
          label={label}
          tone={tone}
          dot={dot}
          arrivedId={arrivedId}
        />
        {trio.length > 0 ? (
          <dl className="phase-rail__trio">
            {trio.map((entry) => (
              <div
                key={entry.kind}
                className="phase-rail__trio-entry"
                data-attention={entry.attention}
              >
                <dt>{entry.label}</dt>
                <dd>{entry.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The compact row's words: the run's current (or reached) phase, its
 * position out of the actual total, and a hold's wait ahead of measurements.
 */
function compactSummary(
  segments: readonly RailSegment[],
  trio: readonly TrioEntry[],
): { phase: string; position: string; hold: string | null } | null {
  const position = runPosition(segments);
  if (position === null) return null;
  const index = segments.indexOf(position);
  const held = trio.find((entry) => entry.attention);
  return {
    phase: position.label,
    position: `${index + 1} of ${segments.length}`,
    hold: held === undefined ? null : [held.label, held.value].filter(Boolean).join(' '),
  };
}
