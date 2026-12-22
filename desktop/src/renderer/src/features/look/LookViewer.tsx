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

import { useRef, type KeyboardEvent } from 'react';
import type { Look, LookOptionId } from '../../../../shared/ipc';
import { useModalDismiss } from '../../components/useModalDismiss';
import type { LookPictures } from './useLookPictures';

export interface LookPosition {
  option: LookOptionId;
  screen: string;
}

const ARROW_STEP: Readonly<Record<string, number>> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowDown: 1,
};

/**
 * One picture as large as the window allows. Left and right step through the
 * option's screens; up and down show the same screen in the other options.
 */
export function LookViewer({
  look,
  pictures,
  position,
  chosen,
  disabled,
  onMove,
  onChoose,
  onClose,
}: {
  look: Look;
  pictures: LookPictures;
  position: LookPosition;
  chosen: LookOptionId | null;
  /** No choosing while a decision is on its way. */
  disabled: boolean;
  onMove(position: LookPosition): void;
  onChoose(option: LookOptionId): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalDismiss(ref, onClose);
  const screenIndex = look.screens.findIndex((screen) => screen.id === position.screen);
  const optionIndex = look.options.findIndex((option) => option.id === position.option);
  const screen = look.screens[screenIndex];
  const option = look.options[optionIndex];
  if (screen === undefined || option === undefined) return null;
  const picture = pictures.of(option.id, screen.id);

  const step = (event: KeyboardEvent): void => {
    const delta = ARROW_STEP[event.key];
    if (delta === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const sideways = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const nextScreen = sideways ? look.screens[screenIndex + delta] : screen;
    const nextOption = sideways ? option : look.options[optionIndex + delta];
    if (nextScreen === undefined || nextOption === undefined) return;
    onMove({ option: nextOption.id, screen: nextScreen.id });
  };

  return (
    <div className="look-viewer__backdrop" onClick={onClose}>
      <div
        ref={ref}
        className="look-viewer"
        role="dialog"
        aria-modal="true"
        aria-label="Mockup"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={step}
      >
        <div className="look-viewer__bar">
          <div className="look-viewer__switch" role="group" aria-label="Option">
            {look.options.map(({ id }) => (
              <button
                key={id}
                type="button"
                className="look-viewer__segment"
                aria-label={`Option ${id}`}
                aria-pressed={id === option.id}
                onClick={() => onMove({ option: id, screen: screen.id })}
              >
                {id}
              </button>
            ))}
          </div>
          {look.screens.length > 1 ? (
            <div className="look-viewer__switch" role="group" aria-label="Screen">
              {look.screens.map(({ id, name }) => (
                <button
                  key={id}
                  type="button"
                  className="look-viewer__segment"
                  aria-pressed={id === screen.id}
                  onClick={() => onMove({ option: option.id, screen: id })}
                >
                  {name}
                </button>
              ))}
            </div>
          ) : null}
          <div className="look-viewer__actions">
            <button
              type="button"
              className="review-doc__button"
              disabled={disabled || chosen === option.id}
              onClick={() => onChoose(option.id)}
            >
              {chosen === option.id ? `${option.id} is chosen` : `Choose ${option.id}`}
            </button>
            <button type="button" className="review-doc__button" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        <div className="look-viewer__stage" tabIndex={-1} data-initial-focus>
          {picture.state === 'ready' ? (
            <img
              src={picture.image.url}
              alt={`${screen.name}, option ${option.id}`}
              width={picture.image.width}
              height={picture.image.height}
            />
          ) : picture.state === 'loading' ? (
            <p role="status">Loading picture…</p>
          ) : (
            <div className="look-viewer__failed" role="status">
              <p>This picture couldn’t be loaded.</p>
              <button
                type="button"
                className="review-doc__button"
                onClick={() => pictures.retryFailed()}
              >
                Try again
              </button>
            </div>
          )}
        </div>
        <div className="look-viewer__foot">
          <p>{option.summary}</p>
          <p className="look-viewer__keys">
            {look.screens.length > 1 ? (
              <span>
                <kbd>←</kbd> <kbd>→</kbd> screens
              </span>
            ) : null}
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> options
            </span>
          </p>
        </div>
        <p className="visually-hidden" aria-live="polite">
          {`${screen.name}, option ${option.id}`}
        </p>
      </div>
    </div>
  );
}
