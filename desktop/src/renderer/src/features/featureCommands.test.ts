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

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeFeatureCommandTarget,
  featureCommandContextOf,
  featureCommandOwnerOf,
  notifyFeatureCommandsChanged,
  openFeatureCommandReasons,
  registerFeatureCommandExecutor,
  registerFeaturePaletteOpener,
  runFeatureCommand,
  subscribeFeatureCommandTarget,
  toggleActiveInspector,
} from './featureCommands';
import {
  featureCommandViews,
  type FeatureActionLike,
  type FeatureCommandOwner,
} from '../../../shared/commands';

const FEATURE_ID = 'abcd1234ef567890';

let unregister: (() => void) | null = null;

afterEach(() => {
  unregister?.();
  unregister = null;
});

function viewsOf(actions: readonly FeatureActionLike[] | null, owner: FeatureCommandOwner = {}) {
  return actions === null ? null : featureCommandViews(actions, owner, { hasSelection: true });
}

function register(
  featureId: string,
  actions: readonly FeatureActionLike[] | null,
  run = vi.fn(),
  toggleInspector = vi.fn(),
  busy = () => false,
) {
  unregister = registerFeatureCommandExecutor({
    featureId,
    commands: () => viewsOf(actions),
    busy,
    run,
    toggleInspector,
  });
  return { run, toggleInspector };
}

const startEnabled: FeatureActionLike[] = [
  { id: 'start', enabled: true, disabledReasons: [] },
  {
    id: 'pause-stop',
    enabled: false,
    disabledReasons: [{ code: 'not_running', message: 'nothing is running' }],
  },
];

describe('the feature command funnel', () => {
  it('refuses a click whose owner context changed, without retargeting it', () => {
    let context = featureCommandContextOf('local', {
      id: FEATURE_ID,
      activeRun: 3,
    });
    const run = vi.fn();
    unregister = registerFeatureCommandExecutor({
      featureId: FEATURE_ID,
      commands: () => viewsOf(startEnabled),
      context: () => context,
      busy: () => false,
      run,
      toggleInspector: vi.fn(),
    });
    const shown = context;
    expect(activeFeatureCommandTarget()?.context).toBe(shown);

    // A new run (or another server, pass or schedule) replaced the owner.
    context = featureCommandContextOf('local', { id: FEATURE_ID, activeRun: 4 });
    expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID, context: shown })).toBe(
      'changed',
    );
    expect(run).not.toHaveBeenCalled();

    expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID, context })).toBe('executed');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('names server, run, pass and schedule in the owner context', () => {
    const base = { id: FEATURE_ID, activeRun: 3 };
    const context = featureCommandContextOf('local', base);
    expect(featureCommandContextOf('remote', base)).not.toBe(context);
    expect(
      featureCommandContextOf('local', {
        ...base,
        autoResume: {
          provider: 'claude',
          resetAt: '2026-12-14T10:00:00Z',
          resumeAt: '2026-12-14T10:01:00Z',
          scheduledAt: '2026-12-14T09:00:00Z',
        },
      }),
    ).not.toBe(context);
  });

  it('runs an enabled command against the registered cockpit', () => {
    const { run } = register(FEATURE_ID, startEnabled);
    expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID })).toBe('executed');
    expect(run).toHaveBeenCalledWith('feature.start');
  });

  it('no-ops a command the live catalogue no longer enables', () => {
    const { run } = register(FEATURE_ID, startEnabled);
    expect(runFeatureCommand('feature.pause-stop', { featureId: FEATURE_ID })).toBe('not-enabled');
    expect(run).not.toHaveBeenCalled();
  });

  it('re-reads the catalogue at invocation, so an enablement change lands', () => {
    let actions: FeatureActionLike[] = [{ id: 'start', enabled: false, disabledReasons: [] }];
    const run = vi.fn();
    unregister = registerFeatureCommandExecutor({
      featureId: FEATURE_ID,
      commands: () => viewsOf(actions),
      busy: () => false,
      run,
      toggleInspector: vi.fn(),
    });
    expect(runFeatureCommand('feature.start')).toBe('not-enabled');
    actions = [{ id: 'start', enabled: true, disabledReasons: [] }];
    expect(runFeatureCommand('feature.start')).toBe('executed');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('no-ops when the invocation targets a feature the mounted cockpit is not showing', () => {
    const { run } = register(FEATURE_ID, startEnabled);
    expect(runFeatureCommand('feature.start', { featureId: '1234abcd5678ef90' })).toBe('no-target');
    expect(run).not.toHaveBeenCalled();
  });

  it('no-ops with no cockpit mounted at all', () => {
    expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID })).toBe('no-target');
    expect(toggleActiveInspector()).toBe(false);
  });

  it('always allows Configuration, which has no server action', () => {
    const { run } = register(FEATURE_ID, []);
    expect(runFeatureCommand('feature.configuration')).toBe('executed');
    expect(run).toHaveBeenCalledWith('feature.configuration');
  });

  it('flips the mounted cockpit inspector', () => {
    const { toggleInspector } = register(FEATURE_ID, startEnabled);
    expect(toggleActiveInspector()).toBe(true);
    expect(toggleInspector).toHaveBeenCalledTimes(1);
  });

  it('drops its registration when the cockpit unmounts', () => {
    const { run } = register(FEATURE_ID, startEnabled);
    unregister?.();
    unregister = null;
    expect(runFeatureCommand('feature.start')).toBe('no-target');
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a delayed click whose effect changed since it was shown', () => {
    let owner: FeatureCommandOwner = {};
    const actions: FeatureActionLike[] = [{ id: 'pause-stop', enabled: true, disabledReasons: [] }];
    const run = vi.fn();
    unregister = registerFeatureCommandExecutor({
      featureId: FEATURE_ID,
      commands: () => viewsOf(actions, owner),
      busy: () => false,
      run,
      toggleInspector: vi.fn(),
    });
    // The menu showed Stop; meanwhile a usage-limit schedule turned the verb
    // into Cancel auto-resume. Neither is run in the other's place.
    owner = { autoResumePending: true };
    expect(
      runFeatureCommand('feature.pause-stop', { featureId: FEATURE_ID, effect: 'pause-stop:stop' }),
    ).toBe('changed');
    owner = {};
    expect(
      runFeatureCommand('feature.pause-stop', {
        featureId: FEATURE_ID,
        effect: 'pause-stop:cancel-auto-resume',
      }),
    ).toBe('changed');
    expect(run).not.toHaveBeenCalled();
    expect(
      runFeatureCommand('feature.pause-stop', { featureId: FEATURE_ID, effect: 'pause-stop:stop' }),
    ).toBe('executed');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('refuses a second invocation while the owner is busy, so overlapping entry points run once', () => {
    let busy = false;
    const run = vi.fn(() => {
      busy = true;
    });
    register(FEATURE_ID, startEnabled, run, vi.fn(), () => busy);
    expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID })).toBe('executed');
    expect(runFeatureCommand('feature.start', { featureId: FEATURE_ID })).toBe('busy');
    expect(runFeatureCommand('feature.start')).toBe('busy');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('tells subscribers when the owner registers, changes or leaves', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeFeatureCommandTarget(listener);
    register(FEATURE_ID, startEnabled);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(activeFeatureCommandTarget()?.commands?.[0]).toMatchObject({ id: 'feature.start' });
    notifyFeatureCommandsChanged();
    expect(listener).toHaveBeenCalledTimes(2);
    unregister?.();
    unregister = null;
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    notifyFeatureCommandsChanged();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('opens the palette at the feature commands for “Why unavailable?”', () => {
    expect(openFeatureCommandReasons()).toBe(false);
    const open = vi.fn();
    const release = registerFeaturePaletteOpener(open);
    expect(openFeatureCommandReasons()).toBe(true);
    expect(open).toHaveBeenCalledWith('feature');
    release();
    expect(openFeatureCommandReasons()).toBe(false);
  });

  it('derives the effect-shaping facts from a snapshot', () => {
    expect(
      featureCommandOwnerOf({
        autoResume: {
          provider: 'claude',
          resetAt: '2026-12-14T10:00:00Z',
          resumeAt: '2026-12-14T10:01:00Z',
          scheduledAt: '2026-12-14T09:00:00Z',
        },
        failure: undefined,
        currentPhase: 'Plan',
        setup: undefined,
      }),
    ).toEqual({
      autoResumePending: true,
      iterationBudgetExhausted: false,
      planPhase: true,
      setupFailed: false,
    });
  });
});
