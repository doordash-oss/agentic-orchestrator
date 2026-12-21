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

import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Look, LookOptionId } from '../../../../shared/ipc';
import { lookLayout } from './lookLayout';
import type { LookPosition } from './LookViewer';
import type { LookPictures } from './useLookPictures';

/** A phone screen, until the first picture says otherwise. */
const DEFAULT_FRAME = { width: 786, height: 1704 };

/** The options side by side, every picture whole and the same size. */
export function LookOptions({
  look,
  pictures,
  chosen,
  disabled,
  labelledBy,
  onChoose,
  onOpen,
}: {
  look: Look;
  pictures: LookPictures;
  chosen: LookOptionId | null;
  disabled: boolean;
  labelledBy: string;
  onChoose(option: LookOptionId): void;
  onOpen(position: LookPosition): void;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ width: 1200, height: 480 });
  const name = useId();

  useLayoutEffect(() => {
    const element = areaRef.current;
    if (element === null) return;
    const measure = (): void => {
      if (element.clientWidth === 0) return;
      setArea({ width: element.clientWidth, height: element.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Pictures of one round normally share a size; if they don't, each still
  // fits whole inside the same frame.
  const sizes = look.options.flatMap((option) =>
    look.screens.flatMap((screen) => {
      const picture = pictures.of(option.id, screen.id);
      return picture.state === 'ready' ? [picture.image] : [];
    }),
  );
  const frame =
    sizes.length === 0
      ? DEFAULT_FRAME
      : {
          width: Math.max(...sizes.map((size) => size.width)),
          height: Math.max(...sizes.map((size) => size.height)),
        };
  const layout = lookLayout({
    ...area,
    optionCount: look.options.length,
    screenCount: look.screens.length,
    aspect: frame.width / frame.height,
    naturalWidth: frame.width,
  });

  return (
    <div
      ref={areaRef}
      className="look__options"
      role="radiogroup"
      aria-labelledby={labelledBy}
      style={
        {
          '--look-columns': layout.columns,
          '--look-per-row': layout.perRow,
          '--look-picture-width': `${String(layout.pictureWidth)}px`,
          '--look-picture-aspect': `${String(frame.width)} / ${String(frame.height)}`,
        } as CSSProperties
      }
    >
      {look.options.map((option) => (
        <div key={option.id} className="look__option" data-chosen={chosen === option.id}>
          <label className="look__choice">
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={chosen === option.id}
              disabled={disabled}
              onChange={() => onChoose(option.id)}
            />
            <span>
              <b>{option.id}</b> {option.summary}
            </span>
          </label>
          <div className="look__pictures">
            {look.screens.map((screen) => {
              const picture = pictures.of(option.id, screen.id);
              const label = `${screen.name}, option ${option.id}`;
              return (
                <figure key={screen.id} className="look__picture">
                  {picture.state === 'failed' ? (
                    <div className="look__frame look__frame--failed">
                      <p>This picture couldn’t be loaded.</p>
                      <button
                        type="button"
                        className="review-doc__button"
                        aria-label={`Try again: ${label}`}
                        onClick={() => pictures.retryFailed()}
                      >
                        Try again
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="look__frame"
                      aria-label={`Open ${label}`}
                      aria-busy={picture.state === 'loading'}
                      onClick={() => onOpen({ option: option.id, screen: screen.id })}
                    >
                      {picture.state === 'ready' ? (
                        <img src={picture.image.url} alt={label} />
                      ) : null}
                    </button>
                  )}
                  <figcaption>{screen.name}</figcaption>
                </figure>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
