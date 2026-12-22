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

import { describe, expect, it } from 'vitest';
import { lookLayout } from './lookLayout';

const PHONE = { optionCount: 3, aspect: 393 / 852, naturalWidth: 786 };
const DESKTOP = { optionCount: 3, aspect: 1440 / 900, naturalWidth: 1440 };

describe('lookLayout', () => {
  it('shows every phone picture side by side, bounded by the height', () => {
    const layout = lookLayout({ ...PHONE, width: 1226, height: 402, screenCount: 2 });
    expect(layout).toMatchObject({ columns: 3, perRow: 2 });
    expect(layout.pictureWidth / PHONE.aspect).toBeLessThanOrEqual(402);
  });

  it('keeps four screens readable by using two rows', () => {
    expect(lookLayout({ ...PHONE, width: 1226, height: 402, screenCount: 4 })).toMatchObject({
      columns: 3,
      perRow: 2,
    });
  });

  it('gives desktop pictures the full width of their option', () => {
    const layout = lookLayout({ ...DESKTOP, width: 1226, height: 402, screenCount: 4 });
    expect(layout).toMatchObject({ columns: 3, perRow: 1 });
    expect(layout.pictureWidth).toBeGreaterThan(340);
  });

  it('stacks the options when side by side would make thumbnails of them', () => {
    expect(lookLayout({ ...PHONE, width: 480, height: 340, screenCount: 2 })).toMatchObject({
      columns: 1,
      perRow: 2,
    });
    expect(lookLayout({ ...DESKTOP, width: 720, height: 340, screenCount: 1 }).columns).toBe(1);
  });

  it('never enlarges a picture past its own size', () => {
    expect(
      lookLayout({ ...PHONE, naturalWidth: 300, width: 3000, height: 2000, screenCount: 1 })
        .pictureWidth,
    ).toBe(300);
  });
});
