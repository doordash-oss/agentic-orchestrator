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

import type { SVGProps } from 'react';
import { fitMark } from '../../../shared/brandMark';
import { BrandMarkStrokes } from './BrandMarkStrokes';

/**
 * Minimal inline icons in the Lucide visual style (24px grid, 2px stroke).
 * Kept local to avoid a runtime icon dependency in a sandboxed app.
 */
function Icon({ children, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {children}
    </svg>
  );
}

export function MaximizeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
      <path d="M3 16v3a2 2 0 0 0 2 2h3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </Icon>
  );
}

/**
 * The pinned Supervisor row's leading mark, shaped after SF Symbols'
 * `text.bubble`: the one row that is a place rather than a feature carries a
 * glyph where feature rows carry a status dot, and the place is a
 * conversation.
 */
export function SupervisorIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M5 4.5h14a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-7.5L7 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V6A1.5 1.5 0 0 1 5 4.5Z" />
      <path d="M8 9h8" />
      <path d="M8 12h5" />
    </Icon>
  );
}

/** The supervisor composer's Stop action, shaped after SF Symbols' `stop.fill`. */
export function StopIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function MinimizeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M8 3v3a2 2 0 0 1-2 2H3" />
      <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
      <path d="M3 16h3a2 2 0 0 1 2 2v3" />
      <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
    </Icon>
  );
}

/** Back, shaped after SF Symbols' `chevron.left`. */
export function ChevronLeftIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M15 18l-6-6 6-6" />
    </Icon>
  );
}

/** Forward, shaped after SF Symbols' `chevron.right`. */
export function ChevronRightIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M9 18l6-6-6-6" />
    </Icon>
  );
}

/** Disclosure chevron for split buttons and menus, shaped after SF Symbols' `chevron.down`. */
export function ChevronDownIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M6 9l6 6 6-6" />
    </Icon>
  );
}

/** The toolbar attention trigger, shaped after SF Symbols' `bell`. */
export function BellIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M18 8a6 6 0 0 0-12 0c0 4.5-1.5 6-2 6.5h16c-.5-.5-2-2-2-6.5" />
      <path d="M10.3 18.5a2 2 0 0 0 3.4 0" />
    </Icon>
  );
}

/** The toolbar Recovery trigger, shaped after SF Symbols' `lifepreserver`. */
export function RecoveryIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="3.5" />
      <path d="m5.6 5.6 3.9 3.9" />
      <path d="m14.5 9.5 3.9-3.9" />
      <path d="m14.5 14.5 3.9 3.9" />
      <path d="m9.5 14.5-3.9 3.9" />
    </Icon>
  );
}

/**
 * The Supervisor's "New conversation" toolbar action once narrow windows
 * collapse it to an icon, shaped after SF Symbols' `square.and.pencil`.
 */
export function NewConversationIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" />
      <path d="M18.4 2.6a2 2 0 0 1 2.9 2.9L12 14.8l-4 1 1-4Z" />
    </Icon>
  );
}

/** The transient toolbar update trigger, shaped after SF Symbols' `arrow.down.circle`. */
export function UpdateIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v9" />
      <path d="m8.5 13 3.5 3.5 3.5-3.5" />
    </Icon>
  );
}

export function CloseIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Icon>
  );
}

/* --- Settings pane glyphs -------------------------------------------------
 * One per pane in the Settings window's source list, in the same 24px/2px
 * vocabulary as the icons above so the list reads as part of the same set.
 */

/** Workspace roots, shaped after SF Symbols' `folder`. */
export function FolderIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M3 8.5A2 2 0 0 1 5 6.5h3.6a2 2 0 0 1 1.5.7l1 1.3H19a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </Icon>
  );
}

/** Servers, shaped after SF Symbols' `server.rack`. */
export function ServersIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <rect x="3.5" y="4.5" width="17" height="6.5" rx="1.5" />
      <rect x="3.5" y="13" width="17" height="6.5" rx="1.5" />
      <path d="M7 7.75h.01M7 16.25h.01" />
    </Icon>
  );
}

/** Providers, shaped after SF Symbols' `cpu`. */
export function ProvidersIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <rect x="8" y="8" width="8" height="8" rx="1.5" />
      <path d="M12 4v4M12 16v4M4 12h4M16 12h4" />
    </Icon>
  );
}

/** Appearance, shaped after SF Symbols' `circle.lefthalf.filled`. */
export function AppearanceIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5a8.5 8.5 0 0 0 0 17Z" fill="currentColor" stroke="none" />
    </Icon>
  );
}

/** Diagnostics, shaped after SF Symbols' `waveform.path`. */
export function DiagnosticsIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M3 12h3l2.5-6 3 12L14 9l2 3h5" />
    </Icon>
  );
}

/** Advanced, shaped after SF Symbols' `slider.horizontal.3`. */
export function AdvancedIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
      <circle cx="9" cy="7" r="2" />
      <circle cx="15" cy="12" r="2" />
      <circle cx="8" cy="17" r="2" />
    </Icon>
  );
}

/** Workspace defaults, shaped after SF Symbols' `list.bullet.rectangle`. */
export function DefaultsIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M7.5 9.5h.01M11 9.5h5.5M7.5 14.5h.01M11 14.5h5.5" />
    </Icon>
  );
}

/* --- Canonical error classes ------------------------------------------------
 * One glyph per error class, in the same 24px/2px vocabulary as the icons
 * above, so an ErrorSurface header reads as part of the same set.
 */

/** Blocking errors, shaped after Lucide's `circle-alert`. */
export function CircleAlertIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </Icon>
  );
}

/** Needs-your-action errors, shaped after Lucide's `wrench`. */
export function WrenchIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="m14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </Icon>
  );
}

/** Warnings, shaped after Lucide's `triangle-alert`. */
export function TriangleAlertIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 20h16a2 2 0 0 0 1.73-2Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </Icon>
  );
}

export function CopyIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </Icon>
  );
}

/**
 * The Agentico monogram without the tile: the master strokes from
 * src/shared/brandMark.ts at the optical weight for `size`. The human
 * stroke follows the text colour, the agent stroke is the brand cobalt, and
 * they overlap only at the summit in a third tone. No glare, no gradient.
 */
export function AgenticoMonogram({
  size = 40,
  className,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      {...props}
      className={className === undefined ? 'agentico-monogram' : `agentico-monogram ${className}`}
    >
      <BrandMarkStrokes
        strokes={fitMark({ x: 0, y: 0, width: 24, height: 24 }, size)}
        className="agentico-monogram"
      />
    </svg>
  );
}

export function PlusIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M5 12h14M12 5v14" />
    </Icon>
  );
}
export function SettingsIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="m10 3 .6-1h2.8L15 5l2 .9 3.2-.3 1.4 2.5-1.8 2.6V13l1.8 2.8-1.5 2.6-3.2-.3-2 .9-1.5 3h-2.8L9 19l-2-.9-3.2.3-1.4-2.6L4.2 13v-2.3L2.4 8l1.4-2.5 3.2.4 2-.9Z" />
      <circle cx="12" cy="12" r="3.3" />
    </Icon>
  );
}
export function StackIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5" />
    </Icon>
  );
}
export function RouteIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <circle cx="5" cy="5" r="2.5" />
      <circle cx="19" cy="19" r="2.5" />
      <path d="M7.5 5h9a3.5 3.5 0 0 1 0 7h-9a3.5 3.5 0 0 0 0 7h9" />
    </Icon>
  );
}
export function InspectIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <circle cx="10" cy="10" r="7" />
      <path d="m15.5 15.5 5 5M7 10l2 2 4-4" />
    </Icon>
  );
}
export function ArrowUpRightIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M6 18 18 6M6 6h12v12" />
    </Icon>
  );
}

export function RefreshIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <Icon {...props}>
      <path d="M21 4v6h-6M3 20v-6h6M20.5 10a8.6 8.6 0 0 0-15.9-2M3.5 14a8.6 8.6 0 0 0 15.9 2" />
    </Icon>
  );
}

const stagePaths = {
  live: 'M2 12h5l3-9 4 18 3-9h5',
  files: 'M3 5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v11H3z',
  changes: 'M4 7h6M7 4v6M14 17h6M4 20 20 4',
  document: 'M5 3h10l4 4v14H5z M9 12h6M9 16h4',
};

export function StageIcon({ stage }: { stage: keyof typeof stagePaths }) {
  return (
    <Icon>
      <path d={stagePaths[stage]} />
    </Icon>
  );
}
