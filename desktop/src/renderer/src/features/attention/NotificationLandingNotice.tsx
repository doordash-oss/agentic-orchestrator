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
 * Where a notification click explains itself: one muted line under the
 * toolbar, in the history notice's voice, with at most one action and its
 * own dismissal. It never takes focus and has no timer. While a dialog owns
 * the window the line is written inside that dialog instead, so no second
 * dialog ever lands on top of a form.
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useBlockingModalOpen } from '../../navigation/blockingModal';
import { useNotificationLanding, type LandingOutcome } from './notificationLanding';

export const BLOCKED_IN_DIALOG_TEXT =
  'A request is waiting. Find it in the inbox when you finish here.';
export const BLOCKED_IN_SETUP_TEXT = 'A request is waiting. Find it in the inbox after setup.';

function message(outcome: LandingOutcome): string | null {
  switch (outcome.kind) {
    case 'checking':
      return outcome.deliberate ? 'Checking the request…' : null;
    case 'expired':
      return 'That request is no longer waiting.';
    case 'foreign-server':
      return 'That alert came from another server. Check its inbox after switching to it.';
    case 'unverified':
      return 'Could not confirm that the request is still waiting.';
    case 'interrupted':
      return 'You kept working, so the request stayed closed.';
    case 'blocked':
    case 'idle':
      return null;
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

/** The topmost open modal dialog, if any. */
function topmostModal(): HTMLElement | null {
  const modals = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  return modals.length === 0 ? null : modals[modals.length - 1]!;
}

/** The workspace's line under the toolbar, and the in-dialog note. */
export function NotificationLandingNotice() {
  const { controller, outcome } = useNotificationLanding();
  const modalOpen = useBlockingModalOpen();
  const [host, setHost] = useState<HTMLElement | null>(null);

  // A dialog opening clears an offered action; the dialog closing clears
  // the note written inside it. Neither ever replays the click.
  useEffect(() => {
    if (controller === null) return;
    if (modalOpen && outcome.kind !== 'blocked' && outcome.kind !== 'checking') {
      if (outcome.kind !== 'idle') controller.dismiss();
    }
    if (!modalOpen && outcome.kind === 'blocked' && outcome.where === 'dialog') {
      controller.dismiss();
    }
  }, [controller, modalOpen, outcome]);

  useEffect(() => {
    setHost(outcome.kind === 'blocked' && outcome.where === 'dialog' ? topmostModal() : null);
  }, [outcome, modalOpen]);

  if (controller === null) return null;
  if (outcome.kind === 'blocked') {
    if (outcome.where !== 'dialog' || host === null) return null;
    return createPortal(
      <p className="dialog-request-note" role="status">
        {BLOCKED_IN_DIALOG_TEXT}
      </p>,
      host,
    );
  }
  const text = message(outcome);
  if (text === null) return null;
  const action =
    outcome.kind === 'unverified' ? 'Retry' : outcome.kind === 'interrupted' ? 'Open' : null;
  return (
    <div className="history-notice history-notice--request" role="status">
      <p className="history-notice__text">{text}</p>
      {action === null ? null : (
        <button
          type="button"
          className="history-notice__dismiss"
          onClick={() => controller.retry()}
        >
          {action}
        </button>
      )}
      {outcome.kind === 'checking' ? null : (
        <button
          type="button"
          className="history-notice__dismiss"
          onClick={() => controller.dismiss()}
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

/** The setup gate's note: requests wait in the inbox until setup is done. */
export function SetupRequestNote() {
  const { outcome } = useNotificationLanding();
  if (outcome.kind !== 'blocked' || outcome.where !== 'setup') return null;
  return (
    <p className="setup-request-note" role="status">
      {BLOCKED_IN_SETUP_TEXT}
    </p>
  );
}
