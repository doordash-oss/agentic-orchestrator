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

import { useRef } from 'react';
import { useModalDismiss } from '../useModalDismiss';

interface ConsentDialogProps {
  /** Absolute folder the server would initialize. */
  path: string;
  /** Where the change happens, e.g. “this computer”. */
  computer: string;
  /** A parent configured only for this initialization, then removed. */
  temporaryParent?: string | null;
  busy: boolean;
  onConfirm(): void;
  onCancel(): void;
}

/**
 * The one confirmation for server-owned `git init`, shared by Describe and
 * Settings. It names the computer, the target, the empty-folder rule, the
 * Git initialization and the single empty commit, and — when no configured
 * root authorizes the target — the temporary parent root, what it can
 * expose and its planned removal. Cancel takes focus first and keeps the
 * reviewed folder editable behind it; while the request is in flight the
 * dialog cannot be dismissed, because dismissal could not undo it.
 */
export function ConsentDialog({
  path,
  computer,
  temporaryParent = null,
  busy,
  onConfirm,
  onCancel,
}: ConsentDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const confirmedRef = useRef(false);
  useModalDismiss(dialogRef, () => {
    if (!busy) onCancel();
  });

  return (
    <div className="consent-dialog__scrim">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="consent-dialog-title"
        aria-describedby="consent-dialog-consequence"
        className="consent-dialog"
        tabIndex={-1}
      >
        <h2 id="consent-dialog-title" className="consent-dialog__title">
          Initialize a new repository?
        </h2>
        <div id="consent-dialog-consequence" className="consent-dialog__body">
          <p>On {computer}, Agentico will turn this folder into a Git repository:</p>
          <code className="consent-dialog__path">{path}</code>
          <ul className="consent-dialog__effects">
            <li>The folder must be empty; the server refuses a folder that holds anything.</li>
            <li>
              Git initializes it (like <code>git init</code>) on Git’s initial branch.
            </li>
            <li>One empty commit is made with Agentico’s identity. Nothing is pushed.</li>
          </ul>
          {temporaryParent === null ? null : (
            <div className="consent-dialog__temporary">
              <p>
                No workspace root contains this folder, so Agentico also adds its parent as a
                workspace root for the duration of this step:
              </p>
              <code className="consent-dialog__path">{temporaryParent}</code>
              <p>
                Other repositories in that parent may appear in discovery briefly. Agentico removes
                the parent again when initialization finishes or fails; the folder itself stays
                configured.
              </p>
            </div>
          )}
          <p>If you cancel, nothing is created and no root is added.</p>
        </div>
        <div className="consent-dialog__actions">
          <button type="button" data-initial-focus onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="consent-dialog__confirm"
            aria-busy={busy}
            onClick={() => {
              // One deliberate activation begins the work; repeats are inert.
              if (busy || confirmedRef.current) return;
              confirmedRef.current = true;
              onConfirm();
            }}
            disabled={busy}
          >
            {busy ? 'Initializing…' : 'Initialize repository'}
          </button>
        </div>
      </div>
    </div>
  );
}
