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

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { RoutedRequest } from '../../../shared/ipc';
import { installAgenticoMock } from '../test/agenticoMock';
import { CommandPalette } from './CommandPalette';
import { HelpOverlay } from './HelpOverlay';
import { ToolbarPopover } from './ToolbarPopover';
import { useModalDismiss } from './useModalDismiss';

function Sheet({ onClose }: { onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalDismiss(ref, onClose);
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Sheet">
      <input aria-label="Sheet field" />
    </div>
  );
}

function Stack({ route }: { route: RoutedRequest | null }) {
  const [sheet, setSheet] = useState(true);
  const [popover, setPopover] = useState(true);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={anchor} type="button">
        Bell
      </button>
      <ToolbarPopover
        open={popover}
        anchorRef={anchor}
        label="Inbox"
        onDismiss={() => setPopover(false)}
      >
        inbox
      </ToolbarPopover>
      {sheet ? <Sheet onClose={() => setSheet(false)} /> : null}
      <CommandPalette ready routeRequest={route} onRoute={() => undefined} />
      <HelpOverlay routeRequest={route} />
    </>
  );
}

const frame = () =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });

describe('dismiss layers', () => {
  it('Escape closes only the innermost open surface, one per keystroke', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    const { rerender } = render(<Stack route={null} />);
    await frame();
    // Opening a sheet clears the transient popover that was showing.
    expect(screen.queryByLabelText('Inbox')).toBeNull();
    rerender(<Stack route={{ id: 1, event: { target: 'palette' } }} />);
    await screen.findByRole('dialog', { name: 'Command palette' });
    rerender(<Stack route={{ id: 2, event: { target: 'help' } }} />);
    await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    await frame();

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull(),
    );
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Sheet' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull(),
    );
    expect(screen.getByRole('dialog', { name: 'Sheet' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sheet' })).toBeNull());
  });

  it('Escape closes a lone popover and hands focus back to its trigger', async () => {
    const user = userEvent.setup();
    function Page() {
      const [open, setOpen] = useState(true);
      const anchor = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button ref={anchor} type="button">
            Bell
          </button>
          <ToolbarPopover
            open={open}
            anchorRef={anchor}
            label="Inbox"
            onDismiss={() => setOpen(false)}
          >
            inbox
          </ToolbarPopover>
        </div>
      );
    }
    render(<Page />);
    screen.getByRole('button', { name: 'Bell' }).focus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByLabelText('Inbox')).toBeNull());
    expect(screen.getByRole('button', { name: 'Bell' })).toHaveFocus();
  });

  it('closing help never takes focus back from a control that claimed it', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <button type="button">Opener</button>
        <button type="button">Elsewhere</button>
        <HelpOverlay routeRequest={null} />
      </>,
    );
    screen.getByRole('button', { name: 'Opener' }).focus();
    rerender(
      <>
        <button type="button">Opener</button>
        <button type="button">Elsewhere</button>
        <HelpOverlay routeRequest={{ id: 1, event: { target: 'help' } }} />
      </>,
    );
    await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    await user.keyboard('{Escape}');
    // A route lands focus elsewhere in the same frame the overlay closes.
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    await frame();
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
  });
});
