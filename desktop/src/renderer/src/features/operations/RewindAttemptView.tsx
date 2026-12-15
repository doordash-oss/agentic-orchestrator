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
 * What the rewind sheet shows once the request has left: progress without
 * Cancel, a read-only determination after a lost reply, and the uncertain,
 * superseded or refused endings. No view here can send Rewind again; an
 * uncertain one offers only the read-only **Check again**.
 */
import type { ReactNode, RefObject } from 'react';
import { ErrorSurface } from '../../components/ErrorSurface';
import type { RewindAttempt } from './rewindAttempt';

export function rewindAttemptView(
  attempt: RewindAttempt,
  handlers: {
    /** Names the feature when an error offers Explain in chat. */
    featureName: string;
    progressRef: RefObject<HTMLParagraphElement | null>;
    onCheckAgain(): void;
    onBackToReview(): void;
    onClose(): void;
  },
): { body: ReactNode; footer: ReactNode } {
  const state = attempt.state;
  const close = (
    <button
      type="button"
      className="operation-sheet__button operation-sheet__button--primary"
      onClick={handlers.onClose}
      data-initial-focus
    >
      Close
    </button>
  );
  switch (state.kind) {
    case 'sending':
    case 'applied':
      return {
        body: (
          <p
            ref={handlers.progressRef}
            tabIndex={-1}
            className="rewind-sheet__progress"
            data-initial-focus
          >
            Sealing Run {attempt.sourceRun} and starting the new run. This cannot be cancelled; the
            outcome opens on the new run.
          </p>
        ),
        footer: <p className="operation-sheet__footer-note">Waiting for the server…</p>,
      };
    case 'determining':
      return {
        body: (
          <>
            {state.error !== null ? (
              <ErrorSurface
                error={state.error}
                variant="compact"
                caption="Rewind outcome unknown"
                explain={{ featureName: handlers.featureName }}
              />
            ) : null}
            <p
              ref={handlers.progressRef}
              tabIndex={-1}
              className="rewind-sheet__progress"
              data-initial-focus
            >
              Reading Run {attempt.sourceRun}&apos;s history to find out whether the rewind took
              effect. Nothing is sent again.
            </p>
          </>
        ),
        footer: <p className="operation-sheet__footer-note">Checking run history…</p>,
      };
    case 'uncertain':
      return {
        body: (
          <>
            {state.error !== null ? (
              <ErrorSurface
                error={state.error}
                variant="compact"
                caption="Rewind outcome unknown"
                explain={{ featureName: handlers.featureName }}
              />
            ) : null}
            <p>{state.message}</p>
            {state.message.includes('may already have changed') ? null : (
              <p>
                Sessions, the pipeline, pull requests, backups or working copies may already have
                changed.
              </p>
            )}
            <p>
              Rewind will not be sent again. The feature keeps this status with Check again until
              the outcome is known.
            </p>
          </>
        ),
        footer: (
          <>
            <button
              type="button"
              className="operation-sheet__button"
              onClick={handlers.onCheckAgain}
            >
              Check again
            </button>
            {close}
          </>
        ),
      };
    case 'superseded':
      return {
        body: (
          <>
            {state.error !== null ? (
              <ErrorSurface
                error={state.error}
                variant="compact"
                caption="Rewind reply lost"
                explain={{ featureName: handlers.featureName }}
              />
            ) : null}
            <p>{state.message}</p>
            <p>The run history shows which rewind sealed it.</p>
          </>
        ),
        footer: close,
      };
    case 'rejected':
      return {
        body: (
          <ErrorSurface
            error={state.error}
            variant="compact"
            caption="Rewind was not accepted"
            explain={{ featureName: handlers.featureName }}
          />
        ),
        footer: (
          <>
            <button
              type="button"
              className="operation-sheet__button"
              onClick={handlers.onBackToReview}
            >
              Back to review
            </button>
            {close}
          </>
        ),
      };
  }
}
