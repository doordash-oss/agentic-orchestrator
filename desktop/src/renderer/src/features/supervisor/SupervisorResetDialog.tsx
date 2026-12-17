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
 * Confirms "New conversation" when work would be lost: a turn in progress
 * or queued messages. Shown only then; an idle conversation resets at once.
 */
import { useState } from 'react';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';

/** What starting over would end or discard, as the dialog names it. */
export interface SupervisorResetImpact {
  /** A turn is starting, running or waiting for an answer. */
  turnActive: boolean;
  /** Queued messages, held ones included. */
  queued: number;
  /** A delivery whose outcome is unknown or still in flight. */
  unresolved: boolean;
  /** Running or watching background work, by name. */
  background: readonly string[];
  /** A pending model, effort or harness change that applies when the process exits. */
  pendingSettings: string | null;
}

/** True when starting over would lose or end something the person should confirm. */
export function resetNeedsConfirmation(impact: SupervisorResetImpact): boolean {
  return (
    impact.turnActive || impact.queued > 0 || impact.unresolved || impact.background.length > 0
  );
}

export function SupervisorResetDialog({
  impact,
  onCancel,
  onConfirm,
}: {
  impact: SupervisorResetImpact;
  onCancel(): void;
  onConfirm(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const close = (): void => {
    if (!busy) onCancel();
  };
  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  const { turnActive, queued, unresolved, background, pendingSettings } = impact;
  return (
    <SettingsConfirmationDialog ariaLabel="Start a new conversation" onCancel={close}>
      <div className="supervisor-switch-dialog">
        <h2>Start a new conversation?</h2>
        {turnActive ? <p>The current turn will be stopped.</p> : null}
        {background.length > 0 ? (
          <p>
            {background.length === 1
              ? `Background work will end: ${background[0]!}.`
              : `${String(background.length)} background tasks will end: ${background.join(', ')}.`}
          </p>
        ) : null}
        {queued > 0 ? (
          <p>
            {queued === 1
              ? 'The queued message will be discarded.'
              : `${String(queued)} queued messages will be discarded.`}
          </p>
        ) : null}
        {unresolved ? (
          <p>
            A message whose delivery isn't confirmed will be dropped from this window. It may
            already be in this conversation.
          </p>
        ) : null}
        {pendingSettings !== null ? (
          <p>The pending change to {pendingSettings} may apply as the supervisor stops.</p>
        ) : null}
        <p>
          Your unsent draft and its attachments stay. The harness and model stay the same, and this
          conversation stays on disk.
        </p>
        <div className="supervisor-switch-dialog__actions">
          <button type="button" onClick={close} disabled={busy} data-autofocus>
            Cancel
          </button>
          <button type="button" onClick={() => void confirm()} disabled={busy}>
            New conversation
          </button>
        </div>
      </div>
    </SettingsConfirmationDialog>
  );
}
