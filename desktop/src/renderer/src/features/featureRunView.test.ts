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
import { MAX_REMEMBERED_RUN_PLACES, SESSION_VIEW_SLOT_SCHEMAS } from '../../../shared/ipc';
import {
  runPlaceOf,
  withRunPlace,
  applyReading,
  captureReading,
  parseFeatureRunView,
  resolveRunRestore,
} from './featureRunView';

describe('resolveRunRestore', () => {
  it('lands on the current run when nothing is remembered or a jump is explicit', () => {
    expect(resolveRunRestore(undefined, 3, false)).toEqual({ kind: 'current' });
    expect(resolveRunRestore({ run: 1 }, 3, true)).toEqual({ kind: 'current' });
    expect(resolveRunRestore({ run: null, liveRun: 2 }, 3, true)).toEqual({ kind: 'current' });
  });

  it('reopens a deliberately selected sealed run', () => {
    expect(resolveRunRestore({ run: 1 }, 3, false)).toEqual({ kind: 'sealed', runNumber: 1 });
  });

  it('reopens a live run that was sealed while away instead of the run that replaced it', () => {
    expect(resolveRunRestore({ run: null, liveRun: 2 }, 3, false)).toEqual({
      kind: 'sealedWhileAway',
      runNumber: 2,
    });
    expect(resolveRunRestore({ run: null, liveRun: 3 }, 3, false)).toEqual({ kind: 'current' });
  });
});

describe('the featureRun handoff slot', () => {
  it('is registered and rejects text-bearing or unbounded values', () => {
    const schema = SESSION_VIEW_SLOT_SCHEMAS.featureRun;
    expect(schema.safeParse({ run: null, liveRun: 2, surface: 'live' }).success).toBe(true);
    expect(schema.safeParse({ run: null, transcript: 'hello' }).success).toBe(false);
    expect(
      schema.safeParse({
        run: null,
        reading: [{ region: 'archive', top: 1, anchor: { key: 'has spaces', offset: 0 } }],
      }).success,
    ).toBe(false);
    expect(parseFeatureRunView({ run: -1 })).toBeUndefined();
  });
});

function box(element: HTMLElement, top: number, height: number) {
  element.getBoundingClientRect = () =>
    ({ top, bottom: top + height, left: 0, right: 0, width: 0, height }) as DOMRect;
}

function region(name: string, scrollHeight: number, clientHeight: number) {
  const element = document.createElement('div');
  element.setAttribute('data-scroll-region', name);
  Object.defineProperty(element, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(element, 'clientHeight', { value: clientHeight, configurable: true });
  return element;
}

describe('reading positions', () => {
  it('captures the first visible row of each scrolled region', () => {
    const root = document.createElement('div');
    const archive = region('archive', 2000, 400);
    box(archive, 100, 400);
    const rows = [0, 1, 2].map((index) => {
      const row = document.createElement('li');
      row.dataset.anchorKey = `row-${index}`;
      archive.append(row);
      return row;
    });
    box(rows[0]!, -80, 60);
    box(rows[1]!, 80, 60);
    box(rows[2]!, 140, 60);
    archive.scrollTop = 250;
    const idle = region('surface', 400, 400);
    root.append(archive, idle);

    expect(captureReading(root)).toEqual([
      { region: 'archive', top: 250, anchor: { key: 'row-1', offset: -20 } },
    ]);
  });

  it('prefers the anchor row, waits for late content and clamps on the final try', () => {
    const container = region('archive', 300, 200);
    box(container, 0, 200);
    expect(applyReading(container, { region: 'archive', top: 500 })).toBe(false);
    expect(applyReading(container, { region: 'archive', top: 500 }, true)).toBe(true);
    expect(container.scrollTop).toBe(100);

    const row = document.createElement('p');
    row.dataset.anchorKey = 'row-7';
    container.append(row);
    box(row, 150, 20);
    container.scrollTop = 0;
    expect(
      applyReading(container, {
        region: 'archive',
        top: 999,
        anchor: { key: 'row-7', offset: 30 },
      }),
    ).toBe(true);
    expect(container.scrollTop).toBe(120);
  });
});

describe('per-run places', () => {
  it('keeps each run its own place, most recent first and bounded', () => {
    let places = withRunPlace(undefined, {
      run: 3,
      section: 'logs',
      source: { kind: 'log', id: 'l1' },
    });
    places = withRunPlace(places, {
      run: 5,
      section: 'sessions',
      sessionId: 's-1',
      anchorIndex: 900,
    });
    places = withRunPlace(places, { run: 3, section: 'artifacts' });
    expect(places.map((place) => place.run)).toEqual([3, 5]);
    expect(runPlaceOf({ run: null, runPlaces: places }, 5)?.anchorIndex).toBe(900);
    expect(runPlaceOf({ run: null, runPlaces: places }, 3)?.section).toBe('artifacts');
    for (let run = 10; run < 40; run += 1) places = withRunPlace(places, { run });
    expect(places).toHaveLength(MAX_REMEMBERED_RUN_PLACES);
  });

  it('validates only identifiers and positions, never bodies', () => {
    const schema = SESSION_VIEW_SLOT_SCHEMAS.featureRun;
    expect(schema.safeParse({ run: null, runPlaces: [{ run: 2, section: 'logs' }] }).success).toBe(
      true,
    );
    expect(
      schema.safeParse({ run: null, runPlaces: [{ run: 2, text: 'file body' }] }).success,
    ).toBe(false);
    expect(schema.safeParse({ run: null, runPlaces: [{ run: 0, section: 'logs' }] }).success).toBe(
      false,
    );
  });
});
