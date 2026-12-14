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

import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem, UpdateState } from '../../../shared/ipc';
import { emptyAttentionDrafts } from './AttentionInbox';
import { claimTransientPopover } from '../components/transientPopover';
import { Toolbar, type ToolbarAttentionProps, type ToolbarUpdateProps } from './Toolbar';
import { currentResult as current } from './attention/attentionRead';

afterEach(cleanup);

function baseProps() {
  return {
    title: 'Supervisor',
  };
}

const pendingItem: AttentionItem = {
  kind: 'permission',
  id: 'perm-1',
  featureId: 'feature-1',
  sessionId: 'session-1',
  phase: 'Implement',
  toolName: 'Bash',
  input: { command: 'printf attention' },
  waitingSince: '2026-07-15T10:00:00.000Z',
};

const readyUpdate: UpdateState = {
  status: 'ready',
  currentVersion: '0.1.0',
  targetVersion: '0.2.0',
  packageFormat: 'macos',
  signatureStatus: 'verified',
  message: 'A verified update is downloaded and ready to install.',
};

function attentionProps(): ToolbarAttentionProps {
  return {
    items: [pendingItem],
    refresh: async () => current([pendingItem]),
    featureLabel: () => 'Search revamp',
    drafts: emptyAttentionDrafts(),
    setDrafts: vi.fn(),
    onJump: vi.fn(),
    openRequest: null,
  };
}

function updateProps(): ToolbarUpdateProps {
  return {
    update: readyUpdate,
    dismissedVersion: null,
    scheduling: false,
    onDismiss: vi.fn(),
    onOpenSettings: vi.fn(),
    onInstallWhenIdle: async () => {},
  };
}

describe('Toolbar commands', () => {
  it('carries no feature run commands: those live in the feature status row', () => {
    render(<Toolbar {...baseProps()} title="Search revamp" attention={attentionProps()} />);
    const toolbar = screen.getByRole('banner', { name: 'Workspace toolbar' });
    expect(within(toolbar).queryByRole('group', { name: 'Feature actions' })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: 'More actions' })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: 'Toggle inspector' })).toBeNull();
  });

  it('names each icon control and shows its tooltip on hover and keyboard focus', () => {
    render(
      <Toolbar
        {...baseProps()}
        attention={attentionProps()}
        recovery={{ attention: false, onOpen: vi.fn() }}
        update={updateProps()}
      />,
    );
    for (const [name, tip] of [
      ['Recovery', 'Recovery'],
      ['Attention inbox, 1 pending', 'Attention inbox, 1 pending'],
      ['Show available update', 'Update available'],
    ] as const) {
      const control = screen.getByRole('button', { name });
      expect(control).toHaveAttribute('title', tip);
      expect(control).toHaveAttribute('data-tip', tip);
    }
  });

  it('exposes the full title and sub-line on demand', () => {
    const { container } = render(
      <Toolbar {...baseProps()} title="A very long feature name" subline="repo · branch" />,
    );
    expect(container.querySelector('.toolbar__title')).toHaveAttribute(
      'title',
      'A very long feature name\nrepo · branch',
    );
  });

  it('closes its popover when another transient surface claims the slot', async () => {
    render(<Toolbar {...baseProps()} attention={attentionProps()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Attention inbox, 1 pending' }));
    expect(screen.getByRole('complementary', { name: 'Attention inbox' })).toBeVisible();
    act(() => {
      claimTransientPopover(() => {});
    });
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();
  });
});

describe('Toolbar leading slot', () => {
  it('owns no sidebar toggle of its own; it renders whatever leading content the shell hands it', () => {
    const view = render(<Toolbar {...baseProps()} />);
    // The toggle moved into the sidebar header (SidebarChromeControls); the
    // shell only hands it back here while the sidebar is collapsed.
    expect(screen.queryByRole('button', { name: 'Hide sidebar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Search features' })).not.toBeInTheDocument();

    view.rerender(
      <Toolbar {...baseProps()} leading={<button type="button">Chrome cluster</button>} />,
    );
    expect(screen.getByRole('button', { name: 'Chrome cluster' })).toBeVisible();
  });
});

describe('Toolbar trailing notices', () => {
  it('keeps the bell mounted on every selection, with or without the cockpit slots', () => {
    const view = render(<Toolbar {...baseProps()} attention={attentionProps()} />);
    expect(screen.getByRole('button', { name: 'Attention inbox, 1 pending' })).toBeVisible();

    view.rerender(<Toolbar {...baseProps()} title="Search revamp" attention={attentionProps()} />);
    expect(screen.getByRole('button', { name: 'Attention inbox, 1 pending' })).toBeVisible();

    view.rerender(<Toolbar {...baseProps()} title="Settings" attention={attentionProps()} />);
    expect(screen.getByRole('button', { name: 'Attention inbox, 1 pending' })).toBeVisible();
  });

  it('opens at most one popover: each trigger closes the other', async () => {
    render(<Toolbar {...baseProps()} attention={attentionProps()} update={updateProps()} />);
    const user = userEvent.setup();
    const bell = screen.getByRole('button', { name: 'Attention inbox, 1 pending' });
    const updateTrigger = screen.getByRole('button', { name: 'Show available update' });

    await user.click(bell);
    expect(screen.getByRole('complementary', { name: 'Attention inbox' })).toBeVisible();

    await user.click(updateTrigger);
    expect(screen.getByRole('region', { name: 'Available update' })).toBeVisible();
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();

    await user.click(bell);
    expect(screen.getByRole('complementary', { name: 'Attention inbox' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Available update' })).not.toBeInTheDocument();
  });

  it('omits the update trigger entirely when nothing is pending', () => {
    render(
      <Toolbar
        {...baseProps()}
        attention={attentionProps()}
        update={{ ...updateProps(), update: null }}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Show available update' })).not.toBeInTheDocument();
  });
});

describe('Toolbar Recovery button', () => {
  it('sits immediately before the attention bell, closes any popover, and opens the sheet', async () => {
    const onOpen = vi.fn();
    render(
      <Toolbar
        {...baseProps()}
        attention={attentionProps()}
        recovery={{ attention: false, onOpen }}
      />,
    );
    const user = userEvent.setup();
    const recovery = screen.getByRole('button', { name: 'Recovery' });
    const bell = screen.getByRole('button', { name: 'Attention inbox, 1 pending' });
    expect(recovery).toHaveAttribute('aria-haspopup', 'dialog');
    expect(recovery.compareDocumentPosition(bell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(bell);
    expect(screen.getByRole('complementary', { name: 'Attention inbox' })).toBeVisible();
    await user.click(recovery);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('complementary', { name: 'Attention inbox' }),
    ).not.toBeInTheDocument();
  });

  it('marks itself while the server reports orphaned sessions', () => {
    render(<Toolbar {...baseProps()} recovery={{ attention: true, onOpen: vi.fn() }} />);
    expect(screen.getByRole('button', { name: 'Recovery' })).toHaveAttribute(
      'data-attention',
      'true',
    );
  });
});

describe('Toolbar page-action slot', () => {
  it('renders the page actions before New feature and is absent when none are given', () => {
    const { rerender } = render(
      <Toolbar
        {...baseProps()}
        onNewFeature={vi.fn()}
        pageActions={<button type="button">New conversation</button>}
      />,
    );

    const action = screen.getByRole('button', { name: 'New conversation' });
    const newFeature = screen.getByRole('button', { name: 'New feature' });
    expect(action.compareDocumentPosition(newFeature)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    rerender(<Toolbar {...baseProps()} onNewFeature={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'New conversation' })).not.toBeInTheDocument();
  });
});

describe('Toolbar new-feature button', () => {
  it('renders as a real button on the Supervisor page', async () => {
    const onNewFeature = vi.fn();
    render(<Toolbar {...baseProps()} onNewFeature={onNewFeature} />);

    const button = screen.getByRole('button', { name: 'New feature' });
    expect(button).not.toHaveAttribute('tabindex', '-1');
    await userEvent.click(button);
    expect(onNewFeature).toHaveBeenCalledTimes(1);
  });

  it('closes the commands on a feature page, after the server control', async () => {
    const onNewFeature = vi.fn();
    render(
      <Toolbar
        {...baseProps()}
        title="Search revamp"
        server={<button type="button">Local — switch server</button>}
        attention={attentionProps()}
        onNewFeature={onNewFeature}
      />,
    );

    const server = screen.getByRole('button', { name: 'Local — switch server' });
    const bell = screen.getByRole('button', { name: 'Attention inbox, 1 pending' });
    const button = screen.getByRole('button', { name: 'New feature' });
    expect(server.compareDocumentPosition(bell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bell.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(button);
    expect(onNewFeature).toHaveBeenCalledTimes(1);
  });

  it('is absent when the shell offers no creation handler', () => {
    render(<Toolbar {...baseProps()} />);
    expect(screen.queryByRole('button', { name: 'New feature' })).not.toBeInTheDocument();
  });
});
