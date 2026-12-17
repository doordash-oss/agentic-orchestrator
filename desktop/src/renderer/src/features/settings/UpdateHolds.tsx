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
 * The unsent work holding a desktop restart, one row per draft, named by
 * kind, workspace and window — never its contents. Each row can return to
 * its owner, copy its text (main puts it on the clipboard) or, after an
 * inline confirmation naming that one item, discard it if it still matches
 * the revision listed. Resolving holds never installs: the person chooses
 * an install again afterwards.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type {
  CanonicalError,
  UpdateDraftHold,
  UpdateDraftHoldActionRequest,
  UpdateHoldResolution,
  UpdateState,
} from '../../../../shared/ipc';
import { holdKindLabel } from '../../../../shared/updateState';
import { parseIpcError } from '../../wizard/ipcError';

/** "unsent supervisor message in Studio": how copy and names refer to a hold. */
export function holdName(hold: UpdateDraftHold): string {
  const kind = holdKindLabel(hold.kind);
  return `${kind.charAt(0).toLowerCase()}${kind.slice(1)} in ${hold.workspace}`;
}

function outcomeNotice(
  outcome: UpdateHoldResolution['outcome'],
  name: string,
  state: UpdateState,
): string {
  switch (outcome) {
    case 'returned':
      return `Returned to the ${name}.`;
    case 'copied':
      return `Copied the ${name}. The draft is kept.`;
    case 'copy-failed':
      return `Couldn’t copy the ${name}. The draft is kept.`;
    case 'discarded':
      return (state.holds ?? []).length === 0
        ? `Discarded the ${name}. Nothing else holds the restart; choose an install again when you’re ready.`
        : `Discarded the ${name}.`;
    case 'changed':
      return `The ${name} changed since it was listed, so it was kept. Review it, then choose again.`;
    case 'gone':
      return `The ${name} is no longer held.`;
    case 'unavailable':
      return `The ${name} can’t be reached now. It was kept.`;
  }
}

export function UpdateHolds({
  holds,
  onResolved,
  onNotice,
  onError,
}: {
  holds: readonly UpdateDraftHold[];
  onResolved(state: UpdateState): void;
  /** Announced through the pane's status line. */
  onNotice(notice: string): void;
  onError(error: CanonicalError): void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  /** The one hold being confirmed for discard, at the revision the person saw. */
  const [confirming, setConfirming] = useState<{ id: string; revision: string } | null>(null);
  const discardTriggers = useRef(new Map<string, HTMLButtonElement>());
  const keepButton = useRef<HTMLButtonElement | null>(null);
  const questionId = useId();

  const confirmingHold =
    confirming === null ? undefined : holds.find((hold) => hold.id === confirming.id);

  /** The row whose Discard… regains focus once its confirmation closes. */
  const returnFocusTo = useRef<string | null>(null);

  useEffect(() => {
    if (confirming !== null) {
      keepButton.current?.focus();
      return;
    }
    const id = returnFocusTo.current;
    returnFocusTo.current = null;
    if (id !== null) discardTriggers.current.get(id)?.focus();
  }, [confirming]);

  const keep = (id: string): void => {
    returnFocusTo.current = id;
    setConfirming(null);
  };

  const act = async (hold: UpdateDraftHold, request: UpdateDraftHoldActionRequest) => {
    setBusy(hold.id);
    try {
      const result = await window.agentico.resolveUpdateDraftHold(request);
      onResolved(result.state);
      onNotice(outcomeNotice(result.outcome, holdName(hold), result.state));
    } catch (error: unknown) {
      onError(parseIpcError(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="update-holds">
      <p className="update-holds__title">Unsent work holds the restart</p>
      <ul className="update-holds__list">
        {holds.map((hold) => {
          const name = holdName(hold);
          const pending = busy !== null;
          const confirmingThis = confirmingHold?.id === hold.id;
          return (
            <li key={hold.id} className="update-holds__item">
              <span className="update-holds__name">
                <span>{holdKindLabel(hold.kind)}</span>
                <span className="update-holds__where">
                  {hold.workspace} ·{' '}
                  {hold.window === 'settings' ? 'this Settings window' : 'the main window'}
                </span>
              </span>
              {confirmingThis && confirming !== null ? (
                <div className="update-holds__confirm" role="group" aria-label="Confirm discard">
                  <p id={questionId} className="update-holds__question">
                    Discard the {name}? It can’t be recovered.
                  </p>
                  <span className="update-holds__actions">
                    <button
                      type="button"
                      className="settings-panel__root-btn"
                      ref={keepButton}
                      onClick={() => keep(hold.id)}
                      disabled={pending}
                    >
                      Keep it
                    </button>
                    <button
                      type="button"
                      className="settings-panel__root-btn settings-panel__root-btn--danger"
                      aria-describedby={questionId}
                      onClick={() => {
                        const revision = confirming.revision;
                        setConfirming(null);
                        void act(hold, { holdId: hold.id, action: 'discard', revision });
                      }}
                      disabled={pending}
                    >
                      Discard
                    </button>
                  </span>
                </div>
              ) : (
                <span className="update-holds__actions">
                  {hold.reachable === true ? (
                    <button
                      type="button"
                      className="settings-panel__root-btn"
                      aria-label={`Return to ${name}`}
                      onClick={() => void act(hold, { holdId: hold.id, action: 'return' })}
                      disabled={pending}
                    >
                      Return
                    </button>
                  ) : null}
                  {hold.copyable === true ? (
                    <button
                      type="button"
                      className="settings-panel__root-btn"
                      aria-label={`Copy ${name}`}
                      onClick={() => void act(hold, { holdId: hold.id, action: 'copy' })}
                      disabled={pending}
                    >
                      Copy
                    </button>
                  ) : null}
                  {hold.revision !== undefined ? (
                    <button
                      type="button"
                      className="settings-panel__root-btn settings-panel__root-btn--danger"
                      aria-label={`Discard ${name}…`}
                      ref={(element) => {
                        if (element === null) discardTriggers.current.delete(hold.id);
                        else discardTriggers.current.set(hold.id, element);
                      }}
                      onClick={() => {
                        const revision = hold.revision;
                        if (revision !== undefined) setConfirming({ id: hold.id, revision });
                      }}
                      disabled={pending}
                    >
                      Discard…
                    </button>
                  ) : null}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <p className="update-holds__hint">
        Return to each item to send or save it, copy it, or discard it here. Nothing is sent or
        discarded for you, and nothing installs until you choose an install again.
      </p>
    </div>
  );
}
