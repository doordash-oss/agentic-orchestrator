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

/** The one status line both configuration editors show beside Save. */
import type { CanonicalError } from '../../../../shared/ipc';
import type { SaveBarState } from './ConfigSaveBar';
import type { SaveState } from './useConfigDraft';

export interface StatusInput {
  save: SaveState;
  dirty: boolean;
  conflicts: number;
  paused: boolean;
  owner: string;
  effectNote: string;
  /** Overrides the saved line (a paired save that saved its first step). */
  savedNote?: string;
}

export interface StatusLine {
  state: SaveBarState;
  message: string;
  error: CanonicalError | null;
}

export function statusLine({
  save,
  dirty,
  conflicts,
  paused,
  owner,
  effectNote,
  savedNote,
}: StatusInput): StatusLine {
  if (save.kind === 'saving') return { state: 'saving', message: 'Saving…', error: null };
  if (save.kind === 'verifying') {
    return { state: 'saving', message: 'Checking what was saved…', error: null };
  }
  if (save.kind === 'uncertain') {
    return {
      state: 'uncertain',
      message:
        save.verifyError === undefined
          ? `The save may or may not have reached ${owner}. Check what was saved before saving again.`
          : `Couldn’t check what was saved on ${owner}. Retry the check when it responds.`,
      error: save.verifyError ?? save.error,
    };
  }
  if (paused) {
    return {
      state: 'paused',
      message: `Paused while ${owner} reconnects. Your unsaved edits are kept and checked again when it’s back.`,
      error: null,
    };
  }
  if (conflicts > 0) {
    return {
      state: 'review',
      message: 'Choose a value for each setting that changed elsewhere, then save.',
      error: null,
    };
  }
  if (save.kind === 'rejected') {
    return { state: 'rejected', message: 'Not saved. Your changes are kept.', error: save.error };
  }
  if (save.kind === 'stopped') {
    const message =
      save.reason === 'target-changed'
        ? 'Not saved: the connection changed before saving, so nothing was sent. Your edits are kept.'
        : save.reason === 'pair-changed'
          ? 'Not saved: the parent and pass pairing changed. Review the settings below, then save again.'
          : save.reason === 'mismatch'
            ? `${owner} now shows different values than this save sent. Review them, then save again if needed.`
            : `Not saved: these settings changed on ${owner} since you opened them. Your edits were combined with the new values; review them, then save again.`;
    return { state: 'review', message, error: null };
  }
  if (dirty) return { state: 'unsaved', message: 'Unsaved changes', error: null };
  if (save.kind === 'saved') {
    return { state: 'saved', message: savedNote ?? `Saved. ${effectNote}`, error: null };
  }
  return { state: 'unchanged', message: effectNote, error: null };
}
