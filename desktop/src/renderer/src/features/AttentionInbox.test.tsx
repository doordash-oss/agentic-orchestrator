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

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem } from '../../../shared/ipc';
import {
  AttentionDetail,
  AttentionInbox,
  OwnerAwareAttention,
  emptyAttentionDrafts,
  runAttentionSubmit,
  type AttentionDrafts,
} from './AttentionInbox';
import { attentionOccurrenceKey } from './attention/attentionModel';
import { parseIpcError } from '../wizard/ipcError';
import { installAgenticoMock } from '../test/agenticoMock';
import { ErrorSurface } from '../components/ErrorSurface';
import { currentResult as current } from './attention/attentionRead';

afterEach(cleanup);

const permissionItem: AttentionItem = {
  kind: 'permission',
  id: 'perm-1',
  featureId: 'feature-1',
  sessionId: 'session-1',
  phase: 'Implement',
  toolName: 'Bash',
  input: { command: 'printf attention' },
  waitingSince: '2026-07-15T10:00:00.000Z',
};

const reviewItem: AttentionItem = {
  kind: 'review',
  id: 'review:feature-1:4:plan:PhasePlanNeedsReview',
  featureId: 'feature-1',
  waitingSince: '2026-07-15T10:00:00.000Z',
  reviewKind: 'Phase plan',
  phase: 'plan',
};

const questionsItem: Extract<AttentionItem, { kind: 'questions' }> = {
  kind: 'questions',
  id: 'questions-1',
  featureId: 'feature-1',
  sessionId: 'session-1',
  phase: 'Inquire',
  waitingSince: '2026-07-15T10:00:00.000Z',
  questions: [
    {
      index: 1,
      question: 'Which overall direction should this project take?',
      header: 'Project direction',
      multiSelect: false,
      options: [
        {
          label: 'Harden the review pipeline (Recommended)',
          description: 'Invest in the existing multi-axis review workflow.',
          confidence: 0.86,
        },
        {
          label: 'Build user-facing features',
          description: 'Shift toward capabilities for end users.',
          confidence: 0.62,
        },
        { label: 'Improve documentation', confidence: 0.45 },
      ],
    },
  ],
};

const errorItem: Extract<AttentionItem, { kind: 'error' }> = {
  kind: 'error',
  id: 'error:feature-1:run',
  featureId: 'feature-1',
  waitingSince: '2026-07-15T10:00:00.000Z',
  ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: 'feature-1' },
  class: 'blocking',
  code: 'iteration_budget_exhausted',
  title: 'Iteration budget exhausted',
};

const helpQuestionItem: Extract<AttentionItem, { kind: 'help' }> = {
  kind: 'help',
  id: 'feature-1:rs1234567890abcdef',
  featureId: 'feature-1',
  sessionId: 'rs1234567890abcdef',
  phase: 'Research',
  waitingSince: '2026-07-15T10:00:00.000Z',
  prompt: 'Where should the config live?',
  waitingKind: 'question',
};

const helpWaitingItem: Extract<AttentionItem, { kind: 'help' }> = {
  ...helpQuestionItem,
  id: 'feature-1:rs1234567890abcdef:waiting',
  prompt: 'Agent has a question',
  waitingKind: 'coordinating',
  runningTasks: ['Indexing repository layout', 'Summarizing packages'],
};

function Harness({
  items,
  onJump,
  onOpenRecovery,
}: {
  items: AttentionItem[];
  onJump: ComponentProps<typeof AttentionInbox>['onJump'];
  onOpenRecovery?: () => void;
}) {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  return (
    <AttentionInbox
      items={items}
      refresh={async () => current(items)}
      featureLabel={() => 'Search revamp'}
      drafts={drafts}
      setDrafts={setDrafts}
      onJump={onJump}
      {...(onOpenRecovery === undefined ? {} : { onOpenRecovery })}
    />
  );
}

function QuestionDetailHarness({
  item = questionsItem,
}: {
  item?: Extract<AttentionItem, { kind: 'questions' }>;
}): React.ReactElement {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  return (
    <AttentionDetail
      item={item}
      busy={false}
      submit={(action) => void action()}
      drafts={drafts}
      setDrafts={setDrafts}
    />
  );
}

const recoveryItem: AttentionItem = {
  kind: 'recovery',
  id: 'recovery-scan',
  waitingSince: '2026-07-15T10:00:00.000Z',
  liveCount: 1,
  deadCount: 0,
};

function bell(): HTMLElement {
  return screen.getByRole('button', { name: /Attention inbox, \d+ pending/ });
}

function popover(): HTMLElement | null {
  return screen.queryByRole('complementary', { name: 'Attention inbox' });
}

function PermissionDetailHarness({
  item,
}: {
  item: Extract<AttentionItem, { kind: 'permission' }>;
}): React.ReactElement {
  const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
  return (
    <AttentionDetail
      item={item}
      busy={false}
      submit={(action) => void action()}
      drafts={drafts}
      setDrafts={setDrafts}
    />
  );
}

describe('permission auto mode choice', () => {
  it('shows a simple command once and keeps raw input available without granting access', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(<PermissionDetailHarness item={{ ...permissionItem, summary: 'printf attention' }} />);
    expect(screen.getAllByText('printf attention')).toHaveLength(1);
    expect(screen.getByLabelText('Command')).toHaveTextContent('printf attention');
    expect(screen.queryByRole('button', { name: 'More options' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'View raw input' }));
    expect(screen.getByLabelText('Structured tool input')).toHaveTextContent(
      '"command": "printf attention"',
    );
    expect(mock.api.answerPermission).not.toHaveBeenCalled();
  });

  it('shows all fields immediately when there are additional tool arguments', () => {
    render(
      <PermissionDetailHarness
        item={{ ...permissionItem, input: { command: 'npm test', cwd: '/project' } }}
      />,
    );
    const input = screen.getByLabelText('Structured tool input');
    expect(input).toHaveTextContent('npm test');
    expect(input).toHaveTextContent('/project');
    expect(screen.queryByRole('button', { name: 'View raw input' })).toBeNull();
  });

  it('stays hidden when the server made no offer', () => {
    installAgenticoMock();
    render(<PermissionDetailHarness item={permissionItem} />);
    expect(screen.queryByRole('group', { name: 'Also turn on auto mode' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeVisible();
  });

  it('starts unselected and grants only through the separate labeled action', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(
      <PermissionDetailHarness
        item={{ ...permissionItem, autoApprove: { wouldFastPath: true } }}
      />,
    );
    expect(screen.queryByRole('group', { name: 'Also turn on auto mode' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'More options' }));
    const choice = screen.getByRole('group', { name: 'Also turn on auto mode' });
    expect(choice).toHaveTextContent('safe build and test commands');
    const allow = within(choice).getByRole('button', { name: 'Allow and turn on auto mode' });
    const feature = within(choice).getByRole('radio', { name: /This feature only/ });
    const all = within(choice).getByRole('radio', { name: /All features/ });
    expect(feature).not.toBeChecked();
    expect(all).not.toBeChecked();
    expect(allow).toBeDisabled();

    // Choosing a scope grants nothing on its own.
    await user.click(feature);
    expect(mock.api.answerPermission).not.toHaveBeenCalled();
    await user.click(allow);
    expect(mock.api.answerPermission).toHaveBeenLastCalledWith({
      requestId: 'perm-1',
      sessionId: 'session-1',
      decision: 'allow_once',
      autoApproveScope: 'feature',
    });

    await user.click(all);
    await user.click(allow);
    expect(mock.api.answerPermission).toHaveBeenLastCalledWith({
      requestId: 'perm-1',
      sessionId: 'session-1',
      decision: 'allow_once',
      autoApproveScope: 'workspace',
    });
  });

  it('offers only the all-features scope for a request without a feature, still unselected', async () => {
    installAgenticoMock();
    const { featureId: _omit, ...ownerless } = permissionItem as Extract<
      AttentionItem,
      { kind: 'permission' }
    >;
    render(
      <PermissionDetailHarness item={{ ...ownerless, autoApprove: { wouldFastPath: false } }} />,
    );
    expect(screen.queryByRole('group', { name: 'Also turn on auto mode' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'More options' }));
    const choice = screen.getByRole('group', { name: 'Also turn on auto mode' });
    expect(choice).toHaveTextContent('reviewer model');
    const radios = within(choice).getAllByRole('radio');
    expect(radios).toHaveLength(1);
    expect(radios[0]).not.toBeChecked();
    expect(
      within(choice).getByRole('button', { name: 'Allow and turn on auto mode' }),
    ).toBeDisabled();
  });
});

describe('AttentionInbox popover presentation', () => {
  it('toggles from the bell, dismisses on Escape and outside pointer, and never offers a close control', async () => {
    render(<Harness items={[permissionItem]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    await user.click(bell());
    expect(popover()).toBeVisible();
    expect(bell()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('button', { name: /close/i })).not.toBeInTheDocument();

    // A second click on the trigger closes it and returns focus to the bell.
    await user.click(bell());
    expect(popover()).not.toBeInTheDocument();
    expect(bell()).toHaveFocus();

    await user.click(bell());
    await user.keyboard('{Escape}');
    expect(popover()).not.toBeInTheDocument();
    expect(bell()).toHaveFocus();

    await user.click(bell());
    await user.click(document.body);
    expect(popover()).not.toBeInTheDocument();
  });

  it('toggles with the ⌘⇧A accelerator in both directions', async () => {
    render(<Harness items={[permissionItem]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    await user.keyboard('{Meta>}{Shift>}a{/Shift}{/Meta}');
    expect(popover()).toBeVisible();

    await user.keyboard('{Meta>}{Shift>}a{/Shift}{/Meta}');
    expect(popover()).not.toBeInTheDocument();
    expect(bell()).toHaveFocus();
  });

  it('counts only actionable items in the badge and shows none at zero', async () => {
    const { rerender } = render(
      <AttentionInbox
        items={[permissionItem, reviewItem, recoveryItem]}
        refresh={async () => current([])}
        featureLabel={() => 'Search revamp'}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
        onJump={vi.fn()}
      />,
    );

    // Recovery is contextual priority, never a pending answer.
    expect(bell()).toHaveAccessibleName('Attention inbox, 2 pending');
    expect(bell()).toHaveTextContent('2');

    await userEvent.click(bell());
    expect(screen.getByText('2 waiting')).toBeVisible();

    rerender(
      <AttentionInbox
        items={[]}
        refresh={async () => current([])}
        featureLabel={() => 'Search revamp'}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
        onJump={vi.fn()}
      />,
    );
    expect(bell()).toHaveAccessibleName('Attention inbox, 0 pending');
    // Quiet at zero: no badge at all, rather than one reading "0".
    expect(bell()).not.toHaveTextContent(/\d/);
    expect(screen.getByRole('status')).toHaveTextContent('No blocking input is waiting.');
  });

  it('honours a controlled open state so the toolbar can close it for the update popover', async () => {
    const onOpenChange = vi.fn();
    const view = render(
      <AttentionInbox
        items={[permissionItem]}
        refresh={async () => current([permissionItem])}
        featureLabel={() => 'Search revamp'}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
        onJump={vi.fn()}
        open={true}
        onOpenChange={onOpenChange}
      />,
    );
    expect(popover()).toBeVisible();

    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    view.rerender(
      <AttentionInbox
        items={[permissionItem]}
        refresh={async () => current([permissionItem])}
        featureLabel={() => 'Search revamp'}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
        onJump={vi.fn()}
        open={false}
        onOpenChange={onOpenChange}
      />,
    );
    expect(popover()).not.toBeInTheDocument();
  });

  it('expands an ownerless item inline and offers recovery as a separate uncounted link', async () => {
    const onJump = vi.fn();
    const onOpenRecovery = vi.fn();
    const ownerless: AttentionItem = { ...helpQuestionItem, featureId: undefined };
    render(
      <Harness items={[ownerless, recoveryItem]} onJump={onJump} onOpenRecovery={onOpenRecovery} />,
    );
    const user = userEvent.setup();

    await user.click(bell());
    // Recovery is never a request row.
    const list = screen.getByRole('list', { name: 'Requests, oldest first' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    const row = screen.getByRole('button', { name: /Help request/ });
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Help reply')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Open Recovery' }));
    expect(onOpenRecovery).toHaveBeenCalledTimes(1);
    expect(onJump).not.toHaveBeenCalled();
    expect(popover()).not.toBeInTheDocument();
  });

  it('routes the recovery detail’s Open recovery through the recovery jump sentinel', async () => {
    installAgenticoMock();
    const onJump = vi.fn();
    render(
      <AttentionDetail
        item={recoveryItem}
        busy={false}
        submit={(action) => void action()}
        onJump={onJump}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
      />,
    );

    expect(screen.getByText('1 live orphan process need recovery.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Open recovery' }));
    // The shell resolves the sentinel by opening the Recovery sheet.
    expect(onJump).toHaveBeenCalledWith('__recovery__');
  });

  it('labels a supervisor request "Supervisor" and jumps to the Supervisor page instead of expanding', async () => {
    const onJump = vi.fn();
    const supervisorPermission: AttentionItem = {
      kind: 'permission',
      id: 'supervisor-perm-1',
      sessionId: '__supervisor__.supervisor-conversation-1.1',
      target: 'supervisor',
      toolName: 'Bash',
      input: { command: 'make test' },
      waitingSince: '2026-10-06T10:00:00.000Z',
    };
    render(<Harness items={[supervisorPermission]} onJump={onJump} />);
    const user = userEvent.setup();

    await user.click(bell());
    const row = screen.getByRole('button', { name: /Permission/ });
    expect(within(row).getByText('Supervisor')).toBeVisible();
    // Never the ownerless "Runtime" fallback, and never an inline disclosure.
    expect(within(row).queryByText('Search revamp')).toBeNull();
    expect(row).not.toHaveAttribute('aria-expanded');

    await user.click(row);
    expect(onJump).toHaveBeenCalledWith('__supervisor__', 'supervisor-perm-1', 'permission');
    expect(popover()).not.toBeInTheDocument();
  });

  it('tags a sub-agent supervisor request beside its "Supervisor" label', async () => {
    const base = {
      kind: 'permission' as const,
      sessionId: '__supervisor__.supervisor-conversation-1.1',
      target: 'supervisor' as const,
      toolName: 'Bash',
      waitingSince: '2026-10-06T10:00:00.000Z',
    };
    const child: AttentionItem = {
      ...base,
      id: 'supervisor-perm-child',
      origin: 'child',
      childSessionId: 'agent_sub_1',
    };
    const root: AttentionItem = { ...base, id: 'supervisor-perm-root', origin: 'root' };
    render(<Harness items={[child, root]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    await user.click(bell());
    const [childRow, rootRow] = screen.getAllByRole('button', { name: /Permission/ });
    expect(within(childRow!).getByText('Supervisor')).toBeVisible();
    expect(within(childRow!).getByText('Sub-agent')).toBeVisible();
    expect(within(rootRow!).getByText('Supervisor')).toBeVisible();
    expect(within(rootRow!).queryByText('Sub-agent')).toBeNull();
  });

  it('keeps a submission notice announced after the popover is dismissed', async () => {
    const mock = installAgenticoMock();
    mock.api.sendHelp.mockResolvedValue({ result: 'submitted' });
    const ownerless: AttentionItem = { ...helpQuestionItem, featureId: undefined };
    render(<Harness items={[ownerless]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    await user.click(bell());
    await user.click(screen.getByRole('button', { name: /Help request/ }));
    await user.type(screen.getByLabelText('Help reply'), 'carry on');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Reply sent/));

    // Escape closes the innermost surface first: the expanded request, then the inbox.
    await user.keyboard('{Escape}');
    expect(popover()).toBeVisible();
    expect(screen.getByRole('button', { name: /Help request/ })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(popover()).not.toBeInTheDocument();
    const announcement = screen.getByRole('status');
    expect(announcement).toHaveClass('sr-only');
    expect(announcement).toHaveTextContent(/Reply sent/);
  });

  it('focuses a routed row without expanding it, and its neighbour once it resolves', async () => {
    const ownerless: AttentionItem = { ...helpQuestionItem, featureId: undefined };
    const neighbour: AttentionItem = {
      ...helpQuestionItem,
      id: 'feature-1:neighbour',
      featureId: undefined,
      prompt: 'Second question',
    };
    const view = render(
      <AttentionInbox
        items={[ownerless, neighbour]}
        refresh={async () => current([neighbour])}
        featureLabel={() => 'Search revamp'}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
        onJump={vi.fn()}
        openRequest={{ id: 3, attentionId: ownerless.id }}
      />,
    );

    const routed = screen.getByRole('button', { name: /Help request: Where should the config/ });
    await waitFor(() => expect(routed).toHaveFocus());
    expect(routed).toHaveAttribute('aria-expanded', 'false');

    view.rerender(
      <AttentionInbox
        items={[neighbour]}
        refresh={async () => current([neighbour])}
        featureLabel={() => 'Search revamp'}
        drafts={emptyAttentionDrafts()}
        setDrafts={vi.fn()}
        onJump={vi.fn()}
        openRequest={{ id: 3, attentionId: ownerless.id }}
      />,
    );

    const rows = screen.getAllByRole('button', { name: /Help request/ });
    expect(rows).toHaveLength(1);
    await waitFor(() => expect(rows[0]).toHaveFocus());
  });
});

describe('AttentionInbox navigation', () => {
  it('deep-links a scoped agent request and closes the inbox', async () => {
    const onJump = vi.fn();
    render(<Harness items={[permissionItem]} onJump={onJump} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: /Attention inbox, 1 pending/ }));
    const inbox = screen.getByRole('complementary', { name: 'Attention inbox' });
    await user.click(within(inbox).getByRole('button', { name: /Permission/ }));

    expect(onJump).toHaveBeenCalledWith('feature-1', 'perm-1', 'permission');
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();
  });

  it('routes reviews to the feature without requesting the conversation overlay', async () => {
    const onJump = vi.fn();
    render(<Harness items={[reviewItem]} onJump={onJump} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: /Attention inbox, 1 pending/ }));
    await user.click(screen.getByRole('button', { name: /Review/ }));

    // The exact checkpoint rides along so the owner can reject a replaced one.
    await waitFor(() => expect(onJump).toHaveBeenCalledWith('feature-1', reviewItem.id, 'review'));
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();
  });

  it('does not reopen a dismissed popover for an already-handled route request', async () => {
    const onJump = vi.fn();
    const props = {
      items: [reviewItem],
      refresh: async () => current([reviewItem]),
      featureLabel: () => 'Search revamp',
      drafts: emptyAttentionDrafts(),
      setDrafts: vi.fn(),
      onJump,
      openRequest: { id: 7 },
    };
    const view = render(<AttentionInbox {...props} />);
    const user = userEvent.setup();

    await user.keyboard('{Escape}');
    view.rerender(<AttentionInbox {...props} openRequest={{ id: 7 }} />);

    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();
  });

  it('keeps arrow-key navigation between inbox rows', async () => {
    const onJump = vi.fn();
    const second = { ...permissionItem, id: 'perm-2' };
    render(<Harness items={[permissionItem, second]} onJump={onJump} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: /Attention inbox, 2 pending/ }));
    const rows = screen.getAllByRole('button', { name: /Permission/ });
    rows[0]!.focus();
    await user.keyboard('{ArrowDown}');
    expect(rows[1]).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(rows[0]).toHaveFocus();
  });
});

describe('AttentionInbox help detail', () => {
  function HelpDetailHarness({ item }: { item: Extract<AttentionItem, { kind: 'help' }> }) {
    const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
    return (
      <AttentionDetail
        item={item}
        busy={false}
        submit={(action) => void action()}
        drafts={drafts}
        setDrafts={setDrafts}
      />
    );
  }

  it('renders a waiting session as harness state, never as a question', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(<HelpDetailHarness item={helpWaitingItem} />);

    expect(screen.getByText('Agent is waiting')).toBeVisible();
    expect(
      screen.getByText('The agent finished its turn; the runtime is coordinating next steps.'),
    ).toBeVisible();
    expect(screen.queryByText('Agent has a question')).not.toBeInTheDocument();

    const tasks = screen.getByRole('list', { name: 'Running background tasks' });
    expect(within(tasks).getByText('Indexing repository layout')).toBeVisible();
    expect(within(tasks).getByText('Summarizing packages')).toBeVisible();

    const meta = screen.getByLabelText('Attention context');
    expect(meta).toHaveTextContent('session rs123456…');
    expect(meta).toHaveTextContent('Research');
    expect(meta).toHaveTextContent(/waiting/);

    await user.type(screen.getByLabelText('Message to the agent'), 'carry on');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(mock.api.sendHelp).toHaveBeenCalledWith({
      featureId: 'feature-1',
      sessionId: 'rs1234567890abcdef',
      message: 'carry on',
    });
  });

  it('keeps the question framing when the agent asked something real', () => {
    installAgenticoMock();
    render(<HelpDetailHarness item={helpQuestionItem} />);

    expect(screen.getByText('Where should the config live?')).toBeVisible();
    expect(screen.getByLabelText('Help reply')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Send reply' })).toBeVisible();
    expect(screen.queryByText('Agent is waiting')).not.toBeInTheDocument();
    const meta = screen.getByLabelText('Attention context');
    expect(meta).toHaveTextContent('session rs123456…');
    expect(meta).toHaveTextContent('Research');
  });

  it('keeps waiting sessions out of the inbox rows and the badge', async () => {
    const onJump = vi.fn();
    render(<Harness items={[helpWaitingItem, helpQuestionItem]} onJump={onJump} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: /Attention inbox, 1 pending/ }));
    expect(screen.queryByRole('button', { name: /Agent waiting/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Help request/ })).toBeVisible();
  });

  it('shows the empty state when only a waiting session is open', async () => {
    render(<Harness items={[helpWaitingItem]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: /Attention inbox, 0 pending/ }));
    expect(screen.getByText('No blocking input is waiting.')).toBeVisible();
  });
});

describe('AttentionInbox question detail', () => {
  it('renders single-select options and free text as numbered cards', () => {
    installAgenticoMock();
    render(<QuestionDetailHarness />);

    expect(
      screen.getByRole('heading', { name: 'Which overall direction should this project take?' }),
    ).toBeVisible();
    const options = screen.getAllByRole('radio');
    expect(options).toHaveLength(3);
    // The recommendation renders as one tag on its option, never as the raw label suffix.
    const recommended = screen.getByRole('radio', { name: /^Harden the review pipeline/ });
    expect(recommended).toHaveAccessibleName(expect.stringContaining('Recommended'));
    expect(recommended).not.toHaveAccessibleName(expect.stringContaining('(Recommended)'));
    expect(screen.getAllByText('Recommended')).toHaveLength(1);
    // Supplied confidences show as compact percentages with an accessible reading.
    expect(screen.getByText('86%')).toBeVisible();
    expect(screen.getByText('62%')).toBeVisible();
    expect(screen.getByText('45%')).toBeVisible();
    expect(recommended).toHaveAccessibleName(expect.stringContaining('86 percent confidence'));
    expect(screen.getByText('1')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByPlaceholderText('Type your own answer here')).toBeVisible();
    expect(screen.getByText('4')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
  });

  it('shows a zero confidence, omits a missing one, and recommends nothing for multi-select', () => {
    installAgenticoMock();
    render(
      <QuestionDetailHarness
        item={{
          ...questionsItem,
          questions: [
            {
              ...questionsItem.questions[0]!,
              options: [{ label: 'Zero', confidence: 0 }, { label: 'Unscored' }],
            },
            {
              index: 2,
              question: 'Which areas?',
              header: 'Areas',
              multiSelect: true,
              options: [
                { label: 'Docs', confidence: 0.9 },
                { label: 'Tests', confidence: 0.4 },
              ],
            },
          ],
        }}
      />,
    );
    expect(screen.getByText('0%')).toBeVisible();
    expect(screen.getByRole('radio', { name: /^Unscored/ })).not.toHaveAccessibleName(
      expect.stringContaining('percent'),
    );
    // Only the single-choice question carries a recommendation.
    expect(screen.getAllByText('Recommended')).toHaveLength(1);
    expect(screen.getByRole('radio', { name: /^Zero/ })).toHaveAccessibleName(
      expect.stringContaining('Recommended'),
    );
  });

  it('sends on Enter only after an edit here, never from a restored draft or a repeat', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    function Restored() {
      const [drafts, setDrafts] = useState<AttentionDrafts>({
        questions: { [`questions:${questionsItem.id}`]: { 1: { selected: [2], freeText: '' } } },
        help: {},
      });
      return (
        <AttentionDetail
          item={questionsItem}
          busy={false}
          submit={(action) => void action()}
          drafts={drafts}
          setDrafts={setDrafts}
        />
      );
    }
    render(<Restored />);
    const restored = screen.getByRole('radio', { name: /^Build user-facing features/ });
    expect(restored).toBeChecked();
    restored.focus();
    await user.keyboard('{Enter}');
    expect(mock.api.answerQuestions).not.toHaveBeenCalled();

    // A held Enter's repeats never send.
    await user.click(screen.getByRole('radio', { name: /^Improve documentation/ }));
    await user.keyboard('{Enter>3/}');
    expect(mock.api.answerQuestions).toHaveBeenCalledTimes(1);
  });

  it('preserves single-select and free-text answer payload behavior', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(<QuestionDetailHarness />);

    const selected = screen.getByRole('radio', { name: /Harden the review pipeline/ });
    await user.click(selected);
    expect(selected).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(mock.api.answerQuestions).toHaveBeenLastCalledWith({
      requestId: questionsItem.id,
      sessionId: questionsItem.sessionId,
      answers: {
        '1': [1],
      },
    });

    const freeText = screen.getByPlaceholderText('Type your own answer here');
    await user.type(freeText, 'Focus on speed');
    expect(selected.closest('.attention-option')).not.toHaveAttribute('data-selected');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(mock.api.answerQuestions).toHaveBeenLastCalledWith({
      requestId: questionsItem.id,
      sessionId: questionsItem.sessionId,
      answers: { '1': 'Focus on speed' },
    });

    await user.click(screen.getByRole('radio', { name: /Build user-facing features/ }));
    expect(freeText).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(mock.api.answerQuestions).toHaveBeenLastCalledWith({
      requestId: questionsItem.id,
      sessionId: questionsItem.sessionId,
      answers: {
        '1': [2],
      },
    });
  });

  it('selects options with number keys and submits with Enter', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(<QuestionDetailHarness />);

    const first = screen.getByRole('radio', { name: /Harden the review pipeline/ });
    first.focus();
    await user.keyboard('2');
    expect(screen.getByRole('radio', { name: /Build user-facing features/ })).toBeChecked();
    await user.keyboard('{Enter}');
    expect(mock.api.answerQuestions).toHaveBeenLastCalledWith({
      requestId: questionsItem.id,
      sessionId: questionsItem.sessionId,
      answers: {
        '1': [2],
      },
    });

    const freeText = screen.getByPlaceholderText('Type your own answer here');
    freeText.focus();
    await user.keyboard('12 weeks');
    expect(freeText).toHaveValue('12 weeks');
  });

  it('keeps checkbox semantics and omits recommendation tags for multi-select', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(
      <QuestionDetailHarness
        item={{
          ...questionsItem,
          questions: [{ ...questionsItem.questions[0]!, multiSelect: true }],
        }}
      />,
    );

    const options = screen.getAllByRole('checkbox');
    await user.click(options[0]!);
    await user.click(options[1]!);
    expect(options[0]).toBeChecked();
    expect(options[1]).toBeChecked();
    expect(screen.queryByText(/Recommended/)).not.toBeInTheDocument();
  });
});

describe('error items', () => {
  it('omits an error projection when its owning card is mounted in the same view', async () => {
    render(
      <>
        <ErrorSurface
          error={{
            code: errorItem.code,
            class: errorItem.class,
            title: errorItem.title,
            summary: 'The Implement phase exhausted its iteration budget.',
          }}
          explain={{ reference: errorItem.ref }}
        />
        <OwnerAwareAttention item={errorItem}>
          <section aria-label="Duplicate error projection">{errorItem.title}</section>
        </OwnerAwareAttention>
      </>,
    );

    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Duplicate error projection' })).toBeNull(),
    );
    expect(screen.getAllByText('Iteration budget exhausted')).toHaveLength(1);
  });

  const blockingErrorItem: Extract<AttentionItem, { kind: 'error' }> = {
    kind: 'error',
    id: 'error:feature-1:run::iteration_budget_exhausted',
    featureId: 'feature-1',
    waitingSince: '2026-08-05T12:00:00.000Z',
    ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: 'feature-1' },
    class: 'blocking',
    code: 'iteration_budget_exhausted',
    title: 'Iteration budget exhausted',
  };
  const needsActionErrorItem: Extract<AttentionItem, { kind: 'error' }> = {
    ...blockingErrorItem,
    id: 'error:feature-1:repository:repo-a:publish_rebase_conflict',
    ref: {
      scope: 'repository',
      code: 'publish_rebase_conflict',
      featureId: 'feature-1',
      repository: 'repo-a',
    },
    class: 'needs_action',
    code: 'publish_rebase_conflict',
    title: 'Pull-rebase conflict',
  };

  it('renders rows named by the class label and counts them on the bell', async () => {
    render(<Harness items={[blockingErrorItem, needsActionErrorItem]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    expect(bell()).toHaveAttribute('aria-label', 'Attention inbox, 2 pending');
    await user.click(bell());
    const failedRow = screen.getByRole('button', { name: /Failed/ });
    expect(failedRow).toHaveTextContent('Failed');
    expect(failedRow).toHaveTextContent('Search revamp');
    const needsActionRow = screen.getByRole('button', { name: /Needs your action/ });
    expect(needsActionRow).toHaveTextContent('Search revamp');
  });

  it('jumps from the detail Open control with the item id', async () => {
    const onJump = vi.fn();
    const [drafts, setDrafts] = [{ questions: {}, help: {} } as AttentionDrafts, undefined];
    void drafts;
    void setDrafts;
    render(
      <AttentionDetail
        item={needsActionErrorItem}
        busy={false}
        submit={() => undefined}
        drafts={emptyAttentionDrafts()}
        setDrafts={() => undefined}
        onJump={onJump}
      />,
    );

    expect(screen.getByText('Pull-rebase conflict')).toBeVisible();
    expect(screen.queryByText(/retry/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Try/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(onJump).toHaveBeenCalledWith('feature-1', needsActionErrorItem.id);
  });

  it('renders a rejected inbox action as a compact ErrorSurface with the catalog title', async () => {
    const mock = installAgenticoMock();
    // A canonical rejection as the preload rethrows it: the sentinel-prefixed
    // message carrying the serialized canonical object.
    mock.api.sendHelp.mockRejectedValue(
      new Error(
        'E_CANONICAL_ERROR {"code":"send_help_failed","class":"blocking","title":"Help could not be sent","summary":"The help message could not be delivered."}',
      ),
    );
    const ownerless: AttentionItem = { ...helpQuestionItem, featureId: undefined };
    render(<Harness items={[ownerless]} onJump={vi.fn()} />);
    const user = userEvent.setup();

    await user.click(bell());
    await user.click(screen.getByRole('button', { name: /Help request/ }));
    await user.type(screen.getByLabelText('Help reply'), 'carry on');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Help could not be sent')).toBeVisible();
    expect(within(alert).getByText('send_help_failed')).toBeVisible();
    expect(within(alert).getByText('The help message could not be delivered.')).toBeVisible();
    // The sentinel wire text never renders.
    expect(alert).not.toHaveTextContent('E_CANONICAL_ERROR');
    // The canonical surface replaces the plain status line rather than joining it.
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('automatic review recovery', () => {
  it('shows the paused reviewer and retries without granting permission', async () => {
    const mock = installAgenticoMock();
    const user = userEvent.setup();
    render(
      <PermissionDetailHarness
        item={{
          ...permissionItem,
          automaticReview: {
            provider: 'codex',
            model: 'gpt-5.6-luna',
            outcome: 'provider_error',
            reason: 'reviewer authentication or authorization failed',
            paused: true,
          },
        }}
      />,
    );
    const notice = screen.getByRole('region', { name: 'Automatic review status' });
    expect(notice).toHaveTextContent('permissions require your approval');
    expect(notice).toHaveTextContent('codex / gpt-5.6-luna');
    expect(notice).toHaveTextContent('authentication or authorization failed');
    await user.click(screen.getByRole('button', { name: 'Retry automatic review' }));
    expect(mock.api.answerPermission).toHaveBeenCalledExactlyOnceWith({
      requestId: 'perm-1',
      sessionId: 'session-1',
      decision: 'retry_auto_review',
    });
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeVisible();
  });
});

describe('one submission path', () => {
  it('rechecks the exact occurrence before dispatch and sends nothing when it is gone', async () => {
    const action = vi.fn(async () => ({ result: 'submitted' as const }));
    await expect(
      runAttentionSubmit('permission:perm-1', action, async () => current([])),
    ).rejects.toSatisfy((error) => parseIpcError(error).code === 'E_ATTENTION_REQUEST_CHANGED');
    expect(action).not.toHaveBeenCalled();
  });

  it('sends once a current read confirms the occurrence still waits', async () => {
    const action = vi.fn(async () => ({ result: 'submitted' as const }));
    await runAttentionSubmit(attentionOccurrenceKey(permissionItem), action, async () =>
      current([permissionItem]),
    );
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('starts a replaced help prompt at the same address with a clean draft', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    function Replaced({ item }: { item: Extract<AttentionItem, { kind: 'help' }> }) {
      const [drafts, setDrafts] = useState<AttentionDrafts>(emptyAttentionDrafts);
      return (
        <AttentionDetail
          item={item}
          busy={false}
          submit={(action) => void action()}
          drafts={drafts}
          setDrafts={setDrafts}
        />
      );
    }
    function Host() {
      const [item, setItem] = useState(helpQuestionItem);
      return (
        <>
          <Replaced item={item} />
          <button
            type="button"
            onClick={() =>
              setItem({
                ...helpQuestionItem,
                prompt: 'Which database should we use?',
                waitingSince: '2026-07-15T11:00:00.000Z',
              })
            }
          >
            replace
          </button>
        </>
      );
    }
    render(<Host />);
    await user.type(screen.getByLabelText('Help reply'), 'In config/app.toml');
    expect(screen.getByLabelText('Help reply')).toHaveValue('In config/app.toml');
    await user.click(screen.getByRole('button', { name: 'replace' }));
    expect(screen.getByText('Which database should we use?')).toBeVisible();
    expect(screen.getByLabelText('Help reply')).toHaveValue('');
  });
});
