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
import {
  destinationFeatureId,
  destinationFromFeatureId,
  MAX_SESSION_HISTORY,
  sameDestination,
  SessionNavigation,
  SUPERVISOR_DESTINATION,
} from './sessionNavigation';

const feature = (featureId: string) => ({ kind: 'feature', featureId }) as const;

describe('SessionNavigation', () => {
  it('is unseeded until the first ordinary visit and seeds exactly once', () => {
    const nav = new SessionNavigation();
    expect(nav.current('a')).toBeNull();
    expect(nav.history('a')).toEqual([]);

    expect(nav.seed('a', feature('f1'))).toEqual(feature('f1'));
    // A remount re-seeding with a different (stale) value keeps the session's own.
    expect(nav.seed('a', SUPERVISOR_DESTINATION)).toEqual(feature('f1'));
    expect(nav.history('a')).toEqual([feature('f1')]);
  });

  it('pushes a new destination and treats a same-destination visit as a remount no-op', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    expect(nav.visit('a', feature('f1'))).toBe(true);
    expect(nav.visit('a', feature('f1'))).toBe(false);
    expect(nav.visit('a', SUPERVISOR_DESTINATION)).toBe(true);
    expect(nav.visit('a', SUPERVISOR_DESTINATION)).toBe(false);
    expect(nav.history('a')).toEqual([
      SUPERVISOR_DESTINATION,
      feature('f1'),
      SUPERVISOR_DESTINATION,
    ]);
  });

  it('seeds an unseeded server from its first visit', () => {
    const nav = new SessionNavigation();
    expect(nav.visit('a', feature('f1'))).toBe(true);
    expect(nav.history('a')).toEqual([feature('f1')]);
    // Seeding after the fact never overrides what was visited.
    expect(nav.seed('a', SUPERVISOR_DESTINATION)).toEqual(feature('f1'));
  });

  it('keeps identical feature ids on two servers independent', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    nav.seed('b', SUPERVISOR_DESTINATION);
    nav.visit('a', feature('same-id'));
    expect(nav.current('a')).toEqual(feature('same-id'));
    expect(nav.current('b')).toEqual(SUPERVISOR_DESTINATION);

    nav.visit('b', feature('same-id'));
    nav.visit('a', SUPERVISOR_DESTINATION);
    expect(nav.current('b')).toEqual(feature('same-id'));
    expect(nav.history('a')).toEqual([
      SUPERVISOR_DESTINATION,
      feature('same-id'),
      SUPERVISOR_DESTINATION,
    ]);
    expect(nav.history('b')).toEqual([SUPERVISOR_DESTINATION, feature('same-id')]);
  });

  it('bounds each server history in memory', () => {
    const nav = new SessionNavigation();
    nav.seed('a', SUPERVISOR_DESTINATION);
    for (let index = 0; index < MAX_SESSION_HISTORY + 5; index += 1) {
      nav.visit('a', feature(`f${String(index)}`));
    }
    expect(nav.history('a')).toHaveLength(MAX_SESSION_HISTORY);
    expect(nav.current('a')).toEqual(feature(`f${String(MAX_SESSION_HISTORY + 4)}`));
  });

  it('claims a routed request exactly once, across remounts', () => {
    const nav = new SessionNavigation();
    const request = { id: 1, event: { target: 'new-conversation' as const } };
    expect(nav.claimRoute(request)).toBe(true);
    expect(nav.claimRoute(request)).toBe(false);
    // A distinct request object with the same id (a fresh renderer) is new.
    expect(nav.claimRoute({ ...request })).toBe(true);
  });
});

describe('destination helpers', () => {
  it('maps the stored feature id to a destination and back', () => {
    expect(destinationFromFeatureId(null)).toEqual(SUPERVISOR_DESTINATION);
    expect(destinationFromFeatureId('f1')).toEqual(feature('f1'));
    expect(destinationFeatureId(SUPERVISOR_DESTINATION)).toBeNull();
    expect(destinationFeatureId(feature('f1'))).toBe('f1');
    expect(sameDestination(feature('f1'), feature('f1'))).toBe(true);
    expect(sameDestination(feature('f1'), feature('f2'))).toBe(false);
    expect(sameDestination(SUPERVISOR_DESTINATION, { kind: 'supervisor' })).toBe(true);
  });
});
