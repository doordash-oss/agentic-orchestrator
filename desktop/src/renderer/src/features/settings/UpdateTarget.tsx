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
 * The pieces each Settings › Updates target is built from, so Desktop and the
 * connected server read the same way: a head that stays pinned while its
 * target scrolls (name, kind, status word), one sentence on what updating it
 * affects, the installed-to-target version ledger, and the supporting facts.
 *
 * The status word is also the target's polite live region. It changes only
 * on a transition, never with download increments, so a screen reader hears
 * "Downloading" then "Ready" and nothing in between.
 */
import { useId, type ReactNode } from 'react';

export function UpdateTarget({
  name,
  kind,
  status,
  tone,
  stale = false,
  effect,
  label,
  children,
}: {
  /** The heading: "Desktop app" or "Server: <name> (v<version>)". */
  name: string;
  /** Who owns it: "This app", "Managed by the app", the policy. */
  kind: ReactNode;
  status: string;
  tone: string;
  /** The reading is older than the current state; actions are withheld. */
  stale?: boolean;
  /** What updating this target affects, in one sentence. */
  effect: ReactNode;
  /** The region's accessible name; defaults to the heading. */
  label?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section
      className="update-target"
      {...(label === undefined ? { 'aria-labelledby': headingId } : { 'aria-label': label })}
      data-tone={tone}
      data-stale={stale ? 'true' : undefined}
    >
      <header className="update-target__head">
        <div className="update-target__identity">
          <h2 id={headingId} className="update-target__name settings-panel__section-title">
            {name}
          </h2>
          <p className="update-target__kind">{kind}</p>
        </div>
        <span
          className="update-target__status settings-panel__status-pill"
          data-tone={tone}
          aria-live="polite"
        >
          {stale ? `${status} · last reading` : status}
        </span>
      </header>
      <p className="update-target__effect">{effect}</p>
      {children}
    </section>
  );
}

/**
 * Installed and target versions side by side, set in tabular figures so the
 * two columns line up whatever their lengths.
 */
export function VersionLedger({
  installed,
  target,
  targetLabel,
}: {
  installed: string;
  /** Null when nothing newer is known; the ledger then says so. */
  target: string | null;
  targetLabel: string;
}) {
  return (
    <dl className="update-ledger" data-has-target={target === null ? 'false' : 'true'}>
      <div className="update-ledger__cell">
        <dt>Installed</dt>
        <dd>{installed}</dd>
      </div>
      <span className="update-ledger__arrow" aria-hidden="true">
        →
      </span>
      <div className="update-ledger__cell">
        <dt>{targetLabel}</dt>
        <dd>{target ?? 'None'}</dd>
      </div>
    </dl>
  );
}

/** Supporting facts as label–value pairs; long values wrap beneath their label. */
export function UpdateFacts({ facts }: { facts: ReadonlyArray<readonly [string, ReactNode]> }) {
  return (
    <dl className="update-facts">
      {facts.map(([label, value]) => (
        <div key={label} className="update-facts__row">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A determinate bar for actual transfer progress, with its figures beside it. */
export function UpdateProgress({
  percent,
  detail,
  label,
}: {
  percent: number | null;
  detail: string;
  label: string;
}) {
  const id = useId();
  return (
    <div className="update-progress">
      <div
        className="update-progress__track"
        role="progressbar"
        aria-label={label}
        aria-describedby={id}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { 'aria-valuenow': percent })}
      >
        <span
          className="update-progress__fill"
          style={{ inlineSize: percent === null ? undefined : `${percent}%` }}
          data-indeterminate={percent === null ? 'true' : undefined}
        />
      </div>
      <span id={id} className="update-progress__detail">
        {detail}
      </span>
    </div>
  );
}

export function formatCheckTime(iso: string | undefined): string {
  if (iso === undefined) return 'Not yet';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
