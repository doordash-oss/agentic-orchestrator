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
 * Asked when someone closes a configuration editor that still holds unsaved
 * edits. Keep editing is focused and returns to the draft; Discard is the
 * only way those edits go away.
 */
import { useId, useRef } from 'react';
import { useModalDismiss } from '../../components/useModalDismiss';

export function DismissDialog({
  subject,
  uncertain,
  onKeepEditing,
  onDiscard,
}: {
  /** What the edits belong to ("Search revamp", "Parent and Pass"). */
  subject: string;
  /** A save may have landed; discarding keeps whatever the server has. */
  uncertain: boolean;
  onKeepEditing(): void;
  onDiscard(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useModalDismiss(ref, onKeepEditing);
  return (
    <div className="consent-dialog__scrim">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="consent-dialog"
        tabIndex={-1}
      >
        <h2 id={titleId} className="consent-dialog__title">
          Discard unsaved configuration changes?
        </h2>
        <div id={descriptionId} className="consent-dialog__body">
          <p>
            Your changes to the configuration of {subject} haven’t been saved.
            {uncertain
              ? ' The last save may or may not have reached the server; discarding keeps whatever it has.'
              : ''}
          </p>
        </div>
        <div className="consent-dialog__actions">
          <button type="button" data-initial-focus onClick={onKeepEditing}>
            Keep editing
          </button>
          <button type="button" onClick={onDiscard}>
            Discard
          </button>
        </div>
      </div>
    </div>
  );
}
