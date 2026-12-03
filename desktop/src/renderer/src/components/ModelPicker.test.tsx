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

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelPicker, type ModelPickerOption } from './ModelPicker';
import { modelPickerValues, openModelPicker, pickModel } from '../test/modelPicker';

afterEach(cleanup);

const OPTIONS: ModelPickerOption[] = [
  { value: '', label: 'Default — Sonnet' },
  { value: 'claude:opus', label: 'Opus', keywords: ['opus-latest'], group: 'claude' },
  { value: 'claude:sonnet', label: 'Sonnet', group: 'claude', recommended: true },
  // Context-window suffixes are legal in ids; the value is passed through as-is.
  { value: 'claude:opus[1m]', label: 'Opus 1M', group: 'claude' },
  { value: 'codex:gpt', label: 'GPT', keywords: ['gpt-5'], group: 'codex' },
];

function renderPicker(props: Partial<React.ComponentProps<typeof ModelPicker>> = {}) {
  const onChange = vi.fn();
  const view = render(
    <ModelPicker
      label="Implementation model"
      value="claude:sonnet"
      options={OPTIONS}
      onChange={onChange}
      {...props}
    />,
  );
  return { onChange, ...view };
}

describe('ModelPicker', () => {
  it('reads the current choice on its trigger and lists every option when opened', async () => {
    const user = userEvent.setup();
    renderPicker();
    const trigger = screen.getByRole('button', { name: 'Implementation model' });
    expect(trigger).toHaveTextContent('Sonnet');
    const panel = await openModelPicker(user, 'Implementation model');
    expect(modelPickerValues(panel)).toEqual([
      '',
      'claude:opus',
      'claude:sonnet',
      'claude:opus[1m]',
      'codex:gpt',
    ]);
    expect(within(panel).getByRole('option', { name: 'Sonnet' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(panel).getByRole('group', { name: 'claude' })).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: 'codex' })).toBeInTheDocument();
  });

  it('filters on labels and keywords, ignoring case', async () => {
    const user = userEvent.setup();
    renderPicker();
    const panel = await openModelPicker(user, 'Implementation model');
    await user.type(within(panel).getByRole('combobox'), 'LATEST');
    expect(modelPickerValues(panel)).toEqual(['claude:opus']);
    await user.clear(within(panel).getByRole('combobox'));
    await user.type(within(panel).getByRole('combobox'), 'gpt');
    expect(modelPickerValues(panel)).toEqual(['codex:gpt']);
  });

  it('reports no match and leaves the choice unchanged', async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker();
    const panel = await openModelPicker(user, 'Implementation model');
    await user.type(within(panel).getByRole('combobox'), 'zzz');
    expect(within(panel).getByRole('status')).toHaveTextContent('No matching models.');
    expect(within(panel).queryAllByRole('option')).toEqual([]);
    await user.keyboard('{Enter}');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('picks with the pointer and closes', async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker();
    await pickModel(user, 'Implementation model', 'codex:gpt');
    expect(onChange).toHaveBeenCalledWith('codex:gpt');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('moves the highlight with the arrow keys and picks with Enter', async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker();
    const panel = await openModelPicker(user, 'Implementation model');
    const input = within(panel).getByRole('combobox');
    // Opens on the current choice; two steps down cross the rest of claude into codex.
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(input).toHaveAttribute(
      'aria-activedescendant',
      within(panel).getByRole('option', { name: 'GPT' }).id,
    );
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('codex:gpt');
    expect(screen.getByRole('button', { name: 'Implementation model' })).toHaveFocus();
  });

  it('leaves the current value untouched when reselected', async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker();
    await openModelPicker(user, 'Implementation model');
    await user.keyboard('{Enter}');
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    renderPicker();
    const panel = await openModelPicker(user, 'Implementation model');
    await user.keyboard('{Escape}');
    expect(panel).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Implementation model' })).toHaveFocus();
  });

  it('closes on an outside pointer and keeps a stale filter out of the next opening', async () => {
    const user = userEvent.setup();
    render(
      <>
        <ModelPicker
          label="Implementation model"
          value="claude:sonnet"
          options={OPTIONS}
          onChange={vi.fn()}
        />
        <button type="button">Elsewhere</button>
      </>,
    );
    const panel = await openModelPicker(user, 'Implementation model');
    await user.type(within(panel).getByRole('combobox'), 'opus');
    await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(panel).not.toBeInTheDocument();
    const reopened = await openModelPicker(user, 'Implementation model');
    expect(within(reopened).getByRole('combobox')).toHaveValue('');
  });

  it('renders its panel inside the parent when inline', async () => {
    const user = userEvent.setup();
    render(
      <div role="dialog" aria-label="Switch">
        <ModelPicker
          inline
          label="Model"
          value="claude:opus"
          options={OPTIONS}
          onChange={vi.fn()}
        />
      </div>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Switch' });
    await openModelPicker(user, 'Model', dialog);
    expect(within(dialog).getByRole('listbox')).toBeInTheDocument();
  });

  it('is disabled and does not open', async () => {
    const user = userEvent.setup();
    renderPicker({ disabled: true, value: '' });
    const trigger = screen.getByRole('button', { name: 'Implementation model' });
    expect(trigger).toBeDisabled();
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
});
