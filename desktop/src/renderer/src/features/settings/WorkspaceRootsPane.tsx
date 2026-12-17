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
 * Settings › Workspace roots: the connected server's ordered folders with
 * their repository counts and discovery role, the reviewed add flow, order
 * and inline removal on a local server, a read-only folder lookup on a
 * remote one, and the shared clone, create, initialization and repository
 * sections in the same scroller.
 *
 * Everything is bound to the Settings target. The catalogue is read through
 * the shared freshness model: last-known data stays visible under its
 * owner's name while the connection is lost, and every change pauses until
 * a fresh read for the same server and generation is back. The content is
 * keyed by the server, so a switch replaces rows, errors, reviews and
 * announcements together with the scope label.
 */
import { useEffect } from 'react';
import type { ReadinessSnapshot } from '../../../../shared/ipc';
import { ErrorSurface } from '../../components/ErrorSurface';
import { retryAction } from '../../hooks';
import { parseIpcError } from '../../wizard/ipcError';
import { FreshnessNote } from './FreshnessNote';
import { SettingsPaneFrame, SettingsPaneNote } from './SettingsPaneFrame';
import { useSettingsRead } from './settingsFreshness';
import { useSettingsTarget, type SettingsTarget } from './settingsTarget';
import { WorkspaceRootsContent } from './WorkspaceRootsContent';

/** The owner as freshness lines name it: remote names carry their short ID. */
function ownerLabel(target: SettingsTarget): string {
  return target.kind === 'remote' && target.shortId !== null
    ? `${target.displayName} (${target.shortId})`
    : target.displayName;
}

export function WorkspaceRootsPane() {
  const target = useSettingsTarget();
  const read = useSettingsRead<ReadinessSnapshot>(
    'workspace-roots',
    () => window.agentico.getReadiness(),
    { isEmpty: (snapshot) => snapshot.workspaceRoots.length === 0 },
  );
  const { refresh, replace } = read;

  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (
          event.type === 'invalidated' &&
          (event.kind === 'resync' || event.kind.startsWith('config'))
        ) {
          refresh();
        }
      }),
    [refresh],
  );

  const readiness = read.lastRead?.value ?? null;
  // Writes need data read for this exact generation: a refresh still in
  // flight after a reconnect is showing pre-disconnect data. A refresh of
  // data already read for this generation keeps writes open, because every
  // root change rechecks or reads back the server's list itself.
  const freshForTarget =
    read.lastRead !== null && read.lastRead.owner.generation === target.generation;
  const writable =
    target.status === 'ready' &&
    freshForTarget &&
    (read.freshness === 'ready' || read.freshness === 'empty' || read.freshness === 'refreshing');
  const owner = ownerLabel(target);
  const error = read.error === null ? null : parseIpcError(read.error);

  return (
    <SettingsPaneFrame
      pane="workspace-roots"
      target={target}
      state={read.freshness}
      description={
        <>
          Agentico discovers repositories in these folders and every folder below them on {owner}.
          The first usable folder is the default destination for new clones and repositories.
        </>
      }
      notes={
        target.kind === 'local' ? (
          <SettingsPaneNote>
            Folder changes save to {owner} right away and stay after every relaunch. Removing a
            folder never deletes files or features.
          </SettingsPaneNote>
        ) : undefined
      }
    >
      {read.freshness === 'failed' && error !== null ? (
        <ErrorSurface error={error} variant="compact" localAction={retryAction(refresh)} />
      ) : (
        <FreshnessNote
          freshness={read.freshness}
          staleReason={read.staleReason}
          owner={owner}
          readAt={read.lastRead?.readAt ?? null}
          subject="workspace roots"
          {...(read.staleReason === 'read-failed' ? { onRecover: refresh } : {})}
        />
      )}
      {read.freshness === 'stale' && error !== null ? (
        <ErrorSurface error={error} variant="compact" />
      ) : null}
      {readiness === null ? null : (
        <WorkspaceRootsContent
          key={target.serverKey ?? 'none'}
          readiness={readiness}
          target={target}
          owner={owner}
          writable={writable}
          onFresh={replace}
          refresh={refresh}
        />
      )}
    </SettingsPaneFrame>
  );
}
