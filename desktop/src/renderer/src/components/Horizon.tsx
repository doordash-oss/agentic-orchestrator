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

import { memo } from 'react';

/** A relief print built from six silhouettes. Generate the ridge paths
 * once and let the workspace palette color the scene. */
function ridge(heights: number[], layer: number): string {
  const points = Array.from({ length: 301 }, (_, i) => {
    const x = i * 2;
    const t = (i / 300) * (heights.length - 1);
    const j = Math.floor(t);
    const a = heights[j] ?? 0;
    const b = heights[j + 1] ?? a;
    const noise =
      Math.sin(x * 0.73 + layer) +
      2 * Math.sin(x * 0.24 + layer) +
      1.2 * Math.sin(x * 1.96) +
      0.8 * Math.sin(x * 4.8 + layer);
    return [x, (a + (b - a) * (t - j) + noise * (1 - layer / 7)).toFixed(1)].join(',');
  });
  return 'M' + points.join(' ') + ' V260 H0Z';
}

const ridges = [
  [146, 138, 135, 124, 126, 106, 95, 102, 91, 96, 78, 71, 78, 62, 81, 76, 85, 77, 70, 67, 56],
  [142, 140, 138, 142, 129, 124, 112, 117, 110, 119, 102, 93, 96, 87, 85, 65, 53, 73, 86, 80, 96],
  [
    152, 145, 141, 138, 134, 123, 125, 131, 122, 116, 121, 111, 95, 90, 109, 98, 106, 99, 82, 77,
    63,
  ],
  [
    150, 155, 151, 147, 137, 147, 141, 138, 142, 130, 123, 108, 121, 128, 122, 114, 96, 88, 102,
    120, 121,
  ],
  [
    171, 161, 166, 168, 157, 159, 154, 153, 149, 152, 140, 137, 135, 123, 121, 116, 129, 115, 104,
    94, 72,
  ],
  [
    202, 201, 195, 190, 187, 185, 182, 176, 171, 173, 165, 155, 149, 147, 157, 149, 151, 145, 133,
    117, 104,
  ],
].map(ridge);

// The nearest wooded slope breaks up the line where the scene meets the draft.
const trees = Array.from({ length: 56 }, (_, i) => {
  const x = 308 + 4 * i;
  const y = 202 - 0.27 * (x - 308) + 4 * Math.sin(x * 0.05);
  const h = 6 + 10 * Math.sin(i * 4.1) ** 2;
  return `M${x} ${Math.round(y - h)}l-3 9h1l-2 6v60h8v-60l-2-6h1Z`;
}).join('');

export const Horizon = memo(function Horizon() {
  return (
    <svg className="horizon" aria-hidden="true" viewBox="0 0 600 200" preserveAspectRatio="none">
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="var(--content)" />
          <stop offset=".36" stopColor="var(--sky)" />
          <stop offset=".7" stopColor="var(--haze)" />
        </linearGradient>
        <linearGradient id="sun" x2="0" y2="1">
          <stop stopColor="var(--sun)" />
          <stop offset="1" stopColor="var(--haze)" />
        </linearGradient>
        <pattern id="print" width="3" height="3" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r=".54" fill="currentColor" opacity=".23" />
        </pattern>
      </defs>
      <path fill="url(#sky)" d="M0 0H600V200H0z" />
      <circle cx="358" cy="66" r="37" fill="url(#sun)" />
      <g stroke="var(--content)" opacity=".7" strokeLinecap="round">
        <path d="M215 67h135m-48 4h68m30-21h76m-200 9h53m114-23h97" />
      </g>
      {ridges.map((d, i) => (
        <path key={i} d={d} fill={`var(--ridge-${i})`} />
      ))}
      <path d={trees} fill="var(--forest)" />
      <path fill="url(#print)" d="M0 0H600V200H0z" />
      <path
        d="M247 64q5-1 8 3 3-6 9-6m17-17q4 0 6 3 2-4 6-5m-83 38q4-1 6 2 2-4 6-4"
        fill="none"
        stroke="var(--muted)"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
});
