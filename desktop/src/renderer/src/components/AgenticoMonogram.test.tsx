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

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { fitMark, legPath } from '../../../shared/brandMark';
import { AgenticoMonogram } from './icons';

afterEach(cleanup);

describe('AgenticoMonogram', () => {
  it.each([16, 40, 96])('draws the tile-free master strokes at %i px', (size) => {
    const { container } = render(<AgenticoMonogram size={size} />);
    const svg = container.querySelector('svg.agentico-monogram')!;
    expect(svg).toHaveAttribute('width', String(size));
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('stroke-linecap', 'round');
    const mark = fitMark({ x: 0, y: 0, width: 24, height: 24 }, size);
    expect(svg.querySelector('.agentico-monogram__human')).toHaveAttribute(
      'd',
      legPath(mark.leftFoot, mark.apex),
    );
    expect(svg.querySelector('.agentico-monogram__agent')).toHaveAttribute(
      'd',
      legPath(mark.rightFoot, mark.apex),
    );
    // One precise overlap at the summit; no glass glare layers.
    expect(svg.querySelectorAll('.agentico-monogram__overlap')).toHaveLength(1);
    expect(svg.querySelectorAll('linearGradient, radialGradient, filter')).toHaveLength(0);
  });
});
