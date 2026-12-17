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

import { useId, type CSSProperties } from 'react';
import type { SupervisorState } from '../../../../shared/ipc';

/**
 * The context gauge: unknown is its own state (never a measured zero), 80 %
 * and above is named in words, and the token counts are reachable by
 * keyboard as the gauge's description and focus tip.
 */
export function SupervisorContextRing({ usage }: { usage: SupervisorState['contextUsage'] }) {
  const descriptionId = useId();
  const percent = usage?.percent ?? 0;
  const warning = usage !== null && percent >= 80;
  const label =
    usage === null
      ? 'Context usage unknown'
      : `Context usage ${percent}%${warning ? ', near the limit' : ''}`;
  const detail =
    usage === null
      ? 'Usage is reported after the next turn.'
      : `${usage.usedTokens.toLocaleString()} of ${usage.windowTokens.toLocaleString()} context tokens used, ${Math.max(0, usage.windowTokens - usage.usedTokens).toLocaleString()} available`;
  return (
    <span
      className="supervisor-context-ring"
      data-testid="supervisor-context-ring"
      data-tone={warning ? 'warning' : 'neutral'}
      data-known={usage !== null}
      role="img"
      tabIndex={0}
      aria-label={label}
      aria-describedby={descriptionId}
      title={detail}
      style={{ '--context-fill': `${percent}%` } as CSSProperties}
    >
      <span id={descriptionId} className="sr-only">
        {detail}
      </span>
    </span>
  );
}
