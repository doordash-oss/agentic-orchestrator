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

import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PhaseRail, PhaseRailTrack } from './PhaseRailRow';
import type { RailSegment } from './phaseRail';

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
