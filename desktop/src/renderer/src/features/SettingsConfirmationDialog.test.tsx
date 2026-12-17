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

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAgenticoMock } from '../test/agenticoMock';
import {
  SettingsConfirmationDialog,
  settingsConfirmationOpen,
  useSettingsConfirmationOpen,
} from './SettingsConfirmationDialog';

afterEach(cleanup);

const NOTE = 'A request is waiting. Find it in the inbox when you finish here.';

describe('SettingsConfirmationDialog and notification clicks', () => {
  it('tells main while a confirmation is in front and clears it when the last one closes', () => {
    const mock = installAgenticoMock();
    const view = render(
      <SettingsConfirmationDialog ariaLabel="Outer" onCancel={() => {}}>
        <button type="button">Keep</button>
      </SettingsConfirmationDialog>,
    );
    expect(mock.api.publishSettingsBlocking).toHaveBeenLastCalledWith({ blocking: true });
    view.unmount();
    expect(mock.api.publishSettingsBlocking).toHaveBeenLastCalledWith({ blocking: false });
  });

  it('acknowledges a held-back click inside the innermost confirmation only, keeping focus', () => {
    const mock = installAgenticoMock();
    render(
      <>
        <SettingsConfirmationDialog ariaLabel="Outer" onCancel={() => {}}>
          <button type="button">Outer action</button>
        </SettingsConfirmationDialog>
        <SettingsConfirmationDialog ariaLabel="Inner" onCancel={() => {}}>
          <button type="button" data-autofocus>
            Cancel
          </button>
        </SettingsConfirmationDialog>
      </>,
    );
    const inner = screen.getByRole('dialog', { name: 'Inner' });
    const cancel = within(inner).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    expect(mock.api.publishSettingsBlocking).toHaveBeenCalledTimes(1);

    act(() => mock.emitAttentionClick({ type: 'blocked' }));

    expect(within(inner).getByRole('status')).toHaveTextContent(NOTE);
    expect(within(screen.getByRole('dialog', { name: 'Outer' })).queryByText(NOTE)).toBeNull();
    expect(cancel).toHaveFocus();
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
  });
});

/** An invoker that opens a confirmation, optionally nested one level. */
function Harness({
  nested = false,
  removeInvokerOnConfirm = false,
  onOuterCancel,
  onInnerCancel,
}: {
  nested?: boolean;
  removeInvokerOnConfirm?: boolean;
  onOuterCancel?: () => void;
  onInnerCancel?: () => void;
}) {
  const [outer, setOuter] = useState(false);
  const [inner, setInner] = useState(false);
  const [invokerGone, setInvokerGone] = useState(false);
  const open = useSettingsConfirmationOpen();
  return (
    <div>
      <p data-testid="open-flag">{open ? 'open' : 'closed'}</p>
      <section aria-label="Rows">
        {invokerGone ? null : (
          <button type="button" onClick={() => setOuter(true)}>
            Remove row
          </button>
        )}
        <button type="button">Survivor</button>
      </section>
      {outer ? (
        <SettingsConfirmationDialog
          ariaLabel="Outer"
          onCancel={() => {
            onOuterCancel?.();
            setOuter(false);
          }}
        >
          <button type="button" onClick={() => setOuter(false)}>
            Keep
          </button>
          <input aria-label="Name" />
          {nested ? (
            <button type="button" onClick={() => setInner(true)}>
              More
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              if (removeInvokerOnConfirm) setInvokerGone(true);
              setOuter(false);
            }}
          >
            Confirm
          </button>
        </SettingsConfirmationDialog>
      ) : null}
      {inner ? (
        <SettingsConfirmationDialog
          ariaLabel="Inner"
          onCancel={() => {
            onInnerCancel?.();
            setInner(false);
          }}
        >
          <button type="button" data-autofocus onClick={() => setInner(false)}>
            Cancel
          </button>
          <button type="button">Go ahead</button>
        </SettingsConfirmationDialog>
      ) : null}
    </div>
  );
}

describe('SettingsConfirmationDialog focus boundary', () => {
  it('Escape dismisses the innermost confirmation first, then the next', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    const outerCancel = vi.fn();
    const innerCancel = vi.fn();
    render(<Harness nested onOuterCancel={outerCancel} onInnerCancel={innerCancel} />);
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    const more = screen.getByRole('button', { name: 'More' });
    await user.click(more);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(innerCancel).toHaveBeenCalledTimes(1);
    expect(outerCancel).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Inner' })).toBeNull();
    // Focus returns to the control that opened the inner confirmation.
    expect(more).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(outerCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove row' })).toHaveFocus();
  });

  it('ignores Escape while an IME composition is in progress', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    const outerCancel = vi.fn();
    render(<Harness onOuterCancel={outerCancel} />);
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    const name = screen.getByRole('textbox', { name: 'Name' });
    name.focus();

    fireEvent.keyDown(name, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(name, { key: 'Process', keyCode: 229 });
    expect(outerCancel).not.toHaveBeenCalled();
    expect(name).toHaveFocus();
    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeInTheDocument();
  });

  it('leaves an Escape a control inside the dialog already handled', async () => {
    installAgenticoMock();
    const onCancel = vi.fn();
    render(
      <SettingsConfirmationDialog ariaLabel="Picker" onCancel={onCancel}>
        <input
          aria-label="Search"
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.preventDefault();
          }}
        />
      </SettingsConfirmationDialog>,
    );
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search' }), { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps Tab and Shift+Tab inside the innermost confirmation', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness nested />);
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    await user.click(screen.getByRole('button', { name: 'More' }));
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const ahead = screen.getByRole('button', { name: 'Go ahead' });
    await user.tab();
    expect(ahead).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(ahead).toHaveFocus();
  });

  it('pulls focus that escapes the boundary back inside', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    const dialog = screen.getByRole('dialog', { name: 'Outer' });
    act(() => screen.getByRole('button', { name: 'Survivor' }).focus());
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it('restores focus to the nearest surviving control when the invoker is gone', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness removeInvokerOnConfirm />);
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(screen.queryByRole('button', { name: 'Remove row' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Survivor' })).toHaveFocus();
  });

  it('restores focus to an explicit return target when one is given', () => {
    installAgenticoMock();
    function Explicit() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" id="return-here">
            Return here
          </button>
          {open ? (
            <SettingsConfirmationDialog
              ariaLabel="Explicit"
              onCancel={() => setOpen(false)}
              returnFocus={() => document.getElementById('return-here')}
            >
              <button type="button">Stay</button>
            </SettingsConfirmationDialog>
          ) : null}
        </>
      );
    }
    render(<Explicit />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Stay' }), { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Return here' })).toHaveFocus();
  });

  it('reports whether any confirmation is open, for links to hold back', async () => {
    installAgenticoMock();
    const user = userEvent.setup();
    render(<Harness />);
    expect(settingsConfirmationOpen()).toBe(false);
    expect(screen.getByTestId('open-flag')).toHaveTextContent('closed');
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    expect(settingsConfirmationOpen()).toBe(true);
    expect(screen.getByTestId('open-flag')).toHaveTextContent('open');
    await user.keyboard('{Escape}');
    expect(settingsConfirmationOpen()).toBe(false);
    expect(screen.getByTestId('open-flag')).toHaveTextContent('closed');
  });
});
