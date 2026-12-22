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

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HandoffMark } from './HandoffMark';

afterEach(cleanup);

function mark(): SVGElement {
  const element = document.querySelector<SVGElement>('svg.handoff-mark');
  if (element === null) throw new Error('no mark');
  return element;
}

describe('HandoffMark', () => {
  it('draws both legs where phases meet', () => {
    render(<HandoffMark kind="meet" />);
    expect(mark().querySelectorAll('.handoff-mark__leg')).toHaveLength(2);
  });

  it('adds the notch only while waiting and keeps success, failure and pause distinct', () => {
    const { rerender } = render(<HandoffMark kind="waiting" />);
    expect(mark().querySelector('.handoff-mark__notch')).not.toBeNull();
    rerender(<HandoffMark kind="complete" />);
    expect(mark().querySelector('.handoff-mark__check')).not.toBeNull();
    rerender(<HandoffMark kind="failed" />);
    expect(mark().querySelector('.handoff-mark__check')).toBeNull();
    expect(mark().querySelector('.handoff-mark__cross')).not.toBeNull();
    rerender(<HandoffMark kind="paused" />);
    expect(mark().querySelector('.handoff-mark__check')).toBeNull();
    expect(mark().querySelector('.handoff-mark__pause')).not.toBeNull();
  });

  it('is decorative unless named', () => {
    const { rerender } = render(<HandoffMark kind="active" />);
    expect(mark()).toHaveAttribute('aria-hidden', 'true');
    rerender(<HandoffMark kind="active" label="Working" />);
    expect(screen.getByRole('img', { name: 'Working' })).toBe(mark());
  });
});
