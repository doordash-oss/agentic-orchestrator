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
 * The tile-free Agentico A as SVG children: the human stroke, the agent
 * stroke leaning into it, and their exact overlap at the summit in a third
 * tone, as the app icon draws it (scripts/lib/brand-icons.mjs). The overlap
 * is the agent stroke masked by the human one, so it stays exact while the
 * strokes move. Colours come from the caller's CSS through the
 * `__human`, `__agent` and `__overlap` classes.
 */
import { useId } from 'react';
import { legPath, type MarkStrokes } from '../../../shared/brandMark';

export function BrandMarkStrokes({
  strokes,
  className,
}: {
  strokes: MarkStrokes;
  /** Block class the parts are named under (`<className>__human`, …). */
  className: string;
}) {
  const maskId = `brand-summit-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const human = legPath(strokes.leftFoot, strokes.apex);
  const agent = legPath(strokes.rightFoot, strokes.apex);
  const width = Number(strokes.width.toFixed(3));
  return (
    <>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse">
          <path
            className={`${className}__mask`}
            data-leg="human"
            d={human}
            stroke="#fff"
            strokeWidth={width}
          />
        </mask>
      </defs>
      <path className={`${className}__human`} data-leg="human" d={human} strokeWidth={width} />
      <path className={`${className}__agent`} data-leg="agent" d={agent} strokeWidth={width} />
      <path
        className={`${className}__overlap`}
        data-leg="agent"
        d={agent}
        strokeWidth={width}
        mask={`url(#${maskId})`}
      />
    </>
  );
}
