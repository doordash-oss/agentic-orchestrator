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

import { defined } from '../../../../shared/defined';
import { SupervisorIcon } from '../../components/icons';
import { backgroundWorkSummary } from '../supervisor/SupervisorBackgroundWork';
import { useSupervisorStatus, type SupervisorStatus } from '../supervisor/supervisorStatus';

type SupervisorRowMarker = 'needs-response' | 'working' | 'error' | 'none';

/** What the pinned Supervisor row shows for the current server's status. */
interface SupervisorRowView {
  marker: SupervisorRowMarker;
  tone?: 'attention' | 'progress' | 'danger';
  subline?: string;
  /** The unread dot: only at rest, never beside another marker. */
  unread: boolean;
}

/**
 * The Supervisor row by priority: needs response (a pending permission or
 * question), working, error, then unread. Idle, stopped and paused rest
 * show nothing.
 */
export function supervisorRowView(status: SupervisorStatus): SupervisorRowView {
  const { state } = status;
  const plural = (count: number) => (count === 1 ? '' : 's');
  const pending = (kind: 'permission' | 'questions') =>
    Math.max(1, state?.pendingRequests.filter((request) => request.kind === kind).length ?? 0);
  switch (state?.lifecycle) {
    case 'waiting_permission': {
      const count = pending('permission');
      return {
        marker: 'needs-response',
        tone: 'attention',
        subline: `Approve ${count} request${plural(count)}`,
        unread: false,
      };
    }
    case 'waiting_question': {
      const count = pending('questions');
      return {
        marker: 'needs-response',
        tone: 'attention',
        subline: `Answer ${count} question${plural(count)}`,
        unread: false,
      };
    }
    case 'starting':
    case 'running':
      return {
        marker: 'working',
        tone: 'progress',
        subline: ['Working', backgroundWorkSummary(state.backgroundTasks)]
          .filter(Boolean)
          .join(' · '),
        unread: false,
      };
    case 'failed':
      return {
        marker: 'error',
        tone: 'danger',
        ...defined('subline', state.failure === undefined ? undefined : state.failure.title),
        unread: false,
      };
    default:
      return {
        marker: 'none',
        unread: status.unread,
        ...(backgroundWorkSummary(state?.backgroundTasks) === ''
          ? {}
          : {
              subline: backgroundWorkSummary(state?.backgroundTasks),
              tone: state?.backgroundTasks?.some(
                (task) => task.state === 'interrupted' || task.state === 'failed',
              )
                ? 'attention'
                : 'progress',
            }),
      };
  }
}

/**
 * The pinned Supervisor row. Its accessible name stays exactly
 * "Supervisor" whatever the state; the sub-line is its description, and the
 * state rides data attributes for tests and journeys.
 */
export function SidebarSupervisorRow({
  selected,
  tabStop,
  onSelect,
}: {
  selected: boolean;
  tabStop: boolean;
  onSelect(): void;
}) {
  const view = supervisorRowView(useSupervisorStatus());
  return (
    <div
      id="sidebar-supervisor"
      data-key="supervisor"
      role="option"
      aria-label="Supervisor"
      aria-describedby={view.subline !== undefined ? 'sidebar-supervisor-subline' : undefined}
      aria-selected={selected}
      tabIndex={tabStop ? 0 : -1}
      className="sidebar__row sidebar__row--supervisor"
      data-selected={selected}
      data-supervisor-state={view.marker}
      data-unread={view.unread}
      data-two-line={view.subline !== undefined}
      onClick={onSelect}
    >
      <span
        className="sidebar__row-glyph sidebar__row-glyph--supervisor"
        data-tone={view.tone}
        aria-hidden="true"
      >
        <SupervisorIcon />
        {view.unread ? <span className="sidebar__row-unread" /> : null}
      </span>
      <span className="sidebar__row-body">
        <span className="sidebar__row-name">Supervisor</span>
        {view.subline !== undefined ? (
          <span id="sidebar-supervisor-subline" className="sidebar__row-subline">
            {view.subline}
          </span>
        ) : null}
      </span>
    </div>
  );
}
