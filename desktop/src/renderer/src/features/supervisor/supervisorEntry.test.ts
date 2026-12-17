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

import { afterEach, describe, expect, it } from 'vitest';
import {
  claimSupervisorEntry,
  entryFocusTarget,
  resetSupervisorEntriesForTest,
  type EntryFocusInput,
} from './supervisorEntry';
import { welcomeSetupCue } from './supervisorWelcomeModel';

const ready: EntryFocusInput = {
  stateLoaded: true,
  historySettled: true,
  requestPending: false,
  returning: false,
  chosen: true,
};

describe('supervisor entry claims', () => {
  afterEach(() => resetSupervisorEntriesForTest());

  it('claims each server once per process, independently', () => {
    expect(claimSupervisorEntry('a')).toBe(true);
    expect(claimSupervisorEntry('a')).toBe(false);
    expect(claimSupervisorEntry('b')).toBe(true);
    expect(claimSupervisorEntry('a')).toBe(false);
  });
});

describe('entryFocusTarget', () => {
  it('waits for the read model and for history to settle', () => {
    expect(entryFocusTarget({ ...ready, stateLoaded: false })).toBeNull();
    expect(entryFocusTarget({ ...ready, historySettled: false })).toBeNull();
  });

  it('puts a pending request first, even before history settles', () => {
    expect(
      entryFocusTarget({ ...ready, requestPending: true, historySettled: false, returning: true }),
    ).toBe('request');
  });

  it('takes returning history to its heading and an empty chat to the composer', () => {
    expect(entryFocusTarget({ ...ready, returning: true })).toBe('history');
    expect(entryFocusTarget(ready)).toBe('composer');
  });

  it('sends an unconfigured empty chat to its setup control', () => {
    expect(entryFocusTarget({ ...ready, chosen: false })).toBe('setup');
    expect(entryFocusTarget({ ...ready, chosen: false, returning: true })).toBe('history');
  });
});

describe('welcomeSetupCue', () => {
  it('names the missing harness and model, or just the model', () => {
    expect(
      welcomeSetupCue({ harness: '', model: '', harnessLabel: '', usableHarnesses: ['claude'] }),
    ).toEqual({
      text: 'Choose the harness and model the supervisor runs on to start.',
      remedy: false,
    });
    expect(
      welcomeSetupCue({
        harness: 'claude',
        model: '',
        harnessLabel: 'Claude',
        usableHarnesses: ['claude'],
      }).text,
    ).toBe('Choose a Claude model for the supervisor to start.');
  });

  it('offers a remedy when no chat model is usable', () => {
    const cue = welcomeSetupCue({ harness: '', model: '', harnessLabel: '', usableHarnesses: [] });
    expect(cue.remedy).toBe(true);
    expect(cue.text).toMatch(/No chat models are available/);
  });

  it('does not claim a remedy while the catalogue loads', () => {
    expect(
      welcomeSetupCue({ harness: '', model: '', harnessLabel: '', usableHarnesses: null }).remedy,
    ).toBe(false);
  });
});
