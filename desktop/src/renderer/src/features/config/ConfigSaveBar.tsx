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

/**
 * Reset, Save changes, the one status line and any actionable error, kept
 * together so both editors can pin them in reach. The status line is the
 * editor's only live region.
 */
import type { ReactNode } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';

export type SaveBarState =
  'unchanged' | 'unsaved' | 'saving' | 'saved' | 'rejected' | 'uncertain' | 'review' | 'paused';

export interface ConfigSaveBarProps {
  state: SaveBarState;
  message: ReactNode;
  error?: CanonicalError | null;
  canSave: boolean;
  canReset: boolean;
  saveLabel?: string;
  /** A recovery action shown beside Save (Check saved values, Retry). */
  recovery?: { label: string; onClick(): void; disabled?: boolean } | null;
  onSave(): void;
  onReset(): void;
}

export function ConfigSaveBar({
  state,
  message,
  error = null,
  canSave,
  canReset,
  saveLabel = 'Save changes',
  recovery = null,
  onSave,
  onReset,
}: ConfigSaveBarProps) {
  return (
    <footer className="config-editor__footer" data-state={state}>
      <div className="config-editor__footer-status">
        <span className="config-editor__status" role="status" data-state={state}>
          {message}
        </span>
        {/* The bar's own Save (or recovery action) is the retry, so the
         * error card carries no action of its own. */}
        {error === null ? null : <ErrorSurface error={error} variant="compact" />}
      </div>
      <div className="config-editor__actions">
        {recovery === null ? null : (
          <button
            type="button"
            className="config-editor__btn"
            onClick={recovery.onClick}
            disabled={recovery.disabled === true}
          >
            {recovery.label}
          </button>
        )}
        <button type="button" className="config-editor__btn" onClick={onReset} disabled={!canReset}>
          Reset
        </button>
        <button
          type="button"
          className="config-editor__btn config-editor__btn--primary"
          onClick={onSave}
          disabled={!canSave}
          aria-disabled={!canSave}
        >
          {saveLabel}
        </button>
      </div>
    </footer>
  );
}
