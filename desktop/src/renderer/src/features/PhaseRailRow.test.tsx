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

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { matchMediaState } from '../test/setup';
import { PhaseRail, PhaseRailTrack } from './PhaseRailRow';
import type { RailCue, RailSegment } from './phaseRail';

function segment(overrides: Partial<RailSegment> = {}): RailSegment {
  return {
    id: 'implement',
    label: 'Implement',
    state: 'current',
    held: false,
    accessibleName: 'Implement, current',
    ...overrides,
  };
}

const fourSegments: RailSegment[] = [
  {
    id: 'setup',
    label: 'Setup',
    state: 'completed',
    held: false,
    accessibleName: 'Setup, completed',
  },
  {
    id: 'plan',
    label: 'Plan',
    state: 'completed',
    held: false,
    accessibleName: 'Plan, completed',
  },
  segment({ id: 'implement', label: 'Implement', state: 'current' }),
  {
    id: 'review',
    label: 'Review',
    state: 'upcoming',
    held: false,
    accessibleName: 'Review, upcoming',
  },
];

describe('PhaseRailTrack', () => {
  it('carries aria-current="step" on exactly the current segment', () => {
    render(<PhaseRailTrack segments={fourSegments} />);
    const items = screen.getAllByRole('group')[0]!.querySelectorAll('.phase-rail__segment');
    expect(items[2]).toHaveAttribute('aria-current', 'step');
    for (const index of [0, 1, 3]) {
      expect(items[index]).not.toHaveAttribute('aria-current');
    }
  });

  it("encodes each segment's state in its accessible name, reusing the view-model verbatim", () => {
    render(<PhaseRailTrack segments={fourSegments} />);
    expect(screen.getByLabelText('Setup, completed')).toBeInTheDocument();
    expect(screen.getByLabelText('Plan, completed')).toBeInTheDocument();
    expect(screen.getByLabelText('Implement, current')).toBeInTheDocument();
    expect(screen.getByLabelText('Review, upcoming')).toBeInTheDocument();
  });

  it('renders a supplied dot only on the current segment', () => {
    render(<PhaseRailTrack segments={fourSegments} dot={<span title="Held dot" />} />);
    expect(screen.getAllByTitle('Held dot')).toHaveLength(1);
    const current = screen.getByRole('listitem', { name: 'Implement, current' });
    expect(within(current).getByTitle('Held dot')).toBeInTheDocument();
  });
});

describe('PhaseRail', () => {
  it('renders the trio right-aligned alongside the track', () => {
    render(
      <PhaseRail
        segments={fourSegments}
        hold={null}
        trio={[
          { kind: 'elapsed', label: 'Elapsed', value: '2h 55m', attention: false },
          { kind: 'cost', label: 'Cost', value: '$3.08', attention: false },
          { kind: 'context', label: 'Context', value: '42%', attention: false },
        ]}
      />,
    );
    expect(screen.getByText('Elapsed')).toBeInTheDocument();
    expect(screen.getByText('2h 55m')).toBeInTheDocument();
    expect(screen.getByText('Cost')).toBeInTheDocument();
    expect(screen.getByText('$3.08')).toBeInTheDocument();
    expect(screen.getByText('Context')).toBeInTheDocument();
    expect(screen.getByText('42%')).toBeInTheDocument();
  });

  it('shows the held dot with the native waiting-duration tooltip while a hold is open', () => {
    render(
      <PhaseRail
        segments={fourSegments}
        hold={{ kind: 'waiting', waitingSince: new Date(Date.now() - 6 * 60_000).toISOString() }}
        trio={[{ kind: 'waiting', label: 'Waiting', value: '6m', attention: true }]}
      />,
    );
    const dot = document.querySelector('.phase-rail__dot');
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute('title', 'Held 6m for your answer');
  });

  it('falls back to a durationless tooltip when the hold carries no waitingSince', () => {
    render(<PhaseRail segments={fourSegments} hold={{ kind: 'paused' }} trio={[]} />);
    const dot = document.querySelector('.phase-rail__dot');
    expect(dot).toHaveAttribute('title', 'Held for your answer');
  });

  it('removes the dot once the hold resolves', () => {
    const { rerender } = render(
      <PhaseRail segments={fourSegments} hold={{ kind: 'paused' }} trio={[]} />,
    );
    expect(document.querySelector('.phase-rail__dot')).not.toBeNull();
    rerender(<PhaseRail segments={fourSegments} hold={null} trio={[]} />);
    expect(document.querySelector('.phase-rail__dot')).toBeNull();
  });
});

/** Setup → Plan → Implement → Review with `currentIndex` current and the given cue. */
function track(currentIndex: number, cue: RailCue | undefined): RailSegment[] {
  const labels = ['Setup', 'Plan', 'Implement', 'Review'];
  return labels.map((label, index) => {
    const state =
      index < currentIndex ? 'completed' : index === currentIndex ? 'current' : 'upcoming';
    return {
      id: label.toLowerCase(),
      label,
      state,
      held: false,
      accessibleName: `${label}, ${state}`,
      ...(index === currentIndex && cue !== undefined ? { cue } : {}),
    };
  });
}

/** Every segment completed, the reached one cued complete (a run at rest). */
function atRest(): RailSegment[] {
  return track(4, undefined).map((segment, index) =>
    index === 3 ? { ...segment, cue: 'complete' as const } : segment,
  );
}

function marksIn(name: string): NodeListOf<SVGElement> {
  return screen.getByRole('listitem', { name }).querySelectorAll<SVGElement>('svg.handoff-mark');
}

function allMarks(): NodeListOf<SVGElement> {
  return document.querySelectorAll<SVGElement>('svg.handoff-mark');
}

function announcement(): string {
  return document.querySelector('.phase-rail__announcement')?.textContent ?? '';
}

describe('PhaseRail handoff at a phase transition', () => {
  afterEach(() => {
    cleanup();
    matchMediaState.reducedMotion = false;
  });

  it('meets the strokes at the boundary and moves the active stroke on the current phase', () => {
    render(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    const kinds = Array.from(marksIn('Implement, current')).map((mark) => mark.dataset.kind);
    expect(kinds).toEqual(['meet', 'active']);
    // Exactly one moving stroke, and only on the current phase.
    expect(document.querySelectorAll('svg.handoff-mark[data-kind="active"]')).toHaveLength(1);
    expect(marksIn('Plan, completed')).toHaveLength(0);
    expect(marksIn('Review, upcoming')).toHaveLength(0);
    for (const mark of allMarks()) expect(mark).toHaveAttribute('aria-hidden', 'true');
  });

  it('keeps the accessible phase names and current step unchanged', () => {
    render(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    expect(screen.getByRole('group', { name: 'Run phases' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Implement, current' })).toHaveAttribute(
      'aria-current',
      'step',
    );
    expect(screen.getByLabelText('Setup, completed')).toBeInTheDocument();
  });

  it('has no meeting point before the first phase has been handed over', () => {
    render(<PhaseRail segments={track(0, 'active')} hold={null} trio={[]} />);
    const kinds = Array.from(allMarks()).map((mark) => mark.dataset.kind);
    expect(kinds).toEqual(['active']);
  });

  it('adds the stationary amber notch beside the existing Waiting label while held', () => {
    const segments = track(2, 'waiting').map((segment) =>
      segment.state === 'current'
        ? { ...segment, held: true, accessibleName: 'Implement, held' }
        : segment,
    );
    render(
      <PhaseRail
        segments={segments}
        hold={{ kind: 'waiting' }}
        trio={[{ kind: 'waiting', label: 'Waiting', value: '', attention: true }]}
      />,
    );
    const current = screen.getByRole('listitem', { name: 'Implement, held' });
    const status = current.querySelector('svg.handoff-mark[data-kind="waiting"]');
    expect(status?.querySelector('.handoff-mark__notch')).not.toBeNull();
    expect(document.querySelector('svg.handoff-mark[data-kind="active"]')).toBeNull();
    const trio = document.querySelector('.phase-rail__trio') as HTMLElement;
    expect(within(trio).getByText('Waiting')).toBeInTheDocument();
  });

  it('gives pause and failure their own shapes, never the check', () => {
    const { rerender } = render(
      <PhaseRail segments={track(2, 'paused')} hold={{ kind: 'paused' }} trio={[]} />,
    );
    expect(document.querySelector('.handoff-mark__pause')).not.toBeNull();
    expect(document.querySelector('.handoff-mark__check')).toBeNull();
    rerender(<PhaseRail segments={track(2, 'failed')} hold={null} trio={[]} tone="error" />);
    expect(document.querySelector('.handoff-mark__cross')).not.toBeNull();
    expect(document.querySelector('.handoff-mark__check')).toBeNull();
    expect(document.querySelector('.handoff-mark__pause')).toBeNull();
  });

  it('settles to the check only on a confirmed completion, without a moving stroke', () => {
    render(<PhaseRail segments={atRest()} hold={null} trio={[]} />);
    const kinds = Array.from(allMarks()).map((mark) => mark.dataset.kind);
    expect(kinds).toEqual(['complete']);
    expect(marksIn('Review, completed')).toHaveLength(1);
  });

  it('keeps the metrics trio alongside the marks', () => {
    render(
      <PhaseRail
        segments={track(2, 'active')}
        hold={null}
        trio={[{ kind: 'elapsed', label: 'Elapsed', value: '4m 02s', attention: false }]}
      />,
    );
    expect(screen.getByText('Elapsed')).toBeInTheDocument();
    expect(screen.getByText('4m 02s')).toBeInTheDocument();
  });

  it('does not animate or announce the phase it mounted on', () => {
    render(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    expect(document.querySelector('[data-arrived="true"]')).toBeNull();
    expect(announcement()).toBe('');
  });

  it('draws the meeting once and announces it once when the phase actually changes', () => {
    const { rerender } = render(<PhaseRail segments={track(1, 'active')} hold={null} trio={[]} />);
    rerender(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    const arrived = document.querySelectorAll('[data-arrived="true"]');
    expect(arrived).toHaveLength(1);
    expect(screen.getByRole('listitem', { name: 'Implement, current' })).toContainElement(
      arrived[0] as HTMLElement,
    );
    expect(announcement()).toBe('Now in Implement');

    // A refresh carrying the same snapshot neither replays nor re-announces.
    const arrivedNode = arrived[0];
    rerender(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    expect(document.querySelector('[data-arrived="true"]')).toBe(arrivedNode);
    expect(announcement()).toBe('Now in Implement');

    // A hold on the same phase changes the cue, not the transition.
    rerender(<PhaseRail segments={track(2, 'waiting')} hold={{ kind: 'waiting' }} trio={[]} />);
    expect(announcement()).toBe('Now in Implement');
  });

  it('does not replay the meeting after a remount on the same phase', () => {
    const first = render(<PhaseRail segments={track(1, 'active')} hold={null} trio={[]} />);
    first.rerender(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    first.unmount();
    render(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    expect(document.querySelector('[data-arrived="true"]')).toBeNull();
    expect(announcement()).toBe('');
  });

  it('announces a confirmed completion once', () => {
    const { rerender } = render(<PhaseRail segments={track(3, 'active')} hold={null} trio={[]} />);
    rerender(<PhaseRail segments={atRest()} hold={null} trio={[]} />);
    expect(announcement()).toBe('Completed through Review');
    const check = document.querySelector('svg.handoff-mark[data-kind="complete"]');
    expect(check?.closest('[data-arrived="true"]')).not.toBeNull();
  });

  it('moves without the arrival animation under reduced motion', () => {
    matchMediaState.reducedMotion = true;
    const { rerender } = render(<PhaseRail segments={track(1, 'active')} hold={null} trio={[]} />);
    rerender(<PhaseRail segments={track(2, 'active')} hold={null} trio={[]} />);
    expect(document.querySelector('[data-arrived="true"]')).toBeNull();
    // The change is still announced; only the motion goes.
    expect(announcement()).toBe('Now in Implement');
  });

  it('keeps a sealed history still and unmarked', () => {
    render(
      <PhaseRail
        segments={atRest()}
        hold={null}
        trio={[]}
        tone="sealed"
        label="Historical pipeline"
      />,
    );
    expect(allMarks()).toHaveLength(0);
    expect(document.querySelector('.phase-rail__announcement')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('leaves the bare connection and setup step tracks without handoff marks', () => {
    render(<PhaseRailTrack segments={track(2, undefined)} label="Connection lifecycle" />);
    expect(allMarks()).toHaveLength(0);
    expect(screen.getByRole('listitem', { name: 'Implement, current' })).toHaveAttribute(
      'aria-current',
      'step',
    );
  });
});

describe('PhaseRail compact summary', () => {
  it('names the current phase and its position out of the actual total', () => {
    const { container } = render(<PhaseRail segments={fourSegments} hold={null} trio={[]} />);
    const summary = container.querySelector('.phase-rail__summary') as HTMLElement;
    expect(within(summary).getByText('Implement')).toBeInTheDocument();
    expect(within(summary).getByText('3 of 4')).toBeInTheDocument();
  });

  it('puts a hold and its known wait ahead of the measurements', () => {
    const { container } = render(
      <PhaseRail
        segments={fourSegments}
        hold={{ kind: 'waiting' }}
        trio={[{ kind: 'waiting', label: 'Waiting', value: '4m', attention: true }]}
      />,
    );
    const summary = container.querySelector('.phase-rail__summary') as HTMLElement;
    expect(within(summary).getByText('Waiting 4m')).toBeInTheDocument();
  });

  it('opens the track and metrics on demand from one named disclosure', async () => {
    const user = userEvent.setup();
    const { container } = render(<PhaseRail segments={fourSegments} hold={null} trio={[]} />);
    const more = screen.getByRole('button', { name: 'Phases' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveAttribute(
      'aria-controls',
      container.querySelector('.phase-rail__details')!.id,
    );

    await user.click(more);
    expect(screen.getByRole('button', { name: 'Hide phases' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(container.querySelector('.phase-rail')).toHaveAttribute('data-expanded', 'true');
  });

  it('has no summary when no phase is current or reached', () => {
    const { container } = render(
      <PhaseRail
        segments={fourSegments.map((entry) => ({ ...entry, state: 'upcoming' as const }))}
        hold={null}
        trio={[]}
      />,
    );
    expect(container.querySelector('.phase-rail__summary')).toBeNull();
  });
});
