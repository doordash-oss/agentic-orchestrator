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
 * Settings › Notifications: the desktop-wide, default-off choice of what a
 * native notification reveals, shown against fictional examples.
 *
 * The examples are static copy that mirrors the main-process producer's
 * wording (notifications.ts, supervisorNotifications.ts). They never read
 * real requests or replies and never send a notification.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { SettingsPaneFrame, SettingsPaneNote } from './SettingsPaneFrame';
import { DESKTOP_TARGET } from './settingsTarget';

interface NotificationExample {
  kind: string;
  body: string;
}

const GENERIC_EXAMPLES: readonly NotificationExample[] = [
  { kind: 'A feature asks for permission', body: 'Agentico needs attention.' },
  { kind: 'The Supervisor finishes a reply', body: 'Supervisor finished a turn.' },
];

const PREVIEW_EXAMPLES: readonly NotificationExample[] = [
  { kind: 'A feature asks for permission', body: 'Permission · Checkout redesign · Bash' },
  {
    kind: 'The Supervisor finishes a reply',
    body: 'Supervisor · Updated [path] and opened the review.',
  },
];

function ExampleColumn({
  title,
  examples,
  active,
}: {
  title: string;
  examples: readonly NotificationExample[];
  active: boolean;
}) {
  const titleId = useId();
  return (
    <div
      className="notification-examples__column"
      role="group"
      aria-labelledby={titleId}
      data-active={active}
    >
      <p className="notification-examples__title">
        <span id={titleId}>{title}</span>
        {active ? <span className="notification-examples__current">Current</span> : null}
      </p>
      <ul className="notification-examples__list">
        {examples.map((example) => (
          <li key={example.kind} className="notification-example">
            <span className="notification-example__kind">{example.kind}</span>
            <span className="notification-example__card">
              <span className="notification-example__app">Agentico</span>
              <span className="notification-example__body">{example.body}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

type SaveFailure = { stored: boolean | null };

export function NotificationsPane() {
  // The stored value, as main last confirmed it (read, ack or broadcast).
  const [stored, setStored] = useState<boolean | null>(null);
  // A choice still on its way to main; shown in place of the stored value.
  const [pending, setPending] = useState<boolean | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const writeSeq = useRef(0);
  const alive = useRef(true);
  const toggleId = useId();

  const read = useCallback((): Promise<boolean | null> => {
    return window.agentico.getSettings().then(
      (settings) => {
        if (!alive.current) return null;
        setStored(settings.notifications.previewEnabled);
        setReadFailed(false);
        return settings.notifications.previewEnabled;
      },
      () => {
        if (alive.current) setReadFailed(true);
        return null;
      },
    );
  }, []);

  useEffect(() => {
    alive.current = true;
    void read();
    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type === 'notifications') setStored(event.previewEnabled);
    });
    return () => {
      alive.current = false;
      writeSeq.current += 1;
      unsubscribe();
    };
  }, [read]);

  const choose = useCallback(
    (previewEnabled: boolean) => {
      const seq = ++writeSeq.current;
      setPending(previewEnabled);
      setFailure(null);
      void window.agentico.updateSettings({ notifications: { previewEnabled } }).then(
        (settings) => {
          if (seq !== writeSeq.current) return;
          setStored(settings.notifications.previewEnabled);
          setPending(null);
        },
        () => {
          if (seq !== writeSeq.current) return;
          // Read back what is actually stored rather than assume either value.
          void read().then((actual) => {
            if (seq !== writeSeq.current) return;
            setPending(null);
            setFailure({ stored: actual });
          });
        },
      );
    },
    [read],
  );

  const shown = pending ?? stored;
  const loaded = stored !== null;
  const failureText =
    failure === null
      ? null
      : failure.stored === null
        ? 'Couldn’t save the change, and the stored setting couldn’t be read back. Check that Agentico can write to its settings folder, then reopen Settings.'
        : `Couldn’t save the change. Notification details are still ${failure.stored ? 'on' : 'off'}. Check that Agentico can write to its settings folder, then try again.`;

  return (
    <SettingsPaneFrame
      pane="notifications"
      target={DESKTOP_TARGET}
      description="Choose what Agentico’s system notifications show on this desktop. The choice applies to every server and takes effect with the next notification."
      notes={
        <SettingsPaneNote>
          Input alerts — whether a feature’s requests for your input notify at all — are set per
          workspace in Workspace defaults and per feature in its configuration. This setting only
          changes what a notification reveals.
        </SettingsPaneNote>
      }
    >
      {readFailed && !loaded ? (
        <div className="notifications-pane__problem" role="status">
          <SettingsPaneNote tone="attention">
            Couldn’t read the notification setting. Notifications stay generic until it can be read.
          </SettingsPaneNote>
          <button type="button" className="settings-panel__root-btn" onClick={() => void read()}>
            Retry
          </button>
        </div>
      ) : null}
      {failureText === null ? null : (
        <div className="notifications-pane__problem" role="status">
          <SettingsPaneNote tone="attention">{failureText}</SettingsPaneNote>
        </div>
      )}
      <label className="settings-panel__toggle">
        <input
          type="checkbox"
          role="switch"
          checked={shown ?? false}
          disabled={!loaded}
          aria-labelledby={`${toggleId}-name`}
          aria-describedby={`${toggleId}-help`}
          onChange={(event) => choose(event.currentTarget.checked)}
        />
        <span>
          <strong id={`${toggleId}-name`}>Show details in notifications</strong>
          <span id={`${toggleId}-help`}>
            Off by default: every notification only says that Agentico needs you. On: it names the
            request type, the feature or Supervisor, and a short summary such as the tool asked for
            or the first line of the Supervisor’s reply. Paths and tokens are removed before the
            text is cut to 180 characters.
          </span>
        </span>
      </label>
      <section className="notification-examples" aria-label="What notifications show">
        <p className="notification-examples__intro">Examples use made-up work.</p>
        <div className="notification-examples__columns">
          <ExampleColumn title="Details off" examples={GENERIC_EXAMPLES} active={shown !== true} />
          <ExampleColumn title="Details on" examples={PREVIEW_EXAMPLES} active={shown === true} />
        </div>
      </section>
    </SettingsPaneFrame>
  );
}
